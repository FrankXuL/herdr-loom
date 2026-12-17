import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { foldGroupContext } from "../mods/chat/group-context.js";
import { groupContextLabel, visibleItem } from "../mods/chat/rows.js";
import { QUOTE_HEADER, parseQuotedMessage } from "../mods/chat/delegation.js";
import { stripClientEnvelopes } from "../mods/chat/autonomous-delegation.js";
import { stripGroupContext } from "../mods/chat/group-context.js";
import { readableMemberText } from "../mods/chat/group-controller.js";

const ENVELOPE = [
  '[[herdr:group-context v=1 mode=full member="codex #1" entries=2 omitted=0]]',
  "You are participating in a Herdr Loom Group Chat as `codex #1`.",
  "",
  "[User -> @claude #1]",
  "review the seams",
  "",
  "[claude #1]",
  "they hold",
  "[[/herdr:group-context]]",
].join("\n");

const userItem = (text, extra = {}) => ({ id: "i-1", kind: "user", source: "composer", ts: 5, text, ...extra });

test("a Peek dialog folds the envelope into a collapsed Group context chip", () => {
  const item = userItem(`review it\n\n${ENVELOPE}`);
  const folded = visibleItem(item);
  assert.equal(folded.text, "review it", "the raw protocol block never reaches the bubble");
  assert.equal(folded.groupContext.count, 2);
  assert.ok(folded.groupContext.context.startsWith("[[herdr:group-context v=1"), "the exact injected block stays one click away");
  assert.match(folded.groupContext.context, /review the seams/);
});

test("a message with no envelope is the same item, and client envelopes still fold", () => {
  const plain = userItem("just this");
  assert.equal(visibleItem(plain), plain, "nothing to fold: the item is untouched");
  const quoted = userItem(`${ENVELOPE}\n\n[[herdr:auto-delegate:on]]\nstay in scope\n[[/herdr:auto-delegate:on]]`);
  const folded = visibleItem(quoted);
  assert.equal(folded.text, "", "the client directive is plumbing too");
});

test("the chip is labelled by the entries the envelope carried", () => {
  assert.equal(groupContextLabel(3), "Group context · 3 messages");
  assert.equal(groupContextLabel(1), "Group context · 1 message");
  assert.equal(groupContextLabel(0), "Group context");
});

test("the Group Chat timeline never carries a group envelope", () => {
  const sent = `hello\n\n${ENVELOPE}`;
  assert.equal(readableMemberText(sent), "hello");
});

test("the chip expands to the exact injected context", () => {
  const folded = foldGroupContext(`review it\n\n${ENVELOPE}`);
  assert.equal(folded.count, 2);
  assert.match(folded.context, /\[User -> @claude #1\]\nreview the seams/);
  assert.match(folded.context, /\[claude #1\]\nthey hold/);
});

// ── main.js call sites ────────────────────────────────────────────────────────

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

// A method's own source, lifted out so a real call exercises the production body
// without importing the GPUI module it lives in.
function extractMethod(source, signature, bindings = {}) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find method ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false, lineComment = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
    // A comment may hold an apostrophe; it must never open a string.
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, `could not find the end of method ${signature}`);
  const method = source.slice(start, end).trim();
  const name = /(?:async\s+)?([\w$]+)\s*\(/.exec(signature)?.[1];
  return new Function(...Object.keys(bindings), `return ({ ${method} }).${name};`)(...Object.values(bindings));
}

const readableRunText = (text) => stripGroupContext(stripClientEnvelopes(text));

// `editResend` owns a regex literal the brace scanner cannot read; it has no
// nested blocks, so its body ends at the first line that closes the method.
function extractFlatMethod(source, signature, bindings = {}) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find method ${signature}`);
  const end = source.indexOf("\n  }\n", start);
  assert.ok(end > start, `could not find the end of method ${signature}`);
  const method = source.slice(start, end + 4).trim();
  const name = /([\w$]+)\s*\(/.exec(signature)?.[1];
  return new Function(...Object.keys(bindings), `return ({ ${method} }).${name};`)(...Object.values(bindings));
}

test("Edit and resend drops the group envelope and restores only the person's text", () => {
  const editResend = extractFlatMethod(mainSource, "  editResend(it, cx) {", {
    stripClientEnvelopes, stripGroupContext, readableRunText, typedText: (it) => it.text, QUOTE_HEADER, parseQuotedMessage,
  });
  const composer = { value: "", set(value) { this.value = value; }, focus() {}, addQuote() {} };
  editResend.call({ composer, debug: { mark() {} } }, userItem(`review it\n\n${ENVELOPE}`), { notify() {} });
  assert.equal(composer.value, "review it");
});

test("Composer recall in a member's Peek shows the prompt without the envelope", () => {
  const promptHistory = extractMethod(mainSource, "  promptHistory() {", { readableRunText });
  const history = promptHistory.call({
    groupMode: false,
    store: { sentPrompts: () => [`second\n\n${ENVELOPE}`, "first"] },
  });
  assert.deepEqual(history, ["second", "first"]);
  const pill = { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" };
  const group = promptHistory.call({
    groupMode: true,
    group: { sentPrompts: () => [{ text: "group prompt", memberId: "s-1", label: "codex #1" }], pill: () => pill },
  });
  assert.deepEqual(group, [{ text: "group prompt", memberId: "s-1", label: "codex #1", target: pill }],
    "a recalled Group Chat prompt remembers the member it was addressed to");
});

// ── the rendered chip ────────────────────────────────────────────────────────

const cardsSource = await readFile(new URL("../mods/chat/cards.js", import.meta.url), "utf8");
const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

class FakeElement {
  constructor() { this.childNodes = []; this.idValue = null; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...(values ?? [])); return this; }
  when(condition, build) { return condition ? build(this) : this; }

  static new() {
    return new Proxy(new FakeElement(), {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property === "string") return () => receiver;
        return undefined;
      },
    });
  }
}

const element = () => FakeElement.new();
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const texts = (node, out = []) => {
  if (typeof node === "string") out.push(node);
  else if (node instanceof FakeElement) for (const child of node.childNodes) texts(child, out);
  else if (Array.isArray(node)) for (const child of node) texts(child, out);
  return out;
};
const walk = (node, out = []) => {
  if (node instanceof FakeElement) {
    out.push(node);
    for (const child of node.childNodes) walk(child, out);
  } else if (Array.isArray(node)) for (const child of node) walk(child, out);
  return out;
};

function loadCards() {
  const stub = () => element();
  return new Function(
    "div", "v_flex", "h_flex", "absTime", "alpha", "baseName", "count", "duration", "fileChip", "icon", "money", "plural",
    "relTime", "shortPath", "skillsOf", "spinner", "thumbnail", "typedText", "unwrapHc", "PROVIDER_NAMES", "providerIcon",
    "blocks", "copyButton", "diffView", "markdown", "outputBox", "prose", "textDiff",
    "cardLive", "defaultOpen", "groupCards", "groupSummary", "latestAgentTool", "groupContextLabel", "SPACE",
    "QUOTE_HEADER", "parseQuotedMessage", "quoteChipLabel", "commandChips", "fileTarget", "latestActionLabel", "searchChips", "providerTint",
    `${moduleBody(cardsSource)}\nreturn { user };`,
  )(
    stub, stub, stub, () => "0:00", () => "rgba(0,0,0,0.1)", (path) => path, (n) => String(n ?? 0), () => "1s", stub, stub, () => "$0",
    plural, () => "now", (path) => path, () => [], stub, stub, (it, text) => text ?? it?.text ?? "", (text) => ({ from: null, text }),
    {}, stub, stub, stub, stub, () => [], () => [], (id, text) => element().child(text), stub,
    () => false, () => true, () => [], () => ({}), () => null,
    (n) => (n > 0 ? `Group context · ${plural(n, "message")}` : "Group context"),
    { bubble: { x: 12, y: 8, r: 10 }, lineH: 20, slot: 28, slotGap: 6 },
    QUOTE_HEADER, parseQuotedMessage, () => "quoted", () => [], () => null, () => "", () => [], (provider, t) => t?.accent ?? null,
  );
}

test("the bubble draws the chip collapsed and expands to the injected block on a click", () => {
  const { user } = loadCards();
  const item = userItem(`review it\n\n${ENVELOPE}`);
  const render = (expanded) => {
    const c = {
      t: new Proxy({}, { get: () => "#111" }), mono: "mono", expanded, colW: 900, now: 10,
      hover: null, toggle() {}, copy() {}, copied() {}, enlarge() {}, openLink() {}, editResend() {}, setHover() {},
      svgSize: () => null, openFile() {}, groupOpen: () => false, modelName: (m) => m, showCost: true, provider: "codex",
      line: "#eee", surface: "#fff", hoverColor: "#eee",
    };
    render.context = c;
    return texts(user(visibleItem(item), c));
  };

  const collapsed = render(new Set());
  assert.ok(walk(user(visibleItem(item), render.context)).some((node) => node.idValue === "group-context-i-1"), "the chip is a real control");
  assert.ok(collapsed.some((text) => text === "Group context · 2 messages"), "collapsed by default, named by its entries");
  assert.ok(!collapsed.some((text) => String(text).includes("review the seams")), "the injected block stays folded");

  const open = render(new Set(["group-context:i-1"]));
  assert.ok(open.some((text) => String(text).includes("review the seams")), "a click shows exactly what was injected");
});
