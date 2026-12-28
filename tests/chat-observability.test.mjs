import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ContextPublisher, CONTEXT_SHARED, contextRecord } from "../mods/chat/context-publish.js";
import { contextFor, contextPresentation } from "../mods/wb-agents/context.js";
import { buildRows } from "../mods/chat/rows.js";

const root = new URL("../", import.meta.url);
const storeSource = await readFile(new URL("mods/chat/store.js", root), "utf8");
const chromeSource = await readFile(new URL("mods/chat/chrome.js", root), "utf8");
const chatSource = await readFile(new URL("mods/chat/main.js", root), "utf8");
const agentsSource = await readFile(new URL("mods/wb-agents/main.js", root), "utf8");

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected source marker after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

function storeHarness() {
  const emptyState = block(storeSource, "export const EMPTY_STATE = {", "\nexport class Store {").replace("export const", "const");
  const storeClass = block(storeSource, "export class Store {", "\n}").replace("export class", "class") + "\n}";
  return new Function("typedText", `${emptyState}\n${storeClass}\nreturn { Store, EMPTY_STATE };`)(() => "");
}

function chatHarness() {
  const chatClass = block(chatSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump")
    .replace("export default", "") + "\n}";
  const findHelpers = block(chatSource, "function hasFindItem(", "\nfunction projectItemRows(");
  const projectHelpers = block(chatSource, "function projectItemRows(", "\nfunction findRowTop(");
  const findRowTopSource = block(chatSource, "function findRowTop(", "\n// A Delegation Run's prompt");
  return new Function("View", "typedText", "readableRunText", "parseQuotedMessage", "QUOTE_HEADER", "GROUP_PAGE_SIZE", `${findHelpers}\n${projectHelpers}\n${findRowTopSource}\n${chatClass}\nreturn Object.assign(HerdrChat, { projectFindRows });`)(
    class View {}, (item) => item?.text ?? "", (text) => String(text ?? ""), (text) => ({ quotes: [], instruction: text }), "--- Quote · ",
    12,
  );
}

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }
  id(value) { this.idValue = value; return this; }
  size(value) { this.sizeValue = value; return this; }
  h(value) { this.height = value; return this; }
  min_h(value) { this.minHeight = value; return this; }
  max_h(value) { this.maxHeight = value; return this; }
  overflow_y_scroll() { this.scrollable = true; return this; }
  w(value) { this.width = value; return this; }
  px(value) { this.paddingX = value; return this; }
  py(value) { this.paddingY = value; return this; }
  pl(value) { this.paddingLeft = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  flex_wrap() { this.wraps = true; return this; }
  border_1() { this.bordered = true; return this; }
  border_t_1() { this.borderTop = true; return this; }
  border_color(value) { this.borderColor = value; return this; }
  p(value) { this.padding = value; return this; }
  font_medium() { this.fontMedium = true; return this; }
  rounded(value) { this.radius = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  justify_between() { return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  truncate() { return this; }
  whitespace_nowrap() { return this; }
  overflow_hidden() { return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  my(value) { this.marginY = value; return this; }
  shadow_md() { return this; }
  h_full() { return this; }
  w_full() { return this; }
  text_right() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

const makeElement = (kind) => () => new FakeElement(kind);
const textIn = (node) => typeof node === "string"
  ? node
  : node?.nodes?.map(textIn).join("") ?? "";
const walkNodes = (node) => [node, ...(node?.nodes ?? []).flatMap(walkNodes)];

function footerHarness() {
  const statusWidth = block(chromeSource, "const STATUS_MAX = 28;", "function ring(");
  const ring = block(chromeSource, "function ring(", "function chipEl(");
  const chipHelpers = block(chromeSource, "function chipEl(", "function surface(");
  const surface = block(chromeSource, "function surface(", "function formatCount(");
  const footer = block(chromeSource, "function formatCount(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  return new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${statusWidth}\n${ring}\n${chipHelpers}\n${surface}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open(value) { this.openValue = value; return this; }, on_open_change(handler) { this.openHandler = handler; return this; },
        trigger(value) { this.triggerNode = value; return this; }, content(value) { this.contentNode = value; return this; },
      }),
    }, "chat", (color, opacity) => ({ color, opacity }), String, icon, String, providerIcon,
    (value) => value, (parts) => parts.map((part) => part.text ?? "").join(""), (value) => value,
    (value) => value, () => ({}), () => [], () => new FakeElement("statuses"),
  );
}

function footerView({ width, percent = 84.99, telemetry = null, statuses = [], thinkingLevels = [], sourceSnapshot = null, groupMode = false } = {}) {
  return {
    contextDetailsOpen: false,
    groupMode,
    lastSentContext: {
      text: "Summarize the preview changes",
      itemId: "user-8",
      quotes: [{ id: "reply:reply-4", source: "Primary Agent", label: "reply · Layout", text: "Keep it readable." }],
      images: [{ path: "/repo/notes.png", size: 12_000 }],
    },
    store: {
      state: {
        model: { name: "Codex", contextWindow: 200_000 },
        capabilities: {
          thinkingLevels,
          serviceTiers: [{ id: "default", label: "Standard" }, { id: "fast", label: "Fast" }],
          permissionModes: [{ id: "ask", label: "Ask" }],
          extensionUi: true,
        },
        serviceTier: "fast",
        permissionMode: "ask",
        usage: { percent, contextTokens: 169_980, contextWindow: 200_000, cost: null },
        telemetry,
      },
      items: [
        { id: "user-8", kind: "user", text: "Summarize the preview changes" },
        { id: "tool-8", kind: "tool", name: "read", text: "Read preview.md" },
      ],
    },
    providerId: () => "codex",
    providerName: () => "Codex",
    control() {},
    setContextDetailsOpen(open) { this.contextDetailsOpen = open; },
    openContextSource(id) { this.openedSource = id; },
    contextSourceSnapshot() {
      return sourceSnapshot ?? {
        status: "sent", itemId: "user-8", text: "Summarize the preview changes",
        quotes: [{ id: "reply:reply-4", source: "Primary Agent", label: "reply · Layout", text: "Keep it readable." }],
        images: [{ path: "/repo/notes.png" }],
        tools: [{ id: "tool-8", kind: "tool", title: "read preview.md", status: "done" }],
        pendingToolCount: 0,
      };
    },
    contextSourceExpanded() { return false; },
    visibleStatuses: () => statuses,
    hiddenStatuses: () => [],
  };
}

function loadAgentsClass(ports = {}) {
  const bindings = {
    View: class {},
    Popover: {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open(value) { this.openValue = value; return this; },
        on_open_change(handler) { this.openHandler = handler; return this; },
        trigger(value) { this.triggerNode = value; return this; },
        content(value) { this.contentNode = value; return this; },
      }),
    },
    props: () => null,
    checking: () => false,
    terminals: () => [],
    panes: () => [],
    focused: () => null,
    spaces: () => [],
    run() {},
    theme: () => ({}),
    shared: () => ({}),
    setShared() {},
    setAgentOrder() {},
    openOverlay() {},
    closeOverlay() {},
    window: () => null,
    layout: () => ({}),
    appHome: () => "/app",
    exec: async () => ({ code: 1, stdout: "" }),
    routeSubagentClick: () => null,
    contextFor,
    contextPercent: (reading) => reading?.pct ?? null,
    contextPresentation,
    contextTerminals: () => [],
    supportedProviderForTerminal: () => null,
    localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
    div: makeElement("div"),
    v_flex: makeElement("v_flex"),
    h_flex: makeElement("h_flex"),
    ...ports,
  };
  const body = agentsSource
    .replace(/^import[^\n]*;\n/gm, "")
    .replace("export default class Agents", "class Agents");
  return new Function(...Object.keys(bindings), `${body}\nreturn Agents;`)(...Object.values(bindings));
}

test("shared context publishes live and exact telemetry and cleans it up with the chat", () => {
  let shared = {};
  let now = 100;
  const publisher = new ContextPublisher({
    chatId: "chat-observability",
    readShared: (key) => { assert.equal(key, CONTEXT_SHARED); return shared; },
    setShared: (key, value) => { assert.equal(key, CONTEXT_SHARED); shared = value; },
    now: () => now,
  });
  const usage = { percent: 85, contextTokens: 170_000, contextWindow: 200_000 };
  const live = { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true };

  assert.equal(publisher.publish({ usage, telemetry: live, terminalAddress: "host-observability" }), true);
  assert.deepEqual(shared["host-observability"], {
    pct: 85, used: 170_000, window: 200_000, updatedAt: 100, contextSource: "Provider Runtime usage",
    rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true,
  });
  assert.strictEqual(contextFor({ shared, address: "host-observability", chatId: "chat-observability", now }), shared["host-observability"]);

  now = 200;
  const settled = { rate: 58, rateEstimated: false, ttftMs: 920, cacheHitPct: 68, outputTokens: 340, streaming: false };
  assert.equal(publisher.publish({ usage, telemetry: settled, terminalAddress: "host-observability" }), true);
  assert.equal(shared["chat:chat-observability"].rate, 58);
  assert.equal(shared["chat:chat-observability"].streaming, false);
  assert.equal(shared["chat:chat-observability"].outputTokens, 340);
  assert.equal(shared["chat:chat-observability"].updatedAt, 200);

  now = 300;
  assert.equal(publisher.publish({ usage, telemetry: { streaming: true }, terminalAddress: "host-observability" }), true);
  assert.deepEqual(shared["host-observability"], {
    pct: 85, used: 170_000, window: 200_000, updatedAt: 300, contextSource: "Provider Runtime usage", streaming: true,
  }, "a new turn clears the prior turn's rate, TTFT, and cache figures");
  now = 400;
  assert.equal(publisher.publish({ usage, telemetry: { rate: 0, rateEstimated: false, streaming: true }, terminalAddress: "host-observability" }), true);
  assert.equal(shared["host-observability"].rate, 0, "zero throughput is a real telemetry value");

  publisher.close();
  assert.deepEqual(shared, {});
});

test("rate-only shared telemetry is visible to another agents pane", () => {
  let shared = {};
  const publisher = new ContextPublisher({
    chatId: "chat-rate-only",
    readShared: () => shared,
    setShared: (_key, value) => { shared = value; },
    now: () => 500,
  });
  assert.equal(publisher.publish({ telemetry: { rate: 0, rateEstimated: false, streaming: true }, terminalAddress: "host-rate-only" }), true);
  const reading = contextFor({ shared, address: "host-rate-only", chatId: "chat-rate-only", now: 500 });
  assert.equal(reading.rate, 0);
  assert.match(contextPresentation(reading).tooltip, /0 tok\/s/);
  const combined = contextFor({
    shared: { "host-rate-only": { ...reading, pct: null, used: null, window: null } },
    tui: { "host-rate-only": { pct: 30, used: 60_000, window: 200_000 } },
    address: "host-rate-only",
    now: 500,
  });
  assert.equal(contextPresentation(combined).percent, 30, "rate-only shared data keeps the local context meter visible");
  assert.equal(combined.rate, 0);
  publisher.close();
  assert.deepEqual(shared, {});
});

test("Store merges telemetry patches within a turn and clears the previous turn on streaming start", () => {
  const { Store } = storeHarness();
  const store = new Store();
  store.snapshot({ seq: 1, state: { telemetry: { rate: 58, rateEstimated: false, ttftMs: 800, cacheHitPct: 50, streaming: false } }, items: [] });

  assert.equal(store.patch({ seq: 2, state: { telemetry: { streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { streaming: true });
  assert.equal(store.patch({ seq: 3, state: { telemetry: { rate: 42, rateEstimated: true, streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, streaming: true });
  assert.equal(store.patch({ seq: 4, state: { telemetry: { ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: true });
  assert.equal(store.patch({ seq: 5, state: { telemetry: { streaming: false } } }), true);
  assert.deepEqual(store.state.telemetry, { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, outputTokens: 310, streaming: false });
  assert.equal(store.patch({ seq: 6, state: { telemetry: { streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, { streaming: true }, "a subsequent turn starts with no stale values");
  assert.equal(store.patch({ seq: 7, state: { telemetry: { rate: 0, rateEstimated: false, streaming: true } } }), true);
  assert.equal(store.state.telemetry.rate, 0);
});

test("a new unknown cache status clears stale cache percentages and counts while retaining other live telemetry", () => {
  const { Store } = storeHarness();
  const store = new Store();
  store.snapshot({ seq: 1, state: { telemetry: {
    rate: 58, rateEstimated: false, ttftMs: 800, outputTokens: 120, streaming: true,
    cacheUsageStatus: "available", cacheHitPct: 80, inputTokens: 20_000,
    cacheReadTokens: 96_000, cacheWriteTokens: 4_000, effectiveInputTokens: 120_000,
    cacheScope: "this execution", cacheSource: "Provider Runtime telemetry",
  } }, items: [] });

  assert.equal(store.patch({ seq: 2, state: { telemetry: {
    cacheUsageStatus: "unknown", cacheReadTokens: 30_000,
    cacheScope: "this execution", cacheSource: "Provider Runtime telemetry", streaming: true,
  } } }), true);
  assert.deepEqual(store.state.telemetry, {
    rate: 58, rateEstimated: false, ttftMs: 800, outputTokens: 120, streaming: true,
    cacheUsageStatus: "unknown", cacheReadTokens: 30_000,
    cacheScope: "this execution", cacheSource: "Provider Runtime telemetry",
  });

  assert.equal(store.patch({ seq: 3, state: { telemetry: { cacheUsageStatus: "not_provided", streaming: true } } }), true);
  assert.deepEqual(store.state.telemetry, {
    rate: 58, rateEstimated: false, ttftMs: 800, outputTokens: 120, streaming: true,
    cacheUsageStatus: "not_provided",
  });
});

test("chat publishes telemetry with usage and the current host address", () => {
  const Chat = chatHarness();
  const chat = Object.create(Chat.prototype);
  const payloads = [];
  chat.store = { state: { usage: { percent: 40 }, model: { contextWindow: 200_000 }, telemetry: { rate: 42, rateEstimated: true, streaming: true } } };
  chat.contextPublisher = { publish: (payload) => payloads.push(payload) };
  chat.contextHostAddress = "host-current";
  chat.publishContext();
  assert.deepEqual(payloads, [{
    usage: { percent: 40 }, model: { contextWindow: 200_000 }, terminalAddress: "host-current",
    telemetry: { rate: 42, rateEstimated: true, streaming: true },
  }]);
});
test("context source snapshot is anchored to the latest sent user item and only completed tools in that turn", () => {
  const Chat = chatHarness();
  const chat = Object.create(Chat.prototype);
  chat.lastSentContext = null;
  chat.store = { items: [
    { id: "old-user", kind: "user", source: "composer", text: "previous prompt" },
    { id: "old-tool", kind: "tool", status: "done", title: "old read" },
    { id: "current-user", kind: "user", source: "composer", text: "current prompt", images: ["/repo/a.png"] },
    { id: "tool-done", kind: "tool", status: "done", title: "read current" },
    { id: "tool-running", kind: "tool", status: "running", title: "write current" },
  ] };
  const snapshot = chat.contextSourceSnapshot();
  assert.equal(snapshot.itemId, "current-user");
  assert.equal(snapshot.text, "current prompt");
  assert.deepEqual(snapshot.images, ["/repo/a.png"]);
  assert.deepEqual(snapshot.tools.map((item) => item.id), ["tool-done"]);
  assert.equal(snapshot.pendingToolCount, 1);

  chat.sendQueue = { list: () => [{ text: "still only in the client queue" }] };
  assert.equal(chat.contextSourceSnapshot().itemId, "current-user", "a client-only queued message is not part of the host timeline");
  chat.store.items.push(
    { id: "queued-user", kind: "user", source: "queued", text: "follow-up after this turn", images: ["/repo/follow-up.png"] },
    { id: "queued-tool", kind: "tool", status: "completed", title: "read follow-up" },
  );
  const queuedEcho = chat.contextSourceSnapshot();
  assert.equal(queuedEcho.status, "sent", "a queued-source item in the host timeline is a confirmed sent echo");
  assert.equal(queuedEcho.itemId, "queued-user");
  assert.equal(queuedEcho.text, "follow-up after this turn");
  assert.deepEqual(queuedEcho.images, ["/repo/follow-up.png"]);
  assert.deepEqual(queuedEcho.tools.map((item) => item.id), ["queued-tool"]);
});

test("opening a tool context source expands its folded g group and jumps to that group row", () => {
  const Chat = chatHarness();
  const items = [
    { id: "user-1", kind: "user", source: "composer", text: "inspect" },
    { id: "tool-read", kind: "tool", status: "done", title: "Read file" },
    { id: "assistant-live", kind: "assistant", text: "Still working", streaming: true },
  ];
  const state = { phase: "working" };
  const chat = Object.create(Chat.prototype);
  chat.store = { items, state };
  chat.rows = buildRows(items, state);
  const [workGroup] = chat.rows.filter((row) => row.kind === "group");
  assert.equal(workGroup.id, "g-tool-read");
  chat.chatRows = () => buildRows(items, state);
  chat.groups = new Map();
  chat.groupPages = new Map();
  chat.groupScrolls = new Map();
  chat.groupAnims = new Map();
  chat.timeline = { top: 500, sticky: true, viewH: 200, h: () => 80 };
  chat.debug = { mark() {} };
  chat.jumpState = { arrived: new Set() };
  chat.jump = null;
  chat.jumpFlash = null;
  const cx = { notify() {}, timer: { after() {} } };

  chat.openContextSource({ kind: "row", rowId: "tool-read" }, cx);

  assert.equal(chat.groups.get("g-tool-read"), true, "the folded source group opens before navigation");
  assert.equal(chat.jumpFlash.rowId, "g-tool-read", "the source is anchored to its visible parent group");
  assert.equal(chat.timeline.top, 32, "navigation moves the timeline to the group's top after the prior user row");
});

test("context-source and find navigation select the page containing the target card", () => {
  const Chat = chatHarness();
  const items = [{ id: "user-1", kind: "user", text: "inspect" }];
  for (let i = 0; i < 43; i++) items.push({ id: `tool-${i}`, kind: "tool", status: "done", title: `Tool ${i}` });
  items.push({ id: "nested-tool", kind: "tool", parent: "tool-17", status: "done", title: "Nested source" });
  items.push({ id: "assistant-live", kind: "assistant", text: "Still working", streaming: true });
  const state = { phase: "working" };
  const chat = Object.create(Chat.prototype);
  chat.store = { items, state };
  chat.rows = buildRows(items, state);
  const group = chat.rows.find((row) => row.kind === "group");
  assert.equal(group.items.length, 44);
  chat.chatRows = () => buildRows(items, state);
  chat.groups = new Map();
  chat.groupPages = new Map();
  chat.groupScrolls = new Map();
  chat.groupAnims = new Map();
  chat.jumpToTurn = () => "jumped";
  chat.expanded = new Set();
  chat.chatFind = {};

  for (const [target, page] of [["tool-0", 0], ["tool-17", 1], ["tool-42", 3], ["nested-tool", 1]]) {
    chat.openContextSource({ kind: "row", rowId: target }, {});
    assert.equal(chat.groupPages.get(group.id) ?? 3, page, `context source ${target} lands on page ${page + 1}`);
  }

  for (const [target, page] of [["tool-0", 0], ["tool-17", 1], ["tool-42", 3], ["nested-tool", 1]]) {
    const match = { itemId: target, rowId: group.id, expandKeys: [group.id, ...(target === "nested-tool" ? ["kids:tool-17", target] : [])] };
    chat.activateChatFind(match, chat.rows);
    assert.equal(chat.groupPages.get(group.id) ?? 3, page, `⌘F hit ${target} selects page ${page + 1}`);
    assert.equal(chat.chatFind.pending, target);
    assert.ok(Chat.projectFindRows(chat.rows, chat.rows.children, match).some((row) => row.id === target),
      `⌘F hit ${target} has a real projected timeline row`);
  }
});
test("context records retain exact cache counters and report scope without inventing missing counts", () => {
  assert.deepEqual(contextRecord({}, {}, 10, {
    cacheUsageStatus: "available", cacheHitPct: 80,
    inputTokens: 20_000, cacheReadTokens: 96_000, cacheWriteTokens: 4_000,
    effectiveInputTokens: 120_000, cacheScope: "this execution",
  }), {
    pct: null, used: null, window: null, updatedAt: 10,
    cacheHitPct: 80, inputTokens: 20_000, cacheReadTokens: 96_000, cacheWriteTokens: 4_000,
    effectiveInputTokens: 120_000, cacheUsageStatus: "available", cacheScope: "this execution",
  });
  const partial = contextRecord({}, {}, 11, { cacheUsageStatus: "unknown", inputTokens: 20_000 });
  assert.equal(partial.cacheUsageStatus, "unknown");
  assert.equal(partial.inputTokens, 20_000);
  assert.equal("cacheHitPct" in partial, false);
});

test("footer renders compact rates with context details while preserving tier and permission chips", () => {
  const { footerControls, footerTier } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert" };
  const telemetry = { rate: 42, rateEstimated: true, ttftMs: 920, cacheHitPct: 68, streaming: true };

  for (const [width, tier] of [[500, "md"], [600, "full"]]) {
    const view = footerView({ width, telemetry: { ...telemetry, outputTokens: 310 }, thinkingLevels: ["default"] });
    const rendered = footerControls(view, theme, { width });
    const popover = rendered.nodes.find((node) => node?.kind === "popover");
    const context = walkNodes(popover?.triggerNode).find((node) => node?.idValue === "chip-context");
    assert.equal(footerTier(width), tier);
    assert.ok(context, `${tier} should show the context chip`);
    assert.match(textIn(popover.triggerNode), /~42 tok\/s/);
    assert.match(textIn(popover.triggerNode), /Cache 68%/);
    assert.match(context.tooltipText, /169980 \/ 200000 tokens/);
    assert.match(context.tooltipText, /~42 tok\/s/);
    assert.match(context.tooltipText, /TTFT 920 ms/);
    assert.match(context.tooltipText, /Cache hit rate 68%/);
    assert.match(context.tooltipText, /Output 310 tokens/);
    const modelChip = rendered.nodes.find((node) => node?.idValue === "chip-model");
    assert.match(textIn(modelChip), /Fast/);
    assert.match(textIn(modelChip), /default/);
    assert.ok(view.footerChips.includes("permission"));
  }

  const narrowView = footerView({ width: 250, telemetry });
  const narrow = footerControls(narrowView, theme, { width: 250 });
  const narrowPopover = narrow.nodes.find((node) => node?.kind === "popover");
  const context = walkNodes(narrowPopover?.triggerNode).find((node) => node?.idValue === "chip-context");
  assert.ok(context, "the existing context meter remains available in narrow layouts");
  assert.match(textIn(narrowPopover.triggerNode), /42\/s/, "speed remains visible in narrow layouts");
  assert.match(textIn(narrowPopover.triggerNode), /C68%/, "cache percentage remains visible in narrow layouts");
  assert.ok(narrowView.footerChips.includes("model"));
  assert.ok(narrowView.footerChips.includes("permission"));

  const crowdedView = footerView({ width: 320, telemetry: { ...telemetry, outputTokens: 310 }, thinkingLevels: ["default"] });
  const crowded = footerControls(crowdedView, theme, { width: 320 });
  const crowdedPopover = crowded.nodes.find((node) => node?.kind === "popover");
  const crowdedContext = walkNodes(crowdedPopover?.triggerNode).find((node) => node?.idValue === "chip-context");
  assert.match(textIn(crowdedPopover.triggerNode), /~42 tok\/s/, "a crowded footer keeps output speed visible");
  assert.match(textIn(crowdedContext), /84%/);
  assert.ok(crowdedView.footerChips.includes("model"));
  assert.ok(crowdedView.footerChips.includes("permission"));

  const tokensOnlyView = footerView({ width: 500, percent: null });
  tokensOnlyView.store.state.model.contextWindow = null;
  tokensOnlyView.store.state.usage.contextWindow = null;
  const tokensOnly = footerControls(tokensOnlyView, theme, { width: 500 });
  assert.ok(tokensOnly.nodes.find((node) => node?.kind === "popover"), "unknown context remains explicit instead of disappearing");
  assert.match(textIn(tokensOnly.nodes.find((node) => node?.kind === "popover").triggerNode), /—/);
});

test("context and cache status open one per-chat usage panel with counts and source actions", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert", popover: "popover", accent: "accent" };
  const telemetry = {
    rate: 54, rateEstimated: false, cacheHitPct: 80, cacheUsageStatus: "available",
    inputTokens: 20_000, cacheReadTokens: 96_000, cacheWriteTokens: 4_000,
    effectiveInputTokens: 120_000, cacheScope: "this execution",
  };
  const view = footerView({ width: 600, percent: 67, telemetry });
  const rendered = footerControls(view, theme, { width: 600 });
  const popover = rendered.nodes.find((node) => node?.kind === "popover");
  assert.ok(popover, "the always-visible usage strip owns the details popover");
  assert.match(textIn(popover.triggerNode), /67%/);
  assert.match(textIn(popover.triggerNode), /54 tok\/s/);
  assert.match(textIn(popover.triggerNode), /Cache 80%/);
  popover.openHandler(true, { notify() {} });
  assert.equal(view.contextDetailsOpen, true);
  const openPopover = footerControls(view, theme, { width: 600 }).nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(openPopover.contentNode), /Context details/);
  assert.match(textIn(openPopover.contentNode), /169,980/);
  assert.match(textIn(openPopover.contentNode), /30,020/);
  assert.match(textIn(openPopover.contentNode), /Current Provider Runtime session/);
  assert.match(textIn(openPopover.contentNode), /Cache read/);
  assert.match(textIn(openPopover.contentNode), /96,000/);
  assert.match(textIn(openPopover.contentNode), /120,000/);
  assert.match(textIn(openPopover.contentNode), /this execution/i);
  assert.match(textIn(openPopover.contentNode), /Quote Chip/);
  assert.match(textIn(openPopover.contentNode), /Explicit attachment/);
  assert.match(textIn(openPopover.contentNode), /Tool result/);
  const toolSource = walkNodes(openPopover.contentNode).find((node) => node?.idValue === "context-source-tools");
  assert.ok(toolSource?.clickHandler, "the confirmed tool source is actionable");
  toolSource.clickHandler(null, { notify() {} });
  assert.deepEqual(view.openedSource, { kind: "row", rowId: "tool-8" }, "clicking the tool source locates its timeline row");
});


test("each quote, attachment, and tool source stays visible and opens its own timeline target", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert", popover: "popover", accent: "accent" };
  const view = footerView({
    width: 600,
    sourceSnapshot: {
      status: "sent", itemId: "user-multi", text: "Compare these inputs",
      quotes: [
        { id: "reply:reply-11", source: "Codex", label: "first quote", text: "First quoted content" },
        { id: "reply:reply-12", source: "Claude", label: "second quote", text: "Second quoted content" },
      ],
      images: [{ path: "/repo/first.png" }, { path: "/repo/second.png" }],
      tools: [
        { id: "tool-early", kind: "tool", title: "Earlier tool output", status: "done" },
        { id: "tool-late", kind: "tool", title: "Latest tool output", status: "completed" },
      ],
      pendingToolCount: 0,
    },
  });
  const collapsed = footerControls(view, theme, { width: 600 });
  collapsed.nodes.find((node) => node?.kind === "popover").openHandler(true, { notify() {} });
  const details = footerControls(view, theme, { width: 600 }).nodes.find((node) => node?.kind === "popover").contentNode;
  const detailText = textIn(details);
  assert.match(detailText, /first quote/);
  assert.match(detailText, /second quote/);
  assert.match(detailText, /first\.png/);
  assert.match(detailText, /second\.png/);
  assert.match(detailText, /Earlier tool output/);
  assert.match(detailText, /Latest tool output/);

  const clickSource = (id) => {
    const row = walkNodes(details).find((node) => node?.idValue === id);
    assert.ok(row?.clickHandler, `${id} is independently actionable`);
    row.clickHandler(null, { notify() {} });
  };
  clickSource("context-source-quote-2");
  assert.deepEqual(view.openedSource, { kind: "row", rowId: "reply-12" });
  clickSource("context-source-file-2");
  assert.deepEqual(view.openedSource, { kind: "file", path: "/repo/second.png" });
  clickSource("context-source-tool-1");
  assert.deepEqual(view.openedSource, { kind: "row", rowId: "tool-early" });
});

test("context status stays visible at md width and the compact warning begins at 85 percent", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", blocked: "blocked", ansi1: "alert" };
  const statuses = [{ key: "queue", text: "x".repeat(26), spans: [{ text: "x".repeat(26) }] }];
  const render = (telemetry, percent) => {
    const view = footerView({ width: 500, telemetry, percent, statuses });
    footerControls(view, theme, { width: 500 });
    return view;
  };
  const withoutRate = render(null, 84.99);
  const withRate = render({ rate: 58, rateEstimated: false, streaming: false }, 84.99);
  assert.ok(withoutRate.footerChips.includes("speed"));
  assert.ok(withoutRate.footerChips.includes("cache"));
  const withRatePopover = footerControls(withRate, theme, { width: 500 }).nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(withRatePopover.triggerNode), /58 tok\/s/, "reported speed remains visible in the footer");

  const beforePopover = footerControls(footerView({ width: 400, percent: 84.99 }), theme, { width: 400 }).nodes.find((node) => node?.kind === "popover");
  const atLimitPopover = footerControls(footerView({ width: 400, percent: 85 }), theme, { width: 400 }).nodes.find((node) => node?.kind === "popover");
  const before = walkNodes(beforePopover?.triggerNode).find((node) => node?.idValue === "chip-context");
  const atLimit = walkNodes(atLimitPopover?.triggerNode).find((node) => node?.idValue === "chip-context");
  const beforeRing = before.nodes.find((node) => node?.kind === "svg");
  const alertRing = atLimit.nodes.find((node) => node?.kind === "svg");
  assert.equal(beforeRing.color, theme.blocked);
  assert.equal(alertRing.color, theme.ansi1);
  assert.doesNotMatch(before.tooltipText, /\/compact/);
  assert.match(atLimit.tooltipText, /\/compact/);

  const zero = footerControls(footerView({ width: 400, percent: 50, telemetry: { rate: 0, rateEstimated: false } }), theme, { width: 400 })
    .nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(zero.triggerNode), /0 tok\/s/);
  const exact = footerControls(footerView({ width: 600, percent: 50, telemetry: { rate: 58, rateEstimated: false } }), theme, { width: 600 })
    .nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(exact.triggerNode), /58 tok\/s/);
  assert.doesNotMatch(textIn(exact.triggerNode), /~58 tok\/s/);
});

test("agent context rows show a rate without changing meter height and include context/cache details", () => {
  const Agents = loadAgentsClass();
  const agents = new Agents();
  const theme = { dim: "dim", working: "working", blocked: "blocked", border: "border" };
  const reading = {
    pct: 85, used: 170_000, window: 200_000, rate: 42, rateEstimated: true, ttftMs: 920,
    cacheHitPct: 68, inputTokens: 38_400, cacheReadTokens: 81_600, cacheWriteTokens: 0,
    effectiveInputTokens: 120_000, cacheScope: "this execution", cacheSource: "Provider Runtime telemetry",
    outputTokens: 310, streaming: true,
  };

  const meter = agents.contextMeter(theme, reading, "context-agent", 25);
  assert.equal(meter.height, 14);
  assert.match(textIn(meter), /~42\/s/);
  assert.match(meter.tooltipText, /TTFT 920 ms/);
  assert.match(meter.tooltipText, /Cache 68%/);
  assert.match(meter.tooltipText, /Output 310 tokens/);
  assert.match(meter.tooltipText, /Streaming/);
  assert.match(meter.tooltipText, /\/compact/);
  const cachePopover = meter.nodes.find((node) => node?.kind === "popover");
  assert.ok(cachePopover);
  assert.match(textIn(cachePopover.triggerNode), /Cache 68%/);
  assert.match(textIn(cachePopover.contentNode), /170,000/);
  assert.match(textIn(cachePopover.contentNode), /30,000/);
  assert.match(textIn(cachePopover.contentNode), /200,000/);
  assert.match(textIn(cachePopover.contentNode), /Current Agent session/);
  assert.match(textIn(cachePopover.contentNode), /81,600/);
  assert.match(textIn(cachePopover.contentNode), /120,000/);
  assert.match(textIn(cachePopover.contentNode), /this execution/i);
  assert.match(textIn(cachePopover.contentNode), /Provider Runtime telemetry/);
  assert.equal(meter.nodes.find((node) => node?.color === theme.blocked)?.color, theme.blocked, "streaming telemetry keeps the context warning color");
  cachePopover.openHandler(true, { notify() {} });
  assert.equal(agents.contextCachePopover, "context-agent");

  const idleMeter = agents.contextMeter(theme, { ...reading, streaming: false }, "context-agent-idle", 25);
  assert.equal(idleMeter.height, 14);
  assert.match(textIn(idleMeter), /85%/, "idle rows return to the context percentage label");
  assert.doesNotMatch(textIn(idleMeter), /~42\/s/, "idle rows do not keep the streaming rate label");
  assert.match(idleMeter.tooltipText, /~42 tok\/s/, "the tooltip retains the last rate");
  assert.match(idleMeter.tooltipText, /TTFT 920 ms/);
  assert.match(idleMeter.tooltipText, /Cache 68%/);
  assert.match(idleMeter.tooltipText, /Output 310 tokens/);
  assert.match(idleMeter.tooltipText, /\/compact/);
  assert.equal(idleMeter.nodes.find((node) => node?.color === theme.blocked)?.color, theme.blocked, "idle context warning color is unchanged");

  const rateOnly = agents.contextMeter(theme, { rate: 0, rateEstimated: false, streaming: false }, "context-rate-only", 25);
  assert.ok(rateOnly, "a live speed can render before a context percentage is available");
  assert.equal(rateOnly.height, 8);
  assert.match(textIn(rateOnly), /0\/s/);

  const unknownMeter = agents.contextMeter(theme, { used: 100, window: 200, cacheUsageStatus: "not_provided" }, "context-agent-unknown", 25);
  const unknownPopover = unknownMeter.nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(unknownPopover.triggerNode), /Cache unknown/);
  assert.match(textIn(unknownPopover.contentNode), /RateUnknown/);
  assert.doesNotMatch(textIn(unknownPopover.contentNode), /Rate\d+%/);

  const zeroMeter = agents.contextMeter(theme, {
    used: 100, window: 200, cacheUsageStatus: "available", cacheHitPct: 0,
    cacheReadTokens: 0, effectiveInputTokens: 100, cacheScope: "this execution",
  }, "context-agent-zero", 25);
  const zeroPopover = zeroMeter.nodes.find((node) => node?.kind === "popover");
  assert.match(textIn(zeroPopover.triggerNode), /Cache 0%/);
  assert.match(textIn(zeroPopover.contentNode), /Rate0%/);
});
