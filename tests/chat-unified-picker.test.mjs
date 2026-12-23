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
  w() { return this; }
  w_full() { return this; }
  h() { return this; }
  px() { return this; }
  py() { return this; }
  pt() { return this; }
  p() { return this; }
  gap() { return this; }
  flex() { return this; }
  flex_1() { return this; }
  flex_none() { return this; }
  flex_wrap() { return this; }
  min_w() { return this; }
  items_center() { return this; }
  justify_center() { return this; }
  truncate() { return this; }
  rounded() { return this; }
  shadow_md() { return this; }
  border_1() { this.bordered = true; return this; }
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
  on_scroll_wheel() { return this; }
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
  const pickerClass = block(menusSource, "export class Picker {", null).replace("export class", "class");
  const el = (kind) => () => new FakeElement(kind);
  return new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "rank", "PLATFORM", "ROWS", "ROW_H",
    `${helpers}\n${card}\n${pickerClass}\nreturn Picker;`,
  )(
    el("div"), el("v_flex"), el("h_flex"),
    { new: () => ({ value: () => "", on() {}, focus() {}, replace() {} }) },
    { new: () => new FakeElement("input") },
    (color, opacity) => ({ color, opacity }),
    (name) => Object.assign(new FakeElement("icon"), { iconName: name }),
    (text, query) => text.toLowerCase().includes(query.toLowerCase()) ? 1 : 0,
    { pasteChords: [] },
    8,
    28,
  );
}

const theme = {
  foreground: "fg", muted: "muted", dim: "dim", hover: "hover", selected: "selected",
  border: "border", popover: "popover", input: "input", background: "bg", surface: "surface",
  accent: "accent", solid: "solid", solid_foreground: "solid_fg",
};

test("Picker renders inline sections, adjusts visible rows, and distinguishes click vs Enter", () => {
  const Picker = loadPicker();
  const events = [];
  let selectedPlanner = "neon";
  const items = Array.from({ length: 12 }, (_, idx) => ({ value: `m${idx}`, label: `Model ${idx}`, current: idx === 0 }));
  const picker = new Picker(
    "model",
    "Model & settings",
    items,
    (it, _cx, meta) => events.push(["choose", it.value, meta.via]),
    {
      stayOpenOnClick: true,
      isCurrent: (it) => it.value === "m2",
      sections: () => [
        { id: "planner", label: "Planner", action: { id: "apply", label: "Apply", primary: false, disabled: true }, options: [
          { value: "neon", label: "Neon", selected: selectedPlanner === "neon", onSelect: () => { selectedPlanner = "neon"; events.push(["pill", "neon"]); } },
          { value: "carbon", label: "Carbon", selected: selectedPlanner === "carbon", onSelect: () => { selectedPlanner = "carbon"; events.push(["pill", "carbon"]); } },
        ] },
        { id: "executor", label: "Executor", options: [{ value: "helium", label: "Helium", selected: true }] },
        { id: "window", label: "Context window", options: [{ value: "1M", label: "1M", selected: true }] },
      ],
    },
  );
  assert.equal(picker.visibleRows(), 6, "3+ sections compact the list window to 6 rows");
  assert.equal(picker.sel, 2, "initial selection follows isCurrent");

  const tree = picker.view(theme, () => {});
  assert.ok(findById(tree, "picker-sections"), "renders inline sections container");
  assert.match(textIn(tree), /Click keep open/, "hint advertises click stay-open behavior");
  assert.equal(findById(tree, "pick-6"), null, "6 visible rows shown when 3 sections are active");

  const cx = { stop_propagation() {}, notify() {} };
  findById(tree, "planner-opt-1").clickHandler(null, cx);
  assert.equal(selectedPlanner, "carbon");
  assert.equal(findById(tree, "apply").clickHandler, undefined, "disabled Apply button has no click handler");

  findById(tree, "pick-1").clickHandler(null, cx);
  picker.choose(null, cx);
  assert.deepEqual(events, [
    ["pill", "carbon"],
    ["choose", "m1", "click"],
    ["choose", "m2", "enter"],
  ]);
});
