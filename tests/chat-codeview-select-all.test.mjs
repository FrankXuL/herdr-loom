import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { allNodes } from "./helpers/chat-cards-fixture.mjs";

const codeViewSource = readFileSync(new URL("../mods/chat/codeview.js", import.meta.url), "utf8")
  .replace(/^import .*?;\s*$/gm, "")
  .replace(/^export /gm, "");

function element() {
  const node = { _isEl: true, _id: null, _children: [], _props: {}, _actions: [] };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target || method === "onClick" || method === "onHover") return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { if (value != null) target._children.push(value); return builder; };
      if (method === "children") return (values) => {
        for (const value of values ?? []) if (value != null) target._children.push(value);
        return builder;
      };
      if (method === "when") return (condition, render) => condition ? (render(builder) ?? builder) : builder;
      if (method === "on_click") return (fn) => { target.onClick = fn; return builder; };
      if (method === "on_action") return (...args) => { target._actions.push(args); return builder; };
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

const theme = { border: "#ddd", background: "#fff", foreground: "#111", accent: "#07c", selection: "#aad" };
const bindings = {
  View: class View {},
  div: element,
  v_flex: element,
  Scrollbar: { horizontal: () => ({ mode: () => element() }) },
  theme: () => theme,
  alpha: (color) => color,
  monoFont: () => "mono",
  uiScale: () => 1,
  LINE_H: 19,
  codeCard: () => element(),
  markdown: (id, text) => element().id(id).child(text),
};
const { CodeView, owners, bindCodeKeys } = new Function(
  ...Object.keys(bindings),
  `${codeViewSource}\nreturn { CodeView, owners, bindCodeKeys };`,
)(...Object.values(bindings));

let ownerSequence = 0;

function runtime() {
  const calls = { copies: [], focusInput: 0, focus: 0, notifications: 0 };
  const owner = {
    codeSel: new Map(),
    debug: { mark() {} },
    copySelection(text) { calls.copies.push(text); },
    focusInput() { calls.focusInput++; },
  };
  const ownerId = `owner-${++ownerSequence}`;
  owners.set(ownerId, owner);
  const view = new CodeView();
  view.init({ owner: ownerId, key: "answer:0", lang: "js", code: "" }, {
    focus_handle: () => ({ focus() { calls.focus++; } }),
  });
  const cx = { notify() { calls.notifications++; } };
  return { view, owner, calls, cx };
}

function bindingsForCode() {
  const keys = [];
  bindCodeKeys({ bind_keys: (items) => keys.push(...items) });
  const actionFor = (keystroke) => keys.find((item) => item.keystroke === keystroke)?.action;
  assert.ok(keys.every((item) => item.context === "HerdrChatCode"));
  return { selectAll: actionFor("cmd-a"), copy: actionFor("cmd-c"), clear: actionFor("escape"), keys };
}

function renderedBody(view, lines) {
  return view.body(lines.map((line) => element().child(line)), lines, theme);
}

function trigger(root, action, cx) {
  const node = allNodes(root).find((item) => item._actions.some(([name]) => name === action));
  assert.ok(node, `rendered CodeView has action ${action}`);
  node._actions.find(([name]) => name === action)[1](null, cx);
}

function highlightCount(root) {
  return allNodes(root).filter((node) => node._props.absolute && Object.hasOwn(node._props, "top")).length;
}

const sourceWithTail = () => `${Array.from({ length: 650 }, (_, i) => i === 649 ? "TAIL-MARKER-650" : `line-${i + 1}`).join("\n")}\n`;

test("Cmd/Ctrl+A then C copies all 650 source lines and preserves the final newline", () => {
  const { view, calls, cx } = runtime();
  const source = sourceWithTail();
  const sourceLines = source.split("\n");
  assert.equal(sourceLines.length - 1, 650, "the source has 650 lines before its trailing newline");
  assert.equal(sourceLines[649], "TAIL-MARKER-650");
  assert.equal(source.endsWith("\n"), true, "the original source ends with a newline");
  view.p.code = source;
  const actions = bindingsForCode();
  assert.equal(actions.selectAll, actions.keys.find((item) => item.keystroke === "ctrl-a")?.action);
  assert.equal(actions.copy, actions.keys.find((item) => item.keystroke === "ctrl-c")?.action);
  assert.equal(actions.keys.some((item) => item.keystroke === "cmd-a"), true);
  assert.equal(actions.keys.some((item) => item.keystroke === "ctrl-a"), true);

  for (const visibleCount of [30, 600]) {
    const visible = source.split("\n").slice(0, visibleCount);
    const body = renderedBody(view, visible);
    trigger(body, actions.selectAll, cx);
    assert.equal(view.selected(visible), source);
    assert.equal(highlightCount(renderedBody(view, visible)), visibleCount,
      "select-all highlights only lines currently built by the CodeView");
    trigger(body, actions.copy, cx);
    assert.equal(calls.copies.at(-1), source, "selection copy uses the original p.code including its final newline");
  }
});

test("a new mouse selection and Escape clear select-all before the next copy", () => {
  const { view, calls, cx } = runtime();
  const source = sourceWithTail();
  view.p.code = source;
  const actions = bindingsForCode();
  const visible = source.split("\n").slice(0, 30);

  let body = renderedBody(view, visible);
  trigger(body, actions.selectAll, cx);
  assert.equal(view.allSelected, true);

  body = renderedBody(view, visible);
  const content = allNodes(body).find((node) => node._props.on_mouse_down);
  assert.ok(content, "source lines accept mouse selection");
  const atRowZero = 9; // PAD_Y (8) plus one pixel inside the first line
  content._props.on_mouse_down[1]({
    local_position: { x: 12, y: atRowZero }, click_count: 1, modifiers: {},
  }, cx);
  content._props.on_mouse_move[0]({ local_position: { x: 12 + 3 * 7.5, y: atRowZero } }, cx);
  content._props.on_mouse_up[1]();
  assert.equal(view.allSelected, false, "starting a fresh drag replaces select-all");
  trigger(body, actions.copy, cx);
  assert.equal(calls.copies.at(-1), "lin", "mouse selection keeps its local visible-text range");

  trigger(body, actions.selectAll, cx);
  assert.equal(view.selected(visible), source);
  const copiesBeforeEscape = calls.copies.length;
  trigger(body, actions.clear, cx);
  assert.equal(view.sel, null);
  assert.equal(view.allSelected, false);
  assert.equal(calls.focusInput, 1, "Escape returns focus to the Composer");
  trigger(body, actions.copy, cx);
  assert.equal(calls.copies.length, copiesBeforeEscape, "copy after Escape has no stale full selection");
});

test("the Markdown CodeView wrapper does not acquire code-selection focus or key context", () => {
  const { view, owner } = runtime();
  const preview = new CodeView();
  preview.init({ owner: "markdown-preview", key: "answer:1", id: "md-answer-1", markdown: "## Preview" }, {
    focus_handle() { throw new Error("Markdown previews must not allocate the CodeView focus handle"); },
  });
  owners.set("markdown-preview", owner);
  const rendered = preview.render();
  assert.equal(preview.focus, undefined);
  assert.equal(owner.codeSel.has("answer:1"), false);
  assert.equal(allNodes(rendered).some((node) => Object.hasOwn(node._props, "key_context")), false);
});
