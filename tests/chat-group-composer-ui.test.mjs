import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { memberTarget, planMemberSend } from "../mods/chat/group-controller.js";
import { QUOTE_HEADER, parseQuotedMessage } from "../mods/chat/delegation.js";
import { stripClientEnvelopes } from "../mods/chat/autonomous-delegation.js";
import { stripGroupContext } from "../mods/chat/group-context.js";
import { SendQueueCoordinator, planSendAdmission } from "../mods/chat/send-queue.js";

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");

class FakeTextareaState {
  static new() { return new FakeTextareaState(); }

  constructor() {
    this.text = "";
    this.inlineTokens = [];
    this.range = { start: 0, end: 0 };
    this.handlers = new Map();
  }

  set_auto_grow() { return this; }
  focus() { this.focused = true; }
  on(name, handler) { this.handlers.set(name, handler); }
  set_value(value) {
    this.text = typeof value === "string" ? value : value.text;
    this.inlineTokens = typeof value === "string" ? [] : value.tokens.map((token) => structuredClone(token));
  }
  value() { return this.text; }
  tokens() { return this.inlineTokens.map((token) => structuredClone(token)); }
  set_selected_range(range) { this.range = { ...range }; }
  replace_with_token(token) { this.replaceValue(token.text, token); }
  replace(value) { this.replaceValue(value, null); }

  replaceValue(value, insertedToken) {
    const { start, end } = this.range;
    const delta = value.length - (end - start);
    const keep = [];
    for (const entry of this.inlineTokens) {
      if (entry.range.end <= start) keep.push(entry);
      else if (entry.range.start >= end) keep.push({ ...entry, range: { start: entry.range.start + delta, end: entry.range.end + delta } });
    }
    if (insertedToken) keep.push({ range: { start, end: start + value.length }, token: insertedToken });
    this.text = `${this.text.slice(0, start)}${value}${this.text.slice(end)}`;
    this.inlineTokens = keep.sort((a, b) => a.range.start - b.range.start);
    this.range = { start: start + value.length, end: start + value.length };
  }
}

class FakeElement {
  constructor() { this.childNodes = []; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...values); return this; }
  when(condition, build) { return condition ? build(this) : this; }
  on_click(handler) { this.click = handler; return this; }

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

function element() { return FakeElement.new(); }
const FakeTextarea = { new: () => element() };
const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

function loadComposer() {
  return new Function(
    "TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM", "normalizeQuoteChip", "quoteChipLabel",
    `${moduleBody(composerSource)}\nreturn { Composer };`,
  )(FakeTextareaState, FakeTextarea, element, element, element, () => ({}), (path) => path.split("/").at(-1), element, element, element, () => {}, () => null, { pasteChords: [], submitChord: "enter" },
    (chip) => chip, () => "quoted");
}

function makeComposer({ skills = [] } = {}) {
  const { Composer } = loadComposer();
  return new Composer(null, { skills: () => skills });
}

function visit(node) {
  if (node instanceof FakeElement) return [node, ...node.childNodes.flatMap(visit)];
  return node == null || node === false ? [] : [node];
}

const codex1 = { id: "s-1", provider: "codex", ordinal: 1, label: "codex #1", status: "open", promoted: false, lastActiveAt: 1 };
const target = memberTarget(codex1);

test("picking a Group Member inserts its @pill without sending", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("@co");
  composer.menu = { kind: "mentions", query: "co", start: 0, items: [], sel: 0 };

  composer.insertDelegation(target);

  assert.equal(composer.value, "@codex #1 ");
  assert.deepEqual(composer.tokens().map((entry) => entry.token.id), ["delegation:session:s-1"]);
  assert.deepEqual(composer.delegationTarget(), { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });
  assert.equal(composer.message(), "");
  // Nothing was sent: the pill is a draft the person confirms with Enter.
  assert.deepEqual(planMemberSend({ target: composer.delegationTarget(), body: composer.message(), images: composer.chips }), { kind: "noop" });
});

test("a Group Member pill draws the member, a new member pill draws its Provider", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("@codex #1 ", target);
  const memberPill = visit(composer.pillEl({ token: composer.tokens()[0].token, line_height: 20, selected: false }, { accent: "accent", hover: "hover" })).find((el) => el.idValue === "delegation-pill");
  assert.ok(memberPill, "the member pill renders");
  assert.ok(visit(memberPill).some((el) => el === "codex #1"), "the pill says which member");

  composer.set("@claude ", { kind: "provider", provider: "claude", label: "Claude" });
  const providerPill = visit(composer.pillEl({ token: composer.tokens()[0].token, line_height: 20, selected: false }, { accent: "accent", hover: "hover" })).find((el) => el.idValue === "delegation-pill");
  assert.ok(visit(providerPill).some((el) => el === "New member · Claude"), "a new member pill never says New task");
});

test("the pill and the draft are cleared together after a send, and Enter then reopens the menu", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("please review @src/main.js", target);

  assert.equal(composer.message(), "please review @src/main.js");
  composer.clear();

  assert.equal(composer.delegationTarget(), null);
  assert.equal(composer.message(), "");
  assert.deepEqual(planMemberSend({ target: composer.delegationTarget(), body: "next", images: [] }), { kind: "menu", query: "" });
});

test("a member escapes only its own pill: the payload keeps the command and file references", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("/compact ", target);
  assert.equal(composer.message().replace(/\s+$/, ""), "/compact", "a bare @member /cmd passes through to that member");
  composer.set("check @src/app.ts and @lib/x.ts", target);
  assert.equal(composer.message(), "check @src/app.ts and @lib/x.ts");
});

test("Quote Chips are inert in a Group Chat", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  assert.equal(composer.addQuote({ source: "Primary Agent", label: "reply", text: "secret" }), null);
  assert.deepEqual(composer.quotes, []);
  composer.groupMode = false;
  assert.ok(composer.addQuote({ source: "Primary Agent", label: "reply", text: "kept" }));
  assert.equal(composer.quotes.length, 1);
});

test("mid-message @ after the pill is still a workspace file query", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("@codex #1 look at @src", target);
  assert.equal(composer.delegationPill()?.token.id, "delegation:session:s-1");
  assert.deepEqual(composer.wanted(), { kind: "files", query: "src", start: 18 });
});

test("a leading @ without a pill is the member menu, never a file", () => {
  const composer = makeComposer();
  composer.groupMode = true;
  composer.set("@co");
  assert.deepEqual(composer.wanted(), { kind: "mentions", query: "co", start: 0 });
  assert.equal(composer.delegationPill(), null);
});

// ---- main.js: the Group Chat's own send, Esc and history paths --------------

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

// menus.js is a GPUI module: load its pure list builders with stub bindings.
const menusSource = await readFile(new URL("../mods/chat/menus.js", import.meta.url), "utf8");
const menusBody = menusSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
const { groupMentionItems, mentionItems } = new Function(
  "div", "v_flex", "h_flex", "InputState", "Input", "icon", "plural", "uiScale", "rank", "PLATFORM",
  `${menusBody}\nreturn { groupMentionItems, mentionItems };`,
)(
  () => ({}), () => ({}), () => ({}), class {}, class {}, () => ({}),
  (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`, () => 1, () => 1, { pasteChords: [] },
);

// The brace-balanced body of one main.js method, so the real branch runs
// against fake bindings (behavioral, not a source regex).
function bodyOf(signature) {
  const start = mainSource.indexOf(signature);
  assert.ok(start >= 0, `could not find ${signature}`);
  const open = mainSource.indexOf(") {", start) + 2;
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
  let end = -1;
  for (let i = open; i < mainSource.length; i++) {
    const ch = mainSource[i], next = mainSource[i + 1];
    if (lineComment) { if (ch === "\n") lineComment = false; continue; }
    if (blockComment) { if (ch === "*" && next === "/") { blockComment = false; i++; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { lineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = i + 1; break; }
  }
  assert.ok(end > open, `could not find the end of ${signature}`);
  return mainSource.slice(open + 1, end - 1);
}

// Bind the production module-level helpers the extracted body reaches for.
const method = (signature, { names = [], values = [], params = "" } = {}) =>
  new Function(...names, `return function(${params}) {${bodyOf(signature)}};`)(...values);
const sendMemberMethod = () => method('sendMember(cx, mode = "auto", options = {})', {
  names: ["planMemberSend", "message"], values: [planMemberSend, String], params: "cx, mode, options = {}",
});
const admitSendMethod = () => method("admitSend({ recipientId, route, target = null, text, rawText = text, images = [], quotes = [], mode = \"auto\", sendNow = false, editing = null, cx, composerCleared = false }) {", {
  names: ["planSendAdmission"], values: [planSendAdmission],
  params: "{ recipientId, route, target = null, text, rawText = text, images = [], quotes = [], mode = \"auto\", sendNow = false, editing = null, cx, composerCleared = false }",
});
const drainRecipientMethod = () => method("drainRecipient(recipientId, cx) {", { params: "recipientId, cx" });
const readableRunText = new Function("stripGroupContext", "stripClientEnvelopes",
  `return function(text) {${bodyOf("function readableRunText(text)")}};`)(stripGroupContext, stripClientEnvelopes);

test("mid-message @file in a Group Chat completes workspace files, not members", async () => {
  const updateMenu = new Function("groupMentionItems", "mentionItems", "slashItems", "PROVIDER_NAMES", "modelTab",
    `return function updateMenu(cx, forced = null) {${bodyOf("updateMenu(cx, forced = null)")}};`)(
    groupMentionItems, mentionItems, () => [], { codex: "Codex" }, (p) => p);
  const pickMenu = method("pickMenu(i, cx, { complete = false } = {})", { params: "i, cx, { complete = false } = {}" });
  const view = {
    groupMode: true, groupProviders: ["codex"], filesToken: 0,
    composer: {
      menu: null, value: "",
      wanted: () => ({ kind: "files", query: "src", start: 18 }),
      focus() {},
      insertFile(path) { view.composer.value = `@${path} `; },
    },
    group: {
      files: async (query) => (query === "src" ? ["src/main.js"] : []),
      mentions: async () => [{ kind: "member", id: "s-1", provider: "codex", label: "codex #1", status: "idle" }],
    },
    providerId: () => "codex",
    debug: { mark() {} },
  };

  view.cx = fakeCx();
  updateMenu.call(view, view.cx, { kind: "files", query: "src", start: 18 });
  await Promise.all(view.cx.spawned);

  assert.equal(view.composer.menu?.kind, "files", "a mid-message @ is the workspace's file menu");
  assert.deepEqual(view.composer.menu.items, ["src/main.js"], "it lists real paths, never member items");
  pickMenu.call(view, 0, view.cx);
  assert.equal(view.composer.value, "@src/main.js ", "picking one inserts the path, not @[object Object]");

  view.cx = fakeCx();
  updateMenu.call(view, view.cx, { kind: "mentions", query: "co", start: 0 });
  await Promise.all(view.cx.spawned);
  assert.deepEqual(view.composer.menu.items.map((item) => item.kind), ["member", "newMember"],
    "a leading @ stays the Group Chat's member menu");
  assert.equal(view.composer.menu.items.some((item) => typeof item === "string"), false,
    "no workspace path leaks into the member menu");
});

test("completing a member's /cmd keeps the leading @pill", () => {
  const pickMenu = method("pickMenu(i, cx, { complete = false } = {})", { params: "i, cx, { complete = false } = {}" });
  const composer = {
    value: "", target2: null, focused: 0, menu: { kind: "slash", items: [{ name: "compact" }], sel: 0 },
    delegationPill() { return { token: { text: "@codex #1" } }; },
    delegationTarget() { return { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" }; },
    set(value, target) { composer.value = value; composer.target2 = target; },
    focus() { composer.focused += 1; },
  };
  const view = { groupMode: true, composer, sent: 0, picker: null, debug: { mark() {} }, send() { view.sent += 1; } };

  pickMenu.call(view, 0, { notify() {}, spawn(fn) { return fn(); } });

  assert.equal(composer.value, "@codex #1 /compact", "the host command replaces only the /query after the pill");
  assert.deepEqual(composer.target2, { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" });
  assert.equal(composer.menu, null);
});

function fakeCx() {
  const spawned = [];
  const cx = {
    spawned,
    spawn(fn) { const task = Promise.resolve().then(() => fn(cx)); spawned.push(task); return task; },
    notify() {},
    write_to_clipboard() {},
  };
  return cx;
}

function groupView({ resolveRecipient } = {}) {
  const composer = makeComposer();
  composer.groupMode = true;
  const dispatched = [];
  let sharedQueue = { version: 1, recipients: {} };
  const sendQueue = new SendQueueCoordinator({ read: () => sharedQueue, write: (next) => { sharedQueue = next; } });
  const view = {
    composer, groupMode: true, groupId: "room-1", editingQueued: null, flashText: null,
    queueOwnerChatId: "owner-room-1", sendQueue,
    flashed: [], menuQueries: [], aborted: 0,
    timeline: { toBottom() {} }, debug: { mark() {} },
    group: {
      dispatched,
      resolveRecipient: async (target, { create } = {}) => resolveRecipient
        ? resolveRecipient(target, { create })
        : { recipientId: "group:room-1:s-1", memberId: "s-1", target },
      sentPrompts: () => [],
    },
    queueRuntime: () => ({ busy: true, waiting: false, capabilities: { steer: true } }),
    admitSend: admitSendMethod(),
    drainRecipient: drainRecipientMethod(),
    openMemberMenu(_cx, query) { view.menuQueries.push(query); },
    flash(text) { view.flashed.push(text); },
    abort() { view.aborted += 1; },
    editResendRun: null,
  };
  view.cx = fakeCx();
  return view;
}

test("Enter with text but no @pill keeps the draft and opens the member menu", () => {
  const sendMember = sendMemberMethod();
  const view = groupView();
  view.composer.set("please review this");

  sendMember.call(view, view.cx, "auto");

  assert.equal(view.composer.value, "please review this", "the draft is untouched");
  assert.deepEqual(view.menuQueries, [""]);
  assert.equal(view.group.dispatched.length, 0);
});

test("Enter seeds the member menu with the raw @query already typed", () => {
  const sendMember = sendMemberMethod();
  const view = groupView();
  view.composer.set("@co");

  sendMember.call(view, view.cx, "auto");

  assert.deepEqual(view.menuQueries, ["co"]);
  assert.equal(view.composer.value, "@co");
  assert.equal(view.group.dispatched.length, 0);
});

test("a pill with no text and no images is a silent no-op", () => {
  const sendMember = sendMemberMethod();
  const view = groupView();
  view.composer.set("@codex #1 ", target);

  sendMember.call(view, view.cx, "auto");

  assert.equal(view.group.dispatched.length, 0, "no host launch, no empty Member Turn");
  assert.deepEqual(view.menuQueries, []);
  assert.equal(view.composer.delegationTarget()?.sessionId, "s-1", "the pill stays for the person to fill in");
});

test("a busy addressed member receives one FIFO item with its attachments and no implicit steering", async () => {
  const sendMember = sendMemberMethod();
  const view = groupView();
  view.composer.set("@codex #1 review @src/app.ts", target);
  view.composer.addChip("/tmp/shot.png", { pending: true });

  await sendMember.call(view, view.cx, "followUp");
  await Promise.all(view.cx.spawned);

  assert.equal(view.group.dispatched.length, 0, "a busy member does not receive an implicit steering attempt");
  const [payload] = view.sendQueue.list("group:room-1:s-1");
  assert.equal(payload.route, "group");
  assert.equal(payload.target.sessionId, "s-1");
  assert.equal(payload.text, "review @src/app.ts");
  assert.deepEqual(payload.images.map((image) => image.path), ["/tmp/shot.png"]);
  assert.equal(view.composer.value, "", "the pill clears after the draft enters the FIFO");
  assert.equal(view.composer.chips.length, 0);
});

test("a blocked member restores the whole draft, pill included, as its own recovery", async () => {
  const sendMember = sendMemberMethod();
  let reject = null;
  const gate = new Promise((_resolve, no) => { reject = no; });
  const view = groupView({ resolveRecipient: () => gate });
  view.composer.set("@codex #1 ship it", target);

  sendMember.call(view, view.cx, "auto");
  // The person starts the next prompt while the first is still on its way.
  view.composer.set("@codex #1 a different ship", target);
  reject(new Error("codex #1 needs you — approve it or answer in Peek"));
  await Promise.all(view.cx.spawned);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(view.composer.message(), "a different ship", "the person's own draft is never replaced");
  assert.equal(view.composer.delegationTarget()?.sessionId, "s-1", "and keeps its own recipient");
  assert.equal(view.composer.recoveries.length, 1, "the refused prompt waits on its own recovery row");
  assert.equal(view.composer.recoveries[0].text, "@codex #1 ship it");
  assert.equal(view.composer.recoveries[0].sessionId, "s-1", "with the member it was addressed to");
  assert.match(view.flashed[0], /needs you/);
});

test("a blocked member with an empty composer gets its draft back, pill and all", async () => {
  const sendMember = sendMemberMethod();
  const view = groupView({ resolveRecipient: async () => { throw new Error("codex #1 needs you — approve it or answer in Peek"); } });
  view.composer.set("@codex #1 ship it", target);

  await sendMember.call(view, view.cx, "auto");
  await Promise.all(view.cx.spawned);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(view.composer.message(), "ship it", "the prompt never moves to the Primary Agent");
  assert.equal(view.composer.delegationTarget()?.sessionId, "s-1", "its pill comes back with it");
  assert.equal(view.composer.recoveries.length, 0, "the empty composer takes the draft back directly");
  assert.match(view.flashed[0], /needs you/);
});

test("Esc in a Group Chat closes the menu or popover and never stops the members", () => {
  const action = method("action(a, cx)", { params: "a, cx" });
  const view = {
    groupMode: true, picker: null, membersOpen: true, peekMode: false, aborted: 0,
    composer: { menu: null, askCard: null, dialogKeys: false, value: "" },
    store: { state: { dialog: null }, working: () => true },
    answer() {}, closePeek() {}, debug: { mark() {} }, notify() {}, log() {},
    abort() { view.aborted += 1; },
  };
  const cx = fakeCx();
  view.composer.menu = { items: [{}] };
  action.call(view, "herdrchat_escape", cx);
  assert.equal(view.composer.menu, null, "Esc closes the menu first");

  view.membersOpen = true;
  action.call(view, "herdrchat_escape", cx);
  assert.equal(view.membersOpen, false, "then the Members popover");

  action.call(view, "herdrchat_escape", cx);
  assert.equal(view.aborted, 0, "Esc never bulk-stops running members");
});

test("a dropped file becomes an @relpath even before any member is warm", () => {
  const drop = method("drop(paths, cx)", { names: ["IMAGE", "message"], values: [/\.(png|jpe?g|gif|webp)$/i, String], params: "paths, cx" });
  const view = groupView();
  view.cwd = "/work/tree";
  view.attachImage = () => {};

  drop.call(view, ["/work/tree/src/a.ts"], view.cx);

  assert.equal(view.composer.value, "@src/a.ts ", "the first message can reference a file");
  assert.equal(view.composer.delegationTarget(), null);
});

test("a bare / offers nothing, @member /cmd completes from that member's own host", () => {
  const commandList = method("  commandList() {", {});
  const addressed = {
    groupMode: true, composer: { delegationTarget: () => ({ sessionId: "s-1" }) },
    group: { commands: (id) => [{ name: id === "s-1" ? "compact" : "wrong" }] },
  };
  assert.deepEqual(commandList.call(addressed), [{ name: "compact" }]);

  const bare = { groupMode: true, composer: { delegationTarget: () => null }, group: { commands: () => [] } };
  assert.deepEqual(commandList.call(bare), [], "no Primary Agent's host commands leak into a Group Chat");
});

test("a card's Allow / Deny reaches the Group Member's own dialog answer", async () => {
  const answerMember = method("  answerMember(id, choice, cx) {", { names: ["message"], values: [(e) => String(e?.message ?? e)], params: "id, choice, cx" });
  const view = {
    flashed: [], debug: { mark() {} },
    group: { answer: async (id, payload) => { view.answered = [id, payload]; } },
    flash(text) { view.flashed.push(text); },
  };
  const cx = fakeCx();
  answerMember.call(view, "s-1", "allow", cx);
  await Promise.all(cx.spawned);
  assert.deepEqual(view.answered, ["s-1", { choice: "allow" }],
    "the Member Turn's inline approval answers that member, not a Delegated Session");

  view.group.answer = async () => { throw new Error("its host did not start"); };
  answerMember.call(view, "s-1", "deny", cx);
  await Promise.all(cx.spawned);
  assert.match(view.flashed[0], /Answer approval: its host did not start/);
});

test("editing a Member Turn restores its pill only while the member can still take it", () => {
  const envelopeText = (text) => stripGroupContext(stripClientEnvelopes(text));
  const editResendRun = method("editResendRun(run, cx)", { names: ["readableRunText", "envelopeText", "parseQuotedMessage", "QUOTE_HEADER"], values: [readableRunText, envelopeText, parseQuotedMessage, QUOTE_HEADER], params: "run, cx" });
  const run = { text: "please retry", provider: "codex", label: "codex #1", sessionId: "s-1" };
  const open = {
    groupMode: true, flashed: [], composer: makeComposer(), debug: { mark() {} }, notify() {}, updateMenu() {}, closePeek() {},
    group: { sessionState: () => ({ status: "open", promoted: false, resumable: true }) },
    flash(text) { open.flashed.push(text); },
  };
  editResendRun.call(open, run, fakeCx());
  assert.equal(open.composer.message(), "please retry");
  assert.equal(open.composer.delegationTarget()?.sessionId, "s-1", "the original @pill comes back with the text");

  const closed = {
    groupMode: true, flashed: [], composer: makeComposer(), debug: { mark() {} }, notify() {}, closePeek() {},
    group: { sessionState: () => ({ status: "closed", promoted: false, resumable: false }) },
    flash(text) { closed.flashed.push(text); },
    updateMenu() { closed.menuOpened = true; },
  };
  editResendRun.call(closed, run, fakeCx());
  assert.equal(closed.composer.value, "@please retry", "pure text, and the @ menu opens");
  assert.equal(closed.composer.delegationTarget(), null);
  assert.equal(closed.menuOpened, true);
  assert.match(closed.flashed[0], /can't take this prompt/);
});
