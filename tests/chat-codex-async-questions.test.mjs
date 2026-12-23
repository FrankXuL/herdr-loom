import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { buildRows } from "../mods/chat/rows.js";
import { enhanceCodexAsyncQuestionsAdapter, CODEX_ASYNC_QUESTIONS_CUSTOM_TYPE } from "../runtime/herdr-chat/host/codex-async-questions.js";
import { enhanceCodexAdapter } from "../runtime/herdr-chat/host/codex-subagents.js";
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
const toolsCode = sliceBetween(source, "// host/tools.ts", "// host/imagesize.ts").replace(/^import .*$/m, "");
const { NO_TOOLS, firstLine, prettyArgs, diffFromChanges, presentTool, applyResult, relPath, str, num } = vm.runInNewContext(
  `${toolsCode}\n({ NO_TOOLS, firstLine, prettyArgs, diffFromChanges, presentTool, applyResult, relPath, str, num });`,
  { relative: path.relative, isAbsolute: path.isAbsolute, Buffer },
);
const Timeline = vm.runInNewContext(
  `${sliceBetween(source, "var LIMITS = {", "// host/commands.ts")}\nTimeline;`,
  { NO_TOOLS, prettyArgs, presentTool, applyResult, stripAnsi, toSpans, imageSize: () => null, Buffer, structuredClone },
);
const { CodexMapper } = vm.runInNewContext(
  `${sliceBetween(source, "// host/providers/codex/map.ts", "// host/providers/codex/rollout.ts")}\n({ CodexMapper });`,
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
  str6: (value) => typeof value === "string" ? value : undefined,
  num5: (value) => typeof value === "number" && Number.isFinite(value) ? value : undefined,
  errText2: (error) => error instanceof Error ? error.message : String(error),
  userContent: () => ({ text: "", images: 0, imageBlocks: [] }),
  typedText: (text) => text,
  setInterval: (callback, delay) => {
    const handle = { callback, delay, active: true, unref() {} };
    intervals.push(handle);
    return handle;
  },
  clearInterval: (handle) => { if (handle) handle.active = false; },
});

function adapterHarness() {
  const events = [];
  const adapter = enhanceCodexAsyncQuestionsAdapter(enhanceCodexAdapter(
    new CodexAdapter({ command: "codex", args: [], cwd: "/repo" }),
  ));
  adapter.thread = "primary-thread";
  adapter.mapper.reset(adapter.thread);
  adapter.host = { emit: (event) => events.push(event), log() {}, running: true, working: true };
  return { adapter, events };
}

function questionItem(overrides = {}) {
  return {
    type: "agentMessage",
    delivery: "async",
    id: "ask-item-1",
    text: "Which runtime should I use?",
    questions: [
      { title: "Choose a runtime", options: ["Node", "Bun"] },
      { title: "Any detail?", options: null },
    ],
    ...overrides,
  };
}

function settleAndBuild(events, adapter) {
  adapter.onNotification("turn/completed", { threadId: adapter.thread, turn: { id: "turn-1", status: "completed" } });
  const timeline = new Timeline("/repo", null, adapter.tools);
  for (const event of events) timeline.apply(event);
  return { timeline, rows: buildRows(timeline.items, { phase: "idle", dialog: null }) };
}

test("Codex async question completion replaces streamed markdown with one real Timeline custom row", () => {
  const { adapter, events } = adapterHarness();
  adapter.onNotification("item/started", { threadId: "primary-thread", item: { ...questionItem(), text: "" } });
  adapter.onNotification("item/agentMessage/delta", { threadId: "primary-thread", itemId: "ask-item-1", delta: "Which runtime should I use?" });
  const completed = { threadId: "primary-thread", item: questionItem() };
  adapter.onNotification("item/completed", completed);
  adapter.onNotification("item/completed", completed);

  assert.equal(completed.item.text, "Which runtime should I use?", "the incoming app-server notification stays intact");
  assert.equal(events.filter((event) => event.type === "custom").length, 1, "repeated completion does not duplicate the question row");
  const { timeline, rows } = settleAndBuild(events, adapter);
  const [card] = timeline.items.filter((item) => item.kind === "custom");
  assert.equal(card.customType, CODEX_ASYNC_QUESTIONS_CUSTOM_TYPE);
  assert.deepEqual(JSON.parse(card.text), {
    id: "ask-item-1",
    text: "Which runtime should I use?",
    questions: [
      { title: "Choose a runtime", options: ["Node", "Bun"] },
      { title: "Any detail?", options: [] },
    ],
  });
  assert.equal(timeline.items.some((item) => item.kind === "assistant" && item.text.trim()), false, "the native Markdown block is cleared");
  assert.equal(rows.some((row) => row.kind === "item" && row.item?.kind === "assistant"), false, "the cleared block is not rendered as an assistant row");
});

test("Codex async question completed without started or delta still creates a question row", () => {
  const { adapter, events } = adapterHarness();
  adapter.onNotification("item/completed", { threadId: "primary-thread", item: questionItem() });
  const { timeline } = settleAndBuild(events, adapter);

  const cards = timeline.items.filter((item) => item.kind === "custom");
  assert.equal(cards.length, 1);
  assert.equal(JSON.parse(cards[0].text).id, "ask-item-1");
  assert.equal(timeline.items.some((item) => item.kind === "assistant" && item.text.trim()), false);
});

test("oversized async question payload keeps the full native Markdown message", () => {
  const { adapter, events } = adapterHarness();
  const text = "x".repeat(256 * 1024);
  adapter.onNotification("item/completed", {
    threadId: "primary-thread",
    item: questionItem({ text }),
  });

  assert.equal(events.some((event) => event.type === "custom"), false);
  const markdown = events.find((event) => event.type === "assistant_block_end");
  assert.equal(markdown?.text.length, text.length, "oversized payload is forwarded unchanged rather than blanked");
});

test("questions without valid choice options and non-primary notifications keep the native mapper behavior", () => {
  const { adapter, events } = adapterHarness();
  const noOptions = questionItem({ questions: [{ title: "Tell me more", options: null }] });
  adapter.onNotification("item/completed", { threadId: "primary-thread", item: noOptions });
  adapter.onNotification("item/completed", { threadId: "primary-thread", item: questionItem({ id: "sync-ask", delivery: "sync" }) });
  adapter.onNotification("item/completed", { threadId: "primary-thread", item: questionItem({ id: "bad-ask", questions: [{ title: "Pick", options: ["A", 2] }] }) });
  adapter.onNotification("item/completed", { threadId: "child-thread", item: questionItem({ id: "child-ask" }) });
  adapter.onNotification("turn/completed", { threadId: "primary-thread", turn: { id: "turn-1", status: "completed" } });

  assert.equal(events.some((event) => event.type === "custom"), false);
  const timeline = new Timeline("/repo", null, adapter.tools);
  for (const event of events) timeline.apply(event);
  assert.deepEqual(JSON.parse(JSON.stringify(timeline.items.filter((item) => item.kind === "assistant").map((item) => item.text))), [
    "Which runtime should I use?",
    "Which runtime should I use?",
    "Which runtime should I use?",
  ], "unstructured, sync and invalid question items keep their ordinary Markdown text");
});

test("providers-loader consumes the Primary Chat opt-in before child processes can inherit it", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-codex-async-questions-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const flag = "HERDR_CHAT_CODEX_ASYNC_QUESTIONS";
  const previous = process.env[flag];
  try {
    delete process.env[flag];
    const disabledObserved = [];
    const disabledEvents = [];
    const disabledFactories = await loadProviderFactories({
      appHome,
      nativeHooks: {
        codex: {
          create: () => ({
            thread: "primary-thread",
            onNotification(method, params) { disabledObserved.push({ method, params }); },
            emit(event) { disabledEvents.push(event); },
          }),
        },
      },
    });
    disabledFactories.codex.create().onNotification("item/completed", {
      threadId: "primary-thread",
      item: questionItem(),
    });
    assert.equal(disabledObserved[0].params.item.text, "Which runtime should I use?", "the default-off path passes the notification through unchanged");
    assert.equal(disabledEvents.length, 0);

    const observed = [];
    const events = [];
    process.env[flag] = "1";
    const factories = await loadProviderFactories({
      appHome,
      nativeHooks: {
        codex: {
          create: () => ({
            thread: "primary-thread",
            onNotification(method, params) { observed.push({ method, params }); },
            emit(event) { events.push(event); },
          }),
        },
      },
    });
    assert.equal(process.env[flag], undefined, "the one-shot feature flag is removed from the host environment");
    for (const adapter of [factories.codex.create(), factories.codex.create()]) {
      adapter.onNotification("item/completed", {
        threadId: "primary-thread",
        item: questionItem(),
      });
    }
    assert.equal(observed[0].params.item.text, "", "the native notification is mapped with its Markdown body cleared");
    assert.equal(events.filter((event) => event.type === "custom").length, 2, "each adapter created from this loaded factory gets the opt-in wrapper");
  } finally {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  }
});
