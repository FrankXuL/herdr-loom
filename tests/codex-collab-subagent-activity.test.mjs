import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { buildRows } from "../mods/chat/rows.js";
import { enhanceCodexAdapter, formatAgentLabel, synthesizeSpawnCall } from "../runtime/herdr-chat/host/codex-subagents.js";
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

const { toSpans, stripAnsi } = vm.runInNewContext(
  `${sliceBetween(source, "// host/ansi.ts", "// host/tools.ts")}\n({ toSpans, stripAnsi });`,
);

const toolsCode = sliceBetween(source, "// host/tools.ts", "// host/imagesize.ts")
  .replace(/^import .*$/m, "");
const {
  NO_TOOLS,
  str,
  num,
  firstLine,
  prettyArgs,
  diffFromChanges,
  presentTool,
  applyResult,
  relPath,
} = vm.runInNewContext(
  `${toolsCode}\n({ NO_TOOLS, str, num, firstLine, prettyArgs, diffFromChanges, presentTool, applyResult, relPath });`,
  { relative: path.relative, isAbsolute: path.isAbsolute, Buffer },
);

const Timeline = vm.runInNewContext(
  `${sliceBetween(source, "// host/timeline.ts", "// host/commands.ts")}\nTimeline;`,
  { NO_TOOLS, prettyArgs, presentTool, applyResult, stripAnsi, toSpans, imageSize: () => null, Buffer, structuredClone },
);

const { CodexMapper, planStatus } = vm.runInNewContext(
  `${sliceBetween(source, "// host/providers/codex/map.ts", "// host/providers/codex/rollout.ts")}\n({ CodexMapper, planStatus });`,
);

const CODEX_TOOLS = vm.runInNewContext(
  `${sliceBetween(source, "// host/providers/codex/tools.ts", "// host/providers/codex/adapter.ts")}\nCODEX_TOOLS;`,
  { str, num, firstLine, diffFromChanges, relPath },
);

const intervals = [];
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
  str6: (v) => typeof v === "string" ? v : undefined,
  num5: (v) => typeof v === "number" && Number.isFinite(v) ? v : undefined,
  errText2: (e) => e instanceof Error ? e.message : String(e),
  userContent: () => ({ text: "", images: 0, imageBlocks: [] }),
  typedText: (text) => text,
  setInterval: (callback, delay) => {
    const handle = { callback, delay, active: true, unref() {} };
    intervals.push(handle);
    return handle;
  },
  clearInterval: (handle) => {
    if (handle) handle.active = false;
  },
});

function createHarness({ turnsHandler } = {}) {
  const events = [];
  const requests = [];
  const adapter = enhanceCodexAdapter(new CodexAdapter({ command: "codex", args: [], cwd: "/repo" }));
  adapter.thread = "root-thread";
  adapter.fresh = false;
  adapter.mapper.reset(adapter.thread);
  adapter.host = {
    logs: [],
    emit: (ev) => events.push(ev),
    log(msg) { this.logs.push(msg); },
    running: true,
    working: true,
  };
  adapter.proc = {
    exited: false,
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/turns/list" && turnsHandler) return turnsHandler(params);
      return { data: [] };
    },
    async stop() { this.exited = true; },
    killNow() { this.exited = true; },
  };
  return { adapter, events, requests };
}

function buildTimeline(events, adapter, { phase = "idle" } = {}) {
  const timeline = new Timeline("/repo", null, adapter.tools);
  for (const ev of events) timeline.apply(ev, ev.ts ?? Date.now());
  const rows = buildRows(timeline.items, { phase, dialog: null });
  return { timeline, rows };
}

test("formatAgentLabel and synthesizeSpawnCall normalize subAgentActivity fields", () => {
  assert.equal(formatAgentLabel("/root/tracker", "01a27361-e3f9"), "tracker");
  assert.equal(formatAgentLabel("/root/team/worker", "01a27361-e3f9"), "team/worker");
  assert.equal(formatAgentLabel("/", "01a27361-e3f9-71e0"), "01a27361");
  assert.equal(formatAgentLabel(null, null), "agent");

  const synthesized = synthesizeSpawnCall({
    threadId: "root-1",
    item: {
      type: "subAgentActivity",
      id: "call_1",
      kind: "started",
      agentThreadId: "child-1",
      agentPath: "/root/tracker",
      model: "gpt-6-luna",
      reasoningEffort: "max",
      startedAtMs: 1000,
    },
    status: "inProgress",
  });
  assert.equal(synthesized.type, "collabAgentToolCall");
  assert.equal(synthesized.tool, "spawnAgent");
  assert.deepEqual(synthesized.receiverThreadIds, ["child-1"]);
  assert.equal(synthesized.prompt, "tracker");
  assert.equal(synthesized.model, "gpt-6-luna");
});

test("live subAgentActivity started creates an agentCard, polls, and nests child tool calls", async () => {
  const { adapter, events, requests } = createHarness({
    turnsHandler: async (params) => {
      assert.equal(params.threadId, "child-1");
      return {
        data: [{
          id: "child-turn-1",
          status: "inProgress",
          items: [
            { type: "agentMessage", id: "child-msg-1", text: "Checking repository files", phase: null },
            {
              type: "commandExecution",
              id: "child-cmd-1",
              command: "git status --short",
              cwd: "/repo",
              status: "completed",
              commandActions: [],
              aggregatedOutput: "M README.md\n",
              exitCode: 0,
              durationMs: 42,
            },
          ],
        }],
      };
    },
  });

  const startedItem = {
    type: "subAgentActivity",
    id: "call_spawn_1",
    kind: "started",
    agentThreadId: "child-1",
    agentPath: "/root/tracker",
    model: "gpt-6-luna",
    reasoningEffort: "max",
  };
  adapter.onNotification("item/started", { threadId: "root-thread", turnId: "root-turn", item: startedItem });
  adapter.onNotification("item/completed", { threadId: "root-thread", turnId: "root-turn", item: startedItem });

  assert.equal(adapter.mapper.isChild("child-1"), true);
  assert.equal(adapter.mapper.parentOf("child-1"), "call_spawn_1");
  assert.equal(adapter.childPulls.has("child-1"), true);
  assert.equal(events.some((ev) => ev.type === "tool_ended" && ev.callId === "call_spawn_1"), false,
    "completed subAgentActivity(started) keeps the card running until the child completes");

  const pullState = adapter.childPulls.get("child-1");
  pullState.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(requests.some((req) => req.method === "thread/turns/list" && req.params.threadId === "child-1"), true);

  // Also send a pushed child commandExecution after polling.
  adapter.onNotification("item/started", {
    threadId: "child-1",
    turnId: "child-turn-1",
    item: {
      type: "commandExecution",
      id: "child-cmd-2",
      command: "cat README.md",
      cwd: "/repo",
      status: "inProgress",
      commandActions: [{ type: "read", path: "/repo/README.md" }],
    },
  });
  adapter.onNotification("item/completed", {
    threadId: "child-1",
    turnId: "child-turn-1",
    item: {
      type: "commandExecution",
      id: "child-cmd-2",
      command: "cat README.md",
      cwd: "/repo",
      status: "completed",
      commandActions: [{ type: "read", path: "/repo/README.md" }],
      aggregatedOutput: "# Readme\n",
      exitCode: 0,
      durationMs: 12,
    },
  });

  const { timeline, rows } = buildTimeline(events, adapter, { phase: "working" });
  const agentItem = timeline.items.find((it) => it.toolCallId === "call_spawn_1");
  assert.ok(agentItem);
  assert.equal(agentItem.status, "running");
  assert.equal(agentItem.detail.type, "agent");
  assert.equal(agentItem.detail.description, "tracker");
  assert.equal(agentItem.detail.agentType, "gpt-6-luna");

  const children = rows.children.get(agentItem.id) ?? [];
  assert.equal(children.some((it) => it.toolCallId === "child-cmd-1" && it.status === "done"), true);
  assert.equal(children.some((it) => it.toolCallId === "child-cmd-2" && it.detail.type === "read"), true);
  assert.equal(children.some((it) => it.kind === "assistant" && it.text.includes("Checking repository files")), true);
  assert.equal(rows.some((row) => row.kind === "item" && row.item?.toolCallId === "child-cmd-1"), false);

  await adapter.dispose();
});

test("live subAgentActivity completed syncs unpushed child steps and cancels cleanly on dispose", async () => {
  const { adapter, events } = createHarness({
    turnsHandler: async () => ({
      data: [{
        id: "child-turn-fast",
        status: "completed",
        items: [
          {
            type: "commandExecution",
            id: "fast-cmd-1",
            command: "ls -la",
            cwd: "/repo",
            status: "completed",
            commandActions: [{ type: "listFiles", path: "/repo" }],
            aggregatedOutput: "README.md\n",
            exitCode: 0,
            durationMs: 15,
          },
          { type: "agentMessage", id: "fast-msg-1", text: "Fast child finished.", phase: null },
        ],
      }],
    }),
  });

  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "subAgentActivity",
      id: "call_fast_1",
      kind: "started",
      agentThreadId: "child-fast",
      agentPath: "/root/fast_worker",
      model: "gpt-6-luna",
    },
  });
  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "subAgentActivity",
      id: "subagent-completed-fast",
      kind: "completed",
      agentThreadId: "child-fast",
      agentPath: "/root/fast_worker",
    },
  });
  // Even if root turn ends immediately, the final child snapshot is still allowed for the same session.
  adapter.onNotification("turn/completed", {
    threadId: "root-thread",
    turn: { id: "root-turn", status: "completed" },
  });

  await new Promise((resolve) => setTimeout(resolve, 10));

  const { timeline, rows } = buildTimeline(events, adapter, { phase: "idle" });
  const agentItem = timeline.items.find((it) => it.toolCallId === "call_fast_1");
  assert.equal(agentItem?.status, "done");
  const children = rows.children.get(agentItem.id) ?? [];
  assert.equal(children.some((it) => it.toolCallId === "fast-cmd-1" && it.status === "done"), true);
  assert.equal(children.some((it) => it.kind === "assistant" && it.text === "Fast child finished."), true);

  // Verify dispose/resetRun cancels an in-flight final sync without emitting stale items.
  let resolveSlow;
  const slowHarness = createHarness({
    turnsHandler: () => new Promise((resolve) => { resolveSlow = resolve; }),
  });
  slowHarness.adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "subAgentActivity",
      id: "call_slow_1",
      kind: "started",
      agentThreadId: "child-slow",
      agentPath: "/root/slow_worker",
    },
  });
  slowHarness.adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn",
    item: {
      type: "subAgentActivity",
      id: "subagent-completed-slow",
      kind: "completed",
      agentThreadId: "child-slow",
      agentPath: "/root/slow_worker",
    },
  });
  const countBeforeDispose = slowHarness.events.length;
  await slowHarness.adapter.dispose();
  const countAtDispose = slowHarness.events.length;
  resolveSlow({
    data: [{
      id: "child-turn-late",
      status: "completed",
      items: [{ type: "agentMessage", id: "late-msg", text: "stale after dispose", phase: null }],
    }],
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(slowHarness.events.length, countAtDispose);
  assert.ok(countAtDispose >= countBeforeDispose);
});

test("live subAgentActivity interacted ignores root backlinks, wakes finished children, and handles untracked children", async () => {
  let turnStage = 0;
  const { adapter, events } = createHarness({
    turnsHandler: async (params) => {
      if (params.threadId === "child-1") {
        if (turnStage === 0) {
          return { data: [{ id: "ct-0", status: "completed", items: [{ type: "agentMessage", id: "m0", text: "Turn 0 done", phase: null }] }] };
        }
        return {
          data: [{
            id: "ct-1",
            status: "completed",
            items: [{
              type: "commandExecution",
              id: "cmd-turn-1",
              command: "npm test",
              cwd: "/repo",
              status: "completed",
              commandActions: [],
              aggregatedOutput: "ok\n",
              exitCode: 0,
            }],
          }],
        };
      }
      return { data: [] };
    },
  });

  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn-0",
    item: {
      type: "subAgentActivity",
      id: "call_spawn_1",
      kind: "started",
      agentThreadId: "child-1",
      agentPath: "/root/worker",
    },
  });

  // Child backlink to /root must be ignored (no cycle, no root card, no polling root).
  adapter.onNotification("item/completed", {
    threadId: "child-1",
    turnId: "ct-0",
    item: {
      type: "subAgentActivity",
      id: "call_backlink",
      kind: "interacted",
      agentThreadId: "root-thread",
      agentPath: "/root",
    },
  });
  assert.equal(events.some((ev) => ev.callId === "call_backlink"), false);
  assert.equal(adapter.childPulls.has("root-thread"), false);

  // Finish child-1 turn 0.
  adapter.onNotification("turn/completed", {
    threadId: "child-1",
    turn: { id: "ct-0", status: "completed" },
  });
  assert.equal(adapter.mapper.childStates.get("child-1")?.status, "completed");

  // Wake child-1 via interacted in root turn 1.
  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn-1",
    item: {
      type: "subAgentActivity",
      id: "call_wake_1",
      kind: "interacted",
      agentThreadId: "child-1",
      agentPath: "/root/worker",
    },
  });
  assert.equal(adapter.childPulls.has("child-1"), true);

  // First poll still observes already-completed ct-0: must NOT stop polling or duplicate ct-0.
  const state = adapter.childPulls.get("child-1");
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(adapter.childPulls.has("child-1"), true, "polling continues while waiting for ct-1");
  assert.equal(events.filter((ev) => ev.type === "assistant_block_end" && ev.text === "Turn 0 done").length, 0);

  // Second poll observes ct-1: emits cmd-turn-1 under call_spawn_1 and stops polling.
  turnStage = 1;
  state.lastPolledAt = 0;
  adapter.pumpChildPulls();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(adapter.childPulls.has("child-1"), false);

  // Untracked child interacted on root creates a fallback agent card and starts polling.
  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn-1",
    item: {
      type: "subAgentActivity",
      id: "call_untracked",
      kind: "interacted",
      agentThreadId: "child-untracked",
      agentPath: "/root/legacy_worker",
    },
  });
  assert.equal(adapter.mapper.parentOf("child-untracked"), "call_untracked");
  assert.equal(adapter.childPulls.has("child-untracked"), true);

  const { timeline, rows } = buildTimeline(events, adapter);
  const workerCard = timeline.items.find((it) => it.toolCallId === "call_spawn_1");
  assert.ok((rows.children.get(workerCard.id) ?? []).some((it) => it.toolCallId === "cmd-turn-1"));
  assert.ok(timeline.items.some((it) => it.toolCallId === "call_untracked" && it.detail.description === "legacy_worker"));

  await adapter.dispose();
});

test("history() restores subAgentActivity cards, multi-turn child tools, nested subagents, and deduplicates legacy spawnAgent", async () => {
  const { adapter } = createHarness({
    turnsHandler: async (params) => {
      if (params.threadId === "root-thread") {
        return {
          data: [{
            id: "root-turn-1",
            status: "completed",
            startedAt: 1000,
            completedAt: 1020,
            items: [
              { type: "userMessage", id: "u1", content: [{ type: "text", text: "Check repo" }] },
              {
                type: "subAgentActivity",
                id: "call_start_a",
                kind: "started",
                agentThreadId: "child-a",
                agentPath: "/root/tracker",
                model: "gpt-6-luna",
                reasoningEffort: "max",
                startedAtMs: 1001000,
              },
              {
                type: "collabAgentToolCall",
                id: "call_wait_1",
                tool: "wait",
                status: "completed",
                senderThreadId: "root-thread",
                receiverThreadIds: [],
                agentsStates: {},
              },
              {
                type: "subAgentActivity",
                id: "subagent-completed-a",
                kind: "completed",
                agentThreadId: "child-a",
                agentPath: "/root/tracker",
                startedAtMs: 1005250,
                completedAtMs: 1005250,
              },
              {
                type: "collabAgentToolCall",
                id: "legacy_spawn_b",
                tool: "spawnAgent",
                status: "completed",
                senderThreadId: "root-thread",
                receiverThreadIds: ["child-b"],
                prompt: "legacy worker",
                agentsStates: { "child-b": { status: "completed", message: "done" } },
                durationMs: 2500,
              },
              // Same childThreadId also emitted as subAgentActivity(started): must NOT duplicate card.
              {
                type: "subAgentActivity",
                id: "dup_start_b",
                kind: "started",
                agentThreadId: "child-b",
                agentPath: "/root/legacy_dup",
              },
              { type: "agentMessage", id: "root-msg-1", text: "All checks done." },
            ],
          }],
        };
      }
      if (params.threadId === "child-a") {
        return {
          data: [
            {
              id: "ca-turn-2",
              status: "completed",
              startedAt: 1003,
              completedAt: 1005,
              items: [
                {
                  type: "commandExecution",
                  id: "ca-cmd-2",
                  command: "git diff --stat",
                  cwd: "/repo",
                  status: "completed",
                  commandActions: [],
                  aggregatedOutput: "1 file changed",
                  exitCode: 0,
                  durationMs: 30,
                },
                { type: "agentMessage", id: "ca-msg-2", text: "Tracker turn 2 complete." },
              ],
            },
            {
              id: "ca-turn-1",
              status: "completed",
              startedAt: 1001,
              completedAt: 1003,
              items: [
                {
                  type: "commandExecution",
                  id: "ca-cmd-1",
                  command: "cat AGENTS.md",
                  cwd: "/repo",
                  status: "completed",
                  commandActions: [{ type: "read", path: "/repo/AGENTS.md" }],
                  aggregatedOutput: "# Agents",
                  exitCode: 0,
                  durationMs: 10,
                },
                // Backlink to /root inside child must not create a card.
                {
                  type: "subAgentActivity",
                  id: "ca-backlink",
                  kind: "interacted",
                  agentThreadId: "root-thread",
                  agentPath: "/root",
                },
                // Nested grandchild spawned inside child-a!
                {
                  type: "subAgentActivity",
                  id: "grandchild-start",
                  kind: "started",
                  agentThreadId: "grandchild-1",
                  agentPath: "/root/tracker/leaf",
                  model: "gpt-6.1-terra",
                  startedAtMs: 1001500,
                },
                {
                  type: "subAgentActivity",
                  id: "grandchild-done",
                  kind: "completed",
                  agentThreadId: "grandchild-1",
                  agentPath: "/root/tracker/leaf",
                  completedAtMs: 1002200,
                },
              ],
            },
          ],
        };
      }
      if (params.threadId === "grandchild-1") {
        return {
          data: [{
            id: "gc-turn-1",
            status: "completed",
            startedAt: 1001,
            completedAt: 1002,
            items: [
              {
                type: "commandExecution",
                id: "gc-cmd-1",
                command: "echo leaf",
                cwd: "/repo",
                status: "completed",
                commandActions: [],
                aggregatedOutput: "leaf",
                exitCode: 0,
                durationMs: 5,
              },
            ],
          }],
        };
      }
      if (params.threadId === "child-b") {
        return {
          data: [{
            id: "cb-turn-1",
            status: "completed",
            startedAt: 1006,
            completedAt: 1008,
            items: [
              {
                type: "commandExecution",
                id: "cb-cmd-1",
                command: "echo legacy",
                cwd: "/repo",
                status: "completed",
                commandActions: [],
                aggregatedOutput: "legacy",
                exitCode: 0,
              },
            ],
          }],
        };
      }
      return { data: [] };
    },
  });

  const historyEvents = await adapter.history();
  const { timeline, rows } = buildTimeline(historyEvents, adapter, { phase: "idle" });

  const agentCards = timeline.items.filter((it) => it.kind === "tool" && it.detail?.type === "agent");
  assert.deepEqual(
    Array.from(agentCards, (it) => it.toolCallId),
    ["call_start_a", "grandchild-start", "legacy_spawn_b"],
  );

  const cardA = agentCards[0];
  assert.equal(cardA.status, "done");
  assert.equal(cardA.durationMs, 4250);
  assert.equal(cardA.detail.description, "tracker");
  assert.equal(cardA.detail.agentType, "gpt-6-luna");

  const cardAChildren = rows.children.get(cardA.id) ?? [];
  assert.equal(cardAChildren.some((it) => it.toolCallId === "ca-cmd-1" && it.detail.type === "read"), true);
  assert.equal(cardAChildren.some((it) => it.toolCallId === "ca-cmd-2" && it.detail.type === "bash"), true);
  assert.equal(cardAChildren.some((it) => it.toolCallId === "grandchild-start"), true);
  assert.equal(cardAChildren.some((it) => it.kind === "assistant" && it.text === "Tracker turn 2 complete."), true);
  assert.equal(cardAChildren.some((it) => it.toolCallId === "ca-backlink"), false);

  const grandchildCard = agentCards[1];
  assert.equal(grandchildCard.durationMs, 700);
  assert.equal(grandchildCard.parent, cardA.id);
  const grandchildChildren = rows.children.get(grandchildCard.id) ?? [];
  assert.equal(grandchildChildren.some((it) => it.toolCallId === "gc-cmd-1"), true);

  const cardB = agentCards[2];
  assert.equal((rows.children.get(cardB.id) ?? []).some((it) => it.toolCallId === "cb-cmd-1"), true);

  // Empty-receiver wait should remain suppressed from top-level timeline rows.
  assert.equal(timeline.items.some((it) => it.toolCallId === "call_wait_1"), false);
  // Child tools must never appear at top level.
  assert.equal(rows.some((row) => row.kind === "item" && ["ca-cmd-1", "ca-cmd-2", "gc-cmd-1"].includes(row.item?.toolCallId)), false);

  // Resumed session seeded mapper state so a subsequent live interacted polls child-a.
  assert.equal(adapter.mapper.parentOf("child-a"), "call_start_a");
  assert.equal(adapter.mapper.childTurnsCompleted.has("child-a:ca-turn-2"), true);
  adapter.onNotification("item/completed", {
    threadId: "root-thread",
    turnId: "root-turn-2",
    item: {
      type: "subAgentActivity",
      id: "call_resume_wake",
      kind: "interacted",
      agentThreadId: "child-a",
      agentPath: "/root/tracker",
    },
  });
  assert.equal(adapter.childPulls.has("child-a"), true);

  await adapter.dispose();
});

test("providers-loader wires enhanceCodexAdapter for codex and ignores minimal stubs", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-loader-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const providerFile = path.join(appHome, "data", "quartz", "providers.json");
  await mkdir(path.dirname(providerFile), { recursive: true });
  await writeFile(providerFile, JSON.stringify({
    providers: [
      { id: "codex", label: "Codex", command: "codex", transport: "codex" },
    ],
  }));

  let created;
  const providers = await loadProviderFactories({
    appHome,
    nativeHooks: {
      codex: {
        create: (opts) => {
          created = new CodexAdapter(opts);
          return created;
        },
        tuiSession: () => ({ session: "codex:1" }),
      },
    },
  });
  const adapter = providers.codex.create({ cwd: "/repo", args: [] });
  assert.equal(adapter, created);
  adapter.thread = "root-1";
  adapter.mapper.reset("root-1");
  const events = [];
  adapter.host = { emit: (ev) => events.push(ev), log() {} };
  adapter.onNotification("item/started", {
    threadId: "root-1",
    turnId: "turn-1",
    item: { type: "subAgentActivity", id: "call_1", kind: "started", agentThreadId: "child-1", agentPath: "/root/scout" },
  });
  assert.equal(events.some((ev) => ev.type === "tool_started" && ev.callId === "call_1"), true);
  adapter.stopChildPolling();

  // Minimal stub objects are left untouched.
  const stub = { kind: "stub" };
  assert.equal(enhanceCodexAdapter(stub), stub);
});
