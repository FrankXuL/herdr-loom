import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { loadProviderFactories } from "../runtime/herdr-chat/host/providers-loader.js";

const source = await readFile(new URL("../runtime/herdr-chat/host/main.js", import.meta.url), "utf8");

function sliceBetween(sourceText, startMarker, endMarker) {
  const start = sourceText.indexOf(startMarker);
  const end = sourceText.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `host bundle should contain ${startMarker} .. ${endMarker}`);
  return sourceText.slice(start, end);
}

function classFrom(sourceText, marker, expression, context) {
  const start = sourceText.indexOf(marker);
  const end = sourceText.indexOf("\n};", start);
  assert.ok(start >= 0 && end > start, `host bundle should contain ${marker}`);
  return vm.runInNewContext(`${sourceText.slice(start, end + 3)}\n${expression};`, context);
}

const toolsCode = sliceBetween(source, "// host/tools.ts", "// host/imagesize.ts")
  .replace(/^import .*$/m, "");
const { str, num, firstLine, diffFromChanges, relPath } =
  vm.runInNewContext(
    `${toolsCode}\n({ str, num, firstLine, diffFromChanges, relPath });`,
    { relative: path.relative, isAbsolute: path.isAbsolute, Buffer },
  );
const { CodexMapper } = vm.runInNewContext(
  `${sliceBetween(source, "// host/providers/codex/map.ts", "// host/providers/codex/rollout.ts")}\n({ CodexMapper });`,
);
const CODEX_TOOLS = vm.runInNewContext(
  `${sliceBetween(source, "// host/providers/codex/tools.ts", "// host/providers/codex/adapter.ts")}\nCODEX_TOOLS;`,
  { str, num, firstLine, diffFromChanges, relPath },
);
const CodexAdapter = classFrom(source, "var CodexAdapter = class {", "CodexAdapter", {
  CODEX_TOOLS,
  CODEX_PERMISSION_MODES: [],
  HISTORY_TURNS: 200,
  PAGE: 25,
  CodexMapper,
  presetOf: () => null,
  policyLabel: () => "",
  readImageFile: () => null,
  rolloutPlans: async () => new Map(),
  str6: (value) => typeof value === "string" ? value : undefined,
  num5: (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined,
  errText2: (error) => error instanceof Error ? error.message : String(error),
  userContent: () => ({ text: "", images: 0, imageBlocks: [] }),
  typedText: (text) => text,
  setInterval: (callback, delay) => ({ callback, delay, active: true, unref() {} }),
  clearInterval: (handle) => {
    if (handle) handle.active = false;
  },
});

const QUOTA_CODES = [
  "sessionBudgetExceeded",
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
  "rateLimitExceeded",
];

async function createFactory(t) {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-quota-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: { codex: { create: (opts) => new CodexAdapter(opts) } },
  });
  assert.equal(typeof providers.codex?.create, "function");
  return providers.codex;
}

function createHarness(factory) {
  const events = [];
  const rpcCalls = [];
  const adapter = factory.create({ command: "codex", args: [], cwd: "/repo" });
  adapter.thread = "root-thread";
  adapter.mapper.reset(adapter.thread);
  adapter.host = {
    emit: (event) => events.push(event),
    log() {},
    running: true,
    working: true,
  };
  adapter.proc = {
    exited: false,
    async request(method, params) {
      rpcCalls.push({ method, params });
      return method === "turn/start" ? { turn: { id: "next-turn" } } : { data: [] };
    },
    async stop() { this.exited = true; },
    killNow() { this.exited = true; },
  };
  return { adapter, events, rpcCalls };
}

function startTurn(adapter, turnId) {
  adapter.onNotification("turn/started", { threadId: "root-thread", turn: { id: turnId } });
}

function quotaError(adapter, turnId, codexErrorInfo = "usageLimitExceeded") {
  adapter.onNotification("error", {
    threadId: "root-thread",
    turnId,
    error: {
      codexErrorInfo,
      message: "The Codex quota was reached.",
      additionalDetails: "Try again after the quota resets.",
    },
    willRetry: false,
  });
}

test("recognized Codex quota errors synthesize failed turn completion for the active turn", async (t) => {
  const factory = await createFactory(t);
  for (const codexErrorInfo of QUOTA_CODES) {
    const { adapter, events } = createHarness(factory);
    const turnId = `quota-${codexErrorInfo}`;
    startTurn(adapter, turnId);
    quotaError(adapter, turnId, codexErrorInfo);

    assert.equal(adapter.activeTurn, null, `${codexErrorInfo} should complete the active turn`);
    assert.equal(adapter.runOpen, false, `${codexErrorInfo} should settle the root run`);
    assert.equal(events.filter((event) => event.type === "run_settled").length, 1);
    assert.equal(events.filter((event) => event.type === "tool_ended" && event.isError).length, 0);
  }
});

test("quota completion closes cards and child polling, while duplicate terminal events leave the next turn active", async (t) => {
  const factory = await createFactory(t);
  const { adapter, events, rpcCalls } = createHarness(factory);

  startTurn(adapter, "quota-turn");
  adapter.onNotification("item/started", {
    threadId: "root-thread",
    turnId: "quota-turn",
    item: {
      type: "subAgentActivity",
      id: "quota-spawn",
      kind: "started",
      agentThreadId: "quota-child",
      agentPath: "/root/quota-child",
    },
  });
  assert.equal(adapter.childPulls.size, 1, "the active subagent should be polled");

  quotaError(adapter, "quota-turn");
  assert.equal(adapter.childPulls.size, 0, "failed root turn should stop child polling");
  assert.equal(adapter.activeTurn, null);
  assert.equal(adapter.runOpen, false);
  assert.equal(events.some((event) => event.type === "tool_ended" && event.callId === "quota-spawn" && event.isError), true,
    "the failed root turn should close its open agent card");

  const promptResult = await adapter.prompt({ id: "next-prompt", text: "Send after quota", images: [] });
  assert.equal(promptResult.disposition, "started");
  const promptRequest = rpcCalls.find((call) => call.method === "turn/start");
  assert.ok(promptRequest, "the next prompt should reach the Codex RPC");
  assert.equal(promptRequest.params.threadId, "root-thread");
  assert.equal(promptRequest.params.clientUserMessageId, "next-prompt");
  assert.equal(promptRequest.params.input[0].text, "Send after quota");
  assert.equal(adapter.activeTurn, "next-turn", "the accepted prompt should become the active turn");
  startTurn(adapter, "next-turn");
  const settlesBeforeDuplicates = events.filter((event) => event.type === "run_settled").length;
  quotaError(adapter, "quota-turn");
  adapter.onNotification("turn/completed", {
    threadId: "root-thread",
    turn: { id: "quota-turn", status: "completed" },
  });
  assert.equal(adapter.activeTurn, "next-turn", "late quota and completed notifications must not settle the next turn");
  assert.equal(adapter.runOpen, true);
  assert.equal(events.filter((event) => event.type === "run_settled").length, settlesBeforeDuplicates);

  adapter.onNotification("turn/completed", {
    threadId: "root-thread",
    turn: { id: "next-turn", status: "completed" },
  });
  assert.equal(adapter.activeTurn, null, "the next turn should complete normally");
  assert.equal(events.filter((event) => event.type === "run_settled").length, settlesBeforeDuplicates + 1);
});

test("only explicit non-retrying quota errors for the current thread and active turn synthesize completion", async (t) => {
  const factory = await createFactory(t);
  const { adapter, events } = createHarness(factory);
  startTurn(adapter, "active-turn");

  const sendError = (overrides) => adapter.onNotification("error", {
    threadId: "root-thread",
    turnId: "active-turn",
    error: { codexErrorInfo: "usageLimitExceeded", message: "quota" },
    willRetry: false,
    ...overrides,
  });
  sendError({ willRetry: true });
  sendError({ error: { codexErrorInfo: "contextWindowExceeded", message: "context" } });
  sendError({ turnId: "another-turn" });
  sendError({ threadId: "another-thread" });
  sendError({ willRetry: undefined });

  assert.equal(adapter.activeTurn, "active-turn");
  assert.equal(adapter.runOpen, true);
  assert.equal(events.filter((event) => event.type === "run_settled").length, 0);
});

test("missing turn ids with no active turn do not synthesize quota completion", async (t) => {
  const factory = await createFactory(t);
  const { adapter, events } = createHarness(factory);
  const error = {
    codexErrorInfo: "usageLimitExceeded",
    message: "The Codex quota was reached.",
  };

  adapter.onNotification("error", {
    threadId: "root-thread",
    error,
    willRetry: false,
  });
  adapter.thread = null;
  adapter.onNotification("error", {
    threadId: null,
    turnId: null,
    error,
    willRetry: false,
  });

  assert.equal(adapter.activeTurn, null);
  assert.equal(adapter.runOpen, false);
  assert.equal(events.filter((event) => event.type === "run_settled").length, 0);
});

test("resetRun clears synthesized quota terminal deduplication", async (t) => {
  const factory = await createFactory(t);
  const { adapter, events } = createHarness(factory);

  startTurn(adapter, "reused-turn");
  quotaError(adapter, "reused-turn");
  assert.equal(events.filter((event) => event.type === "run_settled").length, 1);

  adapter.resetRun();
  startTurn(adapter, "reused-turn");
  quotaError(adapter, "reused-turn");
  assert.equal(events.filter((event) => event.type === "run_settled").length, 2,
    "a new run may synthesize completion for a reused turn id");
});
