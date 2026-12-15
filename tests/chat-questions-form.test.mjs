import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// ── rendering harness ──────────────────────────────────────────────────────

function fakeElement() {
  const node = { _children: [], _props: {}, _id: null };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { target._children.push(value); return builder; };
      if (method === "children") return (values) => { target._children.push(...(values ?? []).filter(Boolean)); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "toJSON") return undefined;
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

function allNodes(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const child of value) allNodes(child, out);
  } else {
    out.push(value);
    allNodes(value._children, out);
  }
  return out;
}

function textOf(node) {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (!node || typeof node !== "object") return "";
  return [node._props?.child, node._children].map(textOf).filter(Boolean).join(" ");
}

const count = (text, needle) => text.split(needle).length - 1;

// A stateful field stand-in: QuestionsForm keeps one per allowOther question.
function fakeInput() {
  let value = "";
  const input = { handlers: {}, set_value: (text) => { value = text; }, value: () => value, focus() {}, release() {} };
  input.on = (name, handler) => { input.handlers[name] = handler; return input; };
  return input;
}

const InputState = { new: () => fakeInput() };
const Input = { new: () => fakeElement() };

const theme = {
  border: "#ddd", foreground: "#111", dim: "#999", hover: "#eee", accent: "#00f",
  background: "#fafafa", muted: "#777", input: "#ccc",
};

const source = await readFile(new URL("../mods/chat/questions.js", import.meta.url), "utf8");
const { QuestionsForm, questionHeader } = new Function(
  "div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "SPACE",
  `${source.replace(/^import .+\n/gm, "").replace(/^export /gm, "")}\nreturn { QuestionsForm, questionHeader };`,
)(fakeElement, fakeElement, fakeElement, InputState, Input, (color) => color, (name, size) => `icon:${name}:${size}`, { block: 8 });

const render = (questions, answer = () => {}) => {
  const form = new QuestionsForm(questions, { onChange() {}, focusComposer() {} });
  const text = textOf(form.view(theme, answer));
  form.release();
  return text;
};

// ── the header chip ───────────────────────────────────────────────────────

test("a header that repeats the question is not drawn twice", () => {
  const question = "开启 Auto 后，允许主 Agent 通过 'herdr-delegate' 续聊哪些已有会话？";
  const text = render([{
    id: "q1",
    header: question,
    question: `${question}\nOptional; choose Skip to leave blank.`,
    options: [{ label: "只用自主委派会话" }, { label: "Skip" }],
  }]);

  assert.equal(count(text, "续聊哪些已有会话？"), 1, "the sentence appears once, as the question, not again as a chip");
  assert.match(text, /Optional; choose Skip to leave blank/, "the hint line still renders");
});

test("a header that is the question's first line is not drawn twice", () => {
  const text = render([{
    id: "q1",
    header: "执行顺序怎么安排?",
    question: "执行顺序怎么安排?\nOptional; choose Skip to leave blank.",
    options: [{ label: "先修完再审" }, { label: "Skip" }],
  }]);

  assert.equal(count(text, "执行顺序怎么安排?"), 1);
});

test("a distinct short header keeps its chip", () => {
  const header = "Framework";
  const form = new QuestionsForm([{
    id: "q1",
    header,
    question: "Which library should we use for dates?",
    options: [{ label: "date-fns" }],
  }], { onChange() {}, focusComposer() {} });
  const nodes = allNodes(form.view(theme, () => {}));
  form.release();

  const chip = nodes.find((node) => textOf(node) === header && node._props.max_w);
  assert.ok(chip, "the chip is still there when it adds information");
  assert.deepEqual(chip._props.max_w, [220], "a long header can never stretch the question row");
  assert.deepEqual(chip._props.truncate, [], "the chip clips instead of pushing the question right");
});

test("a header equal to the question text is dropped even when the question is shorter", () => {
  assert.equal(questionHeader({ header: "Allow it?", question: "Allow it?" }), null);
  assert.equal(questionHeader({ header: "  Allow   it?  ", question: "Allow it?" }), null);
  assert.equal(questionHeader({ header: "Allow it?", question: "Allow it? Then continue." }), null);
  assert.equal(questionHeader({ header: "Framework", question: "Which library should we use?" }), "Framework");
  assert.equal(questionHeader({ header: "  ", question: "Which library?" }), null);
  assert.equal(questionHeader({ header: "Only the header" }), "Only the header", "a header with no question still shows");
});
