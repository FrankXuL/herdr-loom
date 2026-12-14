import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { AcpAdapter } from "../runtime/herdr-chat/host/acp-adapter.js";
import { CONFIG_SWITCH_TIMEOUT_MS } from "../runtime/herdr-chat/host/myflicker-acp.js";
import { myflickerProjectSlug } from "../runtime/providers/history-paths.mjs";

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
  sourceBlock("var B = (name, description, handler, args2) =>", "\n"),
  sourceBlock("function builtins(", "\n}"),
  sourceBlock("var ALL_BUILTIN_NAMES = ", "\n"),
  sourceBlock("function mergeCommands(", "\n}"),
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
    const result = { protocolVersion: 1, agentInfo: { name: "myflicker", version: "2.0.44" }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, resume: {} } } };
    if (mode === "legacy") {
      result.agentInfo.version = "0.5.1";
      result.agentCapabilities.sessionCapabilities = { list: {}, fork: {}, resume: {} };
    }
    send({ id, result });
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
  if (method === "session/fork") {
    record({ method, params });
    if (mode === "fork-fail") {
      send({ id, error: { code: -32000, message: "There is nothing to clone" } });
      return;
    }
    if (mode === "fork-hang") return;
    send({ id, result: { sessionId: "cloned-session", configOptions: initialOptions(), models: { availableModels: [modelA, modelB], currentModelId: "model-a" } } });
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
  if (method === "session/prompt") {
    record({ method, params });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ id, result: {} });
});
`;

const historyPathsUrl = new URL("../runtime/providers/history-paths.mjs", import.meta.url).href;

// Stands in for `myflicker call sessions.rename`, which appends a `custom-title`
// row to the session's local transcript and answers `{ "success": true }`.
const renameFixture = `
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { myflickerProjectSlug } from ${JSON.stringify(historyPathsUrl)};

const capture = process.argv[2];
const mode = process.argv[3] ?? "rename-ok";
const argv = process.argv.slice(4);
const flag = (name) => argv.find((arg) => arg.startsWith(\`--\${name}=\`))?.slice(name.length + 3) ?? null;
appendFileSync(capture, JSON.stringify({ argv }) + "\\n");
const sessionId = flag("sessionId");
const title = flag("title");
const cwd = flag("cwd");
if (mode === "rename-fail" || !sessionId || !title || !cwd) {
  process.stdout.write(JSON.stringify({ success: false, error: "Session \\"" + sessionId + "\\" not found" }) + "\\n");
  process.exit(0);
}
const file = join(process.env.HOME, ".myflicker", "projects", myflickerProjectSlug(cwd), sessionId + ".jsonl");
mkdirSync(dirname(file), { recursive: true });
const now = new Date().toISOString();
appendFileSync(file, JSON.stringify({ type: "custom-title", customTitle: title, sessionId, timestamp: now, meta: { customTitle: title, modifiedAt: now } }) + "\\n");
process.stdout.write(JSON.stringify({ success: true }) + "\\n");
`;

async function makeAgent(mode, { cwd, home, configSwitchTimeouts, rootDir = ".myflicker/projects" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-"));
  const script = join(directory, "acp-agent.mjs");
  const capture = join(directory, "capture.jsonl");
  const renameScript = join(directory, "rename-cli.mjs");
  const renameCapture = join(directory, "rename-capture.jsonl");
  await writeFile(script, fixture);
  await writeFile(renameScript, renameFixture);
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
    sessionRename: { command: process.execPath, args: [renameScript, renameCapture, mode] },
    history: { driver: "myflicker-jsonl", rootDir, envRoot: "TAKUMI_CONFIG_HOME" },
  });
  const host = { emit: (event) => events.push(event), log: () => {} };
  return { adapter, capture, directory, events, host, renameCapture };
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

async function withAgent(t, mode, fn, { rootDir } = {}) {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-controls-cwd-"));
  const state = await makeAgent(mode, { cwd, home, ...(rootDir ? { rootDir } : {}) });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });
  return withHome(home, () => fn(state, { home, cwd }));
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
    setName: hostWorld.Chat.prototype.setName,
    refreshStats: hostWorld.Chat.prototype.refreshStats,
    chatTitle: hostWorld.Chat.prototype.chatTitle,
    menu: hostWorld.Chat.prototype.menu,
    setLock() {},
    returnToComposer(text) { returned.push(text); },
    toast() {},
  };
  state.host.emit = (event) => {
    state.events.push(event);
    if (["capabilities", "model", "usage_update", "session"].includes(event.type)) hostWorld.Chat.prototype.onEvent.call(chat, event);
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

test("capabilities publish a whole-session clone while the per-message fork stays off", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    const caps = state.adapter.capabilities;
    assert.equal(caps.sessionClone, true, "2.x exposes the whole-session clone");
    assert.equal(caps.fork, false, "the host's per-message /fork keeps its own meaning");
    assert.equal(caps.rename, true);
    assert.equal(lastCapabilities(state.events)?.sessionClone, true);
  });
});

test("/clone-session forks the whole session and moves the Chat into the copy", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    const { chat, timeline, returned } = hostChat(state);
    await state.adapter.start(null, state.host);
    assert.equal(chat.state.capabilities.sessionClone, true);
    assert.equal(chat.state.sessionFile ?? null, null, "a new session has no file until its first turn");

    const disposition = await hostWorld.Chat.prototype.send.call(chat, { text: "/clone-session" });

    assert.equal(disposition.disposition, "handled");
    assert.equal(state.adapter.sessionId, "cloned-session");
    assert.equal(state.adapter.activePrompt, false, "a handled command never starts a run");
    assert.deepEqual(timeline.items, [], "the clone leaves no user bubble behind");
    assert.deepEqual(timeline.notices, []);
    assert.deepEqual(returned, []);
    assert.equal(chat.state.phase, "idle");
    assert.equal(chat.state.sessionFile, state.adapter.sessionRef("cloned-session"), "the Chat follows the clone");
    assert.equal(state.adapter.contextWindow, 1_000_000, "the clone keeps the context window");
    assert.equal(chat.state.capabilities.providerRuntime?.current, "myflicker", "the clone keeps the Provider Runtime");
    assert.equal(chat.state.capabilities.contextWindow?.current, 1_000_000);

    const forks = (await records(state.capture)).filter((entry) => entry.method === "session/fork");
    assert.equal(forks.length, 1, "one fork, from the session that was open");
    assert.deepEqual(forks[0].params, { sessionId: "session-1", cwd: state.adapter.opts.cwd }, "the original is forked, never replaced");

    await state.adapter.prompt({ text: "Continue here" });
    let prompt = null;
    for (let attempt = 0; attempt < 100 && !prompt; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      prompt = (await records(state.capture)).find((entry) => entry.method === "session/prompt");
    }
    assert.equal(prompt?.params.sessionId, "cloned-session", "later turns go to the clone");
    assert.equal(state.adapter.titles.has("session-1"), false, "the original session is left alone");
  });
});

test("/clone-session keeps the open session, its options and the timeline when the fork fails", async (t) => {
  await withAgent(t, "fork-fail", async (state) => {
    const { chat, timeline } = hostChat(state);
    await state.adapter.start(null, state.host);
    const previousConfig = JSON.stringify(state.adapter.configOptions);

    await assert.rejects(
      state.adapter.prompt({ text: "/clone-session" }),
      (error) => /could not be cloned/.test(error.message)
        && /There is nothing to clone/.test(error.message)
        && /stays on the current session/.test(error.message),
    );
    assert.equal(state.adapter.sessionId, "session-1");
    assert.equal(state.adapter.activePrompt, false);
    assert.equal(JSON.stringify(state.adapter.configOptions), previousConfig);
    assert.equal(state.adapter.capabilities.providerRuntime?.current, "myflicker");
    assert.deepEqual(timeline.items.filter((item) => item.kind === "user"), []);
    assert.equal(chat.state.sessionFile ?? null, null);
  });
});

test("a timed-out clone keeps the open session and its options", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-clone-timeout-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-clone-timeout-cwd-"));
  const state = await makeAgent("fork-hang", { cwd, home, configSwitchTimeouts: { sessionClone: 1200 } });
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
      state.adapter.prompt({ text: "/clone-session" }),
      (error) => /could not be cloned/.test(error.message)
        && /timed out after 1 s/.test(error.message)
        && /stays on the current session/.test(error.message),
    );
    assert.equal(state.adapter.sessionId, "session-1");
    assert.equal(JSON.stringify(state.adapter.configOptions), previousConfig);
    assert.equal(state.events.some((event) => event.type === "user_message"), false);
  });
});

test("/clone-session takes no arguments", async (t) => {
  await withAgent(t, "myflicker-2", async (state) => {
    await state.adapter.start(null, state.host);
    await assert.rejects(state.adapter.prompt({ text: "/clone-session 2" }), /takes no arguments/);
    assert.equal((await records(state.capture)).some((entry) => entry.method === "session/fork"), false);
    assert.equal(state.adapter.sessionId, "session-1");
  });
});

function transcriptPath(home, cwd, sessionId) {
  return join(home, ".myflicker", "projects", myflickerProjectSlug(cwd), `${sessionId}.jsonl`);
}

async function transcriptRows(file) {
  return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

test("/name persists the newest title for the header, the tab and /resume", async (t) => {
  await withAgent(t, "myflicker-2", async (state, { home, cwd }) => {
    const { chat, timeline } = hostChat(state);
    await state.adapter.start(null, state.host);
    // A session that already has a generated title, as MyFlicker writes it.
    const transcript = transcriptPath(home, cwd, "session-1");
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, [
      JSON.stringify({ type: "message", role: "user", text: "First question", cwd }),
      JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Generated title" }, sessionId: "session-1" }),
    ].join("\n") + "\n");

    assert.equal(chat.state.capabilities.rename, true, "the host offers /name");
    const name = chat.menu().find((command) => command.name === "name");
    assert.equal(name?.source, "builtin", "the bundled host keeps /name; the extension only backs it");
    assert.equal(name?.args, "<name>");

    await hostWorld.Chat.prototype.op.call(chat, "set_name", { name: "  Renamed chat  " });
    assert.equal(chat.state.sessionName, "Renamed chat", "the header follows the new title");
    assert.equal(chat.chatTitle(), "Renamed chat", "so does the Herdr tab title");
    assert.equal(state.adapter.titles.get("session-1"), "Renamed chat");
    assert.deepEqual(timeline.notices, []);

    const renames = await records(state.renameCapture);
    assert.deepEqual(renames.at(-1).argv, ["call", "sessions.rename", "--sessionId=session-1", "--title=Renamed chat", `--cwd=${cwd}`], "the CLI owns the rename");
    assert.equal((await transcriptRows(transcript)).at(-1).customTitle, "Renamed chat");

    // A second rename must win over the older title rows, not the first one.
    await hostWorld.Chat.prototype.op.call(chat, "set_name", { name: "Second name" });
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Second name", "the local /resume listing shows the newest title");
    assert.equal(listed[0].firstMessage, "Second name");
    assert.equal(chat.state.sessionName, "Second name");
  });
});

test("an empty session name is refused before anything is written", async (t) => {
  await withAgent(t, "myflicker-2", async (state, { home, cwd }) => {
    const { chat } = hostChat(state);
    await state.adapter.start(null, state.host);
    const transcript = transcriptPath(home, cwd, "session-1");
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, JSON.stringify({ type: "message", role: "user", text: "First question", cwd }) + "\n");
    const before = await readFile(transcript, "utf8");
    const eventsBefore = state.events.length;

    await assert.rejects(
      hostWorld.Chat.prototype.op.call(chat, "set_name", { name: "   " }),
      /name cannot be empty/,
    );
    assert.equal(await readFile(transcript, "utf8"), before, "nothing is appended");
    assert.equal(state.adapter.titles.has("session-1"), false);
    assert.equal(chat.state.sessionName ?? null, null);
    assert.equal(state.events.slice(eventsBefore).some((event) => event.type === "session" && typeof event.name === "string"), false);
  });
});

test("a rename that cannot be persisted leaves the shown name alone", async (t) => {
  await withAgent(t, "rename-fail", async (state, { home }) => {
    const { chat } = hostChat(state);
    await state.adapter.start(null, state.host);
    // Neither the CLI (`rename-fail`) nor a local append (its root is a file) can answer.
    await writeFile(join(home, "blocked"), "");

    await assert.rejects(
      hostWorld.Chat.prototype.op.call(chat, "set_name", { name: "Never persisted" }),
      (error) => /Could not rename this session to "Never persisted"/.test(error.message)
        && /sessions\.rename failed/.test(error.message)
        && /local transcript could not be updated/.test(error.message),
    );
    assert.equal(state.adapter.titles.has("session-1"), false, "nothing is recorded as renamed");
    assert.equal(chat.state.sessionName ?? null, null, "the header keeps the old name");
    assert.equal(state.events.some((event) => event.type === "session" && typeof event.name === "string"), false);
  }, { rootDir: "blocked/projects" });
});

test("a rename the CLI cannot answer is kept in the local transcript", async (t) => {
  await withAgent(t, "rename-fail", async (state, { home, cwd }) => {
    const { chat } = hostChat(state);
    await state.adapter.start(null, state.host);
    const transcript = transcriptPath(home, cwd, "session-1");
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, JSON.stringify({ type: "message", role: "user", text: "First question", cwd }) + "\n");

    await hostWorld.Chat.prototype.op.call(chat, "set_name", { name: "Kept locally" });

    assert.equal(chat.state.sessionName, "Kept locally");
    const rows = await transcriptRows(transcript);
    assert.equal(rows.at(-1).type, "custom-title");
    assert.equal(rows.at(-1).customTitle, "Kept locally");
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed[0].name, "Kept locally", "MyFlicker reads the same transcript");
  });
});
