import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ASYNC_QUESTIONS, parseAsyncQuestions } from "../mods/chat/async-questions-data.js";
import { buildRows, visibleItem } from "../mods/chat/rows.js";
import { findMatches } from "../mods/chat/find.js";

function element() {
  const node = { _children: [], _props: {}, _id: null };
  const view = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return view; };
      if (method === "child") return (value) => { target._children.push(value); return view; };
      if (method === "children") return (values) => { target._children.push(...(values ?? []).filter(Boolean)); return view; };
      if (method === "when") return (condition, build) => { if (condition) build(view); return view; };
      return (...args) => { target._props[method] = args; return view; };
    },
  });
  return view;
}

function nodes(value, out = []) {
  if (Array.isArray(value)) for (const child of value) nodes(child, out);
  else if (value && typeof value === "object") { out.push(value); nodes(value._children, out); }
  return out;
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join(" ");
  return value && typeof value === "object" ? textOf(value._children) : "";
}

function field() {
  let value = "";
  const f = { handlers: {}, released: false, value: () => value, set_value: (v) => { value = v; }, focus() {}, release() { this.released = true; } };
  f.on = (name, handler) => { f.handlers[name] = handler; return f; };
  return f;
}

const root = new URL("../mods/chat/", import.meta.url);
const [questionsSource, asyncSource, cardsSource, mainSource, storeSource] = await Promise.all(
  ["questions.js", "async-questions.js", "cards.js", "main.js", "store.js"].map((name) => readFile(new URL(name, root), "utf8")),
);
const body = (source) => source.replace(/^import .+\n/gm, "").replace(/^export /gm, "");
const { QuestionsForm } = new Function("div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "SPACE",
  `${body(questionsSource)}\nreturn { QuestionsForm };`)(element, element, element, { new: field },
  { new: (state) => { const e = element(); e._state = state; return e; } }, (color) => color, () => element(), { block: 8 });
const { AsyncQuestions, questionProse } = new Function("QuestionsForm", "ASYNC_QUESTIONS", "parseAsyncQuestions",
  `${body(asyncSource)}\nreturn { AsyncQuestions, questionProse };`)(QuestionsForm, ASYNC_QUESTIONS, parseAsyncQuestions);
const customSource = cardsSource.slice(cardsSource.indexOf("function custom(it, c) {"), cardsSource.indexOf("\nfunction waitingFor(it) {"));
const custom = new Function("div", "v_flex", "SPACE", "markdown", "prose", "ASYNC_QUESTIONS", "parseAsyncQuestions",
  `${customSource}\nreturn custom;`)(element, element, { block: 8 }, (_id, text) => text, (_id, text) => text, ASYNC_QUESTIONS, parseAsyncQuestions);
function methodSource(signature) {
  const start = mainSource.indexOf(`  ${signature}`);
  assert.ok(start >= 0, `missing method ${signature}`);
  const end = mainSource.indexOf("\n  }\n", start);
  assert.ok(end >= 0, `missing end of method ${signature}`);
  return mainSource.slice(start, end + "\n  }".length);
}
const method = (signature, bindings = {}) => new Function(...Object.keys(bindings),
  `return ({${methodSource(signature)}\n})[${JSON.stringify(signature.split("(")[0])}];`)(...Object.values(bindings));
class NotTaken extends Error {}
const answerAsyncQuestion = method("answerAsyncQuestion(id, answers, cx) {", { message: (e) => e.message, NotTaken });
const { Store } = new Function("typedText", `${body(storeSource)}\nreturn { Store };`)((item) => item.text);
const onRecord = method("onRecord(rec, cx) {");
const afterState = method("afterState(cx, { snapshot = false } = {}) {", { samePlan: () => true });

const theme = { border: "border", popover: "popover", foreground: "fg", dim: "dim", hover: "hover", accent: "accent", background: "bg", muted: "muted", input: "input", solid: "solid", raised: "raised", ansi1: "red" };
const questions = [
  { title: "卡住时，哪个位置还显示“执行中”？", options: ["主会话的输入框或停止按钮", "@agent 委派的子会话卡片", "群聊成员或其他位置", "没留意"] },
  { title: "当时提示额度用尽的是哪个服务？如果手边有报错原文，也可以直接贴出来，隐去账号信息即可。", options: ["Codex", "AGY / Gemini", "Claude Code", "其他或不确定"] },
];
const original = questions.map((q) => `${q.title}\n\n${q.options.map((o) => `- ${o}`).join("\n")}`).join("\n\n");
const item = (id = "c-1", qs = questions, text = original) => ({
  id, kind: "custom", customType: "codex-async-questions", text: JSON.stringify({ id: `provider-${id}`, text, questions: qs }),
});
const makeManager = () => new AsyncQuestions({ onChange() {}, focusComposer() {} });
const makeCx = () => ({ tasks: [], notify() {}, spawn(fn) { this.tasks.push(fn(this)); } });
const find = (tree, id) => {
  const node = nodes(tree).find((n) => n._id === id);
  assert.ok(node, `missing control ${id}`);
  return node;
};

test("only a matching complete question list is removed from the provider Markdown", () => {
  assert.equal(questionProse(original, questions), "");
  const text = `Context first.\n\n${original}\n\nKeep this prose.\n\n- Codex`;
  assert.equal(questionProse(text, questions), "Context first.\n\nKeep this prose.\n\n- Codex");
  const changed = `${questions[0].title}\n\n- unrelated option\n\nKeep this.`;
  assert.equal(questionProse(changed, [questions[0]]), changed, "an incomplete or unrelated list stays visible");
});

test("the timeline's real option, Other field and Submit controls send both answers without changing the draft", async () => {
  const manager = makeManager();
  manager.snapshot([item()], "/one.jsonl");
  const sent = [];
  const view = {
    asyncQuestions: manager, debug: { mark() {} }, composer: { value: "a draft in progress" },
    req: async (...args) => { sent.push(args); return { disposition: "queued" }; },
    flash: () => assert.fail("send should succeed"), answerAsyncQuestion,
    guardRewindPending: () => true,
  };
  const cx = makeCx();
  const context = { t: theme, asyncQuestion: (id) => manager.get(id), answerAsyncQuestion: (...args) => view.answerAsyncQuestion(...args) };
  const render = () => custom(item(), context);
  const rendered = textOf(render());
  for (const q of questions) {
    assert.equal(rendered.split(q.title).length - 1, 1, "each question is rendered once");
    for (const option of q.options) assert.equal(rendered.split(option).length - 1, 1, "each option is rendered once");
  }
  find(render(), "async-c-1-q-0-0")._props.on_click[0]({}, cx);
  const other = find(render(), "async-c-1-other-1")._children[0]._state;
  other.set_value("我看到的其他服务");
  other.handlers.change({}, cx);
  find(render(), "async-c-1-submit")._props.on_click[0]({}, cx);
  await Promise.all(cx.tasks);

  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "send");
  assert.deepEqual(sent[0][1], { text: `1. ${questions[0].title}\nAnswer: 主会话的输入框或停止按钮\n2. ${questions[1].title}\nAnswer: 我看到的其他服务`, mode: "auto" });
  assert.equal(view.composer.value, "a draft in progress");
  assert.equal(manager.get("c-1").status, "sent");
  assert.match(textOf(render()), /卡住时，哪个位置还显示/);
  assert.doesNotMatch(textOf(render()), /provider-c-1|"questions"/);
});

test("two independent question events in one turn keep their controls and submissions separate", async () => {
  const manager = makeManager();
  const first = item("c-1", [{ title: "First?", options: ["Yes"] }], "First?\n\n- Yes");
  const second = item("c-2", [{ title: "Second?", options: ["Later"] }], "Second?\n\n- Later");
  manager.patch({ upsert: [first, second] }, "/one.jsonl");
  const sends = [], cx = makeCx();
  const view = { asyncQuestions: manager, debug: { mark() {} }, answerAsyncQuestion, flash() {}, guardRewindPending: () => true, req: async (_op, args) => { sends.push(args); return { disposition: "started" }; } };
  const context = { t: theme, asyncQuestion: (id) => manager.get(id), answerAsyncQuestion: (...args) => view.answerAsyncQuestion(...args) };
  find(custom(first, context), "async-c-1-q-0-0")._props.on_click[0]({}, cx);
  find(custom(first, context), "async-c-1-submit")._props.on_click[0]({}, cx);
  assert.equal(manager.get("c-2").status, "ready");
  assert.equal(manager.get("c-2").form.answers(), null);
  find(custom(second, context), "async-c-2-q-0-0")._props.on_click[0]({}, cx);
  find(custom(second, context), "async-c-2-submit")._props.on_click[0]({}, cx);
  await Promise.all(cx.tasks);
  assert.deepEqual(sends, [
    { text: "1. First?\nAnswer: Yes", mode: "auto" },
    { text: "1. Second?\nAnswer: Later", mode: "auto" },
  ]);
});

test("rejected and later returned sends preserve the selections and allow a retry", async () => {
  const manager = makeManager();
  manager.snapshot([item()], "/one.jsonl");
  const card = manager.get("c-1");
  const cx = makeCx();
  const view = { asyncQuestions: manager, debug: { mark() {} }, answerAsyncQuestion, flash() {}, guardRewindPending: () => true, req: async () => { throw new NotTaken("offline"); } };
  const context = { t: theme, asyncQuestion: (id) => manager.get(id), answerAsyncQuestion: (...args) => view.answerAsyncQuestion(...args) };
  const render = () => custom(item(), context);
  find(render(), "async-c-1-q-0-1")._props.on_click[0]({}, cx);
  find(render(), "async-c-1-q-1-0")._props.on_click[0]({}, cx);
  find(render(), "async-c-1-submit")._props.on_click[0]({}, cx);
  await Promise.all(cx.tasks);
  assert.equal(card.status, "ready");
  assert.deepEqual(card.form.answers(), { 0: questions[0].options[1], 1: "Codex" });
  assert.match(card.error, /retry/);

  view.req = async () => ({ disposition: "pending" });
  cx.tasks = [];
  find(render(), "async-c-1-submit")._props.on_click[0]({}, cx);
  await Promise.all(cx.tasks);
  const text = card.attempt.text;
  assert.equal(manager.restoreEditorText(`ordinary draft\n\n${text}\n\nanother draft`), "ordinary draft\n\nanother draft");
  assert.equal(card.status, "ready");
  assert.deepEqual(card.form.answers(), { 0: questions[0].options[1], 1: "Codex" });
});

test("session changes release old forms before editorText is returned to the composer", () => {
  const manager = makeManager();
  const returned = [], ops = [];
  const view = {
    store: new Store(), asyncQuestions: manager, full: new Map(), dialog: { sync() {} },
    composer: { menu: null }, debug: { mark() {} }, syncCode() {}, syncAgentScrolls() {}, publishContext() {},
    observePrimaryQueue() {}, syncPrimaryQueueScope() {}, syncRewindDraftScope() {},
    onRecord, afterState, req: (op) => { ops.push(op); return Promise.resolve(); }, toComposer: (text) => returned.push(text),
  };
  const cx = makeCx();
  view.onRecord({ t: "snapshot", seq: 1, state: { sessionFile: "/old.jsonl" }, items: [item()] }, cx);
  const card = manager.get("c-1");
  card.form.pick(0, 0);
  card.form.pick(1, 0);
  const attempt = manager.begin("c-1", card.form.answers());
  manager.sent(attempt, { disposition: "pending" });
  const fields = [...card.form.others.values()];
  view.store.state.editorText = attempt.text;
  view.editorAcked = attempt.text;
  view.onRecord({ t: "patch", seq: 2, state: { sessionFile: "/new.jsonl" } }, cx);
  assert.deepEqual(returned, [], "the previous session's inherited editorText is not replayed");
  view.onRecord({ t: "patch", seq: 3, state: { editorText: attempt.text } }, cx);
  assert.deepEqual(returned, [attempt.text], "an identical draft returned in another session is never consumed");
  assert.deepEqual(ops, ["ack_editor_text"]);
  assert.equal(manager.get("c-1"), null);
  assert.ok(fields.every((f) => f.released));
});

test("forms are allocated once per record, identified independently, and released on removal or close", () => {
  const manager = makeManager();
  const noOptions = [{ title: "Anything else?", options: [] }];
  manager.snapshot([item("c-1"), item("c-2", noOptions, "Anything else?")], "/one.jsonl");
  const first = manager.get("c-1"), second = manager.get("c-2");
  const secondField = second.form.others.get("0");
  assert.ok(find(custom(item("c-2", noOptions, "Anything else?"), { t: theme, asyncQuestion: (id) => manager.get(id), answerAsyncQuestion() {} }), "async-c-2-other-0"));
  for (let i = 0; i < 100; i++) manager.patch({ upsert: [{ id: "assistant", kind: "assistant", text: String(i) }] }, "/one.jsonl");
  assert.equal(manager.get("c-1"), first);
  assert.equal(manager.get("c-2"), second);
  manager.patch({ remove: ["c-2"] }, "/one.jsonl");
  assert.equal(secondField.released, true);
  const fields = [...first.form.others.values()];
  manager.release();
  assert.ok(fields.every((f) => f.released));
});

test("unmapped custom messages retain their usual rendering and history retains the original Markdown", () => {
  const context = { t: theme, asyncQuestion: () => null };
  assert.equal(custom(item(), context), original);
  const ordinary = { id: "c-plain", kind: "custom", customType: "other", text: "plain Markdown" };
  assert.equal(parseAsyncQuestions(ordinary), null);
  assert.ok(nodes(custom(ordinary, context)).some((node) => node._children?.includes("plain Markdown")));
});

test("timeline projection and find expose question text but never the custom JSON", () => {
  const projected = visibleItem(item());
  assert.equal(projected.text, original);
  assert.equal(visibleItem(projected), projected);
  const rows = buildRows([projected], { phase: "idle", dialog: null });
  assert.equal(findMatches("Codex", [projected], rows).length, 1);
  assert.equal(findMatches("provider-c-1", [projected], rows).length, 0);
  assert.equal(findMatches('"questions"', [item()], rows).length, 0);
  assert.equal(custom(projected, { t: theme, asyncQuestion: () => null }), original);
  const damaged = visibleItem({ ...item(), text: '{"id":"internal","text":' });
  assert.equal(custom(damaged, { t: theme, asyncQuestion: () => null }), "Question unavailable");
});

test("snapshots recognize this form's visible answer while an ordinary message leaves the question available", () => {
  const asked = item("c-1", [{ title: "Ready?", options: ["Yes"] }], "Ready?\n\n- Yes");
  const user = (text) => ({ id: "u-1", kind: "user", source: "composer", text });
  const answered = makeManager();
  answered.snapshot([asked, user("1. Ready?\nAnswer: Yes")], "/one.jsonl");
  assert.equal(answered.get("c-1").status, "sent");
  assert.match(textOf(custom(visibleItem(asked), { t: theme, asyncQuestion: (id) => answered.get(id) })), /Ready\?/);

  const open = makeManager();
  open.snapshot([asked, user("A different message")], "/one.jsonl");
  assert.equal(open.get("c-1").status, "ready");
  open.patch({ upsert: [user("A different message again")] }, "/one.jsonl");
  assert.equal(open.get("c-1").status, "ready");
});

test("a returned answer matching two pending cards is retained and both forms remain retryable", () => {
  const qs = [{ title: "Ready?", options: ["Yes"] }];
  const manager = makeManager();
  manager.snapshot([item("c-1", qs, "Ready?\n\n- Yes"), item("c-2", qs, "Ready?\n\n- Yes")], "/one.jsonl");
  const attempts = ["c-1", "c-2"].map((id) => {
    const card = manager.get(id);
    card.form.pick(0, 0);
    const attempt = manager.begin(id, card.form.answers());
    manager.sent(attempt, { disposition: "pending" });
    return attempt;
  });
  assert.equal(manager.restoreEditorText(attempts[0].text), attempts[0].text);
  assert.equal(manager.get("c-1").status, "ready");
  assert.equal(manager.get("c-2").status, "ready");
});
