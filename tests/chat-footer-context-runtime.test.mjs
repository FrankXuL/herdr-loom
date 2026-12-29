import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  favoriteSetFor,
  filterModels,
  groupModelRows,
  normalizeFavorites,
  providerScopesOf,
  resolveRetainedThinking,
  shouldShowSearch,
  toggleFavorite,
} from "../mods/chat/model-picker.js";

const root = new URL("../", import.meta.url);
const chromeSource = await readFile(new URL("mods/chat/chrome.js", root), "utf8");
const mainSource = await readFile(new URL("mods/chat/main.js", root), "utf8");

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected source marker after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

function textIn(node) {
  if (typeof node === "string") return node;
  return [
    ...(node?.nodes ?? []),
    ...(node?.triggerNode ? [node.triggerNode] : []),
    ...(node?.contentNode ? [node.contentNode] : []),
  ].map(textIn).join("");
}

const walkNodes = (node) => [node, ...[
  ...(node?.nodes ?? []),
  ...(node?.triggerNode ? [node.triggerNode] : []),
  ...(node?.contentNode ? [node.contentNode] : []),
].flatMap(walkNodes)];

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }

  id(value) { this.idValue = value; return this; }
  h(value) { this.height = value; return this; }
  min_h(value) { this.minHeight = value; return this; }
  p(value) { this.padding = value; return this; }
  px(value) { this.paddingX = value; return this; }
  py(value) { this.paddingY = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  flex_wrap() { this.wraps = true; return this; }
  border_1() { this.bordered = true; return this; }
  border_t_1() { this.borderTop = true; return this; }
  border_color(value) { this.borderColor = value; return this; }
  font_medium() { this.fontMedium = true; return this; }
  rounded(value) { this.radius = value; return this; }
  size(value) { this.iconSize = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  max_h(value) { this.maxHeight = value; return this; }
  overflow_y_scroll() { this.scrollable = true; return this; }
  my(value) { this.marginY = value; return this; }
  truncate() { return this; }
  overflow_hidden() { this.clipped = true; return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  justify_between() { return this; }
  shadow_md() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function footerHarness() {
  const chipHelpers = block(chromeSource, "const STATUS_MAX = 28;", "export function footerTier(");
  const footer = block(chromeSource, "export function footerTier(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const makeElement = (kind) => () => new FakeElement(kind);
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  return new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${chipHelpers}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open(value) { this.openValue = value; return this; },
        on_open_change(handler) { this.openHandler = handler; return this; },
        trigger(value) { this.triggerNode = value; return this; }, content(value) { this.contentNode = value; return this; },
      }),
    }, "chat",
    () => "alpha", () => "", icon, () => "", providerIcon, () => "", () => "", () => ({}),
    (text) => text, () => ({}), () => [], () => new FakeElement("statuses"),
  );
}

function mainHarness() {
  const chatClass = block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", " ") + "\n}";
  class PickerHarness {
    constructor(kind, title, items, onChoose, options = {}) {
      Object.assign(this, { kind, title, items, onChoose, options });
      this.scopes = options?.scopes ?? null;
    }
    setItems(items) { this.items = items; }
    choose(value, cx) { this.onChoose(this.items.find((item) => item.value === value), cx); }
  }
  return new Function(
    "View", "Picker", "message", "PROVIDER_NAMES", "DEFAULT_PROVIDER",
    "favoriteSetFor", "filterModels", "groupModelRows", "normalizeFavorites", "providerScopesOf", "resolveRetainedThinking", "shouldShowSearch", "toggleFavorite", "savePrefs",
    `${chatClass}\nreturn HerdrChat;`,
  )(
    class View {}, PickerHarness, (e) => String(e?.message ?? e), { myflicker: "MyFlicker" }, "myflicker",
    favoriteSetFor, filterModels, groupModelRows, normalizeFavorites, providerScopesOf, resolveRetainedThinking, shouldShowSearch, toggleFavorite, () => {},
  );
}

const contextWindow = {
  current: 1_000_000,
  label: "1M",
  options: [{ value: 1_000_000, label: "1M" }, { value: 400_000, label: "400K" }],
};
const providerRuntime = {
  current: "codex",
  label: "Codex",
  options: [
    { value: "myflicker", label: "MyFlicker" },
    { value: "codex", label: "Codex" },
    { value: "claude", label: "Claude Code" },
  ],
};
const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", ansi1: "ansi1", border: "border", raised: "raised", accent: "accent" };

function footer({ width, usage = null, telemetry = null, caps = { contextWindow, providerRuntime }, model = { name: "MyFlicker" }, thinking = null, serviceTier = null, switchingControl = null, provider = "myflicker", commands = [], sub = null }) {
  const { footerControls } = footerHarness();
  const sourceReads = [];
  const view = {
    contextDetailsOpen: false,
    chatActionsOpen: false,
    sub,
    store: { state: { model, thinking, serviceTier, capabilities: caps, usage, telemetry, commands } },
    providerId: () => provider,
    providerName: () => ({ codex: "Codex", pi: "Pi", claude: "Claude Code" }[provider] ?? "MyFlicker"),
    control: (name) => { view.lastControl = name; },
    setChatActionsOpen(open) { this.chatActionsOpen = Boolean(open); },
    setContextDetailsOpen(open) { this.contextDetailsOpen = Boolean(open); },
    contextSourceSnapshot() {
      sourceReads.push("primary");
      return { status: "sent", itemId: "user-8", text: "inspect the patch", quotes: [], images: [], tools: [], pendingToolCount: 0 };
    },
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
    switchingControl,
  };
  const rendered = footerControls(view, theme, { width });
  return { rendered, view, sourceReads, footerControls };
}

const chip = (rendered, id) => walkNodes(rendered).find((child) => child?.idValue === id);
const usagePopover = (rendered) => rendered.nodes.find((child) => child?.kind === "popover");

test("the unified model pill holds window and Provider Runtime while telemetry stays subtle", () => {
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const { rendered, view } = footer({
      width,
      model: { name: "wanqing/deepseek-v4-1-flash-public", provider: "myflicker", id: "wanqing/deepseek-v4-1-flash-public" },
      thinking: "high",
      caps: { thinkingLevels: ["low", "high"], contextWindow, providerRuntime },
    });
    assert.equal(rendered.wraps, true, `${tier} footer wraps instead of clipping`);
    assert.equal(rendered.clipped, undefined, `${tier} footer never sets overflow_hidden`);
    assert.equal(chip(rendered, "chip-thinking"), undefined, `${tier} consolidates thinking into chip-model`);
    assert.equal(chip(rendered, "chip-runtime"), undefined, `${tier} consolidates Provider Runtime into chip-model`);
    const usage = usagePopover(rendered);
    const context = walkNodes(usage?.triggerNode).find((node) => node?.idValue === "chip-context");
    assert.ok(usage, `${tier} keeps the usage summary available`);
    assert.ok(context, `${tier} keeps context status visible`);
    assert.equal(context.nodes.some((node) => node?.kind === "svg"), false, `${tier} does not draw a zero-percent ring before usage is reported`);
    assert.equal(textIn(context), "—");
    const modelChip = chip(rendered, "chip-model");
    assert.ok(modelChip, `${tier} renders lightweight borderless chip-model`);
    assert.equal(modelChip.bordered, undefined, `${tier} uses borderless dsh-acp-pro trigger styling`);
    const summaryVisible = tier === "md" || tier === "full";
    if (summaryVisible) {
      assert.match(textIn(modelChip), /wanqing\/deepseek-v4-1-flash-public/, `${tier} preserves the full model prefix`);
      assert.match(textIn(modelChip), /high/, `${tier} includes thinking level in chip-model`);
      assert.match(textIn(modelChip), /1M/, `${tier} includes context window in chip-model`);
      assert.match(textIn(modelChip), /Codex/, `${tier} includes Provider Runtime in chip-model`);
    }
    assert.match(modelChip.tooltipText, /Provider Runtime: Codex/);
    assert.match(modelChip.tooltipText, /internal execution backend/);
    assert.match(modelChip.tooltipText, /not the Chat's Primary Agent/);
    assert.match(modelChip.tooltipText, /Context window: 1M/);
    assert.match(modelChip.tooltipText, /\/context-window/);
    modelChip.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:model");
    assert.deepEqual(view.footerChips, ["model", "context", "speed", "cache", "chatActions"]);
  }
});

test("the context and cache summary puts the window action above cache telemetry and ends at Range / source", () => {
  const { footerControls } = footerHarness();
  const usage = { contextTokens: 200_000, contextWindow: 1_000_000, percent: 20 };
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const telemetry = {
      cacheHitPct: 71, cacheReadTokens: 10_000, effectiveInputTokens: 12_000,
      cacheWriteTokens: 500, cacheScope: "this execution", cacheSource: "provider telemetry",
    };
    const { rendered, view, sourceReads } = footer({ width, usage, telemetry });
    const popover = usagePopover(rendered);
    const context = walkNodes(popover?.triggerNode).find((node) => node?.idValue === "chip-context");
    assert.ok(context, `${tier} renders subtle context telemetry once usage arrives`);
    assert.equal(context.bordered, undefined, `${tier} keeps telemetry borderless`);
    assert.ok(context.nodes.some((node) => node?.kind === "svg"), `${tier} draws the usage ring`);
    assert.doesNotMatch(textIn(context), /1M/, `${tier} avoids repeating window size in telemetry`);
    assert.match(textIn(context), /20%/, `${tier} keeps the context percentage visible`);
    popover.openHandler(true, { notify() {} });
    assert.equal(view.contextDetailsOpen, true, `${tier} opens the usage details popover`);
    const details = usagePopover(footerControls(view, theme, { width })).contentNode;
    const detailText = textIn(details);
    assert.match(detailText, /Context details/);
    assert.match(detailText, /Context usage source/);
    assert.match(detailText, /Provider Runtime usage/);
    const changeWindow = walkNodes(details).find((node) => node?.idValue === "context-detail-switch");
    assert.ok(changeWindow, `${tier} exposes context-window selection in the details popover`);
    assert.equal(typeof changeWindow.clickHandler, "function", `${tier} keeps the context-window action clickable`);
    const switchIndex = details.nodes.findIndex((node) => walkNodes(node).includes(changeWindow));
    const cacheIndex = details.nodes.findIndex((node) => textIn(node).includes("Cache hit rate"));
    assert.ok(switchIndex >= 0 && switchIndex < cacheIndex, `${tier} keeps the context-window action in the upper usage section`);
    assert.match(textIn(details.nodes.at(-1)), /^Range \/ source/);
    assert.match(textIn(details.nodes.at(-1)), /this execution · provider telemetry/i);
    assert.equal(walkNodes(details).filter((node) => node?.height === 1).length, 1, "the cache section keeps its divider without a second source divider");
    assert.doesNotMatch(detailText, /Sources in this execution|Confirmed input sources|Source records do not describe|User input|Tool result|Quote Chip/);
    assert.equal(walkNodes(details).some((node) => String(node?.idValue ?? "").startsWith("context-source-")), false);
    assert.deepEqual(sourceReads, [], `${tier} does not read per-execution input sources`);
    changeWindow.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:context");
    assert.match(context.tooltipText, /\/context-window/);
    assert.equal(view.footerChips.includes("context"), true);
  }
});

test("without selectable values context telemetry is read-only and Provider Runtime is omitted", () => {
  const caps = { contextWindow: { current: 1_000_000, label: "1M", options: [] }, providerRuntime: null };
  const { footerControls } = footerHarness();
  const { rendered, view } = footer({ width: 600, caps, usage: { contextTokens: 100_000, contextWindow: 1_000_000, percent: 10 } });
  const context = chip(rendered, "chip-context");
  assert.ok(context);
  assert.equal(context.clickHandler, undefined, "read-only window stays non-interactive");
  assert.doesNotMatch(chip(rendered, "chip-model").tooltipText, /Provider Runtime:/);
  usagePopover(rendered).openHandler(true, { notify() {} });
  const details = usagePopover(footerControls(view, theme, { width: 600 })).contentNode;
  assert.equal(walkNodes(details).some((node) => node?.idValue === "context-detail-switch"), false, "read-only context window has no picker action");
});

test("a pending control switch shows a spinner and active styling on chip-model", () => {
  for (const kind of ["providerRuntime", "contextWindow", "orchestrator"]) {
    const res = footer({ width: 600, switchingControl: { kind, value: "x", label: "X" } });
    const modelChip = chip(res.rendered, "chip-model");
    assert.equal(modelChip.nodes.find((node) => node?.kind === "icon")?.iconName, "spinner", `${kind} shows spinner`);
    assert.equal(modelChip.background, theme.hover, `${kind} marks chip-model active`);
  }
});

function chatFixture({ caps = { contextWindow, providerRuntime: { ...providerRuntime, current: "myflicker", label: "MyFlicker" } }, working = false } = {}) {
  const Chat = mainHarness();
  const calls = [];
  const opened = [];
  const flashes = [];
  const chat = new Chat();
  chat.store = {
    state: { capabilities: caps, commands: [], phase: working ? "working" : "idle", items: [], provider: "myflicker", providerName: "MyFlicker" },
    items: [],
    working() { return this.state.phase === "working"; },
  };
  chat.composer = {
    value: "",
    chips: [],
    delegationTarget() { return null; },
    message() { return this.value; },
    clear() { this.value = ""; },
  };
  chat.timeline = { toBottom() {} };
  chat.updater = { canRestart: () => false };
  chat.req = async (op, args) => { calls.push([op, args]); };
  chat.fire = (op, args) => calls.push([op, args]);
  chat.flash = (text) => flashes.push(text);
  chat.debug = { mark() {} };
  chat.openPicker = (picker) => { opened.push(picker); chat.picker = picker; };
  chat.closePicker = () => { chat.picker = null; };
  chat.awaitControlSwitch = async () => null;
  chat.log = () => {};
  chat.startHandoff = () => {};
  const cx = { notify() {}, spawn(fn) { fn(cx); }, sleep: async () => {} };
  return { chat, calls, opened, flashes, cx };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("the slash menu lists /context-window and /runtime only while they can switch", () => {
  const { chat } = chatFixture();
  assert.deepEqual(chat.commandList().map((c) => c.name), ["context-window", "runtime"]);
  assert.equal(chat.commandList().every((c) => c.handler === "client"), true);
  assert.equal(chat.commandList()[0].args, "[size]");

  const { chat: readOnly } = chatFixture({ caps: { contextWindow: { ...contextWindow, options: [] }, providerRuntime: null } });
  assert.deepEqual(readOnly.commandList(), []);
});

test("/runtime with a value switches without queueing a follow-up", async () => {
  const { chat, calls, flashes, cx } = chatFixture();
  chat.clientCommand("runtime", "Codex", cx);
  assert.equal(chat.switchingControl?.label, "Codex", "the chip shows the switch pending");
  assert.match(flashes[0], /Switching provider runtime to Codex/);
  assert.deepEqual(calls, [["send", { text: "/runtime codex", source: "external" }]]);

  await flush();
  assert.equal(chat.switchingControl, null);
  assert.equal(flashes.at(-1), "Provider Runtime: Codex");
});

test("/context-window with a value switches using the option id", async () => {
  const { chat, calls, cx } = chatFixture();
  chat.clientCommand("context-window", "400K", cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/context-window 400000", source: "external" }]]);
});

test("both commands open their picker without an argument", async () => {
  const { chat, opened, calls, cx } = chatFixture();
  chat.clientCommand("runtime", "", cx);
  assert.equal(opened[0]?.kind, "providerRuntime");
  assert.deepEqual(opened[0]?.items?.map((item) => item.value), ["myflicker", "codex", "claude"]);
  assert.match(opened[0]?.items?.find((item) => item.value === "codex")?.detail ?? "", /internal execution backend/);
  opened[0].choose("claude", cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/runtime claude", source: "external" }]]);

  const { chat: ctxChat, opened: ctxOpened, calls: ctxCalls, flashes: ctxFlashes, cx: ctxCx } = chatFixture();
  ctxChat.clientCommand("context-window", "", ctxCx);
  assert.equal(ctxOpened[0]?.kind, "contextWindow");
  assert.deepEqual(ctxOpened[0]?.items?.map((item) => item.label), ["1M", "400K"]);
  ctxOpened[0].choose("1000000", ctxCx);
  await flush();
  assert.equal(ctxChat.switchingControl ?? null, null, "picking the active window flashes instead of switching");
  assert.deepEqual(ctxCalls, [], "the active window is not re-sent");
  assert.match(ctxFlashes.at(-1), /already 1M/);
});

test("unknown values flash the available options instead of sending", () => {
  const { chat, calls, flashes, cx } = chatFixture();
  chat.clientCommand("runtime", "pentagon", cx);
  chat.clientCommand("context-window", "9000", cx);
  assert.deepEqual(calls, []);
  assert.match(flashes[0], /Unknown Provider Runtime "pentagon"/);
  assert.match(flashes[0], /MyFlicker, Codex, Claude Code/);
  assert.match(flashes[1], /Unknown context window "9000"/);
});

test("control switches are refused while the agent is working", () => {
  const { chat, calls, flashes, opened, cx } = chatFixture({ working: true });
  chat.clientCommand("runtime", "codex", cx);
  chat.clientCommand("context-window", "", cx);
  chat.control("chip:runtime", cx);
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  assert.match(flashes[0], /after this run/);
  assert.equal(flashes.length, 3);
});

test("a clone in flight blocks context window and Provider Runtime switches", () => {
  const { chat, calls, flashes, opened, cx } = chatFixture({ caps: cloneCaps() });
  chat.cloningSession = true;
  chat.control("chip:runtime", cx);
  chat.clientCommand("context-window", "400000", cx);
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  assert.equal(flashes.length, 2);
  assert.match(flashes[0], /cloning this session/i);
  assert.match(flashes[1], /cloning this session/i);
});

test("a switch already in flight is reported instead of starting another", () => {
  const { chat, calls, flashes, cx } = chatFixture();
  chat.switchingControl = { kind: "providerRuntime", value: "codex", label: "Codex" };
  chat.clientCommand("runtime", "claude", cx);
  assert.deepEqual(calls, []);
  assert.match(flashes[0], /Still switching the Provider Runtime to Codex/);
});

test("typing /runtime in the composer routes to the local control handler", async () => {
  const { chat, calls, cx } = chatFixture();
  chat.composer.value = "/runtime codex";
  chat.send(cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/runtime codex", source: "external" }]]);
});

test("a pending context switch names itself when another control is clicked", () => {
  const { chat, calls, flashes, opened, cx } = chatFixture();
  chat.switchingControl = { kind: "contextWindow", value: "400000", label: "400K" };
  chat.control("chip:runtime", cx);
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
  assert.match(flashes[0], /Still switching the context window to 400K/);
});

test("awaitControlSwitch ignores error notices that predate the switch", async () => {
  const { chat, cx } = chatFixture();
  chat.store.items.push({ id: "old-notice", kind: "notice", level: "error", text: "an earlier failure" });
  const known = new Set(chat.store.items.map((item) => item.id));
  chat.store.items.push({ id: "new-notice", kind: "notice", level: "error", text: "this switch failed" });
  const failure = await Object.getPrototypeOf(chat).awaitControlSwitch.call(chat, "providerRuntime", "codex", known, cx);
  assert.deepEqual(failure, { message: "this switch failed", visible: true });
});

const cloneCaps = () => ({ contextWindow, providerRuntime, sessionClone: true });

test("the slash menu offers /clone-session only when the agent can clone a whole session", () => {
  const { chat } = chatFixture({ caps: cloneCaps() });
  const clone = chat.commandList().find((c) => c.name === "clone-session");
  assert.ok(clone, "the clone is listed once the agent advertises it");
  assert.equal(clone.handler, "client");
  assert.equal(clone.args, undefined, "it takes no arguments");
  assert.match(clone.description, /whole session/);
  assert.match(clone.description, /\/fork/, "the description keeps it apart from the per-message /fork");

  const { chat: without } = chatFixture({ caps: { contextWindow, providerRuntime } });
  assert.deepEqual(without.commandList().map((c) => c.name), ["context-window", "runtime"]);
  assert.equal(without.commandList().some((c) => c.name === "fork"), false, "the host's /fork stays the host's");
});

test("/clone-session dispatches externally and reports the clone", async () => {
  const { chat, calls, flashes, cx } = chatFixture({ caps: cloneCaps() });
  chat.store.state.sessionFile = null;
  chat.req = async (op, args) => {
    calls.push([op, args]);
    if (args?.text === "/clone-session") chat.store.state.sessionFile = "/state/herdr-chat/acp/myflicker/cloned.jsonl";
  };

  chat.clientCommand("clone-session", "", cx);
  assert.equal(chat.cloningSession, true, "the clone is pending");
  assert.match(flashes[0], /Cloning the whole session/);

  await flush();
  assert.deepEqual(calls, [["send", { text: "/clone-session", source: "external" }]]);
  assert.equal(chat.cloningSession, false);
  assert.equal(flashes.at(-1), "Cloned the whole session: the original stays in /resume");
});

test("/clone-session refuses arguments, a run in progress, and a clone already in flight", async () => {
  const { chat, calls, flashes, cx } = chatFixture({ caps: cloneCaps() });
  chat.clientCommand("clone-session", "2", cx);
  assert.match(flashes[0], /Cloning takes the whole session/);

  chat.cloningSession = true;
  chat.clientCommand("clone-session", "", cx);
  assert.match(flashes.at(-1), /Still cloning this session/);
  chat.cloningSession = null;

  assert.deepEqual(calls, [], "nothing is sent");

  const { chat: busy, calls: busyCalls, flashes: busyFlashes, cx: busyCx } = chatFixture({ caps: cloneCaps(), working: true });
  busy.clientCommand("clone-session", "", busyCx);
  assert.deepEqual(busyCalls, []);
  assert.match(busyFlashes[0], /after this run/);
});

test("a clone the host reports as a notice is not repeated as a flash", async () => {
  const { chat, calls, flashes, cx } = chatFixture({ caps: cloneCaps() });
  chat.store.state.sessionFile = null;
  chat.req = async (op, args) => {
    calls.push([op, args]);
    chat.store.items.push({ id: "n-new", kind: "notice", level: "error", text: "The session could not be cloned" });
  };

  chat.clientCommand("clone-session", "", cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/clone-session", source: "external" }]]);
  assert.equal(flashes.some((text) => /Cloning the session failed/.test(text)), false, "the visible notice already says it");
  assert.equal(chat.cloningSession, false);
});

// ---- Antigravity Orchestrator footer chip, shortModel, and Picker wiring ----

const orchestrator = {
  active: true,
  planner: "gemini-neon-high",
  executor: "gemini-helium-high",
  label: "Neon High → Helium High",
  planners: [
    { value: "gemini-neon-high", label: "Gemini Neon High" },
    { value: "gemini-carbon-high", label: "Gemini Carbon High" },
    { value: "claude-opus-4", label: "Claude Opus 4" },
  ],
  executors: [
    { value: "gemini-helium-high", label: "Gemini Helium High" },
    { value: "gemini-hydrogen-high", label: "Gemini Hydrogen High" },
    { value: "gemini-neon-high", label: "Gemini Neon High" },
    { value: "claude-sonnet-4", label: "Claude Sonnet 4" },
  ],
};
const orchestratorCaps = () => ({
  thinkingLevels: ["high"],
  orchestrator,
  contextWindow,
  providerRuntime,
});

test("active Orchestrator renders unified summary without duplicating Neon or standalone thinking", () => {
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const { rendered, view } = footer({
      width,
      caps: orchestratorCaps(),
      model: { name: "Orchestrator (Neon)" },
    });
    assert.equal(chip(rendered, "chip-thinking"), undefined, `${tier} hides standalone thinking`);
    assert.equal(chip(rendered, "chip-orchestrator"), undefined, `${tier} merges Orchestrator into chip-model`);
    const modelChip = chip(rendered, "chip-model");
    assert.ok(modelChip, `${tier} renders unified chip-model`);
    modelChip.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:model");
    assert.match(modelChip.tooltipText, /Planner.*Gemini Neon High/);
    assert.match(modelChip.tooltipText, /Executor.*Gemini Helium High/);
    assert.match(modelChip.tooltipText, /\/orchestrator/);
    const label = textIn(modelChip);
    if (tier === "xs") {
      assert.doesNotMatch(label, /Orch|Neon|Helium/);
    } else if (tier === "sm") {
      assert.equal(label, "Orch Neon");
    } else if (tier === "md") {
      assert.equal(label, "Orchestrator·Neon → Helium");
    } else {
      assert.equal(label, "Orchestrator·Neon High → Helium High");
    }
  }
});

test("inactive Orchestrator shows thinking inside chip-model without Orchestrator pair", () => {
  const caps = { thinkingLevels: ["high"], orchestrator: { ...orchestrator, active: false } };
  const { rendered } = footer({ width: 600, caps, thinking: "high" });
  const modelChip = chip(rendered, "chip-model");
  assert.match(textIn(modelChip), /high/);
  assert.doesNotMatch(textIn(modelChip), /Orchestrator|→/);
  assert.equal(chip(rendered, "chip-thinking"), undefined);
  assert.equal(chip(rendered, "chip-orchestrator"), undefined);
});

test("narrow model-chip formatting shortens Orchestrator variants cleanly", () => {
  const neon = footer({ width: 250, model: { name: "Orchestrator (Neon)" } });
  assert.equal(textIn(chip(neon.rendered, "chip-model")), "Orch Neon");
  const carbon = footer({ width: 250, model: { name: "Orchestrator (Carbon)" } });
  assert.equal(textIn(chip(carbon.rendered, "chip-model")), "Orch Carbon");
  const claude = footer({ width: 250, model: { name: "Claude Haiku 4.5" } });
  assert.equal(textIn(chip(claude.rendered, "chip-model")), "Haiku 4.5");

  for (const [label, expected] of [
    ["4 Neon High → 4 Hydrogen High", "Orchestrator·Neon → Hydrogen"],
    ["4.6 Opus → 3.7 Sonnet", "Orchestrator·Opus → Sonnet"],
    ["3.1 Pro Neon → Helium High", "Orchestrator·Neon → Helium"],
  ]) {
    const rendered = footer({
      width: 400,
      caps: { ...orchestratorCaps(), orchestrator: { ...orchestrator, label } },
      model: { name: "Orchestrator (Neon)" },
    });
    assert.equal(textIn(chip(rendered.rendered, "chip-model")), expected, `md shortens "${label}" by model family`);
  }
});

test("md usage summary keeps output speed in its own compact chip", () => {
  const caps = {
    thinkingLevels: ["high"],
    orchestrator,
    contextWindow,
    providerRuntime,
    serviceTiers: [{ id: "default", label: "Standard" }, { id: "fast", label: "Fast" }],
    permissionModes: [{ id: "plan", label: "Plan" }, { id: "auto", label: "Auto" }],
  };
  const { rendered } = footer({ width: 250, caps, model: { name: "Orchestrator (Carbon)" } });
  assert.equal(textIn(chip(rendered, "chip-model")), "Orch Carbon");
  const perm = chip(rendered, "chip-permission");
  assert.ok(perm, "sm keeps permission trigger");
  assert.equal(perm.bordered, undefined, "sm permission trigger uses borderless styling");
  assert.equal(perm.nodes.length, 1, "sm collapses permission label to icon");
  assert.equal(chip(rendered, "chip-orchestrator"), undefined);
  assert.equal(chip(rendered, "chip-runtime"), undefined);
  assert.equal(chip(rendered, "chip-service-tier"), undefined);

  const telemetry = { rate: 42 };
  const usage = { contextTokens: 100_000, contextWindow: 1_000_000, percent: 10 };
  const withoutOrch = footer({ width: 340, usage, telemetry, caps: { contextWindow, providerRuntime: null }, model: { name: "Model" } });
  const withOrch = footer({ width: 340, usage, telemetry, caps: { contextWindow, providerRuntime: null, orchestrator }, model: { name: "Orchestrator (Carbon)" } });
  const speedWithoutOrch = chip(withoutOrch.rendered, "chip-speed");
  const speedWithOrch = chip(withOrch.rendered, "chip-speed");
  assert.match(textIn(speedWithoutOrch), /42 tok\/s/, "speed remains available without the Orchestrator summary");
  assert.match(textIn(speedWithOrch), /42 tok\/s/, "the separate speed chip remains available beside Orchestrator");
  assert.doesNotMatch(textIn(chip(withOrch.rendered, "chip-context")), /tok\/s/, "context and speed stay separate");
});

test("/orchestrator is a client command and opens a two-tab Planner/Executor picker", async () => {
  const { chat, opened, calls, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  const command = chat.commandList().find((item) => item.name === "orchestrator");
  assert.ok(command, "the slash menu lists /orchestrator when the agent publishes Orchestrator controls");
  assert.equal(command.handler, "client");
  assert.match(command.description, /Orchestrator/);

  chat.control("chip:orchestrator", cx);
  assert.equal(opened[0]?.kind, "orchestrator");
  chat.closePicker(cx);

  chat.clientCommand("orchestrator", "", cx);
  assert.equal(opened[1]?.kind, "orchestrator");
  assert.deepEqual(opened[1]?.scopes?.labels, ["Planner", "Executor"]);
  assert.deepEqual(opened[1]?.items.map((item) => item.value), ["gemini-neon-high", "gemini-carbon-high", "claude-opus-4"]);
  assert.equal(opened[1].scopes.index, 0);

  opened[1].scopes.onChange(1, cx);
  assert.deepEqual(opened[1]?.items.map((item) => item.value), ["gemini-helium-high", "gemini-hydrogen-high", "gemini-neon-high", "claude-sonnet-4"]);
  assert.equal(opened[1].scopes.index, 1);
  opened[1].choose("gemini-hydrogen-high", cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/orchestrator executor gemini-hydrogen-high", source: "external" }]]);
  assert.match(flashes[0], /Switching orchestrator executor to Gemini Hydrogen High/i);
  assert.equal(chat.switchingControl, null);
  assert.equal(flashes.at(-1), "Orchestrator executor: Gemini Hydrogen High");
});

test("a picker choice made after streaming starts is blocked and never queued", () => {
  const { chat, opened, calls, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.clientCommand("orchestrator", "", cx);
  assert.equal(opened[0]?.kind, "orchestrator");
  chat.store.state.phase = "working";
  opened[0].choose("gemini-carbon-high", cx);
  assert.deepEqual(calls, [], "no follow-up or external command is sent");
  assert.match(flashes.at(-1), /after this run/);
  assert.equal(chat.switchingControl ?? null, null);
});

test("a client transport failure flashes an error instead of reporting success", async () => {
  const { chat, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.req = async () => { throw new Error("RPC timeout"); };
  chat.clientCommand("orchestrator", "planner gemini-carbon-high", cx);
  await flush();
  assert.equal(chat.switchingControl, null);
  assert.match(flashes.at(-1), /Orchestrator planner switch failed: RPC timeout/);
  assert.equal(flashes.some((text) => /^Orchestrator planner:/.test(text)), false);
});

test("typing /orchestrator in the composer routes to the local control handler", async () => {
  const { chat, calls, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.composer.value = "/orchestrator planner gemini-carbon-high";
  chat.send(cx);
  await flush();
  assert.deepEqual(calls, [["send", { text: "/orchestrator planner gemini-carbon-high", source: "external" }]]);
});

test("/orchestrator with a role and value switches without queueing; a role alone opens that tab", async () => {
  const { chat, opened, calls, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.clientCommand("orchestrator", "planner gemini-carbon-high", cx);
  assert.equal(chat.switchingControl?.kind, "orchestrator");
  assert.equal(chat.switchingControl?.role, "planner");
  assert.match(flashes[0], /Switching orchestrator planner to Gemini Carbon High/i);
  assert.deepEqual(calls, [["send", { text: "/orchestrator planner gemini-carbon-high", source: "external" }]]);
  await flush();
  assert.equal(chat.switchingControl, null);
  assert.equal(flashes.at(-1), "Orchestrator planner: Gemini Carbon High");

  const { chat: tabChat, opened: tabOpened, cx: tabCx } = chatFixture({ caps: orchestratorCaps() });
  tabChat.clientCommand("orchestrator", "executor", tabCx);
  assert.equal(tabOpened[0]?.kind, "orchestrator");
  assert.equal(tabOpened[0].scopes.index, 1);
  assert.deepEqual(tabOpened[0]?.items.map((item) => item.value), ["gemini-helium-high", "gemini-hydrogen-high", "gemini-neon-high", "claude-sonnet-4"]);
});

test("/orchestrator reports unknown values and the already-current choice instead of sending", () => {
  const { chat, opened, calls, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.clientCommand("orchestrator", "planner nope", cx);
  assert.match(flashes[0], /Unknown Orchestrator planner "nope"/);
  assert.match(flashes[0], /Gemini Neon High/);
  chat.clientCommand("orchestrator", "executor gemini-helium-high", cx);
  assert.match(flashes.at(-1), /already Gemini Helium High/);
  chat.clientCommand("orchestrator", "greenhouse value", cx);
  assert.match(flashes.at(-1), /Usage: \/orchestrator/);
  assert.deepEqual(calls, []);
  assert.deepEqual(opened, []);
});

test("Orchestrator switches are refused while working, cloning, or another control switch is in flight", () => {
  const busy = chatFixture({ caps: orchestratorCaps(), working: true });
  busy.chat.clientCommand("orchestrator", "planner gemini-carbon-high", busy.cx);
  busy.chat.control("chip:orchestrator", busy.cx);
  assert.deepEqual(busy.calls, []);
  assert.deepEqual(busy.opened, []);
  assert.match(busy.flashes[0], /after this run/);
  assert.equal(busy.flashes.length, 2);

  const pending = chatFixture({ caps: orchestratorCaps() });
  pending.chat.switchingControl = { kind: "contextWindow", value: "400000", label: "400K" };
  pending.chat.control("chip:orchestrator", pending.cx);
  assert.deepEqual(pending.calls, []);
  assert.deepEqual(pending.opened, []);
  assert.match(pending.flashes[0], /Still switching the context window to 400K/);

  const active = chatFixture({ caps: orchestratorCaps() });
  active.chat.switchingControl = { kind: "orchestrator", role: "planner", value: "gemini-carbon-high", label: "Gemini Carbon High" };
  active.chat.control("chip:runtime", active.cx);
  assert.deepEqual(active.calls, []);
  assert.match(active.flashes[0], /Still switching the Orchestrator/);

  const cloning = chatFixture({ caps: orchestratorCaps() });
  cloning.chat.cloningSession = true;
  cloning.chat.clientCommand("orchestrator", "executor gemini-hydrogen-high", cloning.cx);
  assert.deepEqual(cloning.calls, []);
  assert.match(cloning.flashes[0], /cloning this session/i);
});

test("awaitControlSwitch ignores stale error notices and resolves on the new Orchestrator pair", async () => {
  const { chat, cx } = chatFixture({ caps: orchestratorCaps() });
  delete chat.awaitControlSwitch;
  chat.store.items.push({ id: "old-notice", kind: "notice", level: "error", text: "an earlier failure" });
  const known = new Set(chat.store.items.map((item) => item.id));
  chat.store.items.push({ id: "new-notice", kind: "notice", level: "error", text: "Orchestrator settings could not be saved" });
  const failure = await Object.getPrototypeOf(chat).awaitControlSwitch.call(chat, "orchestrator", "gemini-carbon-high", known, cx, "planner");
  assert.deepEqual(failure, { message: "Orchestrator settings could not be saved", visible: true });

  const success = chatFixture({ caps: orchestratorCaps() });
  delete success.chat.awaitControlSwitch;
  success.chat.store.state.capabilities.orchestrator = { ...orchestrator, planner: "gemini-carbon-high" };
  assert.equal(
    await Object.getPrototypeOf(success.chat).awaitControlSwitch.call(success.chat, "orchestrator", "gemini-carbon-high", new Set(), success.cx, "planner"),
    null,
  );

  const conflict = chatFixture({ caps: orchestratorCaps() });
  delete conflict.chat.awaitControlSwitch;
  conflict.chat.store.state.capabilities.orchestrator = { ...orchestrator, planner: "gemini-carbon-high" };
  conflict.chat.store.items.push({ id: "new-error", kind: "notice", level: "error", text: "Orchestrator reload failed" });
  const conflictFailure = await Object.getPrototypeOf(conflict.chat).awaitControlSwitch.call(
    conflict.chat, "orchestrator", "gemini-carbon-high", new Set(), conflict.cx, "planner",
  );
  assert.deepEqual(conflictFailure, { message: "Orchestrator reload failed", visible: true }, "a new error notice wins over a stale matching capability");
});

test("/orchestrator pair client command sends one atomic pair switch and awaits both roles", async () => {
  const { chat, calls, flashes, cx } = chatFixture({ caps: orchestratorCaps() });
  chat.clientCommand("orchestrator", "pair gemini-carbon-high | gemini-hydrogen-high", cx);
  assert.equal(chat.switchingControl?.kind, "orchestrator");
  assert.equal(chat.switchingControl?.role, "pair");
  assert.deepEqual(calls, [["send", { text: "/orchestrator pair gemini-carbon-high | gemini-hydrogen-high", source: "external" }]]);
  await flush();
  assert.equal(chat.switchingControl, null);
  assert.match(flashes.at(-1), /Orchestrator: Gemini Carbon High → Gemini Hydrogen High/);

  const awaiting = chatFixture({ caps: orchestratorCaps() });
  delete awaiting.chat.awaitControlSwitch;
  awaiting.chat.store.state.capabilities.orchestrator = { ...orchestrator, planner: "gemini-carbon-high", executor: "gemini-hydrogen-high" };
  assert.equal(
    await Object.getPrototypeOf(awaiting.chat).awaitControlSwitch.call(
      awaiting.chat, "orchestrator", { planner: "gemini-carbon-high", executor: "gemini-hydrogen-high" }, new Set(), awaiting.cx, "pair",
    ),
    null,
  );
});

test("two-level openModelPicker navigates root/sub-panes, supports favorites, keeps inline errors, and applies Orchestrator pair once", async () => {
  const mf = chatFixture({
    caps: { thinkingLevels: ["low", "high"], contextWindow, providerRuntime },
  });
  mf.chat.providerId = () => "myflicker";
  mf.chat.providerName = () => "MyFlicker";
  mf.chat.thinkingLevels = () => ["low", "high"];
  mf.chat.prefs = { hiddenStatuses: [], widgetsOpen: {}, favoriteModels: [] };
  mf.chat.store.state.model = { provider: "myflicker", id: "wanqing/deepseek-v4-1-flash-public", name: "wanqing/deepseek-v4-1-flash-public" };
  mf.chat.store.state.thinking = "high";
  mf.chat.req = async (op, args) => {
    mf.calls.push([op, args]);
    if (op === "models") {
      return {
        models: [
          { provider: "myflicker", id: "wanqing/deepseek-v4-1-flash-public", name: "wanqing/deepseek-v4-1-flash-public", enabled: true },
          { provider: "myflicker", id: "claude-opus-5.5", name: "Claude Opus 5.5", enabled: true },
          { provider: "myflicker", id: "gpt-6.2-sol", name: "GPT-6.2-Sol", enabled: true },
          { provider: "myflicker", id: "gemini-4-argon", name: "Gemini 4 Argon", enabled: true },
          { provider: "myflicker", id: "glm-5.4", name: "GLM-5.4", enabled: true },
          { provider: "myflicker", id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", enabled: true },
          { provider: "myflicker", id: "qwen-3.8-max", name: "Qwen 3.8-Max", enabled: true },
        ],
      };
    }
    if (op === "set_model" && args.modelId === "qwen-3.8-max") {
      throw new Error("Model quota exceeded");
    }
  };
  mf.chat.openModelPicker(mf.cx);
  const mfPicker = mf.opened[0];
  assert.equal(mfPicker.kind, "model");
  assert.equal(mfPicker.options.twoLevel, true);
  assert.equal(mfPicker.options.getSubPane(), null, "opens on root pane");
  assert.deepEqual(mfPicker.items.map((item) => item.id), ["models", "thinking", "contextWindow", "providerRuntime"]);
  await flush();

  // Drill into models sub-pane.
  mfPicker.onChoose(mfPicker.items.find((item) => item.id === "models"), mf.cx, { via: "click" });
  assert.equal(mfPicker.options.getSubPane()?.id, "models");
  const deepseekItem = mfPicker.items.find((item) => item.m.id === "wanqing/deepseek-v4-1-flash-public");
  assert.equal(deepseekItem.label, "wanqing/deepseek-v4-1-flash-public", "preserves full model prefix");

  // Favorite star toggles without selecting or closing.
  mfPicker.options.onToggleFavorite(deepseekItem, mf.cx);
  assert.equal(mf.chat.picker, mfPicker);
  assert.equal(mf.calls.filter(([op]) => op === "set_model").length, 0);
  assert.equal(mf.chat.favoriteModels().length, 1);

  // Rejection surfaces inline error without closing.
  const qwenItem = mfPicker.items.find((item) => item.m.id === "qwen-3.8-max");
  mfPicker.onChoose(qwenItem, mf.cx, { via: "enter" });
  await flush();
  assert.equal(mf.chat.picker, mfPicker);
  assert.match(mfPicker.options.getError(), /Model quota exceeded/);

  // Click selects model and returns to root.
  const claudeItem = mfPicker.items.find((item) => item.m.id === "claude-opus-5.5");
  mfPicker.onChoose(claudeItem, mf.cx, { via: "click" });
  await flush();
  assert.equal(mfPicker.options.getSubPane(), null, "click returns to root");
  assert.deepEqual(mf.calls.at(-1), ["set_model", { provider: "myflicker", modelId: "claude-opus-5.5" }]);

  // Enter on models sub-pane selects and closes.
  mfPicker.onChoose(mfPicker.items.find((item) => item.id === "models"), mf.cx, { via: "click" });
  mfPicker.onChoose(mfPicker.items.find((item) => item.m.id === "wanqing/deepseek-v4-1-flash-public"), mf.cx, { via: "enter" });
  await flush();
  assert.equal(mf.chat.picker, null, "Enter closes two-level picker on success");

  // Antigravity Orchestrator: drill Planner & Executor, stage draft on root, Apply once.
  const agy = chatFixture({ caps: orchestratorCaps() });
  agy.chat.providerId = () => "antigravity";
  agy.chat.providerName = () => "Antigravity";
  agy.chat.prefs = { hiddenStatuses: [], widgetsOpen: {}, favoriteModels: [] };
  agy.chat.req = async (op, args) => {
    agy.calls.push([op, args]);
    if (op === "models") return { models: [{ provider: "antigravity", id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", enabled: true }] };
  };
  agy.chat.openModelPicker(agy.cx);
  const agyPicker = agy.opened[0];
  await flush();
  assert.deepEqual(agyPicker.items.map((item) => item.id), ["models", "planner", "executor", "contextWindow", "providerRuntime"]);
  assert.equal(agyPicker.options.getFooterAction(), null, "no Apply bar before staging changes");

  // Esc back from sub-pane returns to root, Esc on root returns false.
  agyPicker.onChoose(agyPicker.items.find((item) => item.id === "planner"), agy.cx, { via: "click" });
  assert.equal(agyPicker.options.getSubPane()?.id, "planner");
  assert.equal(agyPicker.options.onBack(agy.cx), true);
  assert.equal(agyPicker.options.getSubPane(), null);
  assert.equal(agyPicker.options.onBack(agy.cx), false);

  // Stage Planner & Executor.
  agyPicker.onChoose(agyPicker.items.find((item) => item.id === "planner"), agy.cx, { via: "click" });
  agyPicker.onChoose(agyPicker.items.find((item) => item.value === "gemini-carbon-high"), agy.cx, { via: "click" });
  assert.equal(agyPicker.options.getSubPane(), null, "staging planner returns to root");
  agyPicker.onChoose(agyPicker.items.find((item) => item.id === "executor"), agy.cx, { via: "click" });
  agyPicker.onChoose(agyPicker.items.find((item) => item.value === "gemini-hydrogen-high"), agy.cx, { via: "click" });
  assert.equal(agyPicker.options.getSubPane(), null, "staging executor returns to root");
  assert.equal(agy.calls.filter(([op]) => op === "send").length, 0, "staging sends nothing before Apply");

  const footerAction = agyPicker.options.getFooterAction();
  assert.equal(footerAction.action.disabled, false);
  assert.ok(footerAction.secondaryAction, "Reset appears while draft differs");
  footerAction.action.onClick(agy.cx);
  await flush();
  assert.deepEqual(
    agy.calls.filter(([op]) => op === "send"),
    [["send", { text: "/orchestrator pair gemini-carbon-high | gemini-hydrogen-high", source: "external" }]],
  );
  assert.equal(agyPicker.options.getFooterAction(), null, "Apply bar clears after successful apply");
});

test("the Primary Chat action menu follows the matching rewind capability for all five providers", () => {
  const rewindCapabilities = [
    ["codex", "codexRewind"], ["pi", "piRewind"], ["claude", "claudeRewind"],
    ["agy", "agyRewind"], ["myflicker", "myflickerRewind"],
  ];
  for (const [provider, capability] of rewindCapabilities) {
    for (const width of [180, 250, 400, 600]) {
      const h = footer({ width, provider, caps: { [capability]: true }, commands: [{ name: "fork", handler: "client" }] });
      const trigger = chip(h.rendered, "chat-actions");
      assert.ok(trigger, `the compact menu remains visible at ${width}px for ${provider}`);
      assert.equal(trigger.tooltipText, "Chat actions: Resume, Fork from message…, Rewind to turn…");
      const popover = walkNodes(h.rendered).find((node) => node?.kind === "popover" && node?.triggerNode?.idValue === "chat-actions");
      assert.ok(popover);
      popover.openHandler(true, { notify() {} });
      const open = h.footerControls(h.view, theme, { width });
      const menu = walkNodes(open).find((node) => node?.idValue === "chat-actions-menu");
      assert.ok(menu);
      assert.match(textIn(menu), /Resume/);
      assert.match(textIn(menu), /Fork from message…/);
      assert.match(textIn(menu), /Rewind to turn…/);
      const rewind = walkNodes(menu).find((node) => node?.idValue === "chat-action-rewind");
      rewind.clickHandler({}, { notify() {} });
      assert.equal(h.view.lastControl, "chat-action:rewind");
    }
  }

  for (const [provider, capability] of rewindCapabilities) {
    const unsupported = footer({ width: 240, provider, caps: {}, commands: [] });
    assert.doesNotMatch(textIn(unsupported.rendered), /Rewind to turn/, `${provider} hides rewind without capability`);
    const mismatched = footer({ width: 240, provider, caps: {
      [rewindCapabilities.find(([, other]) => other !== capability)[1]]: true,
    }, commands: [] });
    assert.doesNotMatch(textIn(mismatched.rendered), /Rewind to turn/, `${provider} ignores another provider's capability`);
  }
  const peek = footer({ width: 600, provider: "codex", caps: { codexRewind: true }, commands: [{ name: "fork" }], sub: "peek" });
  assert.equal(chip(peek.rendered, "chat-actions"), undefined, "Peek does not expose Primary Chat session actions");
});

