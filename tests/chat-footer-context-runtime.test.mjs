import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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
  return node?.nodes?.map(textIn).join("") ?? "";
}

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }

  id(value) { this.idValue = value; return this; }
  h(value) { this.height = value; return this; }
  px(value) { this.paddingX = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  rounded(value) { this.radius = value; return this; }
  size(value) { this.iconSize = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  truncate() { return this; }
  overflow_hidden() { return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function footerHarness() {
  const chipHelpers = block(chromeSource, "const STATUS_MAX = 28;", "function surface(");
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
        anchor() { return this; }, open() { return this; }, on_open_change() { return this; }, trigger() { return this; }, content() { return this; },
      }),
    }, "chat",
    () => "alpha", () => "", icon, () => "", providerIcon, () => "", () => "", () => ({}),
    (text) => text, () => ({}), () => [], () => new FakeElement("statuses"),
  );
}

function mainHarness() {
  const chatClass = block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", " ") + "\n}";
  class PickerHarness {
    constructor(kind, title, items, onChoose, options) {
      Object.assign(this, { kind, title, items, onChoose, options });
    }
    choose(value, cx) { this.onChoose(this.items.find((item) => item.value === value), cx); }
  }
  return new Function("View", "Picker", "message", "PROVIDER_NAMES", "DEFAULT_PROVIDER", `${chatClass}\nreturn HerdrChat;`)(
    class View {}, PickerHarness, (e) => String(e?.message ?? e), { myflicker: "MyFlicker" }, "myflicker",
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
const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", ansi1: "ansi1" };

function footer({ width, usage = null, caps = { contextWindow, providerRuntime }, model = { name: "MyFlicker" }, switchingControl = null }) {
  const { footerControls } = footerHarness();
  const view = {
    store: { state: { model, capabilities: caps, usage } },
    providerId: () => "myflicker",
    providerName: () => "MyFlicker",
    control: (name) => { view.lastControl = name; },
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
    switchingControl,
  };
  const rendered = footerControls(view, theme, { width });
  return { rendered, view };
}

const chip = (rendered, id) => rendered.nodes.find((child) => child?.idValue === id);

test("the context chip shows the active window before turn 1 and opens a picker", () => {
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const { rendered, view } = footer({ width });
    const context = chip(rendered, "chip-context");
    assert.ok(context, `${tier} renders the context chip before any usage`);
    assert.equal(textIn(context), "1M", `${tier} shows the active window before turn 1`);
    assert.equal(context.nodes.some((node) => node?.kind === "svg"), false, `${tier} draws no ring without usage`);
    assert.ok(context.clickHandler, `${tier} opens the context window picker when options are exposed`);
    context.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:context");
    assert.match(context.tooltipText, /token window/);
    assert.match(context.tooltipText, /\/context-window/);
    assert.equal(view.footerChips.includes("context"), true);
  }
});

test("the context chip renders ring + % · window once usage arrives", () => {
  const usage = { contextTokens: 200_000, contextWindow: 1_000_000, percent: 20 };
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const { rendered } = footer({ width, usage });
    const context = chip(rendered, "chip-context");
    assert.ok(context.nodes.some((node) => node?.kind === "svg"), `${tier} draws the usage ring`);
    assert.match(textIn(context), /1M/, `${tier} keeps the window label`);
    const pctShown = tier === "md" || tier === "full";
    assert.equal(textIn(context).includes("20%"), pctShown, `${tier} abbreviates the percentage`);
    if (pctShown) assert.match(textIn(context), /20%\s*·\s*1M/);
  }
});

test("the Provider Runtime chip is compact across xs/sm/md/full and opens its picker", () => {
  for (const [width, tier] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const { rendered, view } = footer({ width });
    const runtime = chip(rendered, "chip-runtime");
    assert.ok(runtime, `${tier} renders the Provider Runtime chip`);
    assert.equal(runtime.nodes.find((node) => node?.kind === "icon")?.iconName, "terminal");
    const labelShown = tier === "md" || tier === "full";
    assert.equal(textIn(runtime).includes("Codex"), labelShown, `${tier} collapses the runtime label`);
    assert.ok(runtime.clickHandler, `${tier} opens the runtime picker`);
    runtime.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:runtime");
    assert.match(runtime.tooltipText, /Provider Runtime: Codex/);
    assert.match(runtime.tooltipText, /internal execution backend/);
    assert.match(runtime.tooltipText, /not the Chat's Primary Agent/);
    assert.equal(view.footerChips.includes("runtime"), true);
  }
});

test("without selectable values the chips stay read-only and the runtime chip is absent", () => {
  const caps = { contextWindow: { current: 1_000_000, label: "1M", options: [] }, providerRuntime: null };
  const { rendered, view } = footer({ width: 600, caps });
  const context = chip(rendered, "chip-context");
  assert.ok(context);
  assert.equal(context.clickHandler, undefined, "a read-only window keeps the old behavior");
  assert.equal(chip(rendered, "chip-runtime"), undefined);
  assert.equal(view.footerChips.includes("runtime"), false);
});

test("a pending switch shows a spinner and an active chip", () => {
  const runtime = footer({ width: 600, switchingControl: { kind: "providerRuntime", value: "codex", label: "Codex" } });
  const runtimeChip = chip(runtime.rendered, "chip-runtime");
  assert.equal(runtimeChip.nodes.find((node) => node?.kind === "icon")?.iconName, "spinner");
  assert.equal(runtimeChip.background, theme.hover);

  const context = footer({ width: 600, switchingControl: { kind: "contextWindow", value: "1000000", label: "1M" } });
  const contextChip = chip(context.rendered, "chip-context");
  assert.equal(contextChip.nodes.find((node) => node?.kind === "icon")?.iconName, "spinner");
  assert.equal(contextChip.background, theme.hover);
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
