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
      str: (value) => (typeof value === "string" && value.trim() ? value.trim() : null),
      mapStopReason: (value) => value ?? "stop",
      mapUsage: (value) => value,
      mapPermissionKind: (value) => value,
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
      agyMapper: load("AgyMapper"),
    };
  })();
  return nativeClassesPromise;
}

async function registeredAgy(appHome) {
  const classes = await nativeClasses();
  const { agy } = await loadProviderFactories({
    appHome,
    nativeHooks: { agy: { create: (opts) => new classes.agy(opts), tuiSession: () => ({}) } },
  });
  return agy.create({ cwd: "/synthetic", args: [] });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function offlineAgy(t, label, { rpcCount = 3, onRequest } = {}) {
  const appHome = await mkdtemp(join(tmpdir(), `herdr-agy-${label}-`));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const adapter = await registeredAgy(appHome);
  const events = [];
  const requests = [];
  const gates = Array.from({ length: rpcCount }, () => deferred());
  const notifications = [];
  adapter.host = { emit: (event) => events.push(event), log() {} };
  adapter.proc = {
    exited: false,
    request(method, params) {
      const index = requests.length;
      requests.push({ method, params });
      return onRequest ? onRequest({ method, params, index, gates }) : gates[index].promise;
    },
    notify: (...args) => notifications.push(args),
    respond() {},
  };
  adapter.sessionId = "synthetic-session";
  return { adapter, events, requests, gates, notifications };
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

test("registered Agy only advertises in-session steering for ACP versions that support it", async (t) => {
  const { adapter, events } = await offlineAgy(t, "version");

  assert.equal(adapter.capabilities.steer, false, "unknown ACP version stays non-steerable");
  adapter.emit({ type: "version", version: "1.5.12" });
  assert.equal(adapter.capabilities.steer, false, "older ACP version stays non-steerable");
  adapter.emit({ type: "version", version: "1.5.13" });
  assert.equal(adapter.capabilities.steer, true, "supported ACP version exposes immediate send");
  adapter.emit({ type: "version", version: null });
  assert.equal(adapter.capabilities.steer, false, "a reconnect with unknown version drops stale capability");
  assert.ok(events.some((event) => event.type === "capabilities" && event.capabilities?.steer === true));
});

test("an older registered Agy keeps the native one-prompt-at-a-time rejection", async (t) => {
  const { adapter, gates, requests } = await offlineAgy(t, "old-version", { rpcCount: 1 });
  adapter.emit({ type: "version", version: "1.5.12" });
  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  await assert.rejects(adapter.prompt({ id: "p2", text: "older version cannot steer", images: [], busy: true, mode: "auto" }), /still working/);
  assert.equal(requests.length, 1);
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
});

test("supported Agy steers the active turn and settles both prompt RPCs once in either completion order", async (t) => {
  const classes = await nativeClasses();

  for (const order of [[0, 1], [1, 0]]) {
    const { adapter, events, requests, gates } = await offlineAgy(t, `rpcs-${order.join("-")}`, { rpcCount: 2 });
    adapter.mapper = new classes.agyMapper();
    adapter.emit({ type: "version", version: "1.5.13" });
    let finishCount = 0;
    const reset = adapter.mapper.reset.bind(adapter.mapper);
    adapter.mapper.reset = () => { reset(); adapter.mapper.resetCount = (adapter.mapper.resetCount ?? 0) + 1; };
    const finish = adapter.mapper.finishTurn.bind(adapter.mapper);
    adapter.mapper.finishTurn = (end) => { finishCount += 1; return finish(end); };

    assert.deepEqual(JSON.parse(JSON.stringify(await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" }))), { disposition: "started" });
    const resetsAfterP1 = adapter.mapper.resetCount;
    const p2Ack = adapter.prompt({
      id: "p2", text: "second prompt", lead: { rest: "second prompt", skills: ["testing-skill"] },
      images: [{ data: "synthetic-image-data", mimeType: "image/png", path: "/synthetic/image.png" }],
      busy: true, mode: "auto",
    });
    assert.equal(requests.length, 2, "P2 reaches ACP immediately while P1 is unresolved");

    assert.deepEqual(JSON.parse(JSON.stringify(requests.map(({ method, params }) => [method, params.sessionId, params.prompt]))), [
      ["session/prompt", "synthetic-session", [{ type: "text", text: "first prompt" }]],
      ["session/prompt", "synthetic-session", [
        { type: "text", text: "second prompt" },
        { type: "image", data: "synthetic-image-data", mimeType: "image/png" },
      ]],
    ]);
    assert.equal(adapter.mapper.resetCount, resetsAfterP1, "P2 must not reset the in-flight mapper");
    assert.equal(events.filter((event) => event.type === "run_started").length, 1, "P2 stays in P1's logical turn");

    gates[order[0]].resolve({ stopReason: "end_turn" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(events.filter((event) => event.type === "turn_end").length, 0, "first RPC completion cannot end the shared turn");
    gates[order[1]].resolve({ stopReason: "end_turn" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(JSON.parse(JSON.stringify(await p2Ack)), { disposition: "started" });
    const p2Event = events.find((event) => event.type === "user_message" && event.clientId === "p2");
    assert.ok(p2Event, "accepted P2 is visible with its client id");
    assert.equal(p2Event.text, "second prompt");
    assert.deepEqual(JSON.parse(JSON.stringify(p2Event.skills)), ["testing-skill"]);
    assert.equal(p2Event.images, 1);
    assert.equal(p2Event.imageBlocks[0].data, "synthetic-image-data");
    assert.equal(finishCount, 1);
    assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
    assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
    assert.equal(events.some((event) => event.type === "run_end"), false);
  }
});

test("Agy does not publish or settle a P2 whose ACP prompt write throws synchronously", async (t) => {
  const p1 = deferred();
  let writes = 0;
  const { adapter, events } = await offlineAgy(t, "sync-write-failure", {
    onRequest: () => { writes += 1; if (writes === 1) return p1.promise; throw new Error("synthetic ACP write failure"); },
  });
  adapter.mapper = new (await nativeClasses()).agyMapper();
  adapter.emit({ type: "version", version: "1.5.13" });
  let finishCount = 0;
  const finish = adapter.mapper.finishTurn.bind(adapter.mapper);
  adapter.mapper.finishTurn = (end) => { finishCount += 1; return finish(end); };

  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  await assert.rejects(adapter.prompt({ id: "p2", text: "must not appear", images: [], busy: true, mode: "auto" }), /synthetic ACP write failure/);
  assert.equal(events.filter((event) => event.type === "user_message" && event.clientId === "p2").length, 0);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0, "failed P2 must not settle P1");
  p1.resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finishCount, 1);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
});

test("Agy closes a partial assistant segment before the steer echo without ending the run or dropping mapper tools", async (t) => {
  const { adapter, events, gates, requests } = await offlineAgy(t, "partial", { rpcCount: 2 });
  adapter.mapper = new (await nativeClasses()).agyMapper();
  adapter.emit({ type: "version", version: "1.5.13" });
  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  adapter.onNotification("session/update", {
    sessionId: "synthetic-session",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial answer" } },
  });
  adapter.mapper.toolsSeen.set("kept-tool", { name: "read_file", args: { path: "synthetic" }, ended: false });
  assert.equal(adapter.mapper.inAssistant, true);

  const p2Ack = adapter.prompt({ id: "p2", text: "steer now", images: [], busy: true, mode: "steer" });
  assert.equal(requests.length, 2, "P2 RPC is sent before the first prompt resolves");
  gates[1].resolve({ stopReason: "end_turn" });
  assert.deepEqual(JSON.parse(JSON.stringify(await p2Ack)), { disposition: "started" });
  const assistantEnd = events.findIndex((event) => event.type === "assistant_end");
  const steerEcho = events.findIndex((event) => event.type === "user_message" && event.clientId === "p2");
  assert.ok(assistantEnd >= 0 && assistantEnd < steerEcho, "partial assistant text closes before the P2 echo");
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0);
  assert.equal(events.filter((event) => event.type === "run_settled").length, 0);
  assert.equal(adapter.mapper.toolsSeen.has("kept-tool"), true, "closing the text segment preserves tool mapping state");

  adapter.onNotification("session/update", {
    sessionId: "synthetic-session",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued answer" } },
  });
  assert.equal(events.filter((event) => event.type === "assistant_start").length, 2, "later output starts a continuation segment");
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0);
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
});

test("Agy rejects a P2 write failure before handoff, keeps P1 active, and accepts a retry", async (t) => {
  const { adapter, events, requests, gates } = await offlineAgy(t, "async-failure", { rpcCount: 3 });
  adapter.emit({ type: "version", version: "1.5.13" });
  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  const rejectedP2 = adapter.prompt({ id: "p2", text: "failed steer", images: [], busy: true, mode: "auto" });
  assert.equal(requests.length, 2, "the first P2 is actually written before it fails");
  gates[1].reject(new Error("synthetic async write refusal"));
  await assert.rejects(rejectedP2, /synthetic async write refusal/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.some((event) => event.type === "user_message" && event.clientId === "p2"), false);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0, "P2 failure does not end P1");

  const retry = adapter.prompt({ id: "p3", text: "retry steer", images: [], busy: true, mode: "steer" });
  assert.equal(requests.length, 3, "P1 remains steerable after a rejected P2");
  gates[2].resolve({ stopReason: "end_turn" });
  assert.deepEqual(JSON.parse(JSON.stringify(await retry)), { disposition: "started" });
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
});

test("Agy reports P2 failure after P1 handoff instead of swallowing it as P1 success", async (t) => {
  const { adapter, events, gates } = await offlineAgy(t, "after-handoff", { rpcCount: 2 });
  adapter.emit({ type: "version", version: "1.5.13" });
  const finishEnds = [];
  const finish = adapter.mapper.finishTurn.bind(adapter.mapper);
  adapter.mapper.finishTurn = (end) => { finishEnds.push(end); return finish(end); };
  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  const p2Ack = adapter.prompt({ id: "p2", text: "later failure", images: [], busy: true, mode: "auto" });
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(await p2Ack)), { disposition: "started" });
  assert.equal(events.some((event) => event.type === "user_message" && event.clientId === "p2"), true);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0, "handoff is not final turn completion");

  gates[1].reject(new Error("synthetic failure after handoff"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
  assert.equal(finishEnds.at(-1).stopReason, "error");
  assert.match(finishEnds.at(-1).error, /synthetic failure after handoff/);
});

test("Agy accepts repeated steer prompts in one turn without duplicating user echoes or settling early", async (t) => {
  const { adapter, events, requests, gates } = await offlineAgy(t, "multiple", { rpcCount: 3 });
  adapter.emit({ type: "version", version: "1.5.13" });
  let finishCount = 0;
  const finish = adapter.mapper.finishTurn.bind(adapter.mapper);
  adapter.mapper.finishTurn = (end) => { finishCount += 1; return finish(end); };

  await adapter.prompt({ id: "p1", text: "initial", images: [], mode: "auto" });
  const p2Ack = adapter.prompt({ id: "p2", text: "first steer", images: [], busy: true, mode: "auto" });
  const p3Ack = adapter.prompt({ id: "p3", text: "second steer", images: [], busy: true, mode: "steer" });
  assert.equal(requests.length, 3, "each steer reaches the same ACP session immediately");
  assert.ok(requests.every(({ method, params }) => method === "session/prompt" && params.sessionId === "synthetic-session"));

  gates[1].resolve({ stopReason: "end_turn" });
  await p2Ack;
  gates[2].resolve({ stopReason: "end_turn" });
  await p3Ack;
  assert.deepEqual(events.filter((event) => event.type === "user_message").map((event) => event.clientId), ["p1", "p2", "p3"]);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0);
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finishCount, 1);
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
});

test("Agy acknowledges P3 after P2's handoff, before P3 itself finishes", async (t) => {
  const { adapter, events, requests, gates } = await offlineAgy(t, "p3-handoff", { rpcCount: 3 });
  adapter.emit({ type: "version", version: "1.5.13" });
  await adapter.prompt({ id: "p1", text: "initial", images: [], mode: "auto" });

  const p2Ack = adapter.prompt({ id: "p2", text: "first steer", images: [], busy: true, mode: "auto" });
  assert.equal(requests.length, 2);
  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(await p2Ack)), { disposition: "started" });
  assert.ok(events.some((event) => event.type === "user_message" && event.clientId === "p2"));

  const p3Ack = adapter.prompt({ id: "p3", text: "second steer", images: [], busy: true, mode: "steer" });
  assert.equal(requests.length, 3, "P3 is sent while P2 remains active");
  gates[1].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(await p3Ack)), { disposition: "started" });
  assert.ok(events.some((event) => event.type === "user_message" && event.clientId === "p3"));
  assert.equal(events.filter((event) => event.type === "turn_end").length, 0, "P3's ACK does not settle P3 or the shared run");
  assert.equal(events.filter((event) => event.type === "run_settled").length, 0);

  gates[2].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
});

test("Agy blocks steer while an approval is open and ignores late RPC replies after Stop and a new run", async (t) => {
  const { adapter, events, requests, gates, notifications: cancels } = await offlineAgy(t, "stop", { rpcCount: 3 });
  adapter.emit({ type: "version", version: "1.5.13" });
  await adapter.prompt({ id: "p1", text: "first prompt", images: [], mode: "auto" });
  adapter.onServerRequest(7, "session/request_permission", {
    toolCall: { name: "run_command", title: "Run command" },
    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow" }],
  });
  await assert.rejects(adapter.prompt({ id: "blocked", text: "wait for approval", images: [], busy: true, mode: "auto" }), /still working/);
  assert.equal(requests.length, 1);
  assert.equal(events.some((event) => event.type === "user_message" && event.clientId === "blocked"), false);
  adapter.answer("agy-perm-7", { choice: "allow_once" });

  const p2Ack = adapter.prompt({ id: "p2", text: "second prompt", images: [], busy: true, mode: "steer" });
  const p2AckCancelled = assert.rejects(p2Ack, /abort|cancel|stop/i);
  assert.equal(requests.length, 2);
  adapter.abort();
  assert.deepEqual(JSON.parse(JSON.stringify(cancels)), [["session/cancel", { sessionId: "synthetic-session" }]]);
  const afterStop = adapter.prompt({ id: "after-stop", text: "not during cancellation", images: [], busy: true, mode: "auto" });
  await assert.rejects(afterStop, /still working/);

  gates[0].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  await p2AckCancelled;
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
  assert.equal(events.find((event) => event.type === "run_settled").aborted, true);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 1);

  assert.deepEqual(JSON.parse(JSON.stringify(await adapter.prompt({ id: "p3", text: "new run", images: [], mode: "auto" }))), { disposition: "started" });
  gates[1].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1, "late P2 reply cannot settle the new run");
  gates[2].resolve({ stopReason: "end_turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.filter((event) => event.type === "run_settled").length, 2);
  assert.equal(events.filter((event) => event.type === "turn_end").length, 2);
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
