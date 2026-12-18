import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { buildRows } from "../mods/chat/rows.js";
import { findMatches, stepMatch } from "../mods/chat/find.js";
import { space } from "../mods/chat/space.js";

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, `${name} must be a standalone helper`);
  return source.slice(start, end + 2);
}

function extractMethod(name) {
  const start = source.indexOf(`  ${name}() {`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  assert.ok(end > start, `${name} must be a complete method`);
  return source.slice(start, end);
}

const helpers = ["hasFindItem", "projectItemRows", "projectFindRows", "findRowTop"].map(extractFunction).join("\n");
const { projectFindRows, findRowTop } = new Function(`${helpers}; return { projectFindRows, findRowTop };`)();
const chatRows = new Function("buildRows", "space", `return ({${extractMethod("chatRows")}}).chatRows;`)(buildRows, space);

function extractFindKeyHandler() {
  const findBarAt = source.indexOf("  chatFindBar(t) {");
  assert.ok(findBarAt >= 0, "chatFindBar must exist in mods/chat/main.js");
  const start = source.indexOf(".on_key_down((e, cx) => {", findBarAt);
  assert.ok(start >= 0, "chatFindBar must handle its keyboard events");
  const bodyStart = start + ".on_key_down((e, cx) => {".length;
  const bodyEnd = source.indexOf("\n      })", bodyStart);
  assert.ok(bodyEnd > bodyStart, "chatFindBar key handler must close");
  return new Function(`return function(e, cx) {${source.slice(bodyStart, bodyEnd)}\n};`)();
}

function extractFindSubmitHandler() {
  const match = source.match(/f\.input\.on\("submit", \((\w+), cx\) => this\.stepChatFind\(([^,]+), cx\)\);/);
  assert.ok(match, "the find input must bind one submit handler");
  return new Function(`return function(${match[1]}, cx) { return this.stepChatFind(${match[2]}, cx); };`)();
}

const itemRow = (item) => ({ id: item.id, kind: "item", item });

test("a direct row match leaves the ordinary timeline rows intact", () => {
  const rows = [itemRow({ id: "user-1", kind: "user" }), itemRow({ id: "assistant-1", kind: "assistant" })];
  const projected = projectFindRows(rows, new Map(), {
    itemId: "assistant-1", rowId: "assistant-1", expandKeys: [],
  });

  assert.equal(projected, rows);
});

// The find state machine, lifted out of main.js and run for real: the input it
// creates, the matches it keeps and what closing leaves behind.
function findView() {
  const methods = {
    openChatFind: ["cx", "  openChatFind(cx) {"],
    closeChatFind: ["cx", "  closeChatFind(cx) {"],
    refreshChatFind: ["rows, cx, { reset = false } = {}", "  refreshChatFind(rows, cx, { reset = false } = {}) {"],
    activateChatFind: ["match, rows", "  activateChatFind(match, rows) {"],
    stepChatFind: ["direction, cx", "  stepChatFind(direction, cx) {"],
  };
  const made = {};
  for (const [name, [params, signature]] of Object.entries(methods)) {
    made[name] = new Function("findMatches", "stepMatch", "InputState",
      `return function(${params}) {${source.slice(source.indexOf(signature) + signature.length - 1, bodyEndAt(source, signature))}};`,
    )(findMatches, stepMatch, InputStateStub);
  }
  const view = {
    chatFind: { open: false, input: null, matches: [], at: -1, pending: null },
    composer: { focused: 0, value: "", focus() { view.composer.focused++; } },
    chatRows: () => [{ id: "reply-run-a", kind: "delegation-reply", run: { id: "run-a", text: "needle" } }],
    timelineItems: () => [],
    timelineRuns: () => [{ id: "run-a", text: "needle" }],
    full: new Map(),
    expanded: new Set(), groups: new Map(), groupAnims: new Map(),
    focused: 0,
    syncAgentScrolls() {},
    focusInput() { view.focused++; },
    debug: { mark() {} },
    ...made,
  };
  return view;
}

function bodyEndAt(text, signature) {
  const start = text.indexOf(signature);
  let depth = 0;
  for (let i = text.indexOf("{", start); i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  throw new Error(`${signature} must close`);
}

function InputStateStub() {}
InputStateStub.new = ({ placeholder }) => {
  const handlers = {};
  return {
    placeholder,
    handlers,
    value: () => "",
    on(event, handler) { handlers[event] = handler; },
    focus() { handlers.focused = true; },
  };
};

test("chat.find opens its own input, searches the rendered rows, and closing keeps the hit in view", () => {
  const view = findView();
  const cx = { notifies: 0, notify() { cx.notifies++; }, timer: { after(_ms, fn) { cx.timer.fn = fn; } } };

  view.openChatFind(cx);
  assert.equal(view.chatFind.open, true);
  assert.equal(view.chatFind.input.placeholder, "Find in chat", "find has its own field, not the composer's");
  assert.deepEqual(Object.keys(view.chatFind.input.handlers).sort(), ["change", "submit"]);
  assert.equal(view.focused, 1, "the find field takes focus when it opens");

  // Enter submits one forward step through find, never through the composer.
  let stepped = null;
  view.stepChatFind = (direction) => { stepped = direction; };
  view.chatFind.input.handlers.submit();
  assert.equal(stepped, 1, "the find field's Enter steps find forward");

  // A closing find keeps the match it landed on, so the row stays in view.
  view.chatFind.matches = [{ itemId: "run-a", rowId: "reply-run-a", field: "reply", offset: 0, expandKeys: [] }];
  view.chatFind.at = 0;
  view.closeChatFind(cx);
  assert.equal(view.chatFind.open, false);
  assert.equal(view.chatFind.pending, "reply-run-a", "closing find retains the matched outer row in view");
  assert.equal(view.composer.focused, 1, "the composer takes the keys back");
});

test("Shift+Enter steps backward once while Enter stays forward and Esc closes find", () => {
  const calls = [];
  let closeCount = 0;
  let stopped = 0;
  const chat = {
    stepChatFind(direction) { calls.push(direction); },
    closeChatFind() { closeCount++; },
  };
  const cx = { stop_propagation() { stopped++; } };
  const onKeyDown = extractFindKeyHandler();

  onKeyDown.call(chat, { key: "enter", modifiers: { shift: true } }, cx);
  assert.deepEqual(calls, [-1], "Shift+Enter moves to the previous match once");
  assert.equal(stopped, 1, "Shift+Enter is stopped before it can submit the input again");

  onKeyDown.call(chat, { key: "enter", modifiers: {} }, cx);
  assert.deepEqual(calls, [-1], "ordinary Enter remains available to the input submit handler");
  assert.equal(stopped, 1, "ordinary Enter keeps propagating to InputState");
  extractFindSubmitHandler().call(chat, {}, cx);
  assert.deepEqual(calls, [-1, 1], "ordinary Enter submits exactly one forward step");

  onKeyDown.call(chat, { key: "escape", modifiers: {} }, cx);
  assert.equal(closeCount, 1, "Esc still closes find");
  assert.equal(stopped, 2, "Esc remains stopped by the find bar");
});

test("chat.find searches rows built with the rendered delegation runs", () => {
  const rows = chatRows.call({
    store: {
      items: [
        { id: "user", kind: "user", text: "Needle", ts: 10 },
        { id: "assistant", kind: "assistant", text: "Answer", ts: 30 },
      ],
      state: { phase: "idle", dialog: null },
    },
    delegation: { runs: [{ id: "delegated", ts: 20, provider: "codex", label: "codex #1", text: "task", status: "running" }] },
    timelineItems() { return this.store.items; },
    timelineRuns() { return this.delegation.runs; },
  });

  assert.deepEqual(rows.map(({ id }) => id), ["user", "delegated", "reply-delegated", "assistant"],
    "a rendered Delegation Run is a prompt turn and its reply turn");
  assert.ok(rows.some((row) => row.kind === "delegation-reply" && row.run?.id === "delegated"),
    "the shared row builder emits the reply turn that search lands on");
});

function extractActivateChatFind() {
  const start = source.indexOf("  activateChatFind(match, rows) {");
  assert.ok(start >= 0, "activateChatFind must exist in mods/chat/main.js");
  const open = source.indexOf(") {", start) + 2;
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, "activateChatFind must be complete");
  return new Function(`return function activateChatFind(match, rows) {${source.slice(open + 1, end - 1)}};`)();
}

test("a Delegation Run hit scrolls to its own turn, never to the prompt above its reply", () => {
  const activateChatFind = extractActivateChatFind();
  const rows = [
    { id: "u-1", kind: "item", item: { id: "u-1", kind: "user" } },
    { id: "run-a", kind: "delegation-prompt", run: { id: "run-a" } },
    { id: "reply-run-a", kind: "delegation-reply", run: { id: "run-a" } },
  ];
  const chat = { chatFind: { pending: null }, expanded: new Set(), groups: new Map(), groupAnims: new Map() };

  activateChatFind.call(chat, { itemId: "run-a", rowId: "run-a", expandKeys: [], field: "prompt", offset: 0 }, rows);
  assert.equal(chat.chatFind.pending, "run-a", "a prompt hit scrolls to the prompt bubble");

  activateChatFind.call(chat, { itemId: "run-a", rowId: "reply-run-a", expandKeys: [], field: "reply", offset: 0 }, rows);
  assert.equal(chat.chatFind.pending, "reply-run-a", "a reply or error hit scrolls to the reply block");

  activateChatFind.call(chat, { itemId: "u-1", rowId: "u-1", expandKeys: [], field: "text", offset: 0 }, rows);
  assert.equal(chat.chatFind.pending, "u-1", "a Primary Agent message keeps its own row");
});

test("a work-group match exposes its cards as individually measurable timeline rows", () => {
  const first = { id: "tool-1", kind: "tool" };
  const second = { id: "thinking-1", kind: "thinking" };
  const before = itemRow({ id: "user-1", kind: "user" });
  const group = { id: "g-tool-1", kind: "group", items: [first, second] };
  const after = itemRow({ id: "assistant-1", kind: "assistant" });
  const rows = [before, group, after];

  const projected = projectFindRows(rows, new Map(), {
    itemId: "thinking-1", rowId: "g-tool-1", expandKeys: ["g-tool-1", "thinking-1"],
  });

  assert.deepEqual(projected.map((row) => row.id), ["user-1", "tool-1", "thinking-1", "assistant-1"]);
  assert.equal(projected[0], before);
  assert.equal(projected.at(-1), after);
  assert.deepEqual(projected.slice(1, 3).map((row) => row.item), [first, second]);
});

test("an expanded agent path becomes separate rows through the matched descendant", () => {
  const root = { id: "agent-root", kind: "tool", detail: { type: "agent" } };
  const step = { id: "step-1", kind: "tool" };
  const nestedAgent = { id: "agent-nested", kind: "tool", detail: { type: "agent" } };
  const target = { id: "target-1", kind: "thinking" };
  const children = new Map([[root.id, [step, nestedAgent]], [nestedAgent.id, [target]]]);
  const before = itemRow({ id: "user-1", kind: "user" });
  const group = { id: "g-agent-root", kind: "group", items: [root] };
  const after = itemRow({ id: "assistant-1", kind: "assistant" });

  const projected = projectFindRows([before, group, after], children, {
    itemId: "target-1", rowId: "g-agent-root",
    expandKeys: ["g-agent-root", "kids:agent-root", "kids:agent-nested", "target-1"],
  });

  assert.deepEqual(projected.map((row) => row.id), [
    "user-1", "agent-root", "step-1", "agent-nested", "target-1", "assistant-1",
  ]);
  assert.deepEqual(projected.slice(1, 5).map((row) => row.item), [root, step, nestedAgent, target]);
  assert.deepEqual(projected.slice(1, 5).map((row) => row.findDepth), [0, 1, 1, 2]);
  assert.equal(findRowTop(projected, "target-1", { h: (row) => row.id === "user-1" ? 80 : 40 }), 200,
    "the nested hit's independent row offset includes each preceding timeline row");
});
