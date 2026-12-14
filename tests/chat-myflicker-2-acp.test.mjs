import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { AcpAdapter } from "../runtime/herdr-chat/host/acp-adapter.js";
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
  const value = new RegExp(`var ${name} = (\\d+);`).exec(mainSource)?.[1];
  assert.ok(value !== undefined, `missing ${name}`);
  return Number(value);
};

const hostWorld = vm.runInNewContext([
  sourceBlock("function realDir("),
  sourceBlock("function search("),
  sourceBlock("var SessionCatalog = class {", "\n};"),
  sourceBlock("var Chat = class {", "\n};"),
  "({ Chat, SessionCatalog });",
].join("\n"), {
  realpathSync,
  setTimeout,
  setImmediate,
  ANSWER_WITHIN_MS: hostConstant("ANSWER_WITHIN_MS"),
  SLICE_MS: hostConstant("SLICE_MS"),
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

const modelA = {
  modelId: "model-a",
  name: "Model A",
  _meta: {
    contextWindow: { id: "contextWindow", category: "model_config", currentValue: "1000000", options: [{ name: "1M", value: "1000000" }, { name: "400K", value: "400000" }] },
    reasoningEfforts: [{ value: "low", label: "Low" }, { value: "high", label: "High" }],
  },
};
const modelB = {
  modelId: "model-b",
  name: "Model B",
  _meta: {
    contextWindow: { id: "contextWindow", category: "model_config", currentValue: "400000", options: [{ name: "400K", value: "400000" }] },
    reasoningEfforts: [{ value: "low", label: "Low" }],
  },
};
const modelOption = (currentValue) => ({
  id: "model",
  category: "model",
  currentValue,
  options: [{ name: "Model A", value: "model-a", _meta: modelA._meta }, { name: "Model B", value: "model-b", _meta: modelB._meta }],
});
const contextWindowOption = (currentValue) => ({
  id: "contextWindow",
  category: "model_config",
  currentValue,
  options: [{ name: "1M", value: "1000000" }, { name: "400K", value: "400000" }],
});
const thoughtLevelOption = (values) => ({
  id: "thought_level",
  category: "thought_level",
  currentValue: values[values.length - 1].value,
  options: [{ name: "Levels", values }],
});

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    record({ method, params });
    const caps = mode === "myflicker-2"
      ? { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, resume: {} } }
      : mode === "myflicker-051"
        ? { loadSession: true, sessionCapabilities: { list: {}, fork: {}, resume: {} } }
        : { loadSession: true };
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "myflicker", version: mode === "myflicker-2" ? "2.0.44" : mode === "myflicker-051" ? "0.5.1" : "0.5.1" }, agentCapabilities: caps } });
    return;
  }
  if (method === "session/new") {
    record({ method, params });
    if (mode === "legacy-context-fallback") {
      send({ id, result: {
        sessionId: "legacy-session",
        configOptions: [],
        models: { availableModels: [{ modelId: "model-a", name: "Model A" }], currentModelId: "model-a" },
      } });
      return;
    }
    send({ id, result: {
      sessionId: "session-1",
      configOptions: [modelOption("model-a"), thoughtLevelOption([{ value: "low", name: "Low" }, { value: "high", name: "High" }]), contextWindowOption("1000000")],
      models: { availableModels: [modelA, modelB], currentModelId: "model-a" },
    } });
    return;
  }
  if (method === "session/load") {
    record({ method, params });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Earlier question" } } } });
    send({ id, result: {
      sessionId: params.sessionId,
      configOptions: [modelOption("model-a"), thoughtLevelOption([{ value: "low", name: "Low" }, { value: "high", name: "High" }]), contextWindowOption("400000")],
      models: { availableModels: [modelA, modelB], currentModelId: "model-a" },
    } });
    return;
  }
  if (method === "session/set_config_option") {
    record({ method, params });
    if (params.configId === "model" && params.value === "model-b") {
      send({ id, result: {
        configOptions: [modelOption("model-b"), thoughtLevelOption([{ value: "low", name: "Low" }]), contextWindowOption("400000")],
      } });
      return;
    }
    if (params.configId === "contextWindow") {
      send({ id, result: { configOptions: [modelOption("model-b"), thoughtLevelOption([{ value: "low", name: "Low" }]), contextWindowOption(params.value)] } });
      return;
    }
    send({ id, result: {} });
    return;
  }
  if (method === "session/list") {
    record({ method, params });
    if (mode === "legacy-list" || mode === "myflicker-051") {
      send({ id, result: { sessions: [{ sessionId: "acp-session", title: "ACP chat", updatedAt: "2026-12-02T00:00:00Z", cwd: "/work" }] } });
      return;
    }
    send({ id, error: { code: -32601, message: "\"Method not found\": session/list", data: { method: "session/list" } } });
    return;
  }
  send({ id, result: {} });
});
`;

async function makeAgent(mode, { cwd, home }) {
  const directory = await mkdtemp(join(tmpdir(), "herdr-myflicker-2-acp-"));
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
    history: { driver: "myflicker-jsonl", rootDir: ".myflicker/projects", envRoot: "TAKUMI_CONFIG_HOME", alternateRootDirs: [".codeflicker/projects"] },
  });
  const host = { emit: (event) => events.push(event), log: () => {} };
  return { adapter, capture, directory, events, home, host };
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

test("MyFlicker 2.x publishes contextWindow before the first turn and cascades it on model switch", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-2-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-2-cwd-"));
  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);

    assert.equal(state.adapter.contextWindow, 1_000_000, "M1 contextWindow comes from ACP configOptions immediately");
    assert.equal(state.adapter.modelInfo().contextWindow, 1_000_000, "modelInfo exposes the initial contextWindow before any usage");
    assert.equal(state.events.find((event) => event.type === "model")?.model?.contextWindow, 1_000_000);
    assert.deepEqual(await state.adapter.usage(), { contextTokens: null, contextWindow: 1_000_000, percent: null, cost: null });
    assert.deepEqual(state.adapter.capabilities.thinkingLevels, ["low", "high"]);

    await state.adapter.setModel("myflicker", "model-b");

    assert.equal(state.adapter.contextWindow, 400_000, "switching models refreshes contextWindow");
    assert.equal(state.adapter.modelInfo().contextWindow, 400_000);
    assert.equal(state.events.findLast((event) => event.type === "model")?.model?.contextWindow, 400_000);
    assert.deepEqual(state.adapter.capabilities.thinkingLevels, ["low"], "switching models refreshes thought_level options");
  });
});

test("MyFlicker 2.x /resume falls back to local transcripts when session/list is unsupported", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-resume-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-resume-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "local-session-1.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Local question", messageId: "m1", cwd, timestamp: "2026-12-03T00:00:00Z" }),
    JSON.stringify({ type: "message", role: "assistant", text: "Local answer", messageId: "m2" }),
    JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Local chat" } }),
  ].join("\n"));

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Local chat");
    assert.equal(listed[0].firstMessage, "Local chat");
    assert.equal(listed[0].cwd, cwd);
    assert.ok(listed[0].modified > 0);
    assert.equal(listed[0].messageCount, null);
    assert.equal((await records(state.capture)).some((entry) => entry.method === "session/list"), false, "2.x never asks ACP for session/list");

    await state.adapter.switchSession(listed[0].path);
    const load = (await records(state.capture)).find((entry) => entry.method === "session/load");
    assert.equal(load.params.sessionId, "local-session-1", "the local transcript resumes by ACP session id, not the absolute path");
    assert.equal((await state.adapter.history()).some((event) => event.type === "user_message" && event.text === "Earlier question"), true);
  });
});

test("MyFlicker 0.5.x keeps using ACP session/list when available", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-legacy-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-legacy-cwd-"));
  const state = await makeAgent("legacy-list", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed[0].name, "ACP chat");
    assert.equal(listed[0].cwd, "/work");
    assert.equal((await records(state.capture)).some((entry) => entry.method === "session/list"), true);
  });
});

test("a -32601 session/list falls back to local transcripts even without declared list capability", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-32601-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-32601-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "local-session-2.jsonl"), JSON.stringify({ type: "message", role: "user", text: "Fallback question" }));
  const state = await makeAgent("legacy-no-list", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].firstMessage, "Fallback question");
    assert.equal((await records(state.capture)).some((entry) => entry.method === "session/list"), true, "the first attempt is still ACP");

    const second = await state.adapter.sessions.list("cwd");
    assert.equal(second.length, 1);
    assert.equal((await records(state.capture)).filter((entry) => entry.method === "session/list").length, 1, "after -32601 the adapter stops asking ACP");
  });
});

test("MyFlicker 0.5.x without ACP contextWindow falls back to local modelContextWindows", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-config-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-config-cwd-"));
  await mkdir(join(home, ".myflicker"), { recursive: true });
  await writeFile(join(home, ".myflicker", "config.json"), JSON.stringify({ modelContextWindows: { "model-a": 777_000 } }));
  const state = await makeAgent("legacy-context-fallback", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    assert.equal(state.adapter.contextWindow, 777_000);
    assert.equal(state.adapter.modelInfo().contextWindow, 777_000);
  });
});

test("MyFlicker 0.5.1 with a declared list capability keeps transcript paths and ACP session/list", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-051-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-051-cwd-"));
  const state = await makeAgent("myflicker-051", { cwd, home });
  const transcript = join(state.directory, "legacy-session-7.jsonl");
  await writeFile(transcript, "{}\n");
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    const started = await state.adapter.start(transcript, state.host);
    assert.equal(started.hasHistory, true, "0.5.1 still resumes by absolute transcript");
    const load = (await records(state.capture)).find((entry) => entry.method === "session/load");
    assert.equal(load.params.sessionId, transcript, "0.5.1 session/load keeps the absolute transcript path");
    assert.deepEqual(state.events.findLast((event) => event.type === "session")?.file, transcript);

    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed[0].name, "ACP chat");
    assert.equal((await records(state.capture)).some((entry) => entry.method === "session/list"), true);
  });
});

test("local modelContextWindows honors TAKUMI_CONFIG_HOME before the home config", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-takumi-home-"));
  const takumi = await mkdtemp(join(tmpdir(), "herdr-myflicker-takumi-config-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-takumi-cwd-"));
  await mkdir(join(home, ".myflicker"), { recursive: true });
  await writeFile(join(home, ".myflicker", "config.json"), JSON.stringify({ modelContextWindows: { "model-a": 777_000 } }));
  await writeFile(join(takumi, "config.json"), JSON.stringify({ modelContextWindows: { "model-a": 888_000 } }));
  const state = await makeAgent("legacy-context-fallback", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(takumi, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    process.env.TAKUMI_CONFIG_HOME = takumi;
    try {
      await state.adapter.start(null, state.host);
      assert.equal(state.adapter.modelInfo().contextWindow, 888_000, "TAKUMI_CONFIG_HOME wins over ~/.myflicker");
    } finally {
      delete process.env.TAKUMI_CONFIG_HOME;
    }
    await state.adapter.newSession();
    assert.equal(state.adapter.contextWindow, 777_000, "without TAKUMI_CONFIG_HOME the home config is used");
  });
});

test("the real Chat host holds MyFlicker 2.x contextWindow and lists local sessions through its catalog", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-host-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-host-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "host-session.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Host seam question", cwd }),
    JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Host seam chat" } }),
  ].join("\n"));

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    const chatState = { model: null, usage: null };
    const chat = {
      adapter: state.adapter,
      state: chatState,
      statsBusy: false,
      statsAgain: false,
      set(patch) { Object.assign(chatState, patch); },
      refreshStats: hostWorld.Chat.prototype.refreshStats,
    };
    state.host.emit = (event) => {
      state.events.push(event);
      if (event.type === "model" || event.type === "usage_update") hostWorld.Chat.prototype.onEvent.call(chat, event);
    };

    await state.adapter.start(null, state.host);
    assert.equal(chatState.model?.contextWindow, 1_000_000, "Chat holds the initial contextWindow immediately");

    chat.refreshStats();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(JSON.parse(JSON.stringify(chatState.usage)), {
      contextTokens: null,
      contextWindow: 1_000_000,
      percent: null,
      cost: null,
    });

    await state.adapter.setModel("myflicker", "model-b");
    assert.equal(chatState.model?.contextWindow, 400_000, "Chat follows a model switch");
    chat.refreshStats();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(chatState.usage?.contextWindow, 400_000, "usage refreshes with the new window");

    const catalog = new hostWorld.SessionCatalog(state.adapter.sessions, cwd, () => cwd);
    const listed = await hostWorld.Chat.prototype.sessions.call({ catalog }, { scope: "cwd" });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].name, "Host seam chat");
    assert.equal(listed.sessions[0].here, true);
  });
});

test("a renamed session keeps the newest title in /resume, after its generated one", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-rename-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-rename-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "renamed-session.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Rename me", cwd }),
    JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Generated title" } }),
    // MyFlicker appends one row per rename: the last one is the current name.
    JSON.stringify({ type: "custom-title", customTitle: "First rename", meta: { customTitle: "First rename" } }),
    JSON.stringify({ type: "custom-title", customTitle: "Second rename", meta: { customTitle: "Second rename" } }),
  ].join("\n") + "\n");

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Second rename", "the last custom-title row wins over the generated title");
  });
});

test("a rename between long conversation blocks is read for /resume", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-mid-rename-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-mid-rename-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  // Enough rows to fill at least `minBytes`, so where the rename sits on disk is
  // a property of the transcript rather than of one row's length.
  const conversation = (from, minBytes) => {
    const rows = [];
    let bytes = 0;
    for (let index = from; bytes < minBytes; index += 1) {
      const row = JSON.stringify({
        type: "message",
        role: index % 2 === 0 ? "user" : "assistant",
        text: `turn ${index} ${"x".repeat(400)}`,
        cwd,
      });
      rows.push(row);
      bytes += row.length + 1;
    }
    return rows;
  };
  // A generated title, ~10 KB of conversation, a rename, then more than the old
  // 16 KB tail window of later conversation: only a full stream scan sees it.
  const head = conversation(1, 10_000);
  const tail = conversation(100_000, 40_000);
  assert.ok(tail.join("\n").length > 32 * 1024, "later conversation is longer than the old 16 KB tail window");
  await writeFile(join(projectDir, "mid-rename.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Long question", cwd }),
    JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Generated title" } }),
    ...head,
    JSON.stringify({ type: "custom-title", customTitle: "Mid-stream rename", meta: { customTitle: "Mid-stream rename" } }),
    ...tail,
  ].join("\n") + "\n");

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Mid-stream rename", "a rename in the middle of the transcript is the current name");
  });
});

test("a later non-custom row title never overwrites a real rename", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-tool-title-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-tool-title-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  await writeFile(join(projectDir, "tool-title.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Rename then a tool", cwd }),
    JSON.stringify({ type: "custom-title", meta: { generatedTitle: "Generated title" } }),
    JSON.stringify({ type: "custom-title", customTitle: "Real rename", meta: { customTitle: "Real rename" } }),
    JSON.stringify({ type: "event", title: "Unrelated tool title", cwd }),
  ].join("\n") + "\n");

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Real rename", "a generic row title never replaces an explicit custom-title");
  });
});

test("a title appended past the summary byte cap is still read for /resume", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-tail-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-tail-cwd-"));
  const projectDir = join(home, ".myflicker", "projects", myflickerProjectSlug(cwd));
  await mkdir(projectDir, { recursive: true });
  // A long transcript: the rename row lands far past the 512 KB head scan.
  const filler = Array.from({ length: 1400 }, (_, index) => JSON.stringify({
    type: "message",
    role: index % 2 === 0 ? "user" : "assistant",
    text: `turn ${index} ${"x".repeat(400)}`,
    cwd,
  }));
  await writeFile(join(projectDir, "long-session.jsonl"), [
    JSON.stringify({ type: "message", role: "user", text: "Long question", cwd }),
    ...filler,
    JSON.stringify({ type: "custom-title", customTitle: "Renamed at the end", meta: { customTitle: "Renamed at the end" } }),
  ].join("\n") + "\n");

  const state = await makeAgent("myflicker-2", { cwd, home });
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const listed = await state.adapter.sessions.list("cwd");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "Renamed at the end");
    assert.equal(listed[0].firstMessage, "Renamed at the end");
  });
});

test("listModels decorates MyFlicker 2.x models with ratio metadata from models.list without leaking across providers", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-ratios-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-ratios-cwd-"));
  const dir = await mkdtemp(join(tmpdir(), "herdr-myflicker-ratios-bin-"));
  const modelsScript = join(dir, "models-list.mjs");
  await writeFile(modelsScript, `
process.stdout.write(JSON.stringify({
  success: true,
  data: {
    groupedModels: [
      {
        providerId: "primary",
        models: [
          { value: "model-a", name: "Model A", cfRatio: 3.5 },
          { value: "model-b", name: "Model B", cfRatio: 1, config: { summary: "0.25x–1x" } },
        ],
      },
    ],
  },
}));
`);
  const state = await makeAgent("myflicker-2", { cwd, home });
  state.adapter.opts.modelsList = { command: process.execPath, args: [modelsScript] };
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const models = await state.adapter.listModels();
    assert.equal(models.find((m) => m.id === "model-a")?.meta, "3.5x");
    assert.equal(models.find((m) => m.id === "model-b")?.meta, "0.25x–1x");
  });
});

test("listModels falls back to local cli-model-list-cache.json when models.list is unavailable", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "herdr-myflicker-cache-home-"));
  const cwd = await mkdtemp(join(tmpdir(), "herdr-myflicker-cache-cwd-"));
  await mkdir(join(home, ".myflicker"), { recursive: true });
  await writeFile(join(home, ".myflicker", "cli-model-list-cache.json"), JSON.stringify([
    { name: "Model A", ratio: 0.75 },
    { name: "Model B", ratio: 0 },
  ]));
  const state = await makeAgent("myflicker-2", { cwd, home });
  state.adapter.opts.modelsList = false;
  t.after(async () => {
    await state.adapter.dispose();
    await rm(state.directory, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  await withHome(home, async () => {
    await state.adapter.start(null, state.host);
    const models = await state.adapter.listModels();
    assert.equal(models.find((m) => m.id === "model-a")?.meta, "0.75x");
    assert.equal(models.find((m) => m.id === "model-b")?.meta, undefined, "zero ratios are omitted");
  });
});
