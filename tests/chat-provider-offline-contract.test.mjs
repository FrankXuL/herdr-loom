import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

const emptyMapper = class {
  sent = new Map();
  running = false;
  terminalCommands = [];
  reset() {}
  queueEvent() { return { type: "queue_changed", steering: [], followUp: [] }; }
  finishTurn() { return []; }
};

let nativeClassesPromise;
async function nativeClasses() {
  if (nativeClassesPromise) return nativeClassesPromise;
  nativeClassesPromise = (async () => {
    const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");
    const extract = (name) => {
      const start = source.indexOf(`var ${name} = class {`);
      const end = source.indexOf("\n};", start);
      assert.ok(start >= 0 && end > start, `bundled ${name} class exists`);
      return source.slice(start, end + 3);
    };
    const context = vm.createContext({
      PI_TOOLS: {}, PI_THINKING_LEVELS: [], CLAUDE_TOOLS: {}, EFFORT_LEVELS: [],
      CLAUDE_PERMISSION_MODES: [], CODEX_TOOLS: {}, CODEX_PERMISSION_MODES: [],
      AGY_TOOLS: {}, AGY_PERMISSION_MODES: [],
      PiSkillFiles: class { path() {} },
      ClaudeMapper: emptyMapper,
      CodexMapper: class { reset() {} },
      AgyMapper: emptyMapper,
      sessionDirs: () => [], jsonlFiles: () => [], describeSession: () => ({}), describeSession2: () => ({}),
      AgentError: class AgentError extends Error {},
      readUserSettings: () => ({}),
      readImageFile: () => null,
      asSent: (p) => p.text,
      setTimeout: () => 0,
      clearTimeout() {},
      INTERRUPT_MS: () => 100000,
    });
    const load = (name) => vm.runInContext(`${extract(name)}\n${name};`, context);
    return {
      pi: load("PiAdapter"),
      claude: load("ClaudeAdapter"),
      codex: load("CodexAdapter"),
      agy: load("AgyAdapter"),
    };
  })();
  return nativeClassesPromise;
}

async function hostBusyAdmission() {
  const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");
  const start = source.indexOf('    const holds = args2.mode === "followUp" || !this.state.capabilities.steer;');
  const end = source.indexOf("    const builtin =", start);
  assert.ok(start >= 0 && end > start, "bundled Host.send busy admission block exists");
  const body = source.slice(start, end);
  return new Function("args2", "text", "imagePaths", "randomUUID", `${body}\nreturn this.held.length;`);
}

test("the five built-in provider objects use their actual registered runtime contracts", async (t) => {
  const appHome = await mkdtemp(join(tmpdir(), "herdr-provider-contract-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const classes = await nativeClasses();
  const makeNative = (name) => ({ create: (opts) => new classes[name](opts), tuiSession: () => ({}) });
  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: {
      pi: makeNative("pi"), claude: makeNative("claude"), codex: makeNative("codex"), agy: makeNative("agy"),
    },
  });
  for (const id of ["pi", "claude", "codex", "agy", "myflicker"]) assert.ok(providers[id], `${id} is registered`);

  const pi = providers.pi.create({ cwd: "/synthetic", args: [] });
  const claude = providers.claude.create({ cwd: "/synthetic", args: [] });
  const codex = providers.codex.create({ cwd: "/synthetic", args: [] });
  const agy = providers.agy.create({ cwd: "/synthetic", args: [] });
  const myflicker = providers.myflicker.create({ cwd: "/synthetic", args: [], command: "myflicker" });

  assert.deepEqual([pi.capabilities.steer, pi.capabilities.followUp], [true, true]);
  assert.deepEqual([claude.capabilities.steer, claude.capabilities.followUp], [true, true]);
  assert.deepEqual([codex.capabilities.steer, codex.capabilities.followUp], [true, true]);
  assert.deepEqual([agy.capabilities.steer, agy.capabilities.followUp], [false, true]);
  assert.deepEqual([myflicker.capabilities.steer, myflicker.capabilities.followUp], [false, true]);
});

test("the real Host holds follow-ups and non-steerable busy sends before adapter dispatch", async () => {
  const admit = await hostBusyAdmission();
  const call = ({ mode, steer, busy }) => {
    const host = { state: { capabilities: { steer } }, busy, adapter: { alive: true }, held: [], publishQueue() {} };
    const result = admit.call(host, { mode, text: "synthetic", images: [] }, "synthetic", [], () => "held-id");
    return { result, held: host.held.map(({ id, text }) => ({ id, text })) };
  };

  assert.deepEqual(call({ mode: "followUp", steer: true, busy: true }), {
    result: { disposition: "queued" }, held: [{ id: "held-id", text: "synthetic" }],
  });
  assert.deepEqual(call({ mode: "auto", steer: false, busy: true }), {
    result: { disposition: "queued" }, held: [{ id: "held-id", text: "synthetic" }],
  });
  assert.deepEqual(call({ mode: "auto", steer: true, busy: true }), { result: 0, held: [] });
  assert.deepEqual(call({ mode: "followUp", steer: true, busy: false }), { result: 0, held: [] });
});

test("busy auto prompts use each steer-capable adapter's actual wire protocol", async () => {
  const classes = await nativeClasses();
  const piCalls = [];
  const pi = new classes.pi({ args: [] });
  pi.proc = { request: async (method, params) => { piCalls.push({ method, params }); return { disposition: "queued" }; } };
  await pi.prompt({ id: "auto", text: "interrupt current direction", images: [], busy: true, mode: "auto" });
  assert.deepEqual(piCalls.map(({ method, params }) => [method, params.message, params.streamingBehavior]), [
    ["prompt", "interrupt current direction", "steer"],
  ]);
  const piAbortCalls = [];
  pi.proc = { request: (method, params) => { piAbortCalls.push({ method, params }); return new Promise(() => {}); } };
  pi.abort();
  assert.deepEqual(JSON.parse(JSON.stringify(piAbortCalls)), [{ method: "abort", params: {} }]);
  pi.probeTimer = null;

  const claudeCalls = [];
  const claude = new classes.claude({ args: [] });
  claude.proc = { write: (frame) => { claudeCalls.push(frame); return true; } };
  claude.host = { emit() {} };
  await claude.prompt({ id: "auto", text: "interrupt current direction", images: [], busy: true, mode: "auto" });
  assert.deepEqual(claudeCalls.map((frame) => [frame.priority, frame.uuid]), [["next", "auto"]]);
  const claudeAbortCalls = [];
  claude.proc = { control: (...args) => { claudeAbortCalls.push(args); return Promise.resolve({}); } };
  claude.mapper.running = true;
  claude.abort();
  assert.deepEqual(JSON.parse(JSON.stringify(claudeAbortCalls)), [[{ subtype: "interrupt", cancel_queued: true }, 0]]);
  assert.equal(claude.mapper.aborting, true);
  claude.interruptTimer = null;

  const codexCalls = [];
  const codex = new classes.codex({ args: [] });
  codex.proc = { request: async (method, params) => { codexCalls.push({ method, params }); return {}; } };
  codex.host = { emit() {} };
  codex.thread = "thread-1";
  codex.runOpen = true;
  codex.activeTurn = "turn-1";
  codex.turnStarting = null;
  codex.buildInput = (prompt) => [{ type: "text", text: prompt.text }];
  codex.emitQueue = () => {};
  const steered = await codex.prompt({ id: "auto", text: "interrupt current direction", images: [], busy: true, mode: "auto" });
  assert.equal(steered.disposition, "queued");
  assert.deepEqual(JSON.parse(JSON.stringify(codexCalls[0])), {
    method: "turn/steer",
    params: { threadId: "thread-1", expectedTurnId: "turn-1", input: [{ type: "text", text: "interrupt current direction" }], clientUserMessageId: "auto" },
  });
  codex.abort();
  assert.deepEqual(JSON.parse(JSON.stringify(codexCalls[1])), {
    method: "turn/interrupt", params: { threadId: "thread-1", turnId: "turn-1" },
  });
});

test("Agy refuses a second in-flight prompt and cancel uses ACP session/cancel", async () => {
  const AgyAdapter = (await nativeClasses()).agy;
  const agy = new AgyAdapter({ args: [] });
  const notifications = [];
  agy.proc = { exited: false, notify: (...args) => notifications.push(args), respond() {} };
  agy.sessionId = "synthetic-session";
  agy.activePrompt = true;
  await assert.rejects(agy.prompt({ id: "later", text: "later", images: [] }), /still working/);
  agy.abort();
  assert.deepEqual(JSON.parse(JSON.stringify(notifications)), [["session/cancel", { sessionId: "synthetic-session" }]]);
});

test("MyFlicker follows the real generic ACP prompt and abort wire contract", async (t) => {
  const appHome = await mkdtemp(join(tmpdir(), "herdr-myflicker-contract-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const { myflicker } = await loadProviderFactories({ appHome });
  const adapter = myflicker.create({ cwd: "/synthetic", args: [], command: "myflicker" });
  const frames = [];
  adapter.proc = {
    request: (method, params) => { frames.push({ method, params }); return new Promise(() => {}); },
    notify: (method, params) => frames.push({ method, params }),
  };
  adapter.host = { emit() {}, log() {} };
  adapter.sessionId = "synthetic-session";
  const result = await adapter.prompt({ id: "m1", text: "hello", images: [] });
  assert.deepEqual(result, { disposition: "started" });
  assert.deepEqual(frames[0], { method: "session/prompt", params: { sessionId: "synthetic-session", prompt: [{ type: "text", text: "hello" }] } });
  adapter.abort();
  assert.deepEqual(frames[1], { method: "session/cancel", params: { sessionId: "synthetic-session" } });
});
