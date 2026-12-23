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
  text_right() { return this; }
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

function collectIds(node, prefix, out = []) {
  if (!node || typeof node !== "object") return out;
  if (typeof node.idValue === "string" && node.idValue.startsWith(prefix)) out.push(node.idValue);
  for (const child of node.nodes ?? []) collectIds(child, prefix, out);
  return out;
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
    "div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "rank", "PLATFORM", "ROWS", "ROW_H", "ROW_H_COMPACT", "uiScale",
    `${helpers}\n${card}\n${pickerClass}\nreturn Picker;`,
  )(
    el("div"), el("v_flex"), el("h_flex"),
    { new: () => ({ value: () => "", on() {}, focus() {}, replace() {}, set_value() {} }) },
    { new: () => new FakeElement("input") },
    (color, opacity) => ({ color, opacity }),
    (name) => Object.assign(new FakeElement("icon"), { iconName: name }),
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

test("two-level Picker renders compact root with no rail, bounded sub-panes, back navigation, favorites, and inline error", () => {
  const Picker = loadPicker();
  const events = [];
  let sub = null;
  let dirty = true;
  let favoritesOnly = false;
  const cx = { stop_propagation() {}, notify() {} };

  const picker = new Picker(
    "model",
    "Model & settings",
    [
      { id: "models", label: "Model", value: "Orchestrator (Neon)" },
      { id: "planner", label: "Planner", value: "Gemini Carbon High", dirty: true },
      { id: "executor", label: "Executor", value: "Gemini Helium High" },
    ],
    (it, _cx, meta) => events.push(["choose", it.id ?? it.value, meta.via]),
    {
      twoLevel: true,
      getSubPane: () => sub,
      onBack: () => {
        if (!sub) return false;
        events.push(["back", sub.id]);
        sub = null;
        return true;
      },
      onToggleFavorite: (it) => events.push(["fav", it.value]),
      getError: () => "Reload failed",
      getFooterAction: () => !sub && dirty ? {
        hint: "Pending · 1 reload on Apply",
        secondaryAction: { id: "orch-reset", label: "Reset", onClick: () => { dirty = false; events.push(["reset"]); } },
        action: { id: "orch-apply", label: "Apply", primary: true, disabled: false, onClick: () => events.push(["apply"]) },
      } : null,
    },
  );

  const rootTree = picker.view(theme, () => {}, { width: 640 });
  assert.equal(findById(rootTree, "picker-card").width, 272, "root pane stays compact at 272px");
  assert.equal(findById(rootTree, "picker-rail"), null, "no left icon rail");
  assert.ok(findById(rootTree, "picker-root-models"));
  assert.ok(findById(rootTree, "picker-root-planner"));
  assert.ok(findById(rootTree, "picker-root-executor"));
  assert.ok(findById(rootTree, "picker-footer-action"));
  assert.match(textIn(findById(rootTree, "picker-error")), /Reload failed/);
  assert.equal(picker.back(cx), false, "Esc on root returns false so caller closes picker");

  findById(rootTree, "orch-reset").clickHandler(null, cx);
  findById(rootTree, "orch-apply").clickHandler(null, cx);

  // Drill into models sub-pane with 30 models — row count MUST stay bounded at <= 9.
  sub = {
    id: "models",
    title: "Model",
    width: 340,
    maxRows: 9,
    canGoBack: true,
    searchable: true,
    allowFavorite: true,
    favoriteToggle: { active: favoritesOnly, count: 1, onToggle: () => { favoritesOnly = !favoritesOnly; events.push(["favToggle", favoritesOnly]); } },
  };
  const manyModels = Array.from({ length: 30 }, (_, idx) => ({
    value: `m-${idx}`,
    label: `Model ${idx}`,
    groupId: idx < 2 ? "orchestrator" : "gemini",
    groupTitle: idx < 2 ? "Orchestrator" : "Gemini",
    favorite: idx === 0,
  }));
  picker.setItems(manyModels, { grouped: true });

  const modelsTree = picker.view(theme, () => {}, { width: 640 });
  assert.equal(findById(modelsTree, "picker-card").width, 340);
  assert.ok(findById(modelsTree, "picker-back"));
  assert.ok(findById(modelsTree, "picker-card").wheelHandler, "single-column sub-pane handles wheel scrolling");
  assert.equal(collectIds(modelsTree, "pick-fav-").length, 9, "model list strictly bounded to 9 visible rows");
  assert.ok(findById(modelsTree, "pick-group-orchestrator"));
  findById(modelsTree, "pick-fav-0").clickHandler(null, cx);
  findById(modelsTree, "picker-fav-toggle").clickHandler(null, cx);
  assert.equal(picker.back(cx), true, "Esc on models sub-pane returns to root");

  // Drill into executor sub-pane with 15 Antigravity options — bounded at <= 8 rows.
  sub = { id: "executor", title: "Executor", width: 290, maxRows: 8, canGoBack: true, searchable: true };
  picker.setItems(Array.from({ length: 15 }, (_, idx) => ({ value: `exec-${idx}`, label: `Executor ${idx}` })));
  const execTree = picker.view(theme, () => {}, { width: 640 });
  assert.equal(findById(execTree, "picker-card").width, 290);
  assert.equal(collectIds(execTree, "pick-").length, 8, "executor list strictly bounded to 8 visible rows");

  assert.deepEqual(events, [
    ["reset"],
    ["apply"],
    ["fav", "m-0"],
    ["favToggle", true],
    ["back", "models"],
  ]);
});

test("legacy non-compact Picker still supports inline sections and click vs Enter", () => {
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
