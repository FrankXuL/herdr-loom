import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { providerStatuses } from "../runtime/providers/registry.mjs";
import { GroupController, memberTarget } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";
import { normalizeSidecar } from "../mods/chat/sidecar.js";
import { resolveRewindSession } from "../mods/chat/rewind.js";
import { CHAT_TURN_SCENARIOS, scenarioUpserts } from "./helpers/chat-turn-scenarios.mjs";

const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

const [connectionSource, storeSource, utilSource, delegationSource, turnEventsSource] = await Promise.all([
  readFile(new URL("../mods/chat/connection.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/store.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/util.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/delegation.js", import.meta.url), "utf8"),
  readFile(new URL("../mods/chat/turn-events.js", import.meta.url), "utf8"),
]);
const turnEvents = new Function(`${moduleBody(turnEventsSource)}\nreturn { activity, matchesPrompt, isProviderOutput, isPromptRejection, evidence, acknowledgement, terminalResult, decideTurn };`)();
const { DelegationController } = new Function("randomUUID", "turnEvents", `${moduleBody(delegationSource)}\nreturn { DelegationController };`)(randomUUID, turnEvents);

function loadRuntime({ appHome = "/app", config = {}, settings = {}, agents = [], hcResult, hcResults = null, registryRecords = null, registryGate = null, onRegistryStart = null, registryEntries = null, registryEntry = null, terminals = () => [], linkRecords = null, initialLink = null, replacementRecords = null, onHc = null } = {}) {
  const files = new Map([
    [`${appHome}/mods/chat/config.json`, JSON.stringify(config)],
    [`${appHome}/data/herdr-chat/settings.json`, JSON.stringify(settings)],
  ]);
  const pendingEntries = registryEntries ? [...registryEntries] : null;
  const started = [];
  const links = [];
  const registryCalls = [];
  const records = registryRecords ?? providerStatuses({ appHome }).map((provider) => ({ ...provider, installed: false, resolvedCommand: null }));
  const registryCache = new Map();
  const clock = { value: 1_000 };
  let lastAddress = null;
  const link = initialLink ?? new FakeLink(linkRecords ?? undefined);
  let firstLink = link;
  const readTextFile = async (path) => {
    if (files.has(path)) return files.get(path);
    if (path.includes("/chats/")) {
      if (pendingEntries) return pendingEntries.length ? JSON.stringify(pendingEntries.shift()) : null;
      const id = path.split("/").at(-1).replace(/\.json$/, "");
      const custom = registryEntry?.(id, { address: lastAddress });
      if (custom !== undefined) return custom == null ? null : JSON.stringify(custom);
      return JSON.stringify({
        chat: id,
        pid: 41, port: 4171, token: "secret", terminal: lastAddress, startedAt: clock.value,
      });
    }
    return null;
  };
  const exec = async (command, args) => {
    registryCalls.push({ command, args });
    if ((command !== config.node && command !== "node")
      || args[0] !== `${appHome}/data/quartz/providers/registry.mjs`
      || args[1] !== "providers" || args[2] !== "--app-home" || args[3] !== appHome) {
      return { code: 1, stdout: "", stderr: "unexpected command" };
    }
    onRegistryStart?.();
    if (registryGate) await registryGate;
    return { code: 0, stdout: JSON.stringify(records), stderr: "" };
  };
  const util = new Function(
    "svg", "image", "div", "h_flex", "appHome", "exec", "readTextFile", "settings", "setShared", "shared", "randomBytes", "randomUUID",
    `${moduleBody(utilSource)}\nreturn { MOD, PROVIDERS, DEFAULT_PROVIDER, hexId, message, typedText, providerFromAgentKey, providerRegistryReady };`,
  )(
    () => ({}), () => ({}), () => ({}), () => ({}), () => appHome,
    exec, readTextFile, () => ({}), (key, value) => registryCache.set(key, value), (key) => registryCache.get(key), randomBytes, randomUUID,
  );
  const { Store } = new Function("typedText", `${moduleBody(storeSource)}\nreturn { Store };`)(util.typedText);
  let knownAgentsCalls = 0;
  const connection = new Function(
    "appHome", "hc", "knownAgents", "readTextFile", "terminals", "openLink", "Store",
    "DEFAULT_PROVIDER", "MOD", "PROVIDERS", "hexId", "message", "typedText", "providerFromAgentKey", "providerRegistryReady", "Date", "turnEvents", "REWIND_SESSION_ALIASES_FILE", "resolveRewindSession",
    `${moduleBody(connectionSource)}\nreturn { delegationAdapter, groupAdapter, DelegatedHost, Connection, NotTaken, readConfig, progressOf, reattachTarget, squatterFor };`,
  )(
    () => appHome,
    async (args) => {
      started.push(args);
      onHc?.(args);
      const result = hcResults?.length ? hcResults.shift()
        : hcResult ?? { code: 0, stdout: JSON.stringify({ address: "t-parent child" }), stderr: "" };
      try { lastAddress = JSON.parse(result.stdout).address ?? lastAddress; } catch {}
      return result;
    },
    async () => {
      knownAgentsCalls += 1;
      return typeof agents === "function" ? agents() : agents;
    },
    readTextFile,
    terminals,
    async () => {
      // The first attempt gets `runtime.link` (what the tests hold); a retry
      // after a failed probe gets a fresh handshake of its own.
      if (firstLink) { const used = firstLink; firstLink = null; links.push(used); return used; }
      // A fresh host always welcomes and sends a snapshot: only the probe may
      // have been given a hostile handshake.
      const next = new FakeLink(replacementRecords ?? undefined);
      links.push(next);
      return next;
    },
    Store,
    util.DEFAULT_PROVIDER,
    util.MOD,
    util.PROVIDERS,
    util.hexId,
    util.message,
    util.typedText,
    util.providerFromAgentKey,
    util.providerRegistryReady,
    { now: () => clock.value },
    turnEvents,
    "rewind-session-aliases.json",
    resolveRewindSession,
  );
  return { ...connection, Store, files, started, links, link, appHome, clock, registryCalls, knownAgentsCalls: () => knownAgentsCalls, providerRegistryReady: util.providerRegistryReady };
}

class FakeLink {
  constructor(records = null, { closeWakesRead = true, kind = "websocket" } = {}) {
    this.kind = kind;
    this.sent = [];
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.closeWakesRead = closeWakesRead;
    this.onSend = null;
    this.push(records ?? [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", editorText: null }, items: [] },
    ]);
  }

  push(records) {
    const lines = records.map((record) => JSON.stringify(record));
    const waiter = this.waiters.shift();
    if (waiter) waiter(lines);
    else this.queue.push(lines);
  }

  async send(record) {
    this.sent.push(record);
    this.onSend?.(record);
  }

  async next() {
    if (this.queue.length) return this.queue.shift();
    if (this.closed) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close() {
    this.closed = true;
    if (this.closeWakesRead) for (const resolve of this.waiters.splice(0)) resolve(null);
  }

  respond(id, data = {}, ok = true) { this.push([{ t: "res", id, ok, data }]); }
  patch(seq, state = {}, upsert = [], remove = []) { this.push([{ t: "patch", seq, state, upsert, remove }]); }
}

function fakeCx(clock = { value: 1_000 }) {
  const tasks = [];
  const intervals = [];
  return {
    tasks,
    intervals,
    spawn(fn) { const task = Promise.resolve().then(() => fn(this)); tasks.push(task); return task; },
    sleep: async (ms = 0) => { clock.value += Number(ms) || 1; },
    timer: {
      every: (ms, callback) => {
        const interval = { ms, callback, cancelled: false, cancel() { this.cancelled = true; } };
        intervals.push(interval);
        return interval;
      },
      after: () => ({ cancel() {} }),
    },
  };
}

function config({ host = "/app/bin/herdr-chat-subagent.mjs", node = "/opt/node", hc = "/opt/hc", ...commands } = {}) {
  return { host, node, hc, ...commands };
}

async function startDelegatedHost(runtime, { id = "chat-0123456789", provider = "codex", parentTerminal = "t-main", cwd = "/work/tree", onUpdate = () => {} } = {}) {
  await runtime.providerRegistryReady();
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd, parentTerminal });
  const host = await adapter.startHost({ id, provider, label: `${provider} #1`, onUpdate });
  return { host, cx };
}

async function until(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${description}`);
}

function request(link, op, occurrence = 0) {
  return link.sent.filter((record) => record.t === "req" && record.op === op)[occurrence];
}

async function observeWithin(promise, ms = 100) {
  let timer;
  const outcome = await Promise.race([
    promise.then((value) => ({ state: "fulfilled", value }), (error) => ({ state: "rejected", error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ state: "pending" }), ms); }),
  ]);
  clearTimeout(timer);
  return outcome;
}

async function settleWithin(promise, description, ms = 100) {
  const outcome = await observeWithin(promise, ms);
  assert.notEqual(outcome.state, "pending", `${description} did not settle`);
  return outcome;
}

function startPrimaryConnection(runtime, { onRecord = () => {}, connectionOptions = {} } = {}) {
  const cx = fakeCx(runtime.clock);
  const connection = new runtime.Connection({ chat: "chat-reconnect-test", cwd: "/work/tree", ...connectionOptions, onRecord });
  connection.start(cx);
  return { connection, cx };
}

function expireRequests(cx) {
  const timer = cx.intervals.find((interval) => interval.ms === 1000);
  assert.ok(timer, "Connection installs its request deadline timer");
  timer.callback();
}

test("a silent sweep timeout reconnects to a fresh snapshot even when close leaves the old read pending", async () => {
  const finalPlan = { steps: [{ text: "Inspect", status: "completed" }, { text: "Fix", status: "completed" }, { text: "Verify", status: "completed" }] };
  const initialLink = new FakeLink([
    { t: "welcome", v: 1 },
    { t: "snapshot", seq: 2295, state: { phase: "working", plan: { steps: [{ text: "Inspect", status: "completed" }, { text: "Fix", status: "completed" }, { text: "Verify", status: "in_progress" }] } }, items: [{ id: "answer-1", kind: "assistant", text: "Partial answer", streaming: true }] },
  ], { closeWakesRead: false });
  const replacementRecords = [
    { t: "welcome", v: 1 },
    { t: "snapshot", seq: 0, state: { phase: "idle", plan: finalPlan }, items: [{ id: "answer-final", kind: "assistant", text: "The completed result", streaming: false }] },
  ];
  const runtime = loadRuntime({ initialLink, replacementRecords });
  const store = new runtime.Store();
  const received = [];
  const { connection, cx } = startPrimaryConnection(runtime, {
    onRecord(record) {
      received.push(record);
      if (record.t === "snapshot") store.snapshot(record);
      else if (record.t === "patch") store.patch(record);
    },
  });
  await until(() => connection.status === "connected" && store.snapshots === 1, "the initial working snapshot");
  assert.equal(initialLink.kind, "websocket", "the regression exercises a WebSocket link");

  const send = connection.req("send", { text: "do not replay this message", mode: "followUp" }, { timeout: 90_000 });
  const sendOutcome = settleWithin(send, "the in-flight user send after reconnect", 500);
  await until(() => request(initialLink, "send"), "the user send request");

  const sweep = connection.req("sweep_attachments", { open: [] });
  const sweepOutcome = settleWithin(sweep, "the timed-out attachment sweep", 500);
  await until(() => request(initialLink, "sweep_attachments"), "the attachment sweep request");
  const sweepRequest = request(initialLink, "sweep_attachments");
  assert.equal(connection.pending.get(sweepRequest.id).deadline - runtime.clock.value, 30_000, "the regression uses the production 30-second request timeout");
  runtime.clock.value += 30_001;
  expireRequests(cx);
  const timedOut = await sweepOutcome;
  assert.notEqual(timedOut.state, "pending", "the sweep settles instead of hanging");
  assert.equal(timedOut.state, "rejected");
  assert.match(timedOut.error.message, /sweep_attachments: no reply from the host/);
  const disconnectedSend = await sendOutcome;
  assert.notEqual(disconnectedSend.state, "pending", "reconnect releases the in-flight send request");
  assert.equal(disconnectedSend.state, "rejected", "the user's in-flight request remains unknown after its link drops");
  assert.match(disconnectedSend.error.message, /disconnected/);

  await until(() => runtime.links.length === 2 && connection.status === "connected" && store.snapshots === 2, "the replacement link's snapshot");
  assert.equal(initialLink.closed, true, "only the failed link is retired");
  assert.equal(store.state.phase, "idle", "the replacement snapshot is the state source");
  assert.deepEqual(store.state.plan, finalPlan, "the replacement snapshot restores the completed plan");
  assert.equal(store.lastAssistantText(), "The completed result", "the final answer comes from the replacement snapshot");
  assert.deepEqual(runtime.links[1].sent.filter((record) => record.op === "sweep_attachments"), [], "the timed-out request is not replayed on the new link");
  assert.equal(initialLink.sent.filter((record) => record.op === "sweep_attachments").length, 1);
  assert.equal(runtime.links[1].sent.filter((record) => record.op === "send").length, 0, "the user's message is not replayed on the new link");
  assert.equal(initialLink.waiters.length, 1, "the retired raw read may remain pending after close");

  const previousRecordCount = received.length;
  initialLink.push([
    { t: "patch", seq: 2296, state: { phase: "working" }, upsert: [{ id: "late", kind: "assistant", text: "stale late result" }] },
    { t: "res", id: request(initialLink, "sweep_attachments").id, ok: true, data: {} },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(initialLink.waiters.length, 0, "the fake late frame releases the retired raw read");
  assert.equal(received.length, previousRecordCount, "late records from the retired link are not dispatched");
  assert.equal(store.state.phase, "idle", "late records from the retired link cannot overwrite the new snapshot");
  assert.equal(store.lastAssistantText(), "The completed result");
  connection.close();
});

test("Primary Connection resumes a /resume Codex path at its latest rewind alias", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: () => null,
  });
  runtime.files.set(`${runtime.appHome}/data/herdr-chat/rewind-session-aliases.json`, JSON.stringify({
    version: 1,
    aliases: { codex: { "/native/original.jsonl": "/native/rewound.jsonl" } },
    drafts: {},
    rewindHistory: {},
  }));
  const connection = new runtime.Connection({
    chat: "chat-resume-rewind-test",
    cwd: "/work/tree",
    provider: "codex",
    session: "/native/original.jsonl",
    place: () => ({ space: "space-1", tab: "tab-1" }),
  });
  await connection.ensureHost(fakeCx(runtime.clock), null);
  assert.equal(runtime.started.length, 1, "the Primary Connection starts exactly one host");
  const args = runtime.started[0];
  assert.equal(args[args.indexOf("--session") + 1], "/native/rewound.jsonl",
    "the primary launch follows the canonical path saved by Codex rewind");
  connection.close();
});

test("Primary Connection resolves a cold Claude session through chained rewind aliases", async () => {
  const runtime = loadRuntime({
    config: config({ claude: "claude" }),
    agents: [{ key: "claude", installed: true }],
    registryEntry: () => null,
  });
  runtime.files.set(`${runtime.appHome}/data/herdr-chat/rewind-session-aliases.json`, JSON.stringify({
    version: 1,
    aliases: { claude: {
      "/native/original.jsonl": "/native/first-replacement.jsonl",
      "/native/first-replacement.jsonl": "/native/latest-replacement.jsonl",
    } },
    drafts: {},
    rewindHistory: {},
  }));
  const connection = new runtime.Connection({
    chat: "chat-claude-rewind-test",
    cwd: "/work/tree",
    provider: "claude",
    session: "/native/original.jsonl",
    place: () => ({ space: "space-1", tab: "tab-1" }),
  });
  await connection.ensureHost(fakeCx(runtime.clock), null);
  assert.equal(runtime.started.length, 1, "the Primary Connection starts one cold host");
  const args = runtime.started[0];
  assert.equal(args[args.indexOf("--session") + 1], "/native/latest-replacement.jsonl",
    "the cold launch resolves the complete Claude alias chain");
  connection.close();
});

test("Primary Connection starts Agy on the latest session from a cold legacy entry", async () => {
  const runtime = loadRuntime({
    config: config({ agy: "agy" }),
    agents: [{ key: "agy", installed: true }],
    registryEntry: () => null,
  });
  runtime.files.set(`${runtime.appHome}/data/herdr-chat/rewind-session-aliases.json`, JSON.stringify({
    version: 1,
    aliases: { agy: {
      "/agy/source.jsonl": "/agy/first-replacement.jsonl",
      "/agy/first-replacement.jsonl": "/agy/latest-replacement.jsonl",
    } },
    drafts: {},
    rewindHistory: {},
  }));
  const connection = new runtime.Connection({
    chat: "chat-agy-cold-rewind-test",
    cwd: "/work/tree",
    provider: "agy",
    session: "/agy/source.jsonl",
    place: () => ({ space: "space-1", tab: "tab-1" }),
  });
  await connection.ensureHost(fakeCx(runtime.clock), null);
  assert.equal(runtime.started[0][runtime.started[0].indexOf("--provider") + 1], "agy");
  assert.equal(runtime.started[0][runtime.started[0].indexOf("--session") + 1], "/agy/latest-replacement.jsonl",
    "a cold Agy entry follows every saved alias before launching the provider host");
  connection.close();
});

test("Primary Connection starts MyFlicker on the committed physical replacement from a cold legacy entry", async () => {
  const runtime = loadRuntime({
    config: config({ myflicker: "myflicker" }),
    agents: [{ key: "myflicker", installed: true }],
    registryEntry: () => null,
  });
  const sourcePath = "/myflicker/projects/workspace/source-session.jsonl";
  const replacementPath = "/myflicker/projects/workspace/replacement-session.jsonl";
  runtime.files.set(`${runtime.appHome}/data/herdr-chat/rewind-session-aliases.json`, JSON.stringify({
    version: 1,
    aliases: {},
    drafts: {},
    rewindHistory: { myflicker: {
      [replacementPath]: {
        sourcePath,
        sourceId: "source-session",
        replacementId: "replacement-session",
        mode: "context",
        prefix: [],
      },
    } },
  }));
  const connection = new runtime.Connection({
    chat: "chat-myflicker-cold-rewind-test",
    cwd: "/work/tree",
    provider: "myflicker",
    session: sourcePath,
    place: () => ({ space: "space-1", tab: "tab-1" }),
  });
  await connection.ensureHost(fakeCx(runtime.clock), null);
  assert.equal(runtime.started[0][runtime.started[0].indexOf("--provider") + 1], "myflicker");
  assert.equal(runtime.started[0][runtime.started[0].indexOf("--session") + 1], replacementPath,
    "a cold MyFlicker entry follows the Host-verified physical replacement ref");
  connection.close();
});

test("a slow attachment sweep with intervening host records times out without reconnecting", async () => {
  const runtime = loadRuntime();
  const received = [];
  const { connection, cx } = startPrimaryConnection(runtime, { onRecord: (record) => received.push(record) });
  await until(() => connection.status === "connected", "the initial connection");

  const sweep = connection.req("sweep_attachments", { open: [] });
  const sweepOutcome = settleWithin(sweep, "the slow attachment sweep", 500);
  const sent = request(runtime.link, "sweep_attachments");
  assert.ok(sent);
  runtime.link.patch(1, { phase: "working" });
  await until(() => received.some((record) => record.t === "patch" && record.seq === 1), "the intervening host patch");
  runtime.clock.value += 30_001;
  expireRequests(cx);

  const timedOut = await sweepOutcome;
  assert.notEqual(timedOut.state, "pending", "the slow sweep rejects when its deadline passes");
  assert.equal(timedOut.state, "rejected");
  assert.equal(runtime.links.length, 1, "an inbound patch proves this link is still alive");
  assert.equal(connection.status, "connected");
  assert.equal(runtime.link.closed, false);
  connection.close();
});

test("ordinary request timeouts and request-free quiet do not reconnect a WebSocket", async () => {
  const runtime = loadRuntime();
  const { connection, cx } = startPrimaryConnection(runtime);
  await until(() => connection.status === "connected", "the initial connection");

  const normal = connection.req("sweep_attachments", { open: [] }, { timeout: 5000 });
  const normalRequest = request(runtime.link, "sweep_attachments");
  runtime.link.respond(normalRequest.id, { state: "ready" });
  assert.deepEqual(await normal, { state: "ready" }, "normal host responses still settle normally");

  const other = connection.req("send", { text: "do not retry on a timeout", mode: "followUp" }, { timeout: 5000 });
  const otherOutcome = settleWithin(other, "the non-sweep request", 500);
  await until(() => request(runtime.link, "send"), "the non-sweep request");
  runtime.clock.value += 5001;
  expireRequests(cx);
  const timedOut = await otherOutcome;
  assert.notEqual(timedOut.state, "pending", "the non-sweep request reaches its deadline");
  assert.equal(timedOut.state, "rejected");
  runtime.clock.value += 300_000;
  expireRequests(cx);
  assert.equal(runtime.links.length, 1, "long quiet without an expired sweep is not a failure signal");
  assert.equal(connection.status, "connected");
  assert.equal(runtime.link.closed, false);
  connection.close();
});

test("a sweep timeout on a legacy TCP link keeps the existing recovery behavior", async () => {
  const runtime = loadRuntime({ initialLink: new FakeLink(undefined, { kind: "tcp" }) });
  const { connection, cx } = startPrimaryConnection(runtime);
  await until(() => connection.status === "connected", "the initial TCP connection");

  const sweep = connection.req("sweep_attachments", { open: [] });
  const sweepOutcome = settleWithin(sweep, "the TCP attachment sweep", 500);
  await until(() => request(runtime.link, "sweep_attachments"), "the TCP attachment sweep");
  runtime.clock.value += 30_001;
  expireRequests(cx);
  const timedOut = await sweepOutcome;
  assert.notEqual(timedOut.state, "pending", "the TCP sweep reaches its deadline");
  assert.equal(timedOut.state, "rejected");
  assert.equal(runtime.links.length, 1, "the new reconnect rule applies only to WebSocket links");
  assert.equal(runtime.link.closed, false);
  assert.equal(connection.status, "connected");
  connection.close();
});

test("native installed agents can start with their PATH default and delegated hc labels", async () => {
  const runtime = loadRuntime({
    config: config(),
    agents: [{ key: "codex", installed: true }, { key: "claude", installed: false }],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  assert.deepEqual(await adapter.installedProviders(), ["codex"]);
  const host = await adapter.startHost({ id: "child-test-1", provider: "codex", label: "Codex #1", onUpdate() {} });
  assert.ok(host);
  const argv = runtime.started[0];
  assert.equal(argv[0], "run");
  assert.equal(argv[argv.indexOf("--parent") + 1], "t-main");
  assert.ok(argv.includes("--outlive-parent"), "a Delegated Session must outlive its Primary Chat host process");
  const labels = argv.flatMap((arg, i) => arg === "--label" ? [argv[i + 1]] : []);
  for (const label of [
    "herdr-chat.chat=child-test-1",
    "herdr-chat.role=subagent",
    "herdr-chat.provider=codex",
  ]) assert.ok(labels.includes(label), `missing hc label ${label}`);
  assert.ok(labels.includes("herdr-chat.session-label=Codex #1"));
  assert.equal(argv[argv.indexOf("--name") + 1], "child-test-1");
  assert.ok(argv.includes("--provider") && argv[argv.indexOf("--provider") + 1] === "codex");
});

test("native provider aliases and configured commands both contribute installed providers", async () => {
  const runtime = loadRuntime({
    config: config({ pi: "pi-from-config", codex: "codex-from-config" }),
    agents: [{ key: "claude-code", installed: true }, { key: "codex", installed: false }],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  assert.deepEqual(await adapter.installedProviders(), ["pi", "claude"]);
});

test("readConfig resolves a stored provider command name to the executable the registry finds now", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    registryRecords: [{ id: "codex", label: "Codex", command: "codex", installed: true, resolvedCommand: "/opt/homebrew/bin/codex" }],
  });

  assert.equal((await runtime.readConfig()).agent("codex").command, "/opt/homebrew/bin/codex");
});

test("readConfig moves an install-recorded path to the executable the registry finds now", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "/opt/homebrew/Caskroom/codex/0.174.0/bin/codex" }),
    registryRecords: [{ id: "codex", label: "Codex", command: "codex", installed: true, resolvedCommand: "/opt/homebrew/bin/codex" }],
  });

  assert.equal((await runtime.readConfig()).agent("codex").command, "/opt/homebrew/bin/codex");
});

test("readConfig keeps explicit paths, custom command names, and unresolvable names as written", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex", claude: "claude" }),
    settings: { codex: { command: "/custom/bin/codex", args: ["--fast"] } },
    registryRecords: [
      { id: "codex", label: "Codex", command: "codex", installed: true, resolvedCommand: "/opt/homebrew/bin/codex" },
      { id: "claude", label: "Claude Code", command: "claude", installed: false, resolvedCommand: null },
    ],
  });
  const cfg = await runtime.readConfig();
  assert.equal(cfg.agent("codex").command, "/custom/bin/codex");
  assert.deepEqual(cfg.agent("codex").args, ["--fast"]);
  assert.equal(cfg.agent("claude").command, "claude");

  const custom = loadRuntime({
    config: config({ codex: "codex-from-config" }),
    registryRecords: [{ id: "codex", label: "Codex", command: "codex", installed: true, resolvedCommand: "/opt/homebrew/bin/codex" }],
  });
  assert.equal((await custom.readConfig()).agent("codex").command, "codex-from-config");
});

test("the first delegated provider list waits for Registry and honors id, app, command, and installed fallbacks", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-delegated-providers-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providersFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(providersFile), { recursive: true });
  await writeFile(providersFile, JSON.stringify({ providers: [
    { id: "codex", command: process.execPath, commandEnv: null },
    { id: "agy", command: process.execPath, commandEnv: null },
    { id: "myflicker", command: "missing-myflicker", commandEnv: null },
    { id: "custom-acp", label: "Custom ACP", command: "/opt/custom-bin/acme-agent", commandEnv: null, transport: "acp", acpArgs: ["--stdio"], herdrApp: "acme-app" },
    { id: "registry-installed", label: "Registry Installed", command: process.execPath, commandEnv: null, transport: "acp", acpArgs: ["--stdio"] },
  ] }));
  const registryRecords = providerStatuses({ appHome });
  let releaseRegistry;
  const registryGate = new Promise((resolve) => { releaseRegistry = resolve; });
  let signalRegistryStart;
  const registryStarted = new Promise((resolve) => { signalRegistryStart = resolve; });
  const runtime = loadRuntime({
    appHome,
    config: config({ pi: "pi-from-config" }),
    registryRecords,
    registryGate,
    onRegistryStart: signalRegistryStart,
    agents: async () => [
      { key: "claude-code", installed: true },
      { key: "codex", installed: false },
      { key: "antigravity", installed: false },
      { key: "myflicker", installed: true },
      { key: "acme-agent", installed: true },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  const pending = adapter.installedProviders();

  await registryStarted;
  assert.equal(runtime.knownAgentsCalls(), 0, "knownAgents mapping must wait for the cold Registry load");
  releaseRegistry();

  assert.deepEqual(await pending, ["pi", "claude", "myflicker", "custom-acp", "registry-installed"]);
  assert.deepEqual(runtime.registryCalls, [{
    command: "/opt/node",
    args: [`${appHome}/data/quartz/providers/registry.mjs`, "providers", "--app-home", appHome],
  }]);
});

test("delegationAdapter reads a dynamic cwd when the delegated host starts", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  let cwd = "/work/old-tree";
  let reads = 0;
  const adapter = runtime.delegationAdapter({
    cx: fakeCx(runtime.clock),
    cwd: () => { reads++; return cwd; },
    parentTerminal: "t-main",
  });
  cwd = "/work/current-tree";
  await adapter.startHost({ id: "dynamic-cwd", provider: "codex", label: "Codex #1", onUpdate() {} });

  const args = runtime.started[0];
  const cwdArgs = args.flatMap((arg, i) => arg === "--cwd" ? [args[i + 1]] : []);
  assert.deepEqual(cwdArgs, ["/work/current-tree", "/work/current-tree"]);
  assert.equal(reads, 1, "the cwd callback is sampled once at host startup");
});

test("a restored delegated host attaches --session and reports the agent's native session file", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const host = await adapter.startHost({
    id: "chat-restored", provider: "codex", label: "codex #1",
    sessionFile: "/native/sess-1.jsonl",
    onUpdate: (update, runId) => updates.push([runId, update]),
  });

  const argv = runtime.started[0];
  assert.equal(argv[argv.indexOf("--session") + 1], "/native/sess-1.jsonl",
    "a restored session resumes its own native conversation, like the primary Chat's host");

  runtime.link.patch(1, { sessionFile: "/native/sess-2.jsonl" }, []);
  await until(() => updates.some(([runId, update]) => runId === null && update.sessionFile === "/native/sess-2.jsonl"),
    "the host's native session file to reach the controller");
  host.close();
});

test("Connection applies a host patch before its res and reports the live tool as progress", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Inspect this" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "tool-1", kind: "tool", title: "Read src/main.js", status: "running" }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "started" } },
  ]);

  assert.deepEqual(await sending, { disposition: "started" });
  assert.deepEqual(updates, [{
    status: "running",
    progress: "Read src/main.js",
    processItems: [{ id: "tool-1", kind: "tool", title: "Read src/main.js", status: "running" }],
    lastEventAt: 1_800,
  }], "the first activity and accepted status arrive in one update before the send ACK is observed");
  host.close();

  const startedUpdates = [];
  const startedRuntime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host: startedHost } = await startDelegatedHost(startedRuntime, { onUpdate: (update) => startedUpdates.push(update) });
  const startedSend = startedHost.send({ text: "Start without provider output" });
  await until(() => request(startedRuntime.link, "send"), "the send request without provider output");
  const startedReq = request(startedRuntime.link, "send");
  startedRuntime.link.respond(startedReq.id, { disposition: "started" });
  assert.deepEqual(await startedSend, { disposition: "started" });
  assert.deepEqual(startedUpdates, [{ status: "running", progress: "Working…" }],
    "a started acknowledgement reports running once and waits for a real activity event before setting its clock");
  startedHost.close();
});

test("a Delegation Run publishes its ordered process items and activity time without using the thinking level", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const sending = host.send({ runId: "process-run", text: "Inspect and answer" });
  await until(() => request(runtime.link, "send"), "the process run send");
  runtime.link.respond(request(runtime.link, "send").id, { disposition: "started" });
  await sending;

  runtime.clock.value = 1_010;
  runtime.link.patch(1, { phase: "working", thinking: "high" }, [
    { id: "process-user", kind: "user", source: "composer", text: "Inspect and answer" },
    { id: "process-think-a", kind: "thinking", text: "First thought", streaming: true, ts: 1_001 },
    { id: "process-commentary", kind: "assistant", phase: "commentary", text: "Checking files", streaming: true, ts: 1_002 },
    { id: "process-tool", kind: "tool", name: "bash", title: "Read files", status: "running", output: "one", ts: 1_003 },
    { id: "process-child", parent: "process-tool", kind: "assistant", phase: "commentary", text: "Tool detail", streaming: true, ts: 1_004 },
  ]);
  await until(() => updates.some(([id, update]) => id === "process-run" && update.processItems), "the first process projection");
  const first = updates.filter(([id, update]) => id === "process-run" && update.processItems).at(-1)?.[1];
  assert.deepEqual(first?.processItems?.map((item) => item.id), [
    "process-think-a", "process-commentary", "process-tool", "process-child",
  ]);
  assert.equal(first.lastEventAt, 1_010);
  assert.ok(updates.some(([id, update]) => id === "process-run" && update.progress === "Read files"),
    "the live tool remains the current action even when thinking is configured");
  assert.ok(updates.some(([id, update]) => id === "process-run" && update.streamText === "Checking files"),
    "live commentary remains visible as the current reply body");

  runtime.clock.value = 1_020;
  runtime.link.patch(2, { phase: "working", thinking: "high" }, [
    { id: "process-think-a", kind: "thinking", text: "First thought finished", streaming: false, durationMs: 10, ts: 1_001 },
    { id: "process-think-b", kind: "thinking", text: "Second thought", streaming: true, ts: 1_011 },
    { id: "process-tool", kind: "tool", name: "bash", title: "Read files", status: "running", output: "one\ntwo", ts: 1_003 },
    { id: "process-commentary", kind: "assistant", phase: "commentary", text: "Still checking", streaming: false, ts: 1_002 },
  ]);
  await until(() => updates.some(([id, update]) => id === "process-run" && update.lastEventAt === 1_020), "second-thought activity");
  const second = updates.filter(([id, update]) => id === "process-run" && update.processItems).at(-1)?.[1];
  assert.deepEqual(second.processItems.map((item) => item.id), [
    "process-think-a", "process-commentary", "process-tool", "process-child", "process-think-b",
  ], "same-id item updates replace in place and a new thinking item appends in provider order");
  assert.equal(second.processItems.find((item) => item.id === "process-tool").output, "one\ntwo");
  assert.equal(second.lastEventAt, 1_020, "new thinking and substantive same-title tool output count as activity");
  assert.ok(updates.some(([id, update]) => id === "process-run" && update.progress === "Read files"),
    "thinking level does not override an active tool");

  const count = updates.filter(([id, update]) => id === "process-run" && update.processItems).length;
  runtime.clock.value = 1_025;
  runtime.link.patch(3, { phase: "compacting", thinking: "high" }, []);
  await until(() => updates.some(([id, update]) => id === "process-run" && update.lastEventAt === 1_025), "the phase activity update");
  const phaseUpdate = updates.filter(([id, update]) => id === "process-run" && update.lastEventAt).at(-1)?.[1];
  assert.equal(phaseUpdate.lastEventAt, 1_025, "a phase transition refreshes activity without republishing unchanged items");
  assert.equal(updates.filter(([id, update]) => id === "process-run" && update.processItems).length, count);

  runtime.clock.value = 1_030;
  runtime.link.patch(4, { phase: "compacting", thinking: "high" }, [
    { id: "process-tool", kind: "tool", name: "bash", title: "Read files", status: "running", output: "one\ntwo", ts: 1_003 },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.filter(([id, update]) => id === "process-run" && update.processItems).length, count,
    "an identical repeated item does not publish a duplicate process snapshot");
  assert.equal(updates.filter(([id, update]) => id === "process-run" && update.lastEventAt).at(-1)[1].lastEventAt, 1_025,
    "an identical repeated item does not refresh activity time");

  runtime.clock.value = 1_035;
  runtime.link.patch(5, { phase: "idle", thinking: "high" }, [
    { id: "process-tool", kind: "tool", name: "bash", title: "Read files", status: "completed", output: "one\ntwo", ts: 1_003 },
    { id: "process-final", kind: "assistant", text: "Done", streaming: false, stopReason: "stop", ts: 1_030 },
  ], ["process-child"]);
  await until(() => updates.some(([id, update]) => id === "process-run" && update.status === "completed"), "the process run to complete");
  assert.equal(updates.filter(([id, update]) => id === "process-run" && update.lastEventAt === 1_030).length, 0,
    "an identical repeated item does not refresh activity time");
  const completed = updates.filter(([id, update]) => id === "process-run" && update.status === "completed").at(-1)[1];
  const finalProcess = updates.filter(([id, update]) => id === "process-run" && update.processItems).at(-1)[1];
  assert.equal(completed.result, "Done", "process history remains separate from the terminal answer");
  assert.ok(updates.some(([id, update]) => id === "process-run" && update.streamText === "Done"),
    "a non-streaming final body is published independently when it arrives");
  assert.ok(finalProcess.processItems.some((item) => item.id === "process-final"), "the non-streaming final assistant item closes the activity snapshot");
  assert.equal(finalProcess.processItems.some((item) => item.id === "process-child"), false, "removed child items leave the process snapshot");
  assert.equal(finalProcess.lastEventAt, 1_035, "tool completion and the idle phase update the activity time");
  assert.equal(completed.processItems, undefined, "the terminal update does not repeat the full process snapshot");
  assert.equal(completed.lastEventAt, undefined, "the terminal update does not repeat the activity timestamp");
  host.close();
});

test("dialog-only changes refresh the active Run but never a queued Run", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const first = host.send({ runId: "dialog-active", text: "Wait for approval" });
  await until(() => request(runtime.link, "send", 0), "the first send request");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  await first;
  assert.equal(updates.some(([id, update]) => id === "dialog-active" && update.lastEventAt != null), false,
    "an ACK without provider activity does not invent a timestamp");

  runtime.clock.value = 4_010;
  runtime.link.patch(1, { dialog: { id: "dialog-1", title: "Allow?", message: "Run tests", choices: [{ id: "yes", kind: "allow" }] }, dialogsPending: 1 });
  await until(() => updates.some(([id, update]) => id === "dialog-active" && update.lastEventAt === 4_010),
    "the dialog opening to refresh the active Run");

  const second = host.send({ runId: "dialog-queued", text: "Run this next", mode: "followUp" });
  await until(() => request(runtime.link, "send", 1), "the queued send request");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "queued" });
  assert.deepEqual(await second, { disposition: "queued" });

  runtime.clock.value = 4_020;
  runtime.link.patch(2, { dialog: { id: "dialog-1", title: "Allow?", message: "Run only this test", choices: [{ id: "yes", kind: "allow" }] } });
  await until(() => updates.some(([id, update]) => id === "dialog-active" && update.lastEventAt === 4_020),
    "the changed question to refresh the active Run");
  assert.equal(updates.some(([id, update]) => id === "dialog-queued" && update.lastEventAt != null), false,
    "a queued follow-up cannot receive the current turn's approval activity");

  const changeCount = updates.filter(([id, update]) => id === "dialog-active" && update.lastEventAt != null).length;
  runtime.clock.value = 4_030;
  runtime.link.patch(3, { dialog: { id: "dialog-1", title: "Allow?", message: "Run only this test", choices: [{ id: "yes", kind: "allow" }] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.filter(([id, update]) => id === "dialog-active" && update.lastEventAt != null).length, changeCount,
    "an identical dialog does not refresh activity");

  runtime.clock.value = 4_040;
  runtime.link.patch(4, { dialog: null, dialogsPending: 0 });
  await until(() => updates.some(([id, update]) => id === "dialog-active" && update.lastEventAt === 4_040),
    "dialog clearing to refresh the active Run");
  assert.equal(updates.some(([id, update]) => id === "dialog-queued" && update.lastEventAt != null), false);
  host.close();
});

test("dialog-only changes refresh a Peek turn but not a completed Run", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  runtime.clock.value = 5_010;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "dialog-peek-user", kind: "user", source: "composer", text: "Peek approval" },
  ]);
  await until(() => updates.some(([, update]) => update.externalTurn === "start"), "the Peek turn to start");
  const peekId = updates.find(([, update]) => update.externalTurn === "start")[1].runId;

  runtime.clock.value = 5_020;
  runtime.link.patch(2, { dialog: { id: "peek-dialog", title: "Continue?", choices: [{ id: "yes", kind: "allow" }] }, dialogsPending: 1 });
  await until(() => updates.some(([id, update]) => id === peekId && update.lastEventAt === 5_020),
    "the approval to refresh the Peek turn");
  runtime.clock.value = 5_030;
  runtime.link.patch(3, { phase: "idle", dialog: null, dialogsPending: 0 }, [
    { id: "dialog-peek-answer", kind: "assistant", text: "Done", streaming: false, stopReason: "stop" },
  ]);
  await until(() => updates.some(([id, update]) => id === peekId && update.status === "completed"), "the Peek turn to complete");
  assert.ok(updates.some(([id, update]) => id === peekId && update.lastEventAt === 5_030),
    "clearing the approval while the Peek turn settles refreshes that turn");
  const count = updates.filter(([id, update]) => id === peekId && update.lastEventAt != null).length;

  runtime.clock.value = 5_040;
  runtime.link.patch(4, { dialog: { id: "late-dialog", title: "Old question", choices: [] }, dialogsPending: 1 });
  runtime.clock.value = 5_050;
  runtime.link.patch(5, { dialog: null, dialogsPending: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.filter(([id, update]) => id === peekId && update.lastEventAt != null).length, count,
    "dialog changes after completion do not update the historical Peek turn");
  host.close();
});

test("a Peek turn publishes process items from its external run boundary", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  runtime.clock.value = 2_010;
  runtime.link.patch(1, { phase: "working", thinking: "high" }, [
    { id: "peek-user", kind: "user", source: "composer", text: "From Peek", ts: 2_001 },
    { id: "peek-think", kind: "thinking", text: "Working it out", streaming: true, ts: 2_002 },
    { id: "peek-progress", kind: "assistant", phase: "commentary", text: "Checking", streaming: true, ts: 2_003 },
  ]);
  await until(() => updates.some(([, update]) => update.externalTurn === "start"), "the Peek turn to be announced");
  const started = updates.find(([, update]) => update.externalTurn === "start")?.[1];
  assert.ok(started?.runId, "the external turn is announced first");
  assert.deepEqual(started.processItems?.map((item) => item.id), ["peek-think", "peek-progress"]);
  assert.equal(started.lastEventAt, 2_010);
  host.close();
});

test("a queued rerun waits for the stopped turn to settle before publishing its own process", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const firstSend = host.send({ runId: "stop-run-1", text: "first" });
  await until(() => request(runtime.link, "send", 0), "the first run send");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  await firstSend;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "stop-user-1", kind: "user", source: "composer", text: "first" },
    { id: "stop-tool-1", kind: "tool", title: "Old run tool", status: "running", output: "partial" },
  ]);
  await until(() => updates.some(([id, update]) => id === "stop-run-1" && update.progress === "Old run tool"), "the first run's tool activity");

  const stopping = host.stop();
  await until(() => request(runtime.link, "abort"), "the Stop abort request");
  runtime.link.respond(request(runtime.link, "abort").id, { restored: [] });
  await stopping;
  const secondSend = host.send({ runId: "stop-run-2", text: "second" });
  await until(() => request(runtime.link, "send", 1), "the quick rerun send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "queued" });
  assert.deepEqual(await secondSend, { disposition: "queued" });
  const waiting = updates.filter(([id]) => id === "stop-run-2").map(([, update]) => update);
  assert.equal(waiting.at(-1)?.progress, "Waiting for previous turn…");
  assert.equal(waiting.some((update) => update.processItems?.length || update.status === "running"), false);

  runtime.link.patch(2, { phase: "idle" }, [
    { id: "stop-tool-1", kind: "tool", title: "Old run tool", status: "error", output: "Aborted." },
    { id: "stop-assistant-1", kind: "assistant", text: "", streaming: false, stopReason: "aborted" },
  ]);
  await until(() => updates.some(([id, update]) => id === "stop-run-1" && update.status === "stopped"), "the first run terminal frame");
  assert.equal(updates.some(([id, update]) => id === "stop-run-2" && update.status === "running"), false,
    "the previous run's closeOpen frame cannot start the queued run");

  runtime.clock.value = 3_010;
  runtime.link.patch(3, { phase: "working" }, [
    { id: "stop-user-2", kind: "user", source: "queued", text: "second" },
    { id: "stop-think-2", kind: "thinking", text: "New run is thinking", streaming: true },
  ]);
  await until(() => updates.some(([id, update]) => id === "stop-run-2" && update.status === "running"), "the queued run's own prompt echo and activity");
  const started = updates.filter(([id, update]) => id === "stop-run-2" && update.status === "running").at(-1)[1];
  assert.deepEqual(started.processItems.map((item) => item.id), ["stop-think-2"]);
  assert.equal(started.progress, "Thinking…");
  assert.equal(started.lastEventAt, 3_010);

  runtime.clock.value = 3_020;
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "stop-think-2", kind: "thinking", text: "New run is thinking", streaming: false, durationMs: 9 },
    { id: "stop-answer-2", kind: "assistant", text: "second answer", streaming: false, stopReason: "stop" },
  ]);
  await until(() => updates.some(([id, update]) => id === "stop-run-2" && update.status === "completed"), "the rerun to complete");
  assert.equal(updates.filter(([id, update]) => id === "stop-run-2" && update.status === "completed").at(-1)[1].result, "second answer");
  host.close();
});

test("a pending prompt is rejected when its optimistic user row is removed", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Do not lose this prompt" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-1", kind: "user", text: "Do not lose this prompt", source: "composer", ts: 10 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await until(() => runtime.link.sent.some((record) => record.op === "send"), "the prompt request to be processed");
  let settled = false;
  sending.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "pending is not accepted merely because the optimistic user row exists");

  runtime.link.patch(2, { phase: "idle" }, [], [user.id]);
  const outcome = await settleWithin(sending, "a removed pending prompt");
  assert.equal(outcome.state, "rejected", "removing the optimistic user row rejects the pending send");
  host.close();
});

test("a prompt removed before the pending reply still rejects send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Withdraw this before ACK" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-withdrawn-early", kind: "user", text: "Withdraw this before ACK", source: "composer", ts: 14 };

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user], remove: [user.id] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await settleWithin(sending, "a prompt withdrawn before its pending reply");
  assert.equal(outcome.state, "rejected");
  host.close();
});

test("provider output cannot accept a prompt after that prompt was withdrawn", async () => {
  for (const removeBeforeOutput of [false, true]) {
    const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
    const { host } = await startDelegatedHost(runtime);
    const sending = host.send({ text: "Withdraw before output" });
    await until(() => request(runtime.link, "send"), "the send request");
    const sendReq = request(runtime.link, "send");
    const user = { id: `user-withdraw-output-${removeBeforeOutput}`, kind: "user", text: "Withdraw before output", source: "composer", ts: 18 };
    runtime.link.push([{ t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] }]);
    if (removeBeforeOutput) {
      runtime.link.push([{ t: "patch", seq: 2, state: { phase: "idle" }, remove: [user.id] }]);
      runtime.link.patch(3, { phase: "working" }, [{ id: "other-turn-tool", kind: "tool", title: "Unrelated work", status: "running" }]);
      runtime.link.respond(sendReq.id, { disposition: "pending" });
    } else {
      runtime.link.push([{
        t: "patch", seq: 2, state: { phase: "working" },
        upsert: [{ id: "other-turn-tool", kind: "tool", title: "Unrelated work", status: "running" }],
        remove: [user.id],
      }]);
      runtime.link.respond(sendReq.id, { disposition: "pending" });
    }
    const outcome = await settleWithin(sending, "a withdrawn prompt with unrelated provider output");
    assert.equal(outcome.state, "rejected", "unrelated output cannot accept a withdrawn prompt");
    host.close();
  }
});

test("a late ACK after Stop returns stopped instead of throwing an empty rejection", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const sending = host.send({ text: "Stop before ACK" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-stop-before-ack", kind: "user", text: "Stop before ACK", source: "composer", ts: 19 };
  runtime.link.patch(1, { phase: "working" }, [user]);
  const stopping = host.stop();
  await until(() => request(runtime.link, "abort"), "the abort request");
  runtime.link.respond(request(runtime.link, "abort").id, { aborted: true });
  assert.deepEqual(await stopping, { aborted: true });
  runtime.link.push([
    { t: "patch", seq: 2, state: { phase: "idle" }, remove: [user.id] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "queued" } },
  ]);
  assert.deepEqual(await settleWithin(sending, "a send acknowledged after Stop"), {
    state: "fulfilled", value: { disposition: "stopped" },
  });
  assert.equal(updates.some(([, update]) => update.progress === "Waiting for previous turn…"), false,
    "a late queued ACK must not put a stopped Run back into Waiting");
  host.close();
});

test("a delayed queued ACK does not move an already started run back to Waiting", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const sending = host.send({ runId: "delayed-queued-ack", text: "Already working" });
  await until(() => request(runtime.link, "send"), "the send request");
  runtime.link.patch(1, { phase: "working" }, [
    { id: "delayed-user", kind: "user", source: "composer", text: "Already working" },
    { id: "delayed-tool", kind: "tool", title: "Current action", status: "running" },
  ]);
  await until(() => updates.some(([id, update]) => id === "delayed-queued-ack" && update.status === "running"),
    "provider activity to accept the run before its delayed ACK");
  runtime.link.respond(request(runtime.link, "send").id, { disposition: "queued" });
  assert.deepEqual(await sending, { disposition: "queued" });
  const runUpdates = updates.filter(([id]) => id === "delayed-queued-ack").map(([, update]) => update);
  assert.equal(runUpdates.some((update) => update.progress === "Waiting for previous turn…"), false);
  assert.equal(runUpdates.some((update) => update.status === "running"), true);
  assert.equal(runUpdates.at(-1).status, "running", "a stale ACK must not replace live progress or its process snapshot");
  assert.deepEqual(runUpdates.at(-1).processItems.map((item) => item.id), ["delayed-tool"]);
  host.close();
});

test("a rejected send ACK cannot become an accepted run after an optimistic working patch", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "This send was not taken" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-not-taken", kind: "user", text: "This send was not taken", source: "composer", ts: 15 };

  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: false, error: "send was not taken" },
  ]);
  const outcome = await settleWithin(sending, "a send with a negative host acknowledgement");
  assert.equal(outcome.state, "rejected", "a negative send response remains a send failure even after optimistic activity");
  assert.equal(updates.some((update) => update.status === "failed"), false, "the adapter must leave send failure classification to the caller");
  host.close();
});

test("an early provider echo and working phase do not accept a pending send", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run the task" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-2", kind: "user", text: "Run the task", source: "composer", ts: 11 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    // Antigravity emits its user echo and run_started before it writes session/prompt.
    { t: "patch", seq: 2, state: {}, upsert: [{ ...user, ts: 12 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await observeWithin(sending, 20);
  assert.equal(outcome.state, "pending", "optimistic user state, the provider echo, and working phase are not acceptance evidence");
  assert.equal(updates.some((update) => update.status === "running"), false);
  host.close();
});

test("idle after an echo waits for the send disposition before settling the run", async () => {
  for (const disposition of ["started", "handled"]) {
    const updates = [];
    const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
    const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
    const sending = host.send({ text: `Fast ${disposition} turn` });
    await until(() => request(runtime.link, "send"), "the send request");
    const sendReq = request(runtime.link, "send");
    const user = { id: `user-fast-${disposition}`, kind: "user", text: `Fast ${disposition} turn`, source: "composer", ts: 16 };
    if (disposition === "handled") {
      runtime.link.push([
        { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
        { t: "patch", seq: 2, state: { phase: "idle" }, remove: [user.id] },
        { t: "res", id: sendReq.id, ok: true, data: { disposition } },
      ]);
    } else runtime.link.push([
      { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
      { t: "patch", seq: 2, state: { phase: "idle" } },
      { t: "res", id: sendReq.id, ok: true, data: { disposition } },
    ]);

    assert.deepEqual(await settleWithin(sending, `${disposition} acknowledgement after idle`), {
      state: "fulfilled", value: { disposition },
    });
    await until(() => updates.some((update) => update.status === "completed"), `${disposition} completion`);
    assert.equal(updates.filter((update) => update.status === "completed").length, 1, `${disposition} settles exactly once`);
    assert.equal(updates.some((update) => update.status === "failed" || update.status === "stopped"), false);
    host.close();
  }
});

test("a pending ACK plus a retained prompt settles only after working becomes idle", async () => {
  for (const ackBeforeIdle of [true, false]) {
    const updates = [];
    const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
    const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
    const sending = host.send({ text: "No answer, but the prompt remains" });
    await until(() => request(runtime.link, "send"), "the send request");
    const sendReq = request(runtime.link, "send");
    const user = { id: `user-pending-idle-${ackBeforeIdle}`, kind: "user", text: "No answer, but the prompt remains", source: "composer", ts: 17 };
    runtime.link.push([
      { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
      ...(ackBeforeIdle ? [{ t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } }] : []),
    ]);
    assert.equal((await observeWithin(sending, 20)).state, "pending", "working and a retained echo alone do not accept the send");
    runtime.link.push([
      { t: "patch", seq: 2, state: { phase: "idle" } },
      ...(!ackBeforeIdle ? [{ t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } }] : []),
    ]);
    assert.deepEqual(await settleWithin(sending, "a retained pending prompt after idle"), {
      state: "fulfilled", value: { disposition: "pending" },
    });
    await until(() => updates.some((update) => update.status === "completed"), "the no-final-reply completion");
    assert.equal(updates.filter((update) => update.status === "completed" && update.noFinalReply).length, 1);
    assert.equal(updates.some((update) => update.status === "failed" || update.status === "stopped"), false);
    host.close();
  }
});

test("a completed provider turn keeps its result when the send ACK arrives late", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") runtime.link.respond(record.id, { path: "/app/data/attached/late-ack.png" });
    if (record.t === "req" && record.op === "detach_image") runtime.link.respond(record.id, {});
  };
  const sending = host.send({ text: "Complete before ACK", images: ["/tmp/late-ack.png"] });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-complete-before-ack", kind: "user", text: "Complete before ACK", source: "composer", ts: 20 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user, { id: "answer-before-ack", kind: "assistant", text: "Done", streaming: true }] },
    { t: "patch", seq: 2, state: { phase: "idle" }, upsert: [{ id: "answer-before-ack", kind: "assistant", text: "Done", streaming: false }] },
  ]);
  await until(() => updates.some((update) => update.status === "completed"), "the completed provider turn");
  runtime.link.respond(sendReq.id, { disposition: "started" });
  assert.deepEqual(await settleWithin(sending, "a late started ACK after completion"), {
    state: "fulfilled", value: { disposition: "started" },
  });
  assert.deepEqual(updates.filter((update) => update.status === "completed").map((update) => update.result), ["Done"]);
  assert.equal(updates.some((update) => update.status === "stopped"), false);
  assert.equal(request(runtime.link, "detach_image"), undefined, "a completed turn keeps its attached image in use");
  host.close();
});

test("a pending send settles on provider output while the run remains active", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run the task" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  const user = { id: "user-optimistic-3", kind: "user", text: "Run the task", source: "composer", ts: 11 };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  let settled = false;
  sending.finally(() => { settled = true; }).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the pending ACK and optimistic state do not settle the send");

  runtime.link.patch(2, { phase: "working" }, [
    { id: "assistant-1", kind: "assistant", text: "Searching the repository", streaming: true },
  ]);
  const outcome = await settleWithin(sending, "provider output while its turn is running");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  assert.equal(updates.some((update) => update.status === "running"), true);

  runtime.link.patch(3, { phase: "working" }, [
    { id: "tool-2", kind: "tool", title: "Search repository", status: "running" },
  ]);
  await until(() => updates.some((update) => update.progress === "Search repository"), "tool progress after send settled");
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "assistant-1", kind: "assistant", text: "Finished", streaming: false },
  ]);
  await until(() => updates.some((update) => update.status === "completed"), "the separate turn completion update");
  assert.deepEqual(
    { status: updates.at(-1).status, result: updates.at(-1).result },
    { status: "completed", result: "Finished" },
  );
  assert.ok(Number.isFinite(updates.at(-1).durationMs), "a finished turn also reports its duration");
  host.close();
});

test("a pending send rejects when the host exits or errors before accepting it", async () => {
  for (const terminal of [
    { name: "exit", state: { phase: "exited" }, expected: /exited before accepting/ },
    { name: "error", state: { phase: "error", error: "provider startup failed" }, expected: /provider startup failed/ },
  ]) {
    const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
    const { host } = await startDelegatedHost(runtime);
    const sending = host.send({ text: `Fail before acceptance: ${terminal.name}` });
    await until(() => request(runtime.link, "send"), "the send request");
    const sendReq = request(runtime.link, "send");
    runtime.link.push([
      { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: `user-${terminal.name}`, kind: "user", text: `Fail before acceptance: ${terminal.name}`, source: "composer", ts: 20 }] },
      { t: "patch", seq: 2, state: terminal.state },
      { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
    ]);
    const outcome = await settleWithin(sending, `${terminal.name} before acceptance`);
    assert.equal(outcome.state, "rejected", `${terminal.name} before acceptance rejects`);
    assert.match(outcome.error.message, terminal.expected);
    host.close();
  }
});

test("an error-only assistant item does not falsely accept a pending send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Reject without accepting" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-error-only", kind: "user", text: "Reject without accepting", source: "composer", ts: 21 }] },
    { t: "patch", seq: 2, state: { phase: "error", error: "host failed" }, upsert: [{ id: "assistant-error-only", kind: "assistant", text: "", streaming: false, stopReason: "error", error: "provider failed" }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const outcome = await settleWithin(sending, "an error-only assistant item");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /provider failed/, "the assistant item's non-empty error is the most specific failure");
  host.close();
});

test("provider output before a pending ACK settles the send when the ACK arrives", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Output before pending ACK" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-before-ack", kind: "user", text: "Output before pending ACK", source: "composer", ts: 23 }] },
    { t: "patch", seq: 2, state: { phase: "working" }, upsert: [{ id: "assistant-before-ack", kind: "assistant", text: "Accepted", streaming: true }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  const outcome = await settleWithin(sending, "provider output before the pending ACK");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  host.close();
});

test("a pending send rejects on bye before provider acceptance", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Bye before acceptance" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-bye", kind: "user", text: "Bye before acceptance", source: "composer", ts: 24 }] },
    { t: "bye", reason: "host shutdown" },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);

  const outcome = await settleWithin(sending, "bye before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /exited before accepting/);
  host.close();
});

test("a pending send rejects when the connection drops before provider output", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Disconnect before acceptance" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-disconnect", kind: "user", text: "Disconnect before acceptance", source: "composer", ts: 25 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  runtime.link.close();

  const outcome = await settleWithin(sending, "connection loss before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /before accepting/);
  host.close();
});

test("the real delegation controller settles dispatch on adapter acceptance and closes the socket", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const dispatch = controller.dispatch({ provider: "codex", text: "Delegate to the real adapter" });
  await until(() => request(runtime.link, "send"), "the controller's send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-controller", kind: "user", text: "Delegate to the real adapter", source: "composer", ts: 26 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  const beforeOutput = await observeWithin(dispatch, 20);
  assert.equal(beforeOutput.state, "pending", "the controller does not publish a run as active from optimistic working state");

  runtime.link.patch(2, { phase: "working" }, [{ id: "assistant-controller", kind: "assistant", text: "Working", streaming: true }]);
  const run = await settleWithin(dispatch, "controller dispatch on provider output");
  assert.equal(run.state, "fulfilled");
  assert.equal(run.value.status, "running");
  assert.equal(runtime.link.closed, false, "the accepted run keeps its event channel while active");
  const recipientId = `delegated:${run.value.sessionId}`;
  assert.deepEqual(controller.recipientState(recipientId).capabilities, { steer: false }, "the real controller starts from the host snapshot's default capability");
  runtime.link.patch(3, { capabilities: { steer: true } }, []);
  await until(() => controller.recipientState(recipientId).capabilities.steer, "the host steer capability to reach the controller");
  runtime.link.patch(4, { capabilities: { steer: false } }, []);
  await until(() => !controller.recipientState(recipientId).capabilities.steer, "the updated host capability to reach the controller");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
  assert.equal(runtime.link.closed, true, "closing the controller gracefully ends the delegated host client");
});

test("a real steer-capable host assigns one final answer to the merged run across ACK and echo orderings", async () => {
  for (const finalId of ["same-stream", "new-final"]) for (const disposition of ["queued", "started", "pending"])
    for (const ackFirst of [true, false]) for (const finalWithEcho of [true, false]) {
    const updates = [];
    const settled = [];
    const runtime = loadRuntime({
      config: config({ codex: "codex" }),
      agents: [{ key: "codex", installed: true }],
      linkRecords: [
        { t: "welcome", v: 1 },
        { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
      ],
    });
    const cx = fakeCx(runtime.clock);
    const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
    const controller = new DelegationController({ installedProviders: adapter.installedProviders, startHost: adapter.startHost,
      onRecipientSettled: (event) => settled.push(event), now: () => runtime.clock.value });
    const firstDispatch = controller.dispatch({ provider: "codex", text: "original" });
    const firstRun = controller.runs[0];
    await until(() => request(runtime.link, "send", 0), "the first send request");
    runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
    await firstDispatch;
    runtime.link.patch(1, { phase: "working" }, [
      { id: "steer-user-1", kind: "user", source: "composer", text: "original", ts: 1 },
      { id: "same-stream", kind: "assistant", text: "partial", streaming: true, ts: 2 },
    ]);
    await until(() => controller.recipientState(`delegated:${firstRun.sessionId}`).busy, "the first host turn to be busy");
    assert.equal(controller.recipientState(`delegated:${firstRun.sessionId}`).capabilities.steer, true);

    const secondDispatch = controller.dispatch({ sessionId: firstRun.sessionId, text: "steer prompt", mode: "auto" });
    await until(() => request(runtime.link, "send", 1), "the steer request");
    const secondRun = controller.runs[1];
    const answer = { id: finalId, kind: "assistant", text: "one merged answer", streaming: false, ts: 4 };
    const echo = { t: "patch", seq: 2, state: { phase: finalWithEcho ? "idle" : "working" }, upsert: [
      { id: "steer-user-2", kind: "user", source: "queued", text: "steer prompt", ts: 3 },
      ...(finalWithEcho ? [answer] : []),
    ] };
    const ack = { t: "res", id: request(runtime.link, "send", 1).id, ok: true, data: { disposition } };
    runtime.link.push(ackFirst ? [ack] : [echo]);
    if (ackFirst) runtime.link.push([echo]);
    else runtime.link.push([ack]);
    await secondDispatch;
    assert.ok(["running", "completed"].includes(secondRun.status), `the matching steer echo resolves the ${disposition} adapter ACK as accepted`);
    if (!finalWithEcho) {
      runtime.link.patch(3, { phase: "working" }, [answer]);
      runtime.link.patch(4, { phase: "idle" }, []);
    }
    await until(() => ["completed", "failed", "stopped"].includes(secondRun.status),
      `the merged steer run to settle (${finalId}/${disposition}/${ackFirst ? "ACK-first" : "echo-first"}/${finalWithEcho ? "final-with-echo" : "final-after-echo"})`);
    assert.equal(firstRun.steered, true, JSON.stringify(controller.runs.map(({ id, status, steered }) => ({ id, status, steered }))));
    assert.equal(firstRun.status, "stopped");
    assert.equal(secondRun.status, "completed");
    assert.equal(secondRun.result, "one merged answer");
    assert.equal(controller.runs.filter((run) => run.status === "completed" && run.result === "one merged answer").length, 1);
    assert.deepEqual(settled, [{ recipientId: `delegated:${firstRun.sessionId}`, runId: secondRun.id, status: "completed" }]);
    runtime.link.patch(finalWithEcho ? 3 : 5, { phase: "working" }, [{ id: `peek-${ackFirst}-${finalWithEcho}`, kind: "user", source: "external", text: "A new Peek turn", ts: 5 }]);
    await until(() => controller.runs.some((run) => run.external && run.text === "A new Peek turn"), "the next Peek turn to become an external run");
    const closing = controller.close();
    await until(() => request(runtime.link, "shutdown"), "the host shutdown request");
    runtime.link.respond(request(runtime.link, "shutdown").id);
    await closing;
  }
});

test("a steer candidate without its matching echo releases as queued at idle and cannot claim old output", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
    ],
  });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({ installedProviders: adapter.installedProviders, startHost: adapter.startHost, now: () => runtime.clock.value });
  const firstDispatch = controller.dispatch({ provider: "codex", text: "first" });
  const firstRun = controller.runs[0];
  await until(() => request(runtime.link, "send", 0), "the first send request");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  await firstDispatch;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "queued-user-first", kind: "user", source: "composer", text: "first" },
    { id: "queued-old-answer", kind: "assistant", text: "old partial", streaming: true },
  ]);
  await until(() => controller.recipientState(`delegated:${firstRun.sessionId}`).busy, "the first turn to be busy");
  const secondDispatch = controller.dispatch({ sessionId: firstRun.sessionId, text: "steer without echo", mode: "auto" });
  await until(() => request(runtime.link, "send", 1), "the steer request");
  const secondReq = request(runtime.link, "send", 1);
  runtime.link.respond(secondReq.id, { disposition: "queued" });
  runtime.link.patch(2, { phase: "idle" }, [{ id: "queued-old-answer", kind: "assistant", text: "old final", streaming: false }]);
  const secondRun = await settleWithin(secondDispatch, "a queued steer without an echo");
  assert.equal(secondRun.state, "fulfilled");
  assert.equal(secondRun.value.status, "starting", "without its prompt echo it remains an independent queued run");
  await until(() => firstRun.status === "completed", "the original turn to complete normally");
  assert.equal(firstRun.steered, false);
  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the host shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("a started steer ACK without an echo finishes at idle without taking the old answer", async () => {
  for (const disposition of ["started"]) {
    const updates = [];
    const runtime = loadRuntime({
      config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }],
      linkRecords: [
        { t: "welcome", v: 1 },
        { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
      ],
    });
    const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
    const original = host.send({ runId: `old-${disposition}`, text: "old prompt" });
    await until(() => request(runtime.link, "send", 0), `${disposition}: the original send`);
    runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
    assert.deepEqual(await original, { disposition: "started" });
    runtime.link.patch(1, { phase: "working" }, [
      { id: `old-user-${disposition}`, kind: "user", source: "composer", text: "old prompt" },
      { id: `old-answer-${disposition}`, kind: "assistant", text: "Old turn answer", streaming: true },
    ]);
    await until(() => updates.some(([id, update]) => id === `old-${disposition}` && update.streamText === "Old turn answer"),
      `${disposition}: the original turn is streaming`);

    const followUp = host.send({ runId: `new-${disposition}`, text: "follow up", mode: "auto" });
    await until(() => request(runtime.link, "send", 1), `${disposition}: the follow-up send`);
    runtime.link.respond(request(runtime.link, "send", 1).id, { disposition });
    assert.deepEqual(await followUp, { disposition });
    runtime.link.patch(2, { phase: "idle" }, [
      { id: `old-answer-${disposition}`, kind: "assistant", text: "Old turn answer", streaming: false },
    ]);

    await until(() => updates.some(([id, update]) => id === `old-${disposition}` && update.status === "completed")
      && updates.some(([id, update]) => id === `new-${disposition}` && update.status === "completed"),
    `${disposition}: both no-echo turns to finish at idle`);
    const oldResults = updates.filter(([id, update]) => id === `old-${disposition}` && update.status === "completed");
    const newResults = updates.filter(([id, update]) => id === `new-${disposition}` && update.status === "completed");
    assert.equal(oldResults.length, 1);
    assert.equal(oldResults[0][1].result, "Old turn answer");
    assert.equal(newResults.length, 1);
    assert.equal(newResults[0][1].result, null);
    assert.equal(newResults[0][1].noFinalReply, true);
    host.close();
  }
});

test("a rejected steer echo releases the original final", async () => {
  const updates = [];
  const runtime = loadRuntime({
    config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
    ],
  });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push({ ...update, runId }) });
  const original = host.send({ runId: "original", text: "original prompt" });
  await until(() => request(runtime.link, "send", 0), "the original send");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  await original;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "original-user", kind: "user", text: "original prompt", source: "composer" },
    { id: "original-answer", kind: "assistant", text: "original partial", streaming: true },
  ]);
  await new Promise((resolve) => setImmediate(resolve));

  const rejectedSteer = host.send({ runId: "rejected-steer", text: "steer that is rejected", mode: "auto" });
  await until(() => request(runtime.link, "send", 1), "the rejected steer send");
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "steer-user-rejected", kind: "user", text: "steer that is rejected", source: "queued" },
    { id: "original-answer", kind: "assistant", text: "original final", streaming: false },
  ]);
  runtime.link.respond(request(runtime.link, "send", 1).id, {}, false);
  assert.equal((await settleWithin(rejectedSteer, "a negative steer ACK")).state, "rejected");
  await until(() => updates.some((update) => update.runId === "original" && update.status === "completed"), "the original run to resume and finish");
  assert.equal(updates.filter((update) => update.runId === "original" && update.status === "completed").at(-1).result, "original final");
  assert.equal(updates.some((update) => update.runId === "rejected-steer" && update.status === "completed"), false);

  host.close();
});

test("DelegatedHost.send returns a pending ACK without claiming delivery", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  let resolveSend;
  const connection = {
    status: "connected", connects: 1, error: null,
    req: (op) => op === "send" ? new Promise((resolve) => { resolveSend = resolve; }) : Promise.resolve({}),
    close() {}, resync() {},
  };
  const host = new runtime.DelegatedHost({ cx: fakeCx(runtime.clock), connection, onUpdate() {} });
  host.record({ t: "snapshot", seq: 0, state: { phase: "working", capabilities: { steer: true } }, items: [
    { id: "direct-pending-stream", kind: "assistant", text: "Prior answer", streaming: true },
  ] });
  const sending = host.send({ runId: "direct-pending", text: "next", mode: "auto" });
  await until(() => resolveSend, "the direct send ACK callback");
  resolveSend({ disposition: "pending" });
  assert.deepEqual(await sending, { disposition: "pending" });
  assert.equal(host.runs[0].accepted, false, "the direct ACK promise does not imply the prompt was delivered");
  host.close();
});

test("the production handle keeps a bare pending steer ACK parked through empty idle until its echo", async () => {
  const settled = [];
  const runtime = loadRuntime({
    config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
    ],
  });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    onRecipientSettled: (event) => settled.push(event),
    now: () => runtime.clock.value,
  });
  const firstDispatch = controller.dispatch({ provider: "codex", text: "First", runId: "pending-old" });
  await until(() => request(runtime.link, "send", 0), "the first pending-handle send");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  const firstRun = await firstDispatch;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "pending-old-user", kind: "user", source: "composer", text: "First" },
    { id: "pending-old-final", kind: "assistant", text: "First answer", streaming: false },
  ]);
  await until(() => controller.recipientState(`delegated:${firstRun.sessionId}`).busy, "P1 to be working");

  const secondDispatch = controller.dispatch({ sessionId: firstRun.sessionId, text: "Second", mode: "auto", runId: "pending-new" });
  await until(() => request(runtime.link, "send", 1), "the second pending-handle send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "pending" });
  const beforeIdle = await observeWithin(secondDispatch, 20);
  assert.equal(beforeIdle.state, "pending", "the controller must wait for delivery evidence beyond the bare ACK");

  runtime.link.patch(2, { phase: "idle" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.runs.find((run) => run.id === "pending-new").status, "starting");
  assert.equal(controller.runs.find((run) => run.id === "pending-old").status, "completed");
  assert.equal(controller.runs.find((run) => run.id === "pending-old").result, "First answer");
  assert.deepEqual(settled, [{ recipientId: `delegated:${firstRun.sessionId}`, runId: "pending-old", status: "completed" }]);

  runtime.link.patch(3, { phase: "idle" }, [
    { id: "pending-new-user", kind: "user", source: "queued", text: "Second" },
    { id: "pending-new-final", kind: "assistant", text: "Second answer", streaming: false },
  ]);
  await until(() => controller.runs.find((run) => run.id === "pending-new").status === "completed",
    "the own echo and final to confirm and complete P2");
  const secondRun = await settleWithin(secondDispatch, "the controller send after own echo");
  assert.equal(secondRun.state, "fulfilled");
  assert.equal(controller.runs.find((run) => run.id === "pending-old").status, "completed");
  assert.equal(controller.runs.find((run) => run.id === "pending-new").result, "Second answer");
  assert.deepEqual(settled, [
    { recipientId: `delegated:${firstRun.sessionId}`, runId: "pending-old", status: "completed" },
    { recipientId: `delegated:${firstRun.sessionId}`, runId: "pending-new", status: "completed" },
  ]);
  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the pending echo host to shut down");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("a host rejection releases only its pending steer wait and lets the prior run continue", async () => {
  const settled = [];
  const runtime = loadRuntime({
    config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: true } }, items: [] },
    ],
  });
  runtime.link.onSend = (record) => {
    if (record.t !== "req") return;
    if (record.op === "attach_image") runtime.link.respond(record.id, { path: "/app/data/attached/pending-rejected.png" });
    if (record.op === "detach_image") runtime.link.respond(record.id, {});
  };
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    onRecipientSettled: (event) => settled.push(event),
    now: () => runtime.clock.value,
  });
  const firstDispatch = controller.dispatch({ provider: "codex", text: "First", runId: "reject-old" });
  await until(() => request(runtime.link, "send", 0), "the first rejection fixture send");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "started" });
  const firstRun = await firstDispatch;
  runtime.link.patch(1, { phase: "working" }, [
    { id: "reject-old-user", kind: "user", source: "composer", text: "First" },
    { id: "reject-old-stream", kind: "assistant", text: "First is continuing", streaming: true },
  ]);
  await until(() => controller.recipientState(`delegated:${firstRun.sessionId}`).busy, "the prior turn to be working");

  const secondDispatch = controller.dispatch({
    sessionId: firstRun.sessionId, text: "Rejected prompt", images: ["/tmp/pending-rejected.png"], mode: "auto", runId: "reject-new",
  });
  await until(() => request(runtime.link, "send", 1), "the pending rejected send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "pending" });
  assert.equal((await observeWithin(secondDispatch, 20)).state, "pending");
  runtime.link.patch(2, { phase: "working" }, [
    { id: "reject-notice", kind: "notice", source: "host", level: "error", text: "codex rejected the message: no take" },
  ]);
  await assert.rejects(secondDispatch, /codex rejected the message: no take/);
  await until(() => request(runtime.link, "detach_image"), "the rejected pending image copy to detach");
  assert.deepEqual(runtime.link.sent.filter((record) => record.t === "req" && record.op === "detach_image")
    .map((record) => record.path), ["/app/data/attached/pending-rejected.png"]);
  assert.equal(controller.runs.find((run) => run.id === "reject-new").status, "failed");
  assert.equal(controller.runs.find((run) => run.id === "reject-old").status, "running");

  runtime.link.patch(3, { phase: "idle" }, [
    { id: "reject-old-stream", kind: "assistant", text: "First completed", streaming: false },
  ]);
  await until(() => controller.runs.find((run) => run.id === "reject-old").status === "completed",
    "the prior run to finish after the other prompt was rejected");
  assert.equal(controller.runs.find((run) => run.id === "reject-old").result, "First completed");
  assert.deepEqual(settled.map(({ runId, status }) => [runId, status]), [
    ["reject-new", "failed"], ["reject-old", "completed"],
  ]);
  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the rejected prompt host to shut down");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("a provider assistant error overrides a generic host error after acceptance", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Run and fail with detail" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-fail-detail", kind: "user", text: "Run and fail with detail", source: "composer", ts: 22 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "working" }, [{ id: "assistant-fail-detail", kind: "assistant", text: "Started", streaming: true }]);
  const outcome = await settleWithin(sending, "provider acceptance before its failure");
  assert.equal(outcome.state, "fulfilled");

  runtime.link.patch(3, { phase: "error", error: "generic host failure" }, [
    { id: "assistant-fail-detail", kind: "assistant", text: "Started", streaming: false, stopReason: "error", error: "specific provider failure" },
  ]);
  await until(() => updates.some((update) => update.status === "failed"), "the assistant error update");
  assert.deepEqual(updates.at(-1), { status: "failed", error: "specific provider failure", result: "Started" });
  host.close();
});

test("provider output in a snapshot settles a pending send without another patch", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "Snapshot has provider output" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
    { t: "snapshot", seq: 2, state: { phase: "working" }, items: [
      { id: "user-snapshot", kind: "user", text: "Snapshot has provider output", source: "composer", ts: 27 },
      { id: "thinking-snapshot", kind: "thinking", text: "Inspecting the request", streaming: true },
    ] },
  ]);

  const outcome = await settleWithin(sending, "provider output carried by a snapshot");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(outcome.value, { disposition: "pending" });
  host.close();
});

test("an error notice followed by idle rejects a pending send without accepting it", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  const sending = host.send({ text: "No output after the rejection" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [{ id: "user-notice-fail", kind: "user", text: "No output after the rejection", source: "composer", ts: 28 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "idle" }, [{ id: "notice-rejection", kind: "notice", level: "error", text: "provider refused the prompt" }]);

  const outcome = await settleWithin(sending, "an error notice and idle state before acceptance");
  assert.equal(outcome.state, "rejected");
  assert.match(outcome.error.message, /provider refused the prompt/);
  host.close();
});

test("images are attached through Connection before their returned paths are sent", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  let attachReq;
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") attachReq = record;
  };
  const sending = host.send({ text: "What is in this?", images: ["/tmp/screenshot.png"] });
  await until(() => request(runtime.link, "attach_image"), "the image attach request");
  runtime.link.patch(1, { phase: "working" }, [
    { id: "tool-during-attach", kind: "tool", title: "Prior tool", status: "running" },
  ]);
  const beforeSend = await observeWithin(sending, 20);
  assert.equal(beforeSend.state, "pending", "provider output while attaching an image cannot accept a send that has not been emitted");
  assert.equal(updates.some((update) => update.status === "running"), false);

  runtime.link.respond(attachReq.id, { path: "/app/data/attached/screenshot.png" });
  await until(() => request(runtime.link, "send"), "the send request after image attach");
  const sendReq = request(runtime.link, "send");
  assert.deepEqual(runtime.link.sent.find((record) => record.op === "attach_image"), {
    t: "req", id: "m1", op: "attach_image", path: "/tmp/screenshot.png",
  });
  assert.deepEqual(sendReq.images, ["/app/data/attached/screenshot.png"]);
  runtime.link.push([
    { t: "patch", seq: 2, state: { phase: "working" }, upsert: [
      { id: "tool-during-attach", kind: "tool", title: "Prior tool updated", status: "running" },
    ] },
    { t: "patch", seq: 3, state: { phase: "working" }, upsert: [
      { id: "tool-after-send", kind: "tool", title: "Inspect attached image", status: "running" },
    ] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "started" } },
  ]);
  assert.deepEqual(await sending, { disposition: "started" });
  assert.deepEqual(updates, [{
    status: "running",
    progress: "Inspect attached image",
    processItems: [{ id: "tool-after-send", kind: "tool", title: "Inspect attached image", status: "running" }],
    lastEventAt: 1_800,
  }], "only fresh post-send activity is included once when the prompt is accepted");
  host.close();
});

test("removing an image-only optimistic prompt rejects its pending send", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  runtime.link.onSend = (record) => {
    if (record.t === "req" && record.op === "attach_image") runtime.link.respond(record.id, { path: "/app/data/attached/only-image.png" });
    if (record.t === "req" && record.op === "detach_image") runtime.link.respond(record.id, {});
  };
  const sending = host.send({ text: "", images: ["/tmp/only-image.png"] });
  await until(() => request(runtime.link, "send"), "the image-only send request");
  const sendReq = request(runtime.link, "send");
  assert.deepEqual({ text: sendReq.text, images: sendReq.images }, { text: "", images: ["/app/data/attached/only-image.png"] });
  const user = {
    id: "user-image-only", kind: "user", text: "", source: "composer", ts: 13,
    imagePaths: ["/app/data/attached/only-image.png"], images: 1,
  };
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [user] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(2, { phase: "idle" }, [], [user.id]);
  const outcome = await settleWithin(sending, "a removed image-only pending prompt");
  assert.equal(outcome.state, "rejected");
  assert.equal(request(runtime.link, "detach_image")?.path, "/app/data/attached/only-image.png");
  host.close();
});

test("stopping a pending delegated run sends abort and releases its pending send after the abort ack", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const requests = [];
  const connection = {
    status: "connected", connects: 1, error: null,
    req: (op, args) => new Promise((resolve, reject) => requests.push({ op, args, resolve, reject })),
    close() {}, resync() {},
  };
  const host = new runtime.DelegatedHost({ cx: fakeCx(runtime.clock), connection, onUpdate() {} });
  host.record({ t: "snapshot", seq: 0, state: { phase: "idle" }, items: [] });
  const sending = host.send({ text: "Stop me" });
  await until(() => requests.find((item) => item.op === "send"), "the send request");
  host.record({ t: "patch", seq: 1, state: { phase: "idle" }, upsert: [
    { id: "user-stop", kind: "user", text: "Stop me", source: "composer", ts: 12 },
  ] });
  requests.find((item) => item.op === "send").resolve({ disposition: "pending" });
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = host.stop();
  await until(() => requests.find((item) => item.op === "abort"), "the abort request");
  const abortReq = requests.find((item) => item.op === "abort");
  abortReq.resolve({ aborted: true });
  assert.deepEqual(await stopping, { aborted: true });
  assert.deepEqual(await sending, { disposition: "pending" });
  host.close();
});

test("a rejected abort can be retried without losing the delegated run", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update) => updates.push(update) });
  const sending = host.send({ text: "Keep running after abort is refused" });
  await until(() => request(runtime.link, "send"), "the send request");
  const sendReq = request(runtime.link, "send");
  runtime.link.push([
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [{ id: "user-retry-stop", kind: "user", text: "Keep running after abort is refused", source: "composer", ts: 16 }] },
    { t: "res", id: sendReq.id, ok: true, data: { disposition: "pending" } },
  ]);
  await new Promise((resolve) => setImmediate(resolve));

  const firstStop = host.stop();
  await until(() => request(runtime.link, "abort", 0), "the first abort request");
  const firstAbort = request(runtime.link, "abort", 0);
  runtime.link.push([{ t: "res", id: firstAbort.id, ok: false, error: "abort refused" }]);
  await assert.rejects(firstStop, /abort refused/);

  runtime.link.patch(2, { phase: "working" }, [
    { id: "tool-after-abort", kind: "tool", title: "Continue working", status: "running" },
  ]);
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "answer-after-abort", kind: "assistant", text: "Completed after the refused abort", streaming: false },
  ]);
  const outcome = await settleWithin(sending, "the run after an abort refusal");
  assert.equal(outcome.state, "fulfilled");
  assert.deepEqual(
    { status: updates.at(-1).status, result: updates.at(-1).result },
    { status: "completed", result: "Completed after the refused abort" },
  );
  assert.ok(Number.isFinite(updates.at(-1).durationMs), "the finished turn reports its duration too");

  const secondStop = host.stop();
  await until(() => request(runtime.link, "abort", 1), "the retry abort request");
  const secondAbort = request(runtime.link, "abort", 1);
  runtime.link.respond(secondAbort.id, { aborted: true });
  assert.deepEqual(await secondStop, { aborted: true });
  assert.equal(runtime.link.sent.filter((record) => record.t === "req" && record.op === "abort").length, 2);
  host.close();
});

test("a refused Stop leaves a Peek turn live and lets its later reply complete", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-peek-refused-stop", kind: "user", text: "Continue the check", source: "composer", ts: 15 },
    { id: "assistant-peek-refused-stop", kind: "assistant", text: "Still checking", streaming: true, ts: 16 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;

  const stopping = host.stop();
  await until(() => request(runtime.link, "abort"), "the abort request");
  const abort = request(runtime.link, "abort");
  assert.equal(updates.some(([id, update]) => id === runId && update.status === "stopped"), false,
    "Stop stays pending until the host accepts the abort");
  runtime.link.push([{ t: "res", id: abort.id, ok: false, error: "abort refused" }]);
  await assert.rejects(stopping, /abort refused/);

  runtime.link.patch(2, { phase: "working" }, [
    { id: "tool-peek-after-refusal", kind: "tool", title: "Continue checking", status: "running" },
  ]);
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "answer-peek-after-refusal", kind: "assistant", text: "The check passed", streaming: false, ts: 17 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status === "completed"), "the Peek answer after Stop was refused");
  assert.equal(updates.some(([id, update]) => id === runId && update.status === "stopped"), false,
    "a rejected abort does not settle the external turn as stopped");
  host.close();
});

test("a queued follow-up ignores the previous run's output until its own turn starts", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending1 = host.send({ runId: "run-1", text: "first" });
  await until(() => request(runtime.link, "send", 0), "the first send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "u1", kind: "user", text: "first", source: "composer", ts: 1 },
      { id: "a1", kind: "assistant", text: "first answer", streaming: true, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await sending1, { disposition: "started" });

  const sending2 = host.send({ runId: "run-2", text: "follow up", mode: "followUp" });
  await until(() => request(runtime.link, "send", 1), "the queued follow-up send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "queued" });
  assert.deepEqual(await sending2, { disposition: "queued" });
  const waitingUpdates = updates.filter(([id]) => id === "run-2").map(([, update]) => update);
  assert.equal(waitingUpdates.at(-1)?.progress, "Waiting for previous turn…",
    "a queued run shows why it is still starting before its own turn begins");
  assert.equal(waitingUpdates.some((update) => update.status === "running"), false,
    "the waiting pulse does not claim the queued prompt was accepted");
  assert.equal(waitingUpdates.some((update) => update.processItems?.length), false,
    "the queued run cannot inherit the preceding run's process items");

  runtime.link.patch(2, { phase: "working" }, [
    { id: "a1", kind: "assistant", text: "first answer", streaming: false, ts: 3 },
  ]);
  runtime.link.patch(3, { phase: "idle" }, []);
  await until(() => updates.some(([id, update]) => id === "run-1" && (update.status === "completed" || update.status === "failed")), "run 1 to finish");

  const beforeOwnTurn = updates.filter(([id]) => id === "run-2");
  assert.equal(beforeOwnTurn.some(([, update]) => update.status === "running"), false,
    "the previous run's output must not start a queued follow-up");
  assert.equal(beforeOwnTurn.some(([, update]) => update.status === "completed"), false,
    "the previous run's turn must not complete a queued follow-up");

  runtime.link.patch(4, { phase: "working" }, [
    { id: "u2", kind: "user", text: "follow up", source: "composer", ts: 4 },
    { id: "a2", kind: "assistant", text: "follow up answer", streaming: true, ts: 5 },
  ]);
  runtime.link.patch(5, { phase: "idle" }, [
    { id: "a2", kind: "assistant", text: "follow up answer", streaming: false, ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-2" && update.status === "completed"), "run 2 to finish on its own turn");
  const finished = updates.find(([id, update]) => id === "run-2" && update.status === "completed");
  assert.match(String(finished[1].result), /follow up answer/);
  host.close();
});

test("a Host-held queued turn settles with no body after busy, or from its own fast final", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const noBody = host.send({ runId: "queued-no-body", text: "queued work" });
  await until(() => request(runtime.link, "send", 0), "the queued no-body send");
  runtime.link.respond(request(runtime.link, "send", 0).id, { disposition: "queued" });
  assert.deepEqual(await noBody, { disposition: "queued" });
  runtime.link.patch(1, { phase: "working" }, [
    { id: "queued-no-body-user", kind: "user", source: "queued", text: "queued work" },
  ]);
  runtime.link.patch(2, { phase: "idle" });
  await until(() => updates.some(([id, update]) => id === "queued-no-body" && update.status === "completed"),
    "the queued no-body turn to settle after its own busy phase");
  const noBodyResult = updates.find(([id, update]) => id === "queued-no-body" && update.status === "completed")[1];
  assert.equal(noBodyResult.noFinalReply, true);
  assert.equal(noBodyResult.result, null);

  const fast = host.send({ runId: "queued-fast", text: "queued fast work" });
  await until(() => request(runtime.link, "send", 1), "the queued fast send");
  runtime.link.respond(request(runtime.link, "send", 1).id, { disposition: "queued" });
  assert.deepEqual(await fast, { disposition: "queued" });
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "queued-fast-user", kind: "user", source: "queued", text: "queued fast work" },
    { id: "queued-fast-final", kind: "assistant", text: "fast queued answer", streaming: false },
  ]);
  await until(() => updates.some(([id, update]) => id === "queued-fast" && update.status === "completed"),
    "the queued fast final to settle without a busy phase");
  assert.equal(updates.find(([id, update]) => id === "queued-fast" && update.status === "completed")[1].result,
    "fast queued answer");
  host.close();
});

test("an adjacent queued turn cannot lend its final answer to a no-final tool turn", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const requests = [];
  const cx = fakeCx(runtime.clock);
  const connection = {
    status: "connected", connects: 1, error: null,
    req: (op, data) => new Promise((resolve, reject) => requests.push({ op, data, resolve, reject })),
    close() {}, resync() {},
  };
  const host = new runtime.DelegatedHost({ cx, connection, onUpdate: (update, runId) => updates.push([runId, update]) });
  const first = host.send({ runId: "adjacent-a", text: "inspect first" });
  await until(() => requests[0], "the first adjacent send");
  requests[0].resolve({ disposition: "started" });
  assert.deepEqual(await first, { disposition: "started" });
  host.record({ t: "patch", seq: 1, state: { phase: "working" }, upsert: [
    { id: "adjacent-a-user", kind: "user", source: "composer", text: "inspect first" },
    { id: "adjacent-a-progress", kind: "assistant", text: "Checking files", streaming: true },
  ] });

  const second = host.send({ runId: "adjacent-b", text: "inspect second", mode: "followUp" });
  await until(() => requests[1], "the queued adjacent send");
  requests[1].resolve({ disposition: "queued" });
  assert.deepEqual(await second, { disposition: "queued" });

  host.record({ t: "patch", seq: 2, state: { phase: "working" }, upsert: [
    { id: "adjacent-a-tool", kind: "tool", title: "Read", status: "completed" },
  ] });
  host.record({ t: "patch", seq: 3, state: { phase: "idle" } });
  // These records run before the 50 ms completion task for A gets a chance to
  // drain, including B's own working-to-idle quick final.
  host.record({ t: "patch", seq: 4, state: { phase: "working" }, upsert: [
    { id: "adjacent-b-user", kind: "user", source: "queued", text: "inspect second" },
    { id: "adjacent-b-final", kind: "assistant", text: "Second answer only", streaming: false },
  ] });
  host.record({ t: "patch", seq: 5, state: { phase: "idle" } });

  await until(() => updates.some(([id, update]) => id === "adjacent-a" && update.status === "completed")
    && updates.some(([id, update]) => id === "adjacent-b" && update.status === "completed"),
  "both adjacent turns to settle");
  const aResults = updates.filter(([id, update]) => id === "adjacent-a" && update.status === "completed").map(([, update]) => update);
  const bResults = updates.filter(([id, update]) => id === "adjacent-b" && update.status === "completed").map(([, update]) => update);
  assert.equal(aResults.length, 1, "A settles once");
  assert.equal(aResults[0].noFinalReply, true);
  assert.equal(aResults[0].result, null);
  assert.equal(bResults.length, 1, "B settles once");
  assert.equal(bResults[0].result, "Second answer only");
  host.close();
});

test("consecutive Host-held queued siblings take one busy turn each even with identical prompts", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const first = host.send({ runId: "same-1", text: "same prompt" });
  await until(() => request(runtime.link, "send", 0), "the first send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "same-u1", kind: "user", text: "same prompt", source: "composer", ts: 1 },
      { id: "same-a1", kind: "assistant", text: "first answer", streaming: true, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await first, { disposition: "started" });

  const second = host.send({ runId: "same-2", text: "same prompt", mode: "followUp" });
  const third = host.send({ runId: "same-3", text: "same prompt", mode: "followUp" });
  await until(() => request(runtime.link, "send", 1) && request(runtime.link, "send", 2), "both follow-up sends");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 1).id, ok: true, data: { disposition: "queued" } },
    { t: "res", id: request(runtime.link, "send", 2).id, ok: true, data: { disposition: "queued" } },
  ]);
  assert.deepEqual(await second, { disposition: "queued" });
  assert.deepEqual(await third, { disposition: "queued" });

  runtime.link.patch(2, { phase: "idle" }, [
    { id: "same-a1", kind: "assistant", text: "first answer", streaming: false, ts: 3 },
  ]);
  await until(() => updates.some(([id, update]) => id === "same-1" && update.status === "completed"), "the first run to finish");
  assert.equal(updates.some(([id, update]) => ["same-2", "same-3"].includes(id) && update.status), false,
    "a queued sibling cannot borrow the first run's terminal evidence");

  runtime.link.patch(3, { phase: "working" }, [
    { id: "same-u2", kind: "user", text: "same prompt", source: "queued", ts: 4 },
    { id: "same-a2", kind: "assistant", text: "second answer", streaming: true, ts: 5 },
  ]);
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "same-a2", kind: "assistant", text: "second answer", streaming: false, ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === "same-2" && update.status === "completed"), "the second run to finish");
  assert.equal(updates.some(([id, update]) => id === "same-3" && update.status), false,
    "the second run's output does not release or complete the third run");

  runtime.link.patch(5, { phase: "working" }, [
    { id: "same-u3", kind: "user", text: "same prompt", source: "queued", ts: 7 },
    { id: "same-a3", kind: "assistant", text: "third answer", streaming: true, ts: 8 },
  ]);
  runtime.link.patch(6, { phase: "idle" }, [
    { id: "same-a3", kind: "assistant", text: "third answer", streaming: false, ts: 9 },
  ]);
  await until(() => updates.some(([id, update]) => id === "same-3" && update.status === "completed"), "the third run to finish");

  for (const [id, answer] of [["same-2", "second answer"], ["same-3", "third answer"]]) {
    const statuses = updates.filter(([runId, update]) => runId === id && update.status);
    assert.deepEqual(statuses.map(([, update]) => update.status), ["running", "completed"],
      `${id} is accepted and settled once on its own Host turn`);
    assert.match(String(statuses.at(-1)[1].result), new RegExp(answer));
  }
  host.close();
});

test("a warm session's later run never steals the previous run's assistant result", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending1 = host.send({ runId: "run-1", text: "answer me" });
  await until(() => request(runtime.link, "send", 0), "the first send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "u1", kind: "user", text: "answer me", source: "composer", ts: 1 },
      { id: "a1", kind: "assistant", text: "first answer", streaming: true, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await sending1, { disposition: "started" });
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "a1", kind: "assistant", text: "first answer", streaming: false, ts: 3 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-1" && update.status === "completed"), "run 1 to finish");

  const sending2 = host.send({ runId: "run-2", text: "just a tool, no answer" });
  await until(() => request(runtime.link, "send", 1), "the second send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 1).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 3, state: { phase: "working" }, upsert: [
      { id: "u2", kind: "user", text: "just a tool, no answer", source: "composer", ts: 4 },
      { id: "tool-2", kind: "tool", title: "Read src/main.js", status: "running", ts: 5 },
    ] },
  ]);
  assert.deepEqual(await sending2, { disposition: "started" });
  runtime.link.patch(4, { phase: "idle" }, [
    { id: "tool-2", kind: "tool", title: "Read src/main.js", status: "completed", ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-2" && update.status === "completed"), "run 2 to finish");

  const finished = updates.find(([id, update]) => id === "run-2" && update.status === "completed");
  assert.equal(finished[1].result, null, "a tool-only turn must not carry the previous turn's assistant answer");
  host.close();
});

test("a completed Delegation Run returns every assistant segment after the final tool, not earlier progress", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending = host.send({ runId: "run-final-segment", text: "inspect and answer" });
  await until(() => request(runtime.link, "send", 0), "the final-segment send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "user-final-segment", kind: "user", source: "composer", text: "inspect and answer", ts: 1 },
      { id: "progress-before-tool", kind: "assistant", text: "I will inspect the repository.", streaming: false, ts: 2 },
      { id: "tool-final-segment", kind: "tool", title: "Read files", status: "completed", ts: 3 },
    ] },
  ]);
  await sending;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "answer-part-1", kind: "assistant", text: "The first answer paragraph.", blocks: [{ type: "markdown", text: "The first answer paragraph." }], streaming: false, ts: 4 },
    { id: "answer-status", kind: "notice", level: "info", text: "Request finished", ts: 5 },
    { id: "answer-part-2", kind: "assistant", text: "  The second answer paragraph.", streaming: false, ts: 6 },
    { id: "tool-final-segment", kind: "tool", title: "Read files", status: "completed", ts: 3 },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-final-segment" && update.status === "completed"), "the final answer to settle");
  const completed = updates.find(([id, update]) => id === "run-final-segment" && update.status === "completed")[1];
  assert.equal(completed.result, "The first answer paragraph.\n\n  The second answer paragraph.",
    "late tool status refreshes do not reset the answer and Markdown indentation stays intact");
  assert.equal(completed.blocks, undefined, "mixed rich and plain segments fall back to the complete Markdown body");
  assert.equal(completed.result.includes("I will inspect"), false, "pre-tool progress never enters the result sent back to the parent");
  host.close();
});

test("assistant progress is excluded from handoff and a marked final answer keeps its full tail", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending = host.send({ runId: "run-phase-boundary", text: "inspect and answer" });
  await until(() => request(runtime.link, "send", 0), "the phase-boundary send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "user-phase-boundary", kind: "user", source: "composer", text: "inspect and answer" },
      { id: "commentary-phase", kind: "assistant", phase: "commentary", text: "I will inspect the repository.", streaming: false },
      { id: "tool-phase-boundary", kind: "tool", title: "Read files", status: "completed" },
      { id: "tool-use-phase", kind: "assistant", stopReason: "toolUse", text: "Searching now.", streaming: false },
    ] },
  ]);
  await sending;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "answer-phase-1", kind: "assistant", phase: "final_answer", text: "The complete answer.", blocks: [{ type: "markdown", text: "The complete answer." }], streaming: false },
    { id: "answer-phase-2", kind: "assistant", text: "A second complete paragraph.", blocks: [{ type: "markdown", text: "A second complete paragraph." }], streaming: false },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-phase-boundary" && update.status === "completed"), "the marked final answer to settle");
  const completed = updates.find(([id, update]) => id === "run-phase-boundary" && update.status === "completed")[1];
  assert.equal(completed.result, "The complete answer.\n\nA second complete paragraph.");
  assert.deepEqual(completed.blocks, [
    { type: "markdown", text: "The complete answer." },
    { type: "markdown", text: "A second complete paragraph." },
  ], "every rich final segment keeps its blocks");
  assert.equal(completed.result.includes("I will inspect"), false);
  assert.equal(completed.result.includes("Searching now"), false);
  host.close();
});

test("a progress-only turn settles with no handoff result and keeps the last assistant text as partial", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending = host.send({ runId: "run-progress-only", text: "inspect" });
  await until(() => request(runtime.link, "send", 0), "the progress-only send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [
      { id: "user-progress-only", kind: "user", source: "composer", text: "inspect" },
      { id: "commentary-only", kind: "assistant", phase: "commentary", text: "I found a likely cause.", streaming: true },
    ] },
  ]);
  await sending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.some(([id, update]) => id === "run-progress-only" && update.status === "completed"), false,
    "a live progress fragment cannot settle the turn while the host is idle");
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "tool-use-only", kind: "assistant", stopReason: "toolUse", text: "Checking one more file.", streaming: false },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-progress-only" && update.status === "completed"), "the progress-only turn to settle");
  const completed = updates.find(([id, update]) => id === "run-progress-only" && update.status === "completed")[1];
  assert.equal(completed.result, null, "progress must not become the result handed back to the Primary Chat");
  assert.equal(completed.noFinalReply, true);
  assert.equal(completed.partial, "Checking one more file.", "partial keeps the latest assistant text");
  host.close();
});

test("settled commentary before a tool boundary cannot finish a turn as its answer", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  const sending = host.send({ runId: "run-commentary-tool", text: "inspect" });
  await until(() => request(runtime.link, "send", 0), "the commentary/tool-boundary send");
  runtime.link.push([
    { t: "res", id: request(runtime.link, "send", 0).id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "working" }, upsert: [
      { id: "user-commentary-tool", kind: "user", source: "composer", text: "inspect" },
      { id: "commentary-before-tool", kind: "assistant", phase: "commentary", text: "I found a likely cause.", streaming: false },
    ] },
  ]);
  await sending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.some(([id, update]) => id === "run-commentary-tool" && update.status === "completed"), false,
    "settled commentary during a working phase is not a final result");

  runtime.link.patch(2, { phase: "working" }, [
    { id: "tool-after-commentary", kind: "tool", title: "Read", status: "running" },
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(updates.some(([id, update]) => id === "run-commentary-tool" && update.status === "completed"), false,
    "the tool boundary clears the earlier commentary as candidate answer content");

  runtime.link.patch(3, { phase: "idle" }, [
    { id: "tool-after-commentary", kind: "tool", title: "Read", status: "completed" },
  ]);
  await until(() => updates.some(([id, update]) => id === "run-commentary-tool" && update.status === "completed"), "the no-answer turn to settle after its tool");
  const completed = updates.find(([id, update]) => id === "run-commentary-tool" && update.status === "completed")[1];
  assert.equal(completed.result, null, "commentary before the last tool is not quoted as the result");
  assert.equal(completed.noFinalReply, true);
  assert.equal(completed.partial, "I found a likely cause.", "the latest text remains available as partial progress");
  host.close();
});

test("a Peek completion keeps the whole answer after the last tool and omits earlier progress", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-peek-tool", kind: "user", source: "composer", text: "Inspect and explain", ts: 1 },
    { id: "peek-progress", kind: "assistant", text: "I will inspect first.", streaming: false, ts: 2 },
    { id: "peek-tool", kind: "tool", title: "Read files", status: "completed", ts: 3 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "peek-answer-1", kind: "assistant", text: "First complete paragraph.", streaming: false, ts: 4 },
    { id: "peek-status", kind: "notice", level: "info", text: "Still syncing", ts: 5 },
    { id: "peek-answer-2", kind: "assistant", text: "Second complete paragraph.", streaming: false, ts: 6 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status === "completed"), "the Peek reply to settle");
  const result = updates.find(([id, update]) => id === runId && update.status === "completed")[1].result;
  assert.equal(result, "First complete paragraph.\n\nSecond complete paragraph.");
  assert.equal(result.includes("I will inspect"), false);
  host.close();
});

test("a Peek turn with no post-tool answer reports No final reply and keeps progress separate", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-no-final", kind: "user", source: "composer", text: "Inspect" },
    { id: "progress-no-final", kind: "assistant", text: "I found a likely cause.", streaming: false },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "tool-no-final", kind: "tool", title: "Read", status: "completed" },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status === "completed"), "the no-final turn to settle");
  const settled = updates.find(([id, update]) => id === runId && update.status === "completed")[1];
  assert.equal(settled.result, null, "progress is never sent as the Auto handoff result");
  assert.equal(settled.noFinalReply, true);
  assert.equal(settled.partial, "I found a likely cause.", "the last readable segment stays available to the timeline");
  host.close();
});

// One accepted Delegation Run over the real adapter: the prompt is echoed by the
// host, then provider output accepts it. `seq` starts the patch sequence.
async function acceptDelegatedRun(controller, runtime, payload, seq = 1) {
  const sends = () => runtime.link.sent.filter((record) => record.t === "req" && record.op === "send");
  const before = sends().length;
  const dispatch = controller.dispatch(payload);
  await until(() => sends().length > before, "the delegated send request");
  runtime.link.push([
    { t: "patch", seq, state: { phase: "working" }, upsert: [{ id: `user-${seq}`, kind: "user", text: payload.text, source: "composer", ts: 20 + seq }] },
    { t: "res", id: sends()[before].id, ok: true, data: { disposition: "pending" } },
  ]);
  runtime.link.patch(seq + 1, { phase: "working" }, [{ id: `assistant-${seq}`, kind: "assistant", text: "Working", streaming: true }]);
  const outcome = await settleWithin(dispatch, "the accepted delegated run");
  assert.equal(outcome.state, "fulfilled", "the delegated host accepted the prompt");
  return outcome.value;
}

test("a delegated permission request blocks its card and its approval travels over the delegated socket", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const run = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "Find the parser" });

  runtime.link.patch(3, {
    dialog: {
      id: "dlg-1",
      method: "permission",
      title: "Run this command?",
      message: "rg -n parser src",
      choices: [
        { id: "allow", kind: "allow", label: "Allow once" },
        { id: "deny", kind: "deny", label: "Deny" },
      ],
    },
    dialogsPending: 1,
  });
  await until(() => controller.runs[0].dialog, "the permission dialog to reach the card");
  assert.deepEqual(controller.runs[0].dialog.choices.map((choice) => [choice.id, choice.kind, choice.label]), [
    ["allow", "allow", "Allow once"],
    ["deny", "deny", "Deny"],
  ], "the card renders the choices its delegated host actually offered");
  assert.deepEqual(controller.sessionState(run.sessionId).dialog, controller.runs[0].dialog);

  const answering = controller.answer(run.sessionId, { choice: "allow" });
  await until(() => request(runtime.link, "dialog_answer"), "the approval to reach the host");
  const answerReq = request(runtime.link, "dialog_answer");
  assert.deepEqual({ dialog: answerReq.dialog, choice: answerReq.choice, message: answerReq.message }, {
    dialog: "dlg-1", choice: "allow", message: undefined,
  }, "the inline Allow answers the host's own dialog id over its own socket");
  runtime.link.respond(answerReq.id);
  assert.equal(await answering, true);

  runtime.link.patch(4, { dialog: null, dialogsPending: 0 });
  await until(() => controller.runs[0].dialog === null, "the answered dialog to clear");
  assert.equal(controller.sessionState(run.sessionId).dialog, null, "the host cleared its dialog, and so does the card");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("the Peek dialog attaches to the very host the next Delegation Run is sent through", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const first = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "First" });
  const peek = await controller.peek(first.sessionId);

  // Herdr's Peek dialog is the chat view of this Delegated Session (its chat id)
  // attached to this terminal: one host, so its footer controls — model,
  // thinking level, permission mode — tune what later Delegation Runs get.
  assert.deepEqual(peek, { chat: first.sessionId, provider: "codex", terminal: "t-parent child" });
  const argv = runtime.started[0];
  assert.equal(argv[argv.indexOf("--name") + 1], peek.chat,
    "the host the Peek dialog attaches to is the session's own chat, not a new one");

  const second = await acceptDelegatedRun(controller, runtime, { sessionId: first.sessionId, text: "Second" }, 3);
  assert.equal(runtime.started.length, 1, "the later Delegation Run reuses the host the Peek dialog attaches to");
  assert.equal(second.terminal, peek.terminal);
  assert.equal((await controller.peek(first.sessionId)).terminal, peek.terminal);
  assert.equal(runtime.link.sent.filter((record) => record.t === "req" && record.op === "send").length, 2,
    "both runs travel over that one delegated host's socket");

  const closing = controller.close();
  await until(() => request(runtime.link, "shutdown"), "the graceful shutdown request");
  runtime.link.respond(request(runtime.link, "shutdown").id);
  await closing;
});

test("a delegated host that says bye while blocked leaves its card nothing to answer", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const cx = fakeCx(runtime.clock);
  const adapter = runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" });
  const controller = new DelegationController({
    installedProviders: adapter.installedProviders,
    startHost: adapter.startHost,
    now: () => runtime.clock.value,
  });
  const run = await acceptDelegatedRun(controller, runtime, { provider: "codex", text: "Ask me then die" });

  runtime.link.patch(3, {
    dialog: {
      id: "dlg-1",
      method: "permission",
      title: "Run this command?",
      choices: [
        { id: "allow", kind: "allow", label: "Allow once" },
        { id: "deny", kind: "deny", label: "Deny" },
      ],
    },
    dialogsPending: 1,
  });
  await until(() => run.dialog, "the permission dialog to reach the card");

  runtime.link.push([{ t: "bye", reason: "host shutdown" }]);
  await until(() => run.status === "stopped", "the run to record the host's exit");

  assert.equal(run.dialog, null, "a stopped card must not keep asking for an approval nobody can take");
  assert.equal(run.waiting, null);
  assert.equal(controller.sessionState(run.sessionId).dialog, null);
  assert.equal(controller.sessionState(run.sessionId).waiting, null);
  assert.equal(controller.sessionState(run.sessionId).terminal, null,
    "the dead host's address is forgotten, so the card can no longer point at it");
  await assert.rejects(controller.answer(run.sessionId, { choice: "allow" }), /not waiting for approval/);

  await controller.close();
  assert.equal(runtime.link.sent.some((record) => record.t === "req" && record.op === "shutdown"), false,
    "a host that already said bye needs no graceful shutdown request");
});

test("a stale chats/<id>.json never becomes the host just launched", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntries: [
      { chat: "chat-stale", pid: 40, port: 4000, token: "old", terminal: "t-old", startedAt: 1 },
      ...Array.from({ length: 8 }, () => (
        { chat: "chat-stale", pid: 41, port: 4171, token: "new", terminal: "t-parent child", startedAt: 2 }
      )),
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  const host = await adapter.startHost({ id: "chat-stale", provider: "codex", label: "codex #1", onUpdate() {} });

  assert.equal(host.address, "t-parent child", "the new terminal's entry wins over the leftover one");
  assert.equal(runtime.started.length, 1, "only one host was launched");
  host.close();
});

test("a host that never writes an entry naming its new terminal is refused", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntries: [
      { chat: "chat-ghost", pid: 40, port: 4000, token: "old", terminal: "t-old", startedAt: 1 },
      { chat: "chat-ghost", pid: 40, port: 4000, token: "old", startedAt: 1 },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  await assert.rejects(
    adapter.startHost({ id: "chat-ghost", provider: "codex", label: "codex #1", onUpdate() {} }),
    /did not become ready/,
    "an entry that neither names the terminal nor is fresh enough is not this host",
  );
  assert.ok(runtime.started.some((args) => args[0] === "kill"), "the refused terminal is killed");
});

test("a host reports itself alive until it says bye", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime);
  assert.equal(host.isAlive(), true);

  runtime.link.push([{ t: "bye", reason: "host shutdown" }]);
  await until(() => !host.isAlive(), "the host's exit to be observed");
});

test("a very fast answer completes a Delegation Run without an observed working frame", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });
  const sending = host.send({ runId: "run-fast", text: "Answer immediately" });
  await until(() => request(runtime.link, "send"), "the fast send request");

  runtime.link.push([
    { t: "res", id: request(runtime.link, "send").id, ok: true, data: { disposition: "started" } },
    { t: "patch", seq: 1, state: { phase: "idle" }, upsert: [
      { id: "assistant-fast", kind: "assistant", text: "Already done", streaming: false, ts: 2 },
    ] },
  ]);
  assert.deepEqual(await sending, { disposition: "started" });
  await until(() => updates.some(([id, update]) => id === "run-fast" && update.status === "completed"),
    "a final answer without a busy frame to complete the run");
  assert.equal(updates.find(([id, update]) => id === "run-fast" && update.status === "completed")[1].result,
    "Already done");
  host.close();
});

test("a turn started from the Peek dialog is announced as a new Delegation Run", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-peek", kind: "user", source: "composer", text: "Continue from Peek", ts: 10 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"),
    "the Peek-started turn to be announced");
  const start = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1];
  assert.equal(start.text, "Continue from Peek");
  assert.equal(start.progress, "Working…");
  const runId = start.runId;

  runtime.link.patch(2, { phase: "working" }, [
    { id: "assistant-peek", kind: "assistant", text: "Reading src/main.js", streaming: true, ts: 11 },
  ]);
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "assistant-peek", kind: "assistant", text: "The Peek answer", streaming: false, ts: 12 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status === "completed"),
    "the Peek turn to settle on its own answer");
  assert.equal(updates.find(([id, update]) => id === runId && update.status === "completed")[1].result,
    "The Peek answer");
  assert.equal(runtime.link.sent.some((record) => record.t === "req" && record.op === "send"), false,
    "a Peek turn is not sent through the delegated controller again");
  host.close();
});

test("a Peek turn's completion reports the model, its duration and its rich blocks", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working", model: { provider: "codex", id: "gpt-5" } }, [
    { id: "user-rich", kind: "user", source: "composer", text: "Give me the answer", ts: 10 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to announce");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;

  const blocks = [{ type: "markdown", text: "The answer", }, { type: "code", lang: "js", code: "x()" }];
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "assistant-rich", kind: "assistant", text: "The answer", blocks, streaming: false, ts: 12 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status === "completed"), "the Peek turn to settle");

  const completed = updates.find(([id, update]) => id === runId && update.status === "completed")[1];
  assert.equal(completed.result, "The answer");
  assert.deepEqual(completed.blocks, blocks, "a finished Peek turn keeps the answer's rich blocks");
  assert.equal(completed.model, "codex/gpt-5", "the model that answered rides the completion");
  assert.ok(Number.isFinite(completed.durationMs) && completed.durationMs >= 0, "so does the turn's own duration");
  host.close();
});

test("progressOf says Thinking… while a thinking item streams", () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }) });
  assert.equal(runtime.progressOf({ state: { phase: "working" }, items: [{ id: "th", kind: "thinking", streaming: true }] }), "Thinking…");
  assert.equal(runtime.progressOf({ state: { phase: "working" }, items: [{ id: "th", kind: "thinking", streaming: false }] }), "Working…",
    "a settled thinking item is not a pulse");
  assert.equal(runtime.progressOf({ state: { phase: "working" }, items: [{ id: "tool", kind: "tool", status: "running", title: "Read" }] }),
    "Read", "a live tool still outranks thinking");
  assert.equal(runtime.progressOf({ state: { phase: "working", thinking: "high" }, items: [] }), "Working…",
    "the selected thinking level is configuration, not evidence that this run is thinking now");
});

test("an older registry entry without a terminal is accepted only when it is fresh", async () => {
  const entry = { chat: "chat-legacy", pid: 42, port: 4271, token: "legacy", startedAt: 1_000 };
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntries: Array.from({ length: 8 }, () => ({ ...entry })),
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  const host = await adapter.startHost({ id: "chat-legacy", provider: "codex", label: "codex #1", onUpdate() {} });
  assert.equal(host.address, "t-parent child");
  host.close();
});

test("Peek-started turns settle as failed on error, stopped on abort, and pick up late user text", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  // Busy frame arrives before the echoed user item; error assistant fails the run.
  runtime.link.patch(1, { phase: "working" }, []);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "first Peek turn");
  const errRunId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  runtime.link.patch(2, { phase: "working" }, [
    { id: "user-late", kind: "user", source: "composer", text: "Late prompt from Peek", ts: 10 },
  ]);
  runtime.link.patch(3, { phase: "idle" }, [
    { id: "assistant-err", kind: "assistant", text: "", streaming: false, stopReason: "error", error: "Rate limited", ts: 11 },
  ]);
  await until(() => updates.some(([id, update]) => id === errRunId && update.status === "failed"), "Peek error settlement");
  assert.equal(updates.find(([id, update]) => id === errRunId && update.text)?.[1].text, "Late prompt from Peek");
  assert.equal(updates.find(([id, update]) => id === errRunId && update.status === "failed")[1].error, "Rate limited");

  // Aborted turn inside Peek settles as stopped rather than completed.
  runtime.link.patch(4, { phase: "working" }, [
    { id: "user-abort", kind: "user", source: "composer", text: "Cancel me", ts: 12 },
  ]);
  await until(() => updates.filter(([id, update]) => id === null && update.externalTurn === "start").length === 2, "second Peek turn");
  const abortRunId = updates.filter(([id, update]) => id === null && update.externalTurn === "start")[1][1].runId;
  runtime.link.patch(5, { phase: "idle" }, [
    { id: "assistant-abort", kind: "assistant", text: "Partial", streaming: false, stopReason: "aborted", ts: 13 },
  ]);
  await until(() => updates.some(([id, update]) => id === abortRunId && update.status === "stopped"), "Peek abort settlement");
  host.close();
});

test("a Peek turn that reports an error settles failed instead of completed", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-error-turn", kind: "user", source: "composer", text: "Try this", ts: 10 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "notice-error-turn", kind: "notice", level: "error", text: "Provider crashed", ts: 11 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && (update.status === "failed" || update.status === "completed")),
    "the failed Peek turn to settle");

  const settled = updates.find(([id, update]) => id === runId && update.status);
  assert.equal(settled[1].status, "failed");
  assert.equal(settled[1].error, "Provider crashed");
  assert.equal(updates.some(([id, update]) => id === runId && update.status === "completed"), false);
  host.close();
});

test("a Peek turn the person aborts settles stopped, and its aborted reply is not quoted", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-abort-turn", kind: "user", source: "composer", text: "Long task", ts: 10 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  runtime.link.patch(2, { phase: "idle" }, [
    { id: "assistant-abort", kind: "assistant", text: "Stopped halfway", streaming: false, stopReason: "aborted", ts: 11 },
  ]);
  await until(() => updates.some(([id, update]) => id === runId && update.status), "the aborted Peek turn to settle");

  const settled = updates.find(([id, update]) => id === runId && update.status);
  assert.equal(settled[1].status, "stopped");
  assert.equal(settled[1].result, "Stopped halfway", "a stopped turn keeps its last readable assistant text with the stopped status");
  assert.equal(updates.some(([id, update]) => id === runId && update.status === "completed"), false,
    "an aborted reply must never become a successful result");
  host.close();
});

test("Connection.stop settles a Peek turn once with its last readable text", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working" }, [
    { id: "user-stop-peek", kind: "user", source: "composer", text: "Long task", ts: 20 },
    { id: "assistant-stop-peek", kind: "assistant", text: "The last readable paragraph.", streaming: true, ts: 21 },
  ]);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the Peek turn to start");
  const runId = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1].runId;
  await until(() => updates.some(([id, update]) => id === runId && update.streamText), "the partial Peek answer");

  const stopping = host.stop();
  await until(() => request(runtime.link, "abort"), "the Peek abort request");
  runtime.link.respond(request(runtime.link, "abort").id, { aborted: true });
  await stopping;
  const stopped = updates.filter(([id, update]) => id === runId && update.status === "stopped");
  assert.equal(stopped.length, 1, "Stop settles the external run exactly once");
  assert.equal(stopped[0][1].result, "The last readable paragraph.");

  runtime.link.patch(2, { phase: "idle" }, [
    { id: "assistant-after-stop", kind: "assistant", text: "Late answer", streaming: false, ts: 22 },
  ]);
  assert.equal(updates.filter(([id, update]) => id === runId && update.status === "stopped").length, 1);
  assert.equal(updates.some(([id, update]) => id === runId && update.status === "completed"), false,
    "a late reply cannot reopen or advance the stopped external run");
  host.close();
});

test("a Peek turn that works before its prompt echo still adopts the text", async () => {
  const updates = [];
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const { host } = await startDelegatedHost(runtime, { onUpdate: (update, runId) => updates.push([runId, update]) });

  runtime.link.patch(1, { phase: "working" }, []);
  await until(() => updates.some(([id, update]) => id === null && update.externalTurn === "start"), "the empty Peek turn to start");
  const start = updates.find(([id, update]) => id === null && update.externalTurn === "start")[1];
  assert.equal(start.text, "");

  runtime.link.patch(2, { phase: "working" }, [
    { id: "user-late-echo", kind: "user", source: "composer", text: "Continue from Peek", ts: 10 },
  ]);
  await until(() => updates.some(([id, update]) => id === start.runId && update.text === "Continue from Peek"),
    "the late prompt echo to fill the card summary");
  host.close();
});

test("a stopped connection before the first welcome does not mark a fresh host exited", () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const updates = [];
  const connection = { status: "stopped", connects: 0, error: null, close() {} };
  const host = new runtime.DelegatedHost({
    cx: fakeCx(runtime.clock),
    connection,
    onUpdate: (update, runId) => updates.push([runId, update]),
  });

  host.connectionChanged();
  assert.equal(host.isAlive(), true, "a host that never connected cannot have exited");
  assert.deepEqual(updates, []);

  connection.connects = 1;
  host.connectionChanged();
  assert.equal(host.isAlive(), false, "after a welcome, a stopped connection is a real exit");
  assert.deepEqual(updates, [[null, { hostExited: true }]]);
});

// A host driven directly: a connection that only answers requests, so the test
// controls every frame the host records.
function directHost(runtime, updates) {
  const connection = {
    status: "connected", connects: 1, error: null,
    req: async (op) => (op === "send" ? { disposition: "started" } : {}),
    close() {},
  };
  return new runtime.DelegatedHost({
    cx: fakeCx(runtime.clock),
    connection,
    onUpdate: (update, runId) => updates.push([runId, update]),
  });
}

test("the live streaming answer travels as a throttled streamText update, separate from progress", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const updates = [];
  const host = directHost(runtime, updates);
  await host.send({ runId: "run-stream", text: "Stream the answer" });
  const streams = () => updates.filter(([, update]) => Object.hasOwn(update, "streamText"));

  host.record({ t: "patch", seq: 1, state: { phase: "working" }, upsert: [
    { id: "user-stream", kind: "user", text: "Stream the answer", source: "composer", ts: 1 },
    { id: "a-stream", kind: "assistant", text: "Hel", streaming: true, ts: 2 },
    { id: "nested-stream", parent: "a-stream", kind: "assistant", text: "nested agent detail", streaming: true, ts: 3 },
  ] });
  assert.deepEqual(streams().map(([runId, update]) => [runId, update.streamText]), [["run-stream", "Hel"]],
    "the first streaming frame is published at once for the run it belongs to");
  assert.equal(updates.some(([, update]) => Object.hasOwn(update, "streamText") && Object.hasOwn(update, "progress")), false,
    "the streaming body and the activity pulse are separate updates");
  assert.equal(updates.some(([, update]) => update.progress === "Hel" || update.progress === "Hello"), false,
    "the streamed Markdown never doubles as the one-line pulse");

  host.record({ t: "patch", seq: 2, state: { phase: "working" }, upsert: [
    { id: "tool-stream", kind: "tool", title: "Read src/main.js", status: "running", ts: 3 },
    { id: "a-stream", kind: "assistant", text: "Hello", streaming: true, ts: 4 },
  ] });
  assert.deepEqual(streams().map(([, update]) => update.streamText), ["Hel"],
    "a frame inside the throttle window is not published synchronously");
  assert.equal(updates.some(([, update]) => update.progress === "Read src/main.js"), true,
    "tool activity still reaches the pulse without waiting for the throttled body");

  await until(() => streams().some(([, update]) => update.streamText === "Hello"), "the throttled streaming frame");
  assert.deepEqual(streams().map(([, update]) => update.streamText), ["Hel", "Hello"],
    "the frame is coalesced into one publish, never a queue of them");

  host.record({ t: "patch", seq: 3, state: { phase: "working" }, upsert: [
    { id: "a-stream", kind: "assistant", text: "Hello", streaming: true, ts: 5 },
  ] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streams().length, 2, "an unchanged body is never re-published");
  host.close();
});

test("a finished turn reports the model that answered and how long its turn took", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const updates = [];
  const host = directHost(runtime, updates);
  await host.send({ runId: "run-finish", text: "Answer me" });

  host.record({ t: "patch", seq: 1, state: { phase: "working", model: { provider: "codex", id: "gpt-5-codex", name: "GPT-5 Codex" } }, upsert: [
    { id: "a-finish", kind: "assistant", text: "The answer", streaming: true, ts: 2 },
  ] });
  host.record({ t: "patch", seq: 2, state: { phase: "idle" }, upsert: [
    { id: "a-finish", kind: "assistant", text: "The answer", streaming: false, ts: 3 },
  ] });
  await until(() => updates.some(([, update]) => update.status === "completed"), "the finished turn");

  const done = updates.find(([, update]) => update.status === "completed")[1];
  assert.equal(done.result, "The answer");
  assert.equal(done.model, "codex/gpt-5-codex", "the model that answered travels with the finished turn");
  assert.ok(Number.isFinite(done.durationMs) && done.durationMs >= 0,
    "the turn reports its duration from the moment it was sent");
  host.close();
});

// ---- reattach-first: a `--keep` host outlives a mod reload -------------------

const LIVE_ID = "s-b0bb23a1";
const liveHost = (overrides = {}) => ({
  address: "t-live", name: LIVE_ID, state: "live", argv: ["herdr-chat-host"],
  labels: { "herdr-chat.chat": LIVE_ID, "herdr-chat.role": "subagent", "herdr-chat.provider": "codex" },
  ...overrides,
});
const liveEntry = (id, address = "t-live") => ({
  chat: id, pid: 41, port: 4171, token: "secret", terminal: address, provider: "codex", startedAt: 1,
});

async function restoreDelegation({
  status = "running", active = false, phase = "working", dialog = null, live = true,
  promoted = false, closed = false, sessionFile = "/native/child", items, older, promptItemId, peekDuringAttach = false,
} = {}) {
  const latest = { id: "qrun-live", sessionId: LIVE_ID, provider: "codex", ts: 999, text: "continue this", status, promptItemId };
  const scope = { chatId: "parent", sessionFile: "/native/parent" };
  const state = normalizeSidecar({
    version: 1, ...scope,
    sessions: [{ id: LIVE_ID, provider: "codex", ordinal: 1, status: closed ? "closed" : "open", promoted, sessionFile: "/native/child" }],
    runs: [{ ...latest, id: "qrun-old", text: "old", status: "completed", result: "old result" }, latest],
  }, scope);
  const runtime = loadRuntime({
    config: config({ codex: "codex" }), registryEntry: (id) => liveEntry(id),
    terminals: () => live ? [liveHost()] : [],
    linkRecords: [{ t: "welcome", v: 1 }, { t: "snapshot", seq: 0, state: { phase, dialog, sessionFile }, hasOlder: Boolean(older), items: items ?? [
      { id: "old", kind: "assistant", text: "earlier reply", stopReason: "stop" },
      { id: "user", kind: "user", source: "composer", text: latest.text },
      { id: "thinking", kind: "thinking", text: "checking", streaming: true },
      { id: "tool", kind: "tool", title: "Run tests", status: "running" },
    ] }],
  });
  let peek;
  runtime.link.onSend = (record) => {
    if (peekDuringAttach && record.t === "hello") peek = controller.peek(LIVE_ID);
    if (record.op !== "history") return;
    runtime.link.patch(1, {}, [{ id: "more", kind: "tool", title: "Next tool", status: "running" }]);
    runtime.link.respond(record.id, { items: older, hasOlder: false });
  };
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });
  const settled = [];
  const saves = [];
  const controller = new DelegationController({
    ...adapter, persist: { load: async () => state, save: (snapshot) => saves.push(snapshot) },
    isRunActive: (run) => active && run.id === latest.id,
    onRecipientSettled: (event) => settled.push(event),
  });
  await controller.setPrimarySession(scope.sessionFile);
  return { controller, runtime, settled, saves, run: controller.runs.at(-1), peek: await peek };
}

test("reloading a live Delegation Run recovers its own progress and settles the original queue ticket once", async () => {
  for (const options of [{}, { status: "stopped", active: true }]) {
    const { controller, runtime, run, settled, saves } = await restoreDelegation(options);
    assert.equal(run.status, "running");
    assert.equal(run.terminal, "t-live");
    assert.equal(controller.runs.length, 2);
    assert.equal(controller.recipientState(`delegated:${LIVE_ID}`).busy, true);
    assert.deepEqual(run.processItems.map((item) => item.id), ["thinking", "tool"]);
    assert.equal(run.streamText, null);
    assert.equal(saves.at(-1).runs.at(-1).status, "running");
    assert.equal(saves.at(-1).runs.at(-1).promptItemId, "user");
    runtime.link.patch(1, {}, [{ id: "answer", kind: "assistant", streaming: true, text: "partial" }]);
    await until(() => run.streamText === "partial", "the reattached turn's stream");
    runtime.link.patch(2, { phase: "idle" }, [{ id: "answer", kind: "assistant", streaming: false, text: "done", stopReason: "stop" }]);
    runtime.link.patch(3, { phase: "idle" });
    await until(() => run.status === "completed", "completion after reload");
    assert.equal(run.result, "done");
    assert.equal(controller.runs.length, 2);
    assert.deepEqual(settled, [{ recipientId: `delegated:${LIVE_ID}`, runId: "qrun-live", status: "completed" }]);
    assert.equal(saves.at(-1).runs.at(-1).result, "done");
    assert.deepEqual(runtime.started, [], "no start, kill or replacement");
    assert.equal(request(runtime.link, "send"), undefined, "no replay of the user's prompt");
  }
});

test("recovery trusts the matched live turn and leaves cold, promoted, stopped or unrelated sessions alone", async () => {
  for (const options of [
    { live: false }, { promoted: true }, { closed: true }, { status: "stopped" }, { status: "completed", active: true },
    { sessionFile: "/native/another" },
    { promptItemId: "different-user-id" },
    { items: [{ id: "old", kind: "user", source: "composer", text: "continue this", ts: 1 }] },
    { items: [{ id: "another", kind: "user", source: "composer", text: "different task" }] },
    { phase: "idle", items: [{ id: "old", kind: "assistant", text: "old reply", stopReason: "stop" }] },
  ]) {
    const { controller, runtime, run, settled } = await restoreDelegation(options);
    assert.equal(run.status, options.status === "completed" ? "completed" : "stopped");
    assert.equal(controller.sessionState(LIVE_ID).terminal, null);
    assert.deepEqual(settled, []);
    assert.deepEqual(runtime.started, []);
    assert.equal(request(runtime.link, "send"), undefined);
  }
});

test("a reloaded Delegation Run shares the reconnecting host with a concurrent Peek", async () => {
  const { runtime, peek } = await restoreDelegation({ peekDuringAttach: true });
  assert.equal(peek.terminal, "t-live");
  assert.equal(runtime.links.length, 1);
  assert.deepEqual(runtime.started, []);
});

test("a reloaded Delegation Run finds its prompt in older history and retains updates during the lookup", async () => {
  const { controller, runtime, run } = await restoreDelegation({
    promptItemId: "user",
    older: [
      { id: "earlier", kind: "assistant", text: "earlier answer" },
      { id: "user", kind: "user", source: "composer", text: "continue this" },
      { id: "thinking", kind: "thinking", text: "inspecting" },
    ],
    items: [{ id: "tool", kind: "tool", title: "Tests", status: "running" }],
  });
  assert.equal(run.status, "running");
  assert.deepEqual(run.processItems.map((item) => item.id), ["thinking", "tool", "more"]);
  assert.equal(controller.runs.length, 2);
  assert.equal(request(runtime.link, "history").before, "tool");
  assert.equal(request(runtime.link, "send"), undefined);
});

test("a reloaded Delegation Run keeps approval on the original card and waits for the person", async () => {
  const dialog = { id: "approval", method: "permission", title: "Run?", choices: [{ id: "ok", kind: "allow", label: "Allow" }] };
  const { controller, runtime, run, settled } = await restoreDelegation({ phase: "idle", dialog });
  assert.equal(run.status, "running");
  assert.equal(run.dialog?.id, "approval");
  assert.equal(controller.recipientState(`delegated:${LIVE_ID}`).waiting, true);
  assert.deepEqual(settled, []);
  assert.equal(request(runtime.link, "dialog_answer"), undefined);
  assert.equal(request(runtime.link, "send"), undefined);
});

test("a matching turn that finished while Chat reloaded restores the real outcome without sending", async () => {
  for (const [stopReason, status] of [["stop", "completed"], ["aborted", "stopped"], ["error", "failed"]]) {
    const { runtime, run, settled } = await restoreDelegation({ phase: "idle", items: [
      { id: "u", kind: "user", source: "composer", text: "continue this" },
      { id: "a", kind: "assistant", text: "last output", stopReason },
    ] });
    await until(() => settled.length === 1, "the restored final answer");
    assert.equal(run.status, status);
    assert.equal(settled[0].status, status);
    assert.equal(run.result, "last output");
    assert.equal(request(runtime.link, "send"), undefined);
  }
});

test("a reload reattaches the still live Delegated Session host instead of starting a second one", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: (id) => liveEntry(id),
    terminals: () => [liveHost()],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} });

  assert.equal(host.address, "t-live", "the handle names the host that is already running");
  assert.equal(runtime.started.filter((argv) => argv[0] === "run").length, 0,
    "no `hc run --name` was issued, so no name_taken");
  assert.equal(host.isAlive(), true);
  await until(() => runtime.link.sent.some((record) => record.t === "hello"), "the reattached host's handshake");
  assert.equal(typeof host.send, "function", "the reattached host takes the next Delegation Run");
});

test("a promoted host is never taken back, and the parent refuses to start a rival beside it", async () => {
  const promoted = liveHost({
    address: "t-tab", name: `tab-${LIVE_ID}`, labels: { "herdr-chat.chat": LIVE_ID, "herdr-chat.role": "host" },
  });
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: (id) => liveEntry(id, "t-tab"),
    terminals: () => [promoted],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  await assert.rejects(adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} }),
    /already open in its own tab/);
  assert.deepEqual(runtime.started, [], "no rival `hc run --name`, and the tab's host is never killed");
});

test("a login shell left on the session's name is cleared before the host starts again", async () => {
  const zombie = liveHost({ address: "t-zombie", name: LIVE_ID, argv: ["-zsh"] });
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    // The dead host's registry is gone; only the terminal is still there.
    registryEntry: (id, { address }) => address ? liveEntry(id, address) : null,
    terminals: () => [zombie],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} });

  const ops = runtime.started.map((argv) => argv[0]).filter((op) => op === "kill" || op === "run");
  assert.deepEqual(ops, ["kill", "run"], "the leftover shell goes first, then the host launches");
  assert.equal(runtime.started[0][1], "t-zombie", "only the labelled terminal is killed");
  const run = runtime.started.find((argv) => argv[0] === "run");
  assert.equal(run[run.indexOf("--name") + 1], LIVE_ID, "`--name` is still the session id");
  assert.equal(host.address, "t-parent child");
});

test("a killed squatter that races the launch is cleared once and the host retried", async () => {
  const zombie = liveHost({ address: "t-zombie", name: LIVE_ID });
  // The leftover terminal only becomes visible after the first launch attempt.
  let ran = false;
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: (id, { address }) => address ? liveEntry(id, address) : null,
    terminals: () => (ran ? [zombie] : []),
    onHc: (argv) => { if (argv[0] === "run") ran = true; },
    hcResults: [
      { code: 1, stdout: "", stderr: 'couldn\'t start the host: {"error":{"kind":"name_taken","message":"a live terminal is already named \\"s-b0bb23a1\\""}}' },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: JSON.stringify({ address: "t-parent child" }), stderr: "" },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} });

  assert.deepEqual(runtime.started.map((argv) => argv[0]), ["run", "kill", "run"],
    "one bounded cleanup and one retry, never a loop");
  assert.equal(host.address, "t-parent child");
});

test("an unrelated terminal that shares the name is never killed, and the error says so", async () => {
  const stranger = { address: "t-mine", name: LIVE_ID, state: "live", argv: ["-zsh"], labels: {} };
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: () => null,
    terminals: () => [stranger],
    hcResults: [
      { code: 1, stdout: "", stderr: 'couldn\'t start the host: {"error":{"kind":"name_taken","message":"a live terminal is already named s-b0bb23a1"}}' },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  await assert.rejects(adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} }),
    /name_taken/);
  assert.equal(runtime.started.some((argv) => argv[0] === "kill"), false,
    "a stranger's shell is never the session's to kill");
  assert.equal(runtime.started.filter((argv) => argv[0] === "run").length, 1, "no blind retry over a stranger");
});

test("a reattached host's first snapshot is history, never a from Peek turn", () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const updates = [];
  const connection = { status: "connected", connects: 1, error: null, req: async () => ({}), close() {}, resync() {} };
  const host = new runtime.DelegatedHost({
    cx: fakeCx(runtime.clock),
    connection,
    onUpdate: (update, runId) => updates.push([update, runId]),
  });

  // The host this client just joined is still answering a turn it served
  // before the reload: its old user and assistant items are not a new turn.
  host.record({
    t: "snapshot", seq: 0, state: { phase: "working", editorText: null },
    items: [
      { id: "u-old", kind: "user", ts: 1, text: "sent before the reload", source: "composer" },
      { id: "a-old", kind: "assistant", ts: 2, text: "still going", streaming: true },
    ],
  });
  assert.deepEqual(updates, [], "no `from Peek` turn is fabricated from the host's history");

  // A prompt that arrives after the snapshot is a real Peek turn, as before.
  host.record({
    t: "patch", seq: 1, state: { phase: "working" },
    upsert: [{ id: "u-peek", kind: "user", ts: 3, text: "typed in Peek", source: "composer" }],
  });
  assert.equal(updates[0]?.[0]?.externalTurn, "start", "a later Peek prompt still becomes its own turn");
});

test("reattach refuses a registry entry that names another Chat", () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), terminals: () => [liveHost()] });
  const target = runtime.reattachTarget(
    { ...liveEntry(LIVE_ID), chat: "s-other" },
    { chat: LIVE_ID, role: "subagent", provider: "codex" },
  );
  assert.equal(target, null, "a file that names another Chat is never this Chat's host");

  const matched = runtime.reattachTarget(liveEntry(LIVE_ID), { chat: LIVE_ID, role: "subagent", provider: "codex" });
  assert.equal(matched?.address, "t-live", "the exact Chat id still matches its live terminal");
});

test("a restored session whose provider changed launches its own host instead of reusing the old one", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex", claude: "claude" }),
    agents: [{ key: "codex", installed: true }, { key: "claude", installed: true }],
    registryEntry: (id, { address }) => liveEntry(id, address ?? "t-live"),
    terminals: () => [liveHost()],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({ id: LIVE_ID, provider: "claude", label: "claude #1", onUpdate() {} });

  assert.equal(runtime.reattachTarget(liveEntry(LIVE_ID), { chat: LIVE_ID, role: "subagent", provider: "claude" }), null,
    "a live host recorded for another provider is refused before reattach");
  assert.notEqual(host.address, "t-live", "the codex host is not taken for a claude session");
  const run = runtime.started.find((argv) => argv[0] === "run");
  assert.equal(run[run.indexOf("--provider") + 1], "claude");
  assert.deepEqual(runtime.started.map((argv) => argv[0]), ["kill", "run"],
    "the old provider's leftover is cleared so `--name` is free, then claude launches");
});

test("a snapshot from an exited host is not reattached: the leftover is cleared and a fresh host starts", async () => {
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: (id, { address }) => liveEntry(id, address ?? "t-live"),
    terminals: () => [liveHost()],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "exited", editorText: null }, items: [] },
    ],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({ id: LIVE_ID, provider: "codex", label: "Codex #1", onUpdate() {} });

  assert.equal(host.address, "t-parent child", "a dead host is never handed to the next turn");
  assert.deepEqual(runtime.started.map((argv) => argv[0]), ["kill", "run"], "clear the dead terminal, then launch");
});

test("a host that says bye during the probe fails fast, without leaking a hostExited to the timeline", async () => {
  const updates = [];
  const runtime = loadRuntime({
    config: config({ codex: "codex" }),
    agents: [{ key: "codex", installed: true }],
    registryEntry: (id, { address }) => liveEntry(id, address ?? "t-live"),
    terminals: () => [liveHost()],
    linkRecords: [{ t: "welcome", v: 1 }, { t: "bye" }],
  });
  const adapter = runtime.delegationAdapter({ cx: fakeCx(runtime.clock), cwd: "/work/tree", parentTerminal: "t-main" });

  const host = await adapter.startHost({
    id: LIVE_ID, provider: "codex", label: "Codex #1",
    onUpdate: (update, runId) => updates.push([update, runId]),
  });

  assert.equal(host.address, "t-parent child", "the dead host falls back to a fresh launch");
  assert.equal(updates.some(([update]) => update?.hostExited), false,
    "a probe that never became healthy never tells the parent its Host exited");
  assert.deepEqual(runtime.started.map((argv) => argv[0]).filter((op) => op === "kill" || op === "run"),
    ["kill", "run"]);
  assert.ok(runtime.clock.value < 5000, "a bye fails the probe fast instead of waiting out the 5 s deadline");
});

for (const kind of ["delegated", "group"]) for (const scenario of CHAT_TURN_SCENARIOS) {
  test(`${kind} consumes shared ${scenario.id} events through the real DelegatedHost`, async () => {
    for (const ackOrder of scenario.ackOrders) {
      const settled = [];
      const runtime = loadRuntime({
        config: config({ codex: "codex" }),
        agents: [{ key: "codex", installed: true }],
        linkRecords: [
          { t: "welcome", v: 1 },
          { t: "snapshot", seq: 0, state: { phase: "idle", capabilities: { steer: false } }, items: [] },
        ],
      });
      const cx = fakeCx(runtime.clock);
      const hostAdapter = kind === "delegated"
        ? runtime.delegationAdapter({ cx, cwd: "/work/tree", parentTerminal: "t-main" })
        : runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-event-parity" });
      let controller;
      let groupStore = null;
      let recipientId;
      const runId = `event-${kind}-${scenario.id}-${ackOrder}`;
      let dispatch;
      if (kind === "delegated") {
        controller = new DelegationController({
          installedProviders: hostAdapter.installedProviders,
          startHost: hostAdapter.startHost,
          onRecipientSettled: (event) => settled.push(event),
          now: () => runtime.clock.value,
        });
        dispatch = controller.dispatch({ provider: "codex", text: `prompt ${scenario.id}`, runId });
        const run = controller.runs.at(-1);
        recipientId = `delegated:${run.sessionId}`;
      } else {
        const files = new Map();
        const io = { readFile: async (path) => files.get(path) ?? null, write: async (path, text) => { files.set(path, text); } };
        groupStore = new GroupStore({ dir: "/groups", groupId: "g-event-parity", io, now: () => runtime.clock.value });
        await groupStore.load();
        controller = new GroupController({
          groupId: "g-event-parity",
          cwd: "/work/tree",
          store: groupStore,
          startHost: hostAdapter,
          now: () => runtime.clock.value,
          onRecipientSettled: (event) => settled.push(event),
        });
        await controller.load();
        const member = await controller.addMember("codex");
        const target = memberTarget(member);
        recipientId = `group:g-event-parity:${member.id}`;
        dispatch = controller.dispatch({ target, text: `prompt ${scenario.id}`, runId });
      }

      await until(() => request(runtime.link, "send"), `${kind}/${scenario.id}: host send request`);
      const sendRequest = request(runtime.link, "send");
      const outgoingText = sendRequest.text;
      if (ackOrder === "before") runtime.link.respond(sendRequest.id, { disposition: scenario.disposition ?? "started" });
      if (ackOrder === "before" && scenario.disposition !== "pending") await dispatch;

      let seq = 1;
      for (const [step, event] of scenario.events.entries()) {
        runtime.link.patch(seq++, event.state, scenarioUpserts(event, scenario.id, step, outgoingText));
        if (event.state.dialog || event.state.dialogsPending) {
          await until(() => {
            const state = controller.recipientState(recipientId);
            return state.waiting;
          }, `${kind}/${scenario.id}: approval reaches the recipient`);
          assert.equal(settled.length, 0, `${kind}/${scenario.id}: idle plus dialog does not settle`);
        }
      }
      if (ackOrder === "after") runtime.link.respond(sendRequest.id, { disposition: scenario.disposition ?? "started" });
      await dispatch;
      await until(() => {
        const status = kind === "delegated" ? controller.runs.at(-1)?.status : controller.state().turns.at(-1)?.status;
        return status === scenario.expectedStatus;
      }, `${kind}/${scenario.id}/${ackOrder}: expected ${scenario.expectedStatus}`);
      await groupStore?.flush();
      const run = kind === "delegated" ? controller.runs.at(-1) : null;
      const turn = kind === "delegated" ? run : controller.state().turns.at(-1);
      assert.equal(turn.status, scenario.expectedStatus, `${kind}/${scenario.id}: terminal state matches`);
      if (scenario.expectedNoFinalReply) {
        assert.equal(turn.noFinalReply, true, `${kind}/${scenario.id}: no body is represented explicitly`);
        assert.equal(turn.result, null, `${kind}/${scenario.id}: a missing final body is not fabricated`);
      }
      assert.deepEqual(settled.map((event) => event.status), [scenario.expectedStatus],
        `${kind}/${scenario.id}: terminal callback fires once even with duplicate idle`);
      assert.equal(settled[0].recipientId, recipientId);
      runtime.link.close();
    }
  });
}
test("a Peek turn does not complete while an idle host is still waiting on a dialog", async () => {
  const runtime = loadRuntime({ config: config({ codex: "codex" }), agents: [{ key: "codex", installed: true }] });
  const updates = [];
  const cx = fakeCx(runtime.clock);
  const connection = { status: "connected", connects: 1, error: null, req: async () => ({}), close() {}, resync() {} };
  const host = new runtime.DelegatedHost({
    cx,
    connection,
    onUpdate: (update, runId) => updates.push([update, runId]),
  });

  host.record({ t: "snapshot", seq: 0, state: { phase: "idle", editorText: null }, items: [] });
  host.record({
    t: "patch", seq: 1, state: { phase: "working" },
    upsert: [{ id: "u-peek-approval", kind: "user", ts: 1, text: "Check this change", source: "composer" }],
  });
  const runId = updates.find(([update]) => update?.externalTurn === "start")?.[0]?.runId;
  assert.ok(runId, "the Peek prompt starts an external turn");

  host.record({
    t: "patch", seq: 2, state: {
      phase: "idle",
      dialog: { id: "d-approval", title: "Allow command?", choices: [{ id: "allow", label: "Allow" }] },
      dialogsPending: 1,
    },
    upsert: [{ id: "tool-approval", kind: "tool", title: "Waiting for approval", status: "pending" }],
  });
  await Promise.all(cx.tasks);

  assert.equal(updates.some(([update, id]) => id === runId && update?.status === "completed"), false,
    "an idle phase does not complete a turn while its approval dialog is still open");
});
