import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const menusSource = await readFile(new URL("../mods/chat/menus.js", import.meta.url), "utf8");

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected source marker: ${startMarker}`);
  const end = endMarker ? source.indexOf(endMarker, start + startMarker.length) : source.length;
  assert.ok(end > start, `expected end marker after ${startMarker}`);
  return source.slice(start, end);
}

class FakeElement {
  constructor(kind = "element") {
    this.kind = kind;
    this.nodes = [];
  }
  id(value) { this.idValue = value; return this; }
  w(value) { this.width = value; return this; }
  w_full() { return this; }
  h(value) { this.height = value; return this; }
  min_h() { return this; }
  px() { return this; }
  pl() { return this; }
  py() { return this; }
  pt() { return this; }
  pb() { return this; }
  mt() { return this; }
  mb() { return this; }
  p() { return this; }
  gap() { return this; }
  flex() { return this; }
  flex_1() { return this; }
  flex_none() { return this; }
  flex_wrap() { return this; }
  min_w() { return this; }
  items_center() { return this; }
  justify_center() { return this; }
  justify_end() { return this; }
  truncate() { return this; }
  overflow_hidden() { return this; }
  overflow_y_scroll() { this.scrollable = true; return this; }
  rounded() { return this; }
  shadow_md() { return this; }
  border_1() { this.bordered = true; return this; }
  border_r_1() { this.borderRight = true; return this; }
  border_l_1() { this.borderLeft = true; return this; }
  border_t_1() { this.borderTop = true; return this; }
  border_b_1() { this.borderBottom = true; return this; }
  border_color() { return this; }
  bg(value) { this.background = value; return this; }
  text_size() { return this; }
  text_color() { return this; }
  font_medium() { return this; }
  font_semibold() { return this; }
  opacity(value) { this.opacityValue = value; return this; }
  cursor_pointer() { this.clickable = true; return this; }
  hover() { return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  key_context() { return this; }
  on_action() { return this; }
  on_scroll_wheel(handler) { this.wheelHandler = handler; return this; }
  on_mouse_down_out() { return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function findById(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.idValue === id) return node;
  for (const child of node.nodes ?? []) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function textIn(node) {
  if (typeof node === "string") return node;
  return node?.nodes?.map(textIn).join("") ?? "";
}

function loadPicker() {
  const helpers = block(menusSource, "function windowOf(", "export function slashItems(").replaceAll("export function", "function");
  const card = block(menusSource, "function card(", "// menu: {kind");
  const pickerHeader = block(menusSource, "function renderRailGlyph(", null);
  const el = (kind) => () => new FakeElement(kind);
  return new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "providerIcon", "rank", "PLATFORM", "ROWS", "ROW_H", "ROW_H_WORKBENCH", "uiScale",
    `${helpers}\n${card}\n${pickerHeader.replace("export class", "class")}\nreturn Picker;`,
  )(
    el("div"), el("v_flex"), el("h_flex"),
    { new: () => ({ value: () => "", on() {}, focus() {}, replace() {}, set_value() {} }) },
    { new: () => new FakeElement("input") },
    (color, opacity) => ({ color, opacity }),
    (name) => Object.assign(new FakeElement("icon"), { iconName: name }),
    (provider) => Object.assign(new FakeElement("provider"), { provider }),
    (text, query) => text.toLowerCase().includes(query.toLowerCase()) ? 1 : 0,
    { pasteChords: [] },
    8,
    28,
    32,
    () => 1,
  );
}

const theme = {
  foreground: "fg", muted: "muted", dim: "dim", hover: "hover", selected: "selected",
  border: "border", popover: "popover", input: "input", background: "bg", surface: "surface",
  accent: "accent", solid: "solid", solid_foreground: "solid_fg", blocked: "amber", ansi1: "red",
};

test("Picker workbench renders left rail, group headers, favorite stars, right list pane, pinned Apply, and inline error", () => {
  const Picker = loadPicker();
  const events = [];
  let activeTab = "__all__";
  const items = [
    { value: "agy/orch-neon", label: "Orchestrator (Neon)", groupId: "orchestrator", groupTitle: "Orchestrator", meta: "Neon → Helium", favorite: true },
    { value: "agy/claude-opus", label: "Claude Opus 4", groupId: "claude", groupTitle: "Claude", favorite: false },
  ];
  const picker = new Picker(
    "model",
    "Model & settings",
    [],
    (it, _cx, meta) => events.push(["choose", it.value, meta.via]),
    {
      workbench: true,
      stayOpenOnClick: true,
      isCurrent: (it) => it.value === "agy/claude-opus",
      rail: () => ({
        activeId: activeTab,
        tabs: [
          { id: "__favorites__", label: "Favorites", glyph: "favorites", isFavorite: true },
          { id: "__all__", label: "Antigravity", glyph: "agent", agentProvider: "agy", isAll: true, dividerBefore: true },
          { id: "claude", label: "Claude", glyph: "claude", dividerBefore: true },
        ],
        onSelect: (id) => { activeTab = id; events.push(["rail", id]); },
      }),
      onToggleFavorite: (it) => events.push(["fav", it.value]),
      getError: () => "Switch rejected by agent",
      getFooterAction: () => ({
        hint: "Pending · 1 reload on Apply",
        secondaryAction: { id: "orch-reset", label: "Reset", onClick: () => events.push(["reset"]) },
        action: { id: "orch-apply", label: "Apply", primary: true, disabled: false, onClick: () => events.push(["apply"]) },
      }),
      sections: () => [
        {
          id: "planner",
          label: "Planner",
          layout: "list",
          options: [
            { value: "neon", label: "Gemini Neon High", selected: true, onSelect: () => events.push(["planner", "neon"]) },
            { value: "carbon", label: "Gemini Carbon High", selected: false, onSelect: () => events.push(["planner", "carbon"]) },
          ],
        },
        {
          id: "executor",
          label: "Executor",
          layout: "list",
          options: [{ value: "helium", label: "Gemini Helium High", selected: true }],
        },
      ],
    },
  );
  picker.setItems(items, { grouped: true });

  const wide = picker.view(theme, () => {}, { width: 640 });
  assert.equal(findById(wide, "picker-card").width, 580, "wide workbench caps cleanly at 580px");
  assert.ok(findById(wide, "picker-rail"), "renders left icon rail");
  assert.ok(findById(wide, "picker-models").wheelHandler, "scroll wheel stays scoped to the middle model column");
  assert.equal(findById(wide, "picker-card").wheelHandler, undefined, "outer card does not hijack right panel scrolling");
  assert.ok(findById(wide, "pick-group-orchestrator"), "renders group headers on All tab");
  assert.ok(findById(wide, "pick-group-claude"));
  assert.ok(findById(wide, "picker-sections"), "renders right settings column");
  assert.ok(findById(wide, "picker-footer-action"), "renders pinned Reset/Apply footer");
  assert.match(textIn(findById(wide, "picker-error")), /Switch rejected/);

  const narrow = picker.view(theme, () => {}, { width: 420 });
  assert.equal(findById(narrow, "picker-card").width, 360, "narrow viewport stacks inside compact width");

  const cx = { stop_propagation() {}, notify() {} };
  findById(wide, "pick-fav-0").clickHandler(null, cx);
  findById(wide, "pick-1").clickHandler(null, cx);
  picker.choose(null, cx);
  findById(wide, "planner-opt-1").clickHandler(null, cx);
  findById(wide, "orch-reset").clickHandler(null, cx);
  findById(wide, "orch-apply").clickHandler(null, cx);
  picker.tab(cx);

  assert.deepEqual(events, [
    ["fav", "agy/orch-neon"],
    ["choose", "agy/claude-opus", "click"],
    ["choose", "agy/claude-opus", "enter"],
    ["planner", "carbon"],
    ["reset"],
    ["apply"],
    ["rail", "claude"],
  ]);
});

test("legacy non-workbench Picker still supports inline sections and click vs Enter", () => {
  const Picker = loadPicker();
  const events = [];
  const items = Array.from({ length: 12 }, (_, idx) => ({ value: `m${idx}`, label: `Model ${idx}`, current: idx === 0 }));
  const picker = new Picker(
    "other",
    "Choose",
    items,
    (it, _cx, meta) => events.push([it.value, meta.via]),
    {
      stayOpenOnClick: true,
      isCurrent: (it) => it.value === "m2",
      sections: () => [
        { id: "a", label: "A", options: [{ value: "1", label: "1", selected: true }] },
        { id: "b", label: "B", options: [{ value: "2", label: "2", selected: true }] },
        { id: "c", label: "C", options: [{ value: "3", label: "3", selected: true }] },
      ],
    },
  );
  assert.equal(picker.visibleRows(), 6);
  assert.equal(picker.sel, 2);
  const tree = picker.view(theme, () => {});
  const cx = { stop_propagation() {}, notify() {} };
  findById(tree, "pick-1").clickHandler(null, cx);
  picker.choose(null, cx);
  assert.deepEqual(events, [["m1", "click"], ["m2", "enter"]]);
});
