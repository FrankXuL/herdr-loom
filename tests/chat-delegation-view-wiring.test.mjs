import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { QUOTE_HEADER, composeOutgoingMessage, parseQuotedMessage } from "../mods/chat/delegation.js";
import { stripClientEnvelopes } from "../mods/chat/autonomous-delegation.js";
import { stripGroupContext } from "../mods/chat/group-context.js";

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

// Read the brace-balanced body of one main.js method or function, so the real
// branch logic runs against fake Herdr bindings (behavioral, not a source regex).
function bodyOf(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `could not find ${signature}`);
  // The body's brace follows the parameter list (a destructured parameter has
  // braces of its own).
  const open = source.indexOf(") {", start) + 2;
  assert.ok(open > 1, `${signature} must open a body`);
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    const ch = source[i], next = source[i + 1];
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
    else if (ch === "}" && --depth === 0) { end = i; break; }
  }
  assert.ok(end > open, `could not find the end of ${signature}`);
  return source.slice(open + 1, end);
}

const method = (signature, names, params = "") => new Function(...names, `return function(${params}) {${bodyOf(signature)}};`);

function fakeTimeline(heights = {}) {
  return {
    sticky: true,
    top: 0,
    viewH: 400,
    laid: null,
    h(row) { return heights[row.id] ?? 40; },
    calls: [],
    toBottom() { this.sticky = true; },
  };
}

function fakeComposer() {
  const composer = {
    text: "", cursor: 0, menu: null, quotes: [], wrote: [], quoted: [], focused: 0,
    set(text, target = {}) { composer.text = text; composer.cursor = text.length; composer.wrote.push({ text, target }); },
    addQuote(quote) { composer.quotes.push(quote); composer.quoted.push(quote); },
    focus() { composer.focused++; },
    ta: { set_selected_range(range) { composer.selected = range; } },
  };
  return composer;
}

function fakeCx() {
  const cx = {
    notifies: 0, timers: 0,
    notify() { cx.notifies++; },
    timer: { after(_ms, fn) { cx.timers++; cx.lastTimer = fn; } },
    spawn(fn) { cx.spawned = fn; return null; },
  };
  return cx;
}

// ---- the view hands the controller its newest anchor --------------------------

test("the view's newest top-level item is the anchor a Peek turn lands on", () => {
  const latestPrimaryItemId = method("  latestPrimaryItemId() {", [], "")();
  const view = {
    store: { items: [
      { id: "u-1", kind: "user" },
      { id: "tool-1", kind: "tool" },
      { id: "tool-child", kind: "tool", parent: "tool-1" },
      { id: "notice-1", kind: "notice" },
    ] },
  };
  assert.equal(latestPrimaryItemId.call(view), "tool-1", "a nested step and a startup notice are not turns");

  view.store.items = [{ id: "notice-1", kind: "notice" }];
  assert.equal(latestPrimaryItemId.call(view), null, "a Chat with only startup notices has no anchor");
});

test("the controller is built with the view's latest anchor, so Peek backflow lands at the newest turn", () => {
  const literalStart = source.indexOf("this.delegation = new DelegationController({");
  assert.ok(literalStart >= 0, "main.js must construct the DelegationController");
  const open = source.indexOf("({", literalStart) + 1;
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) { end = i; break; }
  }
  assert.ok(end > open, "the controller's options must be one object literal");
  const options = new Function("delegationAdapter", "FakeController", "cx",
    `const self = this; return new FakeController(${source.slice(open, end + 1)});`);
  const view = {
    store: { items: [{ id: "u-1", kind: "user" }, { id: "a-1", kind: "assistant" }] },
    latestPrimaryItemId: method("  latestPrimaryItemId() {", [], "")(),
    delegationPersist: null,
    debug: { mark() {} },
    syncAgentScrolls() {},
    openDelegationTab() {},
  };
  let built = null;
  const options2 = options.call(view, () => ({}), function FakeController(opts) { built = opts; return opts; }, {});
  assert.ok(built, "the controller receives its options");
  assert.equal(typeof built.latestAnchor, "function", "the controller must be able to ask where the newest turn is");
  assert.equal(built.latestAnchor(), "a-1");
  assert.equal(options2, built);
});

test("closing the Primary Chat view returns delegation cleanup after disconnecting its client", () => {
  const cleanup = Promise.resolve();
  const owners = new Map();
  let clientClosed = false;
  const close = method("  close(cx) {", ["owners", "unregisterChatView"], "cx")(owners, () => {}, undefined);
  const view = {
    viewer: false, termbar: false, groupMode: false, uid: "view-1",
    unregisterPromotedTab() {},
    contextPublisher: { close() {} },
    delegation: { close: () => cleanup },
    groupScrolls: { clear() {} }, agentStepsScrolls: { clear() {} }, toolBodyScrolls: { clear() {} },
    conn: { close() { clientClosed = true; } },
  };

  const returned = close.call(view);
  assert.strictEqual(returned, cleanup);
  assert.equal(clientClosed, true);
});

// ---- Edit and resend ---------------------------------------------------------

const envelopeText = new Function("stripClientEnvelopes", "stripGroupContext",
  `return function envelopeText(text) {${bodyOf("function envelopeText(text) {")}};`)(stripClientEnvelopes, stripGroupContext);

const readableRunText = new Function("envelopeText", "QUOTE_HEADER", "parseQuotedMessage",
  `return function readableRunText(text) {${bodyOf("function readableRunText(text) {")}};`)(envelopeText, QUOTE_HEADER, parseQuotedMessage);

function editResendRun() {
  const readable = readableRunText;
  return method("  editResendRun(run, cx) {", ["readableRunText", "envelopeText", "QUOTE_HEADER", "parseQuotedMessage", "message"], "run, cx")
    (readable, envelopeText, QUOTE_HEADER, parseQuotedMessage, (e) => String(e?.message ?? e));
}

function resendView(session) {
  const view = {
    composer: fakeComposer(),
    delegation: { sessionState: (id) => (id === "s-1" ? session : null) },
    flashes: [], menus: 0,
    flash(text) { view.flashes.push(text); },
    updateMenu() { view.menus++; },
    debug: { mark() {} },
  };
  return view;
}

test("Edit and resend on a continuable Delegated Session restores the instruction, its Quote Chips and the @pill", () => {
  const edit = editResendRun();
  const view = resendView({ status: "open", promoted: false, resumable: true });
  const quote = { id: "q-1", source: "Primary Agent", label: "reply", text: "The design draft" };
  const text = composeOutgoingMessage("Tighten the parser tests", [quote]);
  const cx = fakeCx();

  edit.call(view, { id: "run-a", sessionId: "s-1", provider: "codex", label: "codex #1", text }, cx);

  assert.equal(view.composer.wrote.length, 1);
  assert.equal(view.composer.wrote[0].text, "@codex #1 Tighten the parser tests", "the pill leads the restored prompt");
  assert.deepEqual(view.composer.wrote[0].target, { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" },
    "the pill routes back to the same Delegated Session");
  assert.deepEqual(view.composer.quotes.map((q) => q.text), ["The design draft"], "the Quote Chips return to the tray");
  assert.deepEqual(view.flashes, [], "nothing to explain: the prompt can go where it came from");
  assert.equal(view.menus, 0);
  assert.equal(view.composer.focused, 1);
  assert.equal(cx.notifies, 1);
});

test("Edit and resend restores the pill for a warm host even without a saved file, and for a cold resumable one", () => {
  const edit = editResendRun();
  for (const session of [
    { status: "open", promoted: false, resumable: false, terminal: "t5" },
    { status: "open", promoted: false, resumable: true, terminal: null },
  ]) {
    const view = resendView(session);
    edit.call(view, { id: "run-w", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Retry the audit" }, fakeCx());
    assert.deepEqual(view.composer.wrote[0].target, { kind: "session", sessionId: "s-1", provider: "codex", label: "codex #1" },
      "a warm or cold-resumable session keeps its route");
    assert.equal(view.composer.wrote[0].text, "@codex #1 Retry the audit");
    assert.equal(view.menus, 0, "no @ menu: the prompt already has a recipient");
  }
});

test("Edit and resend on a closed or promoted session restores plain text and asks which member takes it", () => {
  const edit = editResendRun();
  for (const session of [
    { status: "closed", promoted: false, resumable: false },
    { status: "open", promoted: true, resumable: false },
  ]) {
    const view = resendView(session);
    const cx = fakeCx();
    edit.call(view, { id: "run-b", sessionId: "s-1", provider: "codex", label: "codex #1", text: "Retry the audit" }, cx);

    assert.equal(view.composer.wrote.length, 1);
    assert.equal(view.composer.wrote[0].text, "@Retry the audit", "the @ the person would type opens the member menu");
    assert.deepEqual(view.composer.wrote[0].target, {}, "no pill is restored onto a session that can't take it");
    assert.equal(view.composer.cursor, 1, "the caret sits right after the @, ready to complete a member");
    assert.deepEqual(view.composer.selected, { start: 1, end: 1 });
    assert.equal(view.menus, 1, "the @ menu opens on the restored prompt");
    assert.equal(view.flashes.length, 1);
    assert.match(view.flashes[0], /codex #1/, "the flash names the session that can't take the prompt");
    assert.equal(view.composer.menu, null, "the composer's own menu model stays the single source of the @ list");
  }
});

test("Edit and resend strips client directive envelopes from the restored prompt", () => {
  const edit = editResendRun();
  const view = resendView({ status: "open", promoted: false, resumable: true });
  const text = `Audit the diff\n\n[[herdr:group-context v=1 mode=full member="codex #1" entries=1 omitted=0]]\nold\n[[/herdr:group-context]]\n\n[[herdr:auto-delegate:on]]guidance[[/herdr:auto-delegate:on]]`;
  edit.call(view, { id: "run-c", sessionId: "s-1", provider: "codex", label: "codex #1", text }, fakeCx());

  assert.equal(view.composer.wrote[0].text, "@codex #1 Audit the diff");
});

test("a search hit never matches the serialized Quote protocol header", () => {
  const text = composeOutgoingMessage("Tighten the parser", [{ id: "q-1", source: "Primary Agent", label: "reply", text: "draft" }]);
  const plain = readableRunText(text);
  assert.equal(plain, "Tighten the parser");
  assert.equal(plain.includes(QUOTE_HEADER), false, "the protocol header is not searchable text");
});

test("Group Chat find reads the Group members' own runs, not the Primary delegation list", () => {
  const timelineRuns = method("  timelineRuns() {", ["readableRunText"], "")(readableRunText);
  const runs = [{ id: "a", text: "hello" }];
  const groupView = { groupMode: true, group: { runs: () => runs }, delegation: { runs: [] } };
  assert.deepEqual(timelineRuns.call(groupView).map((run) => run.id), ["a"]);

  const primaryView = { groupMode: false, group: null, delegation: { runs } };
  assert.deepEqual(timelineRuns.call(primaryView).map((run) => run.id), ["a"]);
});

// ---- Reopen without launching anything ---------------------------------------

function reopenView(delegation) {
  const view = { delegation, flashes: [], guardRewindPending: () => true, flash(text) { view.flashes.push(text); }, debug: { mark() {} } };
  return view;
}

test("Reopen makes a closed Delegated Session a cold open one without Peek or a host", () => {
  const reopenDelegation = method("  reopenDelegation(sessionId, cx) {", ["message"], "sessionId, cx")((e) => String(e?.message ?? e));
  const calls = [];
  const view = reopenView({
    reopenSession: (id) => { calls.push(["reopen", id]); return true; },
    peek: async () => calls.push(["peek"]),
    reopenPromoted: async () => calls.push(["promoted"]),
  });
  const cx = fakeCx();
  reopenDelegation.call(view, "s-1", cx);
  assert.deepEqual(calls, [["reopen", "s-1"]], "only the controller's cold reopen runs: nothing launches, nothing opens");
  assert.deepEqual(view.flashes, []);
  assert.equal(cx.notifies, 1);

  const spent = reopenView({ reopenSession: () => false });
  reopenDelegation.call(spent, "s-2", fakeCx());
  assert.equal(spent.flashes.length, 1, "a session with no saved conversation says why it can't reopen");
});

// ---- the off-viewport jump pill ---------------------------------------------

function jumpFunction(names) {
  const jumpKind = new Function(`return function jumpKind(run) {${bodyOf("function jumpKind(run) {")}};`)();
  const jumpNotice = new Function("jumpKind", "JUMP_ORDER", `return function jumpNotice(runs, state, { sticky, visible }) {${bodyOf("function jumpNotice(runs, state, { sticky, visible }) {")}};`)
    (jumpKind, { blocked: 0, error: 1, done: 2 });
  return new Function(...names, "jumpKind", "jumpNotice", `return { jumpKind, jumpNotice };`)(...names, jumpKind, jumpNotice);
}

test("the jump pill names the highest-priority turn that arrived off screen", () => {
  const { jumpNotice } = jumpFunction([]);
  const state = { seen: new Map(), arrived: new Set() };
  const runs = [
    { id: "run-done", label: "codex #1", status: "completed", result: "ok" },
    { id: "run-error", label: "codex #2", status: "failed", error: "boom" },
    { id: "run-blocked", label: "claude #1", status: "running", dialog: { method: "permission" } },
  ];
  const notice = jumpNotice(runs, state, { sticky: false, visible: () => false });

  assert.equal(notice.kind, "blocked", "a pending approval outranks a failure and a finished reply");
  assert.equal(notice.rowId, "reply-run-blocked", "the pill points at the reply turn it jumps to");
  assert.equal(notice.count, 3, "every turn waiting off screen is counted");

  state.seen.clear();
  state.arrived.clear();
  const afterBlock = jumpNotice(runs.slice(0, 2), state, { sticky: false, visible: () => false });
  assert.equal(afterBlock.kind, "error", "without the approval, the failure wins over the finished reply");
  assert.equal(afterBlock.count, 2);
});

test("the jump pill stays for a turn already waiting and forgets it once it is in view", () => {
  const { jumpNotice } = jumpFunction([]);
  const state = { seen: new Map(), arrived: new Set() };
  const runs = [{ id: "run-1", label: "codex #1", status: "completed", result: "done" }];

  assert.equal(jumpNotice(runs, state, { sticky: false, visible: () => false }).kind, "done");
  assert.equal(jumpNotice(runs, state, { sticky: false, visible: () => false }).kind, "done",
    "the same turn is not re-announced, but its pill keeps showing");
  assert.equal(jumpNotice(runs, state, { sticky: false, visible: () => true }), null,
    "a turn in view needs no pill");
  assert.deepEqual([...state.arrived], [], "and it is forgotten");
});

test("going back to the bottom clears the jump pill and nothing is announced twice", () => {
  const { jumpNotice } = jumpFunction([]);
  const state = { seen: new Map(), arrived: new Set() };
  const runs = [{ id: "run-1", label: "codex #1", status: "blocked", waiting: { title: "Pick one" } }];

  assert.equal(jumpNotice(runs, state, { sticky: false, visible: () => false }).kind, "blocked");
  assert.equal(jumpNotice(runs, state, { sticky: true, visible: () => false }), null, "at the bottom everything is in view");
  assert.deepEqual([...state.arrived], []);
  assert.equal(jumpNotice(runs, state, { sticky: false, visible: () => false }), null,
    "a turn the person already saw is not announced again when they scroll up");
});

test("a jump scrolls the target turn into view and highlights it briefly", () => {
  const findRowTop = new Function(`return function findRowTop(rows, id, timeline) {${bodyOf("function findRowTop(rows, id, timeline) {")}};`)();
  const jumpToTurn = method("  jumpToTurn(rowId, cx) {", ["findRowTop", "message"], "rowId, cx")(findRowTop, (e) => String(e?.message ?? e));
  const timeline = fakeTimeline({ "reply-run-1": 100 });
  const view = {
    timeline,
    rows: [{ id: "reply-run-1", kind: "delegation-reply" }, { id: "reply-run-2", kind: "delegation-reply" }],
    jump: { rowId: "reply-run-2", runId: "run-2", kind: "done", count: 1 },
    jumpState: { seen: new Map(), arrived: new Set(["run-2"]) },
    debug: { mark() {} },
  };
  const cx = fakeCx();

  jumpToTurn.call(view, "reply-run-2", cx);
  assert.equal(timeline.sticky, false, "a jump leaves the bottom");
  assert.equal(timeline.top, 52, "the turn sits just below the top edge (48 px of context above it)");
  assert.equal(view.jump, null, "the pill goes once it was used");
  assert.deepEqual([...view.jumpState.arrived], [], "and its turn is no longer waiting");
  assert.equal(view.jumpFlash.rowId, "reply-run-2");
  assert.equal(cx.notifies, 1);
  assert.equal(cx.timers, 1, "the highlight is timed, not left on");
});

// ---- what the E2E reads ------------------------------------------------------

test("the E2E's Delegation Run dump carries the newest-turn and streaming fields", () => {
  const delegationRunDump = new Function(
    `return function delegationRunDump(run, session = null, latest = false) {${bodyOf("function delegationRunDump(run, session = null, latest = false) {")}};`,
  )();
  const run = {
    id: "run-a", ts: 1_000, provider: "codex", label: "codex #1", status: "completed",
    progress: "Working", result: "Done", error: null, sessionId: "s-1", anchorItemId: "u-1",
    terminal: "t-child", dialog: null, waiting: null, sessionClosed: false,
    external: true, steered: false, streamText: null, model: "gpt-5", durationMs: 4_200, imageCount: 2,
  };
  const dumped = delegationRunDump(run, { status: "open", promoted: false });

  for (const key of ["latest", "steered", "external", "streamText", "model", "durationMs"]) {
    assert.ok(key in dumped, `dump() must report ${key}`);
  }
  assert.equal(dumped.external, true);
  assert.equal(dumped.model, "gpt-5");
  assert.equal(dumped.durationMs, 4_200);
  assert.deepEqual(dumped.session, { status: "open", promoted: false });
  assert.equal(delegationRunDump({ ...run, id: "run-b" }, null).session, null);
});

test("the view's render context carries the new wiring main.js calls into cards", async () => {
  const mainSource = source;
  const body = mainSource.slice(mainSource.indexOf("  ctx(t) {"));
  const open = body.indexOf("return {");
  assert.ok(open > 0);
  const close = body.indexOf("\n    };");
  const literal = body.slice(open + "return ".length, close + "\n    }".length);
  const self = new Proxy({}, { get: () => () => ({}) });
  const filled = new Proxy({}, { get: () => "#000" });
  const ctx = new Function("t", "monoFont", "alpha", "theme", `return ${literal};`)
    .call(self, filled, () => "mono", () => "#000", () => ({}));

  for (const action of ["editResendRun", "reopenDelegation", "jumpToTurn"]) {
    assert.equal(typeof ctx[action], "function", `${action} must be wired in ctx(t)`);
  }
});
