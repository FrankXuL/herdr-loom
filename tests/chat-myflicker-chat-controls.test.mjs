import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { AcpAdapter } from "../runtime/herdr-chat/host/acp-adapter.js";
import { CONFIG_SWITCH_TIMEOUT_MS } from "../runtime/herdr-chat/host/myflicker-acp.js";

const mainSource = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function sourceBlock(marker, terminator = "\n}") {
  const start = mainSource.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker}`);
  const end = mainSource.indexOf(terminator, start);
  assert.ok(end > start, `unterminated ${marker}`);
  return mainSource.slice(start, end + terminator.length);
}

const hostConstant = (name) => {
  const value = new RegExp(`var ${name} = ([\\d.e+]+);`).exec(mainSource)?.[1];
  assert.ok(value !== undefined, `missing ${name}`);
  return Number(value);
};

const hostWorld = vm.runInNewContext([
  sourceBlock("function parseBuiltin("),
  sourceBlock("function errText(", "\n}"),
  sourceBlock("var Chat = class {", "\n};"),
  sourceBlock("var AgentError = class extends Error {", "\n};"),
  "({ Chat, AgentError });",
].join("\n"), {
  randomUUID,
  setTimeout,
  clearTimeout,
  setImmediate,
  MAX_UNCONFIRMED: hostConstant("MAX_UNCONFIRMED"),
  COMMAND_HINT_MS: hostConstant("COMMAND_HINT_MS"),
  SEND_REPLY_WAIT_MS: hostConstant("SEND_REPLY_WAIT_MS"),
});

const fixture = String.raw`
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "myflicker-2";
const capture = process.argv[3];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const record = (value) => {
  if (capture) appendFileSync(capture, JSON.stringify(value) + "\n");
};

const windows = [{ name: "1M", value: "1000000" }, { name: "400K", value: "400000" }];
const modelA = {
  modelId: "model-a",
  name: "Model A",
  _meta: {
    contextWindow: { id: "contextWindow", name: "Context Window", category: "model_config", type: "select", currentValue: "1000000", options: windows },
    reasoningEfforts: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  },
};
const modelB = {
  modelId: "model-b",
  name: "Model B",
  _meta: {
    contextWindow: { id: "contextWindow", name: "Context Window", category: "model_config", type: "select", currentValue: "400000", options: [{ name: "400K", value: "400000" }] },
    reasoningEfforts: [{ value: "low", name: "Low" }],
  },
};
const modelOption = (models, current) => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: current,
  options: models.map((m) => ({ name: m.name, value: m.modelId, _meta: m._meta })),
});
const contextWindowOption = (current, options = windows) => ({
  id: "contextWindow",
  name: "Context Window",
  category: "model_config",
  type: "select",
  currentValue: current,
  options,
});
const thoughtOption = (values) => ({
  id: "thought_level",
  name: "Thinking",
  category: "thought_level",
  type: "select",
  currentValue: values[values.length - 1].value,
  options: [{ name: "Levels", values }],
});
const backendOption = (current) => ({
  id: "backend",
  name: "Runtime",
  type: "select",
  currentValue: current,
  options: [{ name: "MyFlicker", value: "myflicker" }, { name: "Codex", value: "codex" }, { name: "Claude Code", value: "claude" }],
});
const initialOptions = () => [
  modelOption([modelA, modelB], "model-a"),
  thoughtOption([{ value: "low", name: "Low" }, { value: "high", name: "High" }]),
  contextWindowOption("1000000"),
  backendOption("myflicker"),
];

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    record({ method, params });
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "myflicker", version: "2.0.44" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, resume: {} } } } });
    return;
  }
  if (method === "session/new") {
    record({ method, params });
    send({ id, result: { sessionId: "session-1", configOptions: initialOptions() } });
    if (mode === "usage-seeded") {
      send({ method: "session/update", params: { sessionId: "session-1", update: { sessionUpdate: "usage_update", used: 200000, size: 1000000 } } });
    }
    return;
  }
  if (method === "session/set_config_option") {
    record({ method, params });
    if (params.configId === "contextWindow") {
      send({ id, result: { configOptions: [modelOption([modelA, modelB], "model-a"), thoughtOption([{ value: "low", name: "Low" }, { value: "high", name: "High" }]), contextWindowOption(params.value), backendOption("myflicker")] } });
      return;
    }
    if (params.configId === "backend") {
      if (mode === "backend-hang") return;
      if (params.value === "claude") {
        send({ id, error: { code: -32000, message: "The Claude Code Provider Runtime is unavailable" } });
        return;
      }
      send({ id, result: { configOptions: [modelOption([modelB], "model-b"), thoughtOption([{ value: "low", name: "Low" }]), contextWindowOption("400000", [{ name: "400K", value: "400000" }]), backendOption(params.value)] } });
      return;
    }
    send({ id, result: {} });
    return;
  }
  send({ id, result: {} });
});
`;

async function makeAgent(mode, { cwd, home, configSwitchTimeouts } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-"));
  const script = join(directory, "acp-agent.mjs");
  const capture = join(directory, "capture.jsonl");
  await writeFile(script, fixture);
  const events = [];
  const adapter = new AcpAdapter({
    id: "myflicker",
    name: "MyFlicker",
    command: process.execPath,
    transport: "acp",
    acpArgs: [script, mode, capture],
    args: [],
    cwd,
    ...(configSwitchTimeouts ? { configSwitchTimeouts } : {}),
    history: { driver: "myflicker-jsonl", rootDir: ".myflicker/projects", envRoot: "TAKUMI_CONFIG_HOME" },
  });
  const host = { emit: (event) => events.push(event), log: () => {} };
  return { adapter, capture, directory, events, host };
}

async function records(capture) {
  return (await readFile(capture, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function withHome(home, fn) {
  const previousHome = process.env.HOME;
  const previousConfig = process.env.TAKUMI_CONFIG_HOME;
  process.env.HOME = home;
  delete process.env.TAKUMI_CONFIG_HOME;
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfig === undefined) delete process.env.TAKUMI_CONFIG_HOME;
    else process.env.TAKUMI_CONFIG_HOME = previousConfig;
  }
}

async function withAgent(t, mode, fn) {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-cwd-"));
  const state = await makeAgent(mode, { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });
  return withHome(home, () => fn(state));
}

const lastCapabilities = (events) => events.findLast((event) => event.type === "capabilities")?.capabilities ?? null;

test("Provider Runtime switches default to 30 s and contextWindow to 15 s", () => {
  assert.equal(CONFIG_SWITCH_TIMEOUT_MS.providerRuntime, 30_000);
  assert.equal(CONFIG_SWITCH_TIMEOUT_MS.contextWindow, 15_000);
});

test("capabilities carry the live contextWindow and Provider Runtime options", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    const caps = state.adapter.capabilities;
    assert.deepEqual(caps.contextWindow, {
      current: 1_000_000,
      label: "1M",
      options: [{ value: 1_000_000, label: "1M" }, { value: 400_000, label: "400K" }],
    });
    assert.deepEqual(caps.providerRuntime, {
      current: "myflicker",
      label: "MyFlicker",
      options: [
        { value: "myflicker", label: "MyFlicker" },
        { value: "codex", label: "Codex" },
        { value: "claude", label: "Claude Code" },
      ],
    });
    assert.equal(lastCapabilities(state.events)?.providerRuntime?.current, "myflicker");
  });
});

test("/context-window is handled by the extension without echoing a user message", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    const before = state.events.length;
    const result = await state.adapter.prompt({ text: "/context-window 400K" });

    assert.deepEqual(result, { disposition: "handled" });
    assert.equal(state.adapter.activePrompt, false, "a handled command never starts a run");
    assert.equal(state.events.slice(before).some((event) => ["user_message", "run_started", "assistant_start"].includes(event.type)), false, "no timeline events are emitted");
    assert.equal(state.adapter.contextWindow, 400_000);
    assert.equal(lastCapabilities(state.events)?.contextWindow?.current, 400_000);
    const set = (await records(state.capture)).find((entry) => entry.method === "session/set_config_option");
    assert.deepEqual(set.params, { sessionId: "session-1", configId: "contextWindow", value: "400000" });
  });
});

test("/runtime switches the Provider Runtime and cascades thought_level and contextWindow", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    const before = state.events.length;
    const result = await state.adapter.prompt({ text: "/runtime Codex" });

    assert.deepEqual(result, { disposition: "handled" });
    assert.equal(state.events.slice(before).some((event) => ["user_message", "run_started"].includes(event.type)), false);
    const caps = state.adapter.capabilities;
    assert.deepEqual(caps.providerRuntime?.current, "codex");
    assert.equal(caps.providerRuntime?.label, "Codex");
    assert.deepEqual(caps.thinkingLevels, ["low"], "thought_level refreshes with the new runtime");
    assert.deepEqual(caps.contextWindow, {
      current: 400_000,
      label: "400K",
      options: [{ value: 400_000, label: "400K" }],
    });
    assert.equal(state.adapter.contextWindow, 400_000, "the model-cascaded contextWindow stays in sync");
    assert.deepEqual(caps.thinkingLevels, ["low"]);
    assert.equal(lastCapabilities(state.events)?.providerRuntime?.current, "codex");
  });
});

test("a failed Provider Runtime switch rolls back and reports the previous runtime", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    await state.adapter.prompt({ text: "/runtime Codex" });
    const previousConfig = JSON.stringify(state.adapter.configOptions);

    await assert.rejects(
      state.adapter.prompt({ text: "/runtime Claude Code" }),
      (error) => /Provider Runtime could not switch to Claude Code/.test(error.message)
        && /previous provider runtime is unchanged/.test(error.message),
    );
    assert.deepEqual(JSON.parse(JSON.stringify(state.adapter.capabilities.providerRuntime)), {
      current: "codex",
      label: "Codex",
      options: [
        { value: "myflicker", label: "MyFlicker" },
        { value: "codex", label: "Codex" },
        { value: "claude", label: "Claude Code" },
      ],
    });
    assert.equal(JSON.stringify(state.adapter.configOptions), previousConfig);
    assert.equal(state.adapter.activePrompt, false);
    assert.equal(state.events.some((event) => event.type === "user_message"), false);
  });
});

test("a timed-out Provider Runtime switch keeps the previous backend and configOptions", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-timeout-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-timeout-cwd-"));
  const state = await makeAgent("backend-hang", { cwd, home, configSwitchTimeouts: { providerRuntime: 1200 } });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const previousConfig = JSON.stringify(state.adapter.configOptions);
    await assert.rejects(
      state.adapter.prompt({ text: "/runtime Codex" }),
      (error) => /Provider Runtime could not switch to Codex/.test(error.message)
        && /timed out after 1 s/.test(error.message)
        && /previous provider runtime is unchanged/.test(error.message),
    );
    assert.equal(state.adapter.capabilities.providerRuntime?.current, "myflicker");
    assert.equal(JSON.stringify(state.adapter.configOptions), previousConfig);
  });
});

function hostChat(state) {
  const timeline = {
    items: [],
    notices: [],
    next: 1,
    addUser(text) { const item = { id: `u${this.next++}`, kind: "user", text }; this.items.push(item); return item; },
    remove(id) { const at = this.items.findIndex((item) => item.id === id); if (at < 0) return false; this.items.splice(at, 1); return true; },
    addNotice(level, source, text) {
      const item = { id: `n${this.next++}`, kind: "notice", level, source, text };
      this.items.push(item);
      this.notices.push(item);
      return item.id;
    },
  };
  const returned = [];
  const chat = {
    adapter: state.adapter,
    timeline,
    state: { phase: "idle", capabilities: structuredClone(state.adapter.capabilities), commands: [], usage: null, model: null },
    runActive: false,
    expectRun: 0,
    activity: 0,
    statsBusy: false,
    statsAgain: false,
    unconfirmed: new Map(),
    held: [],
    opts: {},
    commandHint: null,
    get busy() { return this.runActive || ["working", "compacting"].includes(this.state.phase); },
    set(patch) { Object.assign(this.state, patch); },
    menu: () => [],
    terminalState() {},
    schedule() {},
    urgent() {},
    clearCommandHint() { if (this.commandHint) clearTimeout(this.commandHint); this.commandHint = null; },
    skillLead: () => null,
    drainHeld() {},
    publishQueue() {},
    requireAgent: () => state.adapter,
    send: hostWorld.Chat.prototype.send,
    notice: hostWorld.Chat.prototype.notice,
    refreshStats: hostWorld.Chat.prototype.refreshStats,
    returnToComposer(text) { returned.push(text); },
    toast() {},
  };
  state.host.emit = (event) => {
    state.events.push(event);
    if (["capabilities", "model", "usage_update"].includes(event.type)) hostWorld.Chat.prototype.onEvent.call(chat, event);
  };
  return { chat, timeline, returned };
}

async function waitFor(predicate, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

test("the real Chat host rolls its optimistic user entry back for a handled switch", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    const { chat, timeline, returned } = hostChat(state);
    await state.adapter.start(null, state.host);
    const disposition = await hostWorld.Chat.prototype.send.call(chat, { text: "/runtime Codex" });

    assert.equal(disposition.disposition, "handled");
    assert.deepEqual(timeline.items, [], "the optimistic user bubble is gone");
    assert.equal(chat.state.phase, "idle", "the host returns to idle");
    assert.equal(chat.state.capabilities.providerRuntime?.current, "codex");
    assert.equal(chat.state.capabilities.contextWindow?.current, 400_000);
    assert.deepEqual(returned, []);
    assert.deepEqual(timeline.notices, []);
  });
});

test("the real Chat host recomputes usage when the context window changes", async (t) => {
  await withAgent(t, "usage-seeded", async (state) => {
    const { chat, timeline } = hostChat(state);
    await state.adapter.start(null, state.host);
    assert.equal(await waitFor(() => chat.state.usage?.percent === 20), true, "the seeded usage_update arrives as 20%");
    assert.deepEqual(JSON.parse(JSON.stringify(chat.state.usage)), {
      contextTokens: 200_000,
      contextWindow: 1_000_000,
      percent: 20,
      cost: null,
    });

    const disposition = await hostWorld.Chat.prototype.op.call(chat, "send", { text: "/context-window 400K", source: "external" });
    assert.equal(disposition.disposition, "handled");
    assert.equal(await waitFor(() => chat.state.usage?.percent === 50), true, "sync emits usage_update so the host recomputes the percent");
    assert.deepEqual(JSON.parse(JSON.stringify(chat.state.usage)), {
      contextTokens: 200_000,
      contextWindow: 400_000,
      percent: 50,
      cost: null,
    });
    assert.deepEqual(timeline.items.filter((item) => item.kind === "user"), [], "the handled command leaves no user bubble");
    assert.equal(state.adapter.contextUsed, 200_000);
  });
});

test("a slow external switch timeout never returns the command to the composer", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-slow-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-slow-cwd-"));
  const state = await makeAgent("backend-hang", { cwd, home, configSwitchTimeouts: { providerRuntime: 2000 } });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    const { chat, timeline, returned } = hostChat(state);
    await state.adapter.start(null, state.host);
    const answer = await hostWorld.Chat.prototype.op.call(chat, "send", { text: "/runtime Codex", source: "external" });
    assert.equal(answer.disposition, "pending", "the host answers before the 2 s switch times out");

    assert.equal(await waitFor(() => timeline.notices.some((notice) => notice.level === "error")), true, "the error notice lands");
    assert.equal(timeline.notices.at(-1).text.includes("Provider Runtime could not switch to Codex"), true);
    assert.deepEqual(returned, [], "an external command is never handed back to the composer");
    assert.deepEqual(timeline.items.filter((item) => item.kind === "user"), [], "no stray user bubble stays in the timeline");
    assert.equal(state.adapter.capabilities.providerRuntime?.current, "myflicker", "the previous runtime stays active");
    assert.equal(state.adapter.activePrompt, false);
  });
});
