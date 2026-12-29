import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const storeSource = await readFile(new URL("mods/chat/store.js", root), "utf8");
const chromeSource = await readFile(new URL("mods/chat/chrome.js", root), "utf8");
const mainSource = await readFile(new URL("mods/chat/main.js", root), "utf8");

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

function textIn(node) {
  if (typeof node === "string") return node;
  return [
    ...(node?.nodes ?? []),
    ...(node?.triggerNode ? [node.triggerNode] : []),
    ...(node?.contentNode ? [node.contentNode] : []),
  ].map(textIn).join("");
}

function findNode(node, id) {
  if (node?.idValue === id) return node;
  const children = [
    ...(node?.nodes ?? []),
    ...(node?.triggerNode ? [node.triggerNode] : []),
    ...(node?.contentNode ? [node.contentNode] : []),
  ];
  for (const child of children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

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
  size(value) { this.sizeValue = value; return this; }
  items_center() { return this; }
  flex_wrap() { this.wraps = true; return this; }
  border_1() { this.bordered = true; return this; }
  border_t_1() { this.borderTop = true; return this; }
  border_color(value) { this.borderColor = value; return this; }
  font_medium() { this.fontMedium = true; return this; }
  rounded(value) { this.radius = value; return this; }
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
  shadow_md() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function footerHarness() {
  const ringAndStatusHelpers = block(chromeSource, "const STATUS_MAX = 28;", "function chipEl(");
  const chipHelpers = block(chromeSource, "function chipEl(", "function surface(");
  const surfaceHelper = block(chromeSource, "function surface(", "function formatCount(");
  const chatActions = block(chromeSource, "function chatActionsPopover(", "// The composer footer's controls");
  const footer = block(chromeSource, "export function footerTier(", "function statusesPopover(")
    .replaceAll("export function", "function");
  const makeElement = (kind) => () => new FakeElement(kind);
  const svg = (path) => Object.assign(new FakeElement("svg"), { path });
  const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
  const providerIcon = (providerId, size) => Object.assign(new FakeElement("provider"), { providerId, size });
  const built = new Function(
    "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money",
    "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "statusesPopover",
    `${ringAndStatusHelpers}\n${chipHelpers}\n${surfaceHelper}\n${chatActions}\n${footer}\nreturn { footerControls, footerTier };`,
  )(
    makeElement("div"), svg, makeElement("v_flex"), makeElement("h_flex"), {
      new: () => Object.assign(new FakeElement("popover"), {
        anchor() { return this; }, open() { return this; }, on_open_change() { return this; },
        trigger(value) { this.triggerNode = value; return this; }, content(value) { this.contentNode = value; return this; },
      }),
    }, "chat",
    () => "alpha", () => "", icon, () => "", providerIcon, () => "", () => "", () => ({}),
    (text) => text, () => ({}), () => [], () => new FakeElement("statuses"),
  );
  return built;
}

function mainHarness() {
  const chatClass = block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", "") + "\n}";
  class PickerHarness {
    constructor(kind, title, items, onChoose, options) {
      Object.assign(this, { kind, title, items, onChoose, options });
    }
    choose(value, cx) { this.onChoose(this.items.find((item) => item.value === value), cx); }
  }
  const Chat = new Function("View", "Picker", `${chatClass}\nreturn HerdrChat;`)(class View {}, PickerHarness);
  return Chat;
}

function chatFixture({ serviceTiers, serviceTier = "default", commands = [{ name: "fast", handler: "client" }] } = {}) {
  const Chat = mainHarness();
  const calls = [];
  const opened = [];
  const flashes = [];
  const chat = new Chat();
  chat.store = { state: { serviceTier, capabilities: { serviceTiers }, commands } };
  chat.composer = {
    value: "/fast",
    chips: [],
    delegationTarget() { return null; },
    message() { return this.value; },
    clear() { this.value = ""; },
  };
  chat.commandList = () => chat.store.state.commands;
  chat.timeline = { toBottom() {} };
  chat.fire = (op, args) => calls.push([op, args]);
  chat.flash = (text) => flashes.push(text);
  chat.startHandoff = (...args) => calls.push(["handoff", ...args]);
  chat.log = (text) => calls.push(["log", text]);
  chat.debug = { mark() {} };
  chat.openPicker = (picker) => { opened.push(picker); chat.picker = picker; };
  chat.closePicker = () => { chat.picker = null; };
  return { chat, calls, opened, flashes, cx: { notify() {} } };
}

const serviceTiers = [
  { id: "default", label: "Standard", description: "Standard speed" },
  { id: "fast", label: "Fast", description: "Prioritize response speed" },
];

test("Store starts with the standard service tier and accepts host snapshots and patches", () => {
  const { Store } = storeHarness();
  const store = new Store();
  assert.equal(store.state.serviceTier, null);

  store.snapshot({ seq: 1, state: { serviceTier: "fast" }, items: [] });
  assert.equal(store.state.serviceTier, "fast");
  assert.equal(store.patch({ seq: 2, state: { serviceTier: null } }), true);
  assert.equal(store.state.serviceTier, null);
});

test("footer shows active service tier inside unified chip-model and hides it when default", () => {
  const { footerControls, footerTier } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", raised: "raised", accent: "accent" };
  for (const [width, expected] of [[180, "xs"], [250, "sm"], [400, "md"], [600, "full"]]) {
    const provider = expected === "sm" ? "pi" : "codex";
    const view = {
      store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers }, serviceTier: "fast" } },
      providerId: () => provider,
      providerName: () => provider,
      control: (name) => { view.lastControl = name; },
      visibleStatuses: () => [],
      hiddenStatuses: () => [],
    };
    const rendered = footerControls(view, theme, { width });
    assert.equal(footerTier(width), expected);
    assert.equal(rendered.wraps, true, `${expected} footer wraps its chips around the send control`);
    assert.equal(rendered.nodes.some((child) => child?.idValue === "chip-service-tier"), false, "no separate service tier chip");
    const modelChip = rendered.nodes.find((child) => child?.idValue === "chip-model");
    assert.ok(modelChip, `${expected} renders unified chip-model trigger`);
    assert.equal(modelChip.bordered, undefined, `${expected} keeps borderless dsh-acp-pro styling`);
    const labelVisible = expected === "md" || expected === "full";
    assert.equal(textIn(modelChip).includes("Fast"), labelVisible, `${expected} shows Fast summary on md/full`);
    assert.match(modelChip.tooltipText, /Prioritize response speed/);
    assert.match(modelChip.tooltipText, /\/fast/);
    modelChip.clickHandler(null, {});
    assert.equal(view.lastControl, "chip:model");
    assert.equal(modelChip.nodes.find((node) => node?.kind === "provider")?.providerId, provider);
  }

  const view = {
    store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: [serviceTiers[0]] }, serviceTier: "default" } },
    providerId: () => "codex",
    providerName: () => "Codex",
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  };
  const rendered = footerControls(view, theme, { width: 600 });
  const modelChip = rendered.nodes.find((child) => child?.idValue === "chip-model");
  assert.doesNotMatch(textIn(modelChip), /Fast/);
  assert.equal(rendered.nodes.some((child) => child?.idValue === "chip-service-tier"), false);
});

test("unknown context usage omits the ring while a measured zero keeps the zero-percent ring", () => {
  assert.match(chromeSource, /import \{ div, svg \} from "gpui-kit";/);
  assert.match(chromeSource, /svg\(`mods\/\$\{MOD\}\/icons\/ring\/\$\{p\}\.svg`\)/);

  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", raised: "raised", accent: "accent" };
  const view = (usage) => ({
    store: { state: { model: { name: "Codex" }, capabilities: {}, usage, telemetry: { cacheUsageStatus: "unknown" } } },
    providerId: () => "codex",
    providerName: () => "Codex",
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  });

  const unknownRendered = footerControls(view(null), theme, { width: 180 });
  const unknownContext = findNode(unknownRendered, "chip-context");
  assert.ok(unknownContext);
  assert.equal(unknownContext.nodes.some((child) => child?.kind === "svg"), false, "missing usage does not draw the 0% asset");
  assert.equal(textIn(unknownContext), "—");
  assert.match(textIn(unknownRendered), /C\?/);
  assert.equal(unknownRendered.wraps, true, "the narrow footer wraps its summary instead of covering the send control");

  const zeroRendered = footerControls(view({ percent: 0, contextTokens: 0, contextWindow: 200_000 }), theme, { width: 600 });
  const zeroContext = findNode(zeroRendered, "chip-context");
  const ring = zeroContext.nodes.find((child) => child?.kind === "svg");
  assert.equal(ring?.path, "mods/chat/icons/ring/0.svg", "a measured 0% remains distinguishable from unavailable usage");
  assert.match(textIn(zeroContext), /0%/);
});

test("an empty service tier description falls back to a useful tooltip label", () => {
  const { footerControls } = footerHarness();
  const view = {
    store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: [serviceTiers[0], { ...serviceTiers[1], description: "" }] }, serviceTier: "fast" } },
    providerId: () => "pi",
    providerName: () => "Pi",
    control() {},
    visibleStatuses: () => [],
    hiddenStatuses: () => [],
  };
  const rendered = footerControls(view, { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", raised: "raised", accent: "accent" }, { width: 600 });
  const modelChip = rendered.nodes.find((child) => child?.idValue === "chip-model");
  assert.match(modelChip.tooltipText, /Fast service tier/);
});

test("active service tier summary reserves footer status space at the same width", () => {
  const { footerControls } = footerHarness();
  const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", border: "border", raised: "raised", accent: "accent" };
  const longText = "x".repeat(28);
  const statuses = [
    { key: "one", text: longText, spans: [{ text: longText }] },
    { key: "two", text: longText, spans: [{ text: longText }] },
  ];
  const render = (tiers, serviceTier) => {
    const view = {
      sub: "peek",
      store: { state: { model: { name: "Codex" }, capabilities: { serviceTiers: tiers, extensionUi: true }, serviceTier } },
      providerId: () => "codex",
      providerName: () => "Codex",
      control() {},
      visibleStatuses: () => statuses,
      hiddenStatuses: () => [],
    };
    footerControls(view, theme, { width: 710 });
    return view;
  };
  const base = render([], "default");
  const tiered = render(serviceTiers, "fast");
  assert.deepEqual(base.footerStatuses.shown, ["one", "two"]);
  assert.deepEqual(tiered.footerStatuses.shown, ["one"]);
  assert.equal(tiered.footerStatuses.extra, 1);
});

test("slash command send routes /fast through the local client command handler", () => {
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers });
  chat.send(cx);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);
});

test("/fast accepts on, off, default, and supported tier ids while reporting unsupported tiers", () => {
  const { chat, calls, flashes, cx } = chatFixture({ serviceTiers });
  chat.clientCommand("fast", "on", cx);
  chat.clientCommand("fast", "off", cx);
  chat.clientCommand("fast", "default", cx);
  chat.clientCommand("fast", "fast", cx);
  chat.clientCommand("fast", "turbo", cx);

  assert.deepEqual(calls, [
    ["set_service_tier", { tier: "fast" }],
    ["set_service_tier", { tier: "default" }],
    ["set_service_tier", { tier: "default" }],
    ["set_service_tier", { tier: "fast" }],
  ]);
  assert.match(flashes.at(-1) ?? "", /turbo/);
});

test("/fast on prefers the tier whose id is fast even when another accelerated tier comes first", () => {
  const orderedTiers = [
    serviceTiers[0],
    { id: "flex", label: "Flex", description: "Balanced" },
    serviceTiers[1],
  ];
  const { chat, calls, cx } = chatFixture({ serviceTiers: orderedTiers });
  chat.clientCommand("fast", "on", cx);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);
});

test("/fast without an argument opens a picker when several accelerated tiers are advertised", () => {
  const tiers = [...serviceTiers, { id: "turbo", label: "Turbo", description: "Use the highest speed" }];
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers: tiers });
  chat.clientCommand("fast", "", cx);
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.kind, "serviceTier");
  assert.deepEqual(opened[0]?.items?.map((item) => item.value) ?? [], ["default", "fast", "turbo"]);
  opened[0]?.choose?.("turbo", cx);
  assert.deepEqual(calls, [["set_service_tier", { tier: "turbo" }]]);
});

test("the footer control enters the same direct-toggle or picker behavior", () => {
  const { chat, calls, opened, cx } = chatFixture({ serviceTiers });
  chat.control("chip:serviceTier", cx);
  assert.deepEqual(opened, []);
  assert.deepEqual(calls, [["set_service_tier", { tier: "fast" }]]);

  const multi = chatFixture({ serviceTiers: [...serviceTiers, { id: "turbo", label: "Turbo" }] });
  multi.chat.control("chip:serviceTier", multi.cx);
  assert.equal(multi.opened[0]?.kind, "serviceTier");
});
