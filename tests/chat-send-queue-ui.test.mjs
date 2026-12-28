import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { normalizeQuoteChip, quoteChipLabel } from "../mods/chat/delegation.js";

const composerSource = await readFile(new URL("../mods/chat/composer.js", import.meta.url), "utf8");
const chromeSource = await readFile(new URL("../mods/chat/chrome.js", import.meta.url), "utf8");

class Element {
  constructor() { this.childNodes = []; this.props = {}; }
  id(value) { this.idValue = value; return this; }
  child(value) { this.childNodes.push(value); return this; }
  children(values) { this.childNodes.push(...values); return this; }
  when(condition, build) { return condition ? build(this) : this; }
  on_click(handler) { this.click = handler; return this; }
  tooltip(value) { this.tip = value; return this; }
  static new() {
    return new Proxy(new Element(), {
      get(target, property, receiver) {
        if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
        if (typeof property === "string") return (...args) => { target.props[property] = args; return receiver; };
      },
    });
  }
}

const node = () => Element.new();
const tree = (el) => el instanceof Element ? [el, ...el.childNodes.flatMap(tree)] : [];
const text = (el) => el instanceof Element ? el.childNodes.map(text).join("") : String(el ?? "");
const byId = (el, id) => tree(el).find((entry) => entry.idValue === id);
const cx = { stop_propagation() {}, notify() {} };

class TextareaState {
  static new() { return new TextareaState(); }
  constructor() { this.text = ""; this.inlineTokens = []; this.handlers = new Map(); }
  set_auto_grow() { return this; }
  on(name, fn) { this.handlers.set(name, fn); }
  set_value(value) { this.text = typeof value === "string" ? value : value.text; this.inlineTokens = typeof value === "string" ? [] : value.tokens; }
  value() { return this.text; }
  tokens() { return this.inlineTokens; }
  set_selected_range() {}
  replace() {}
  focus() {}
}

function moduleBody(source) {
  return source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
}

function loadComposer() {
  return new Function("TextareaState", "Textarea", "div", "v_flex", "h_flex", "alpha", "baseName", "fileChip", "icon", "thumbnail", "follow", "keyHint", "PLATFORM", "normalizeQuoteChip", "quoteChipLabel",
    `${moduleBody(composerSource)}\nreturn { Composer };`)(TextareaState, { new: () => node() }, node, node, node, (c, a) => `${c}@${a}`, (p) => p.split("/").at(-1), node, node, node, () => {}, () => null, { pasteChords: [], submitChord: "enter" }, normalizeQuoteChip, quoteChipLabel).Composer;
}

function extractFunction(source, signature, params, bindings) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0, quote = null, escaped = false;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
    } else if (["'", "\"", "`"].includes(ch)) quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      const body = source.slice(open, i + 1);
      return new Function(...Object.keys(bindings), `return ${params} => ${body}`)(...Object.values(bindings));
    }
  }
  assert.fail(`unterminated ${signature}`);
}

const queueChips = extractFunction(chromeSource, "export function queueChips(v, s, t)", "(v, s, t)", {
  div: node, v_flex: node, h_flex: node, icon: node,
  alpha: (color, amount) => `${color}@${amount}`,
  unwrapHc: (value) => ({ text: value }),
});

const theme = { border: "border", surface: "surface", foreground: "foreground", muted: "muted", dim: "dim", hover: "hover", accent: "accent", blocked: "blocked", raised: "raised", ansi3: "yellow", ansi4: "blue" };

test("composer renders explicit Send now beside the primary queue action and dispatches only on click", () => {
  const Composer = loadComposer();
  const composer = new Composer(null, {});
  composer.set("Please review the patch");
  const actions = [];
  let sentNow = 0;
  const rendered = composer.view(theme, {
    working: true,
    queueBusy: true,
    queueHasPending: false,
    showSendNow: true,
    sendNowLabel: "Send now",
    sendNow: () => { sentNow++; },
    action: (name) => actions.push(name),
  });

  const sendNow = byId(rendered, "send-now");
  const send = byId(rendered, "send");
  assert.ok(sendNow, "the explicit secondary action is visible for a nonempty draft");
  assert.equal(sendNow.tip, "Send now");
  assert.equal(send.tip, "Add to queue (Enter)", "ordinary submit stays queued while the recipient is busy");
  assert.equal(sentNow, 0, "rendering does not submit the draft");
  sendNow.click({}, cx);
  assert.equal(sentNow, 1);
  send.click({}, cx);
  assert.deepEqual(actions, ["herdrchat_enter"]);
});

test("editing a queued item offers Cancel edit and keeps the primary submit as the save path", () => {
  const Composer = loadComposer();
  const composer = new Composer(null, {});
  composer.set("Edited draft");
  const actions = [];
  let cancelled = 0;
  const rendered = composer.view(theme, {
    working: false,
    queueBusy: false,
    queueHasPending: true,
    queueEditId: "pending-7",
    cancelQueueEdit: () => { cancelled++; },
    showSendNow: true,
    sendNow: () => actions.push("send-now"),
    action: (name) => actions.push(name),
  });
  assert.ok(byId(rendered, "cancel-queue-edit"));
  assert.equal(byId(rendered, "send-now"), undefined, "editing cannot steer the saved queue item as a second delivery");
  byId(rendered, "cancel-queue-edit").click({}, cx);
  byId(rendered, "send").click({}, cx);
  assert.equal(cancelled, 1);
  assert.deepEqual(actions, ["herdrchat_enter"], "normal submit saves the edited queue item");
});

test("queue rows show recipient, order, retained context, pause and expose isolated controls", () => {
  const calls = [];
  const rows = [
    { recipientId: "primary:chat-1", label: "Primary Chat", paused: { status: "stopped" }, item: { id: "p1", text: "Review the patch", images: [{ path: "/tmp/diff-shot.png" }], quotes: [{ id: "q1", label: "Codex reply" }] }, canSteer: false, locked: false },
    { recipientId: "primary:chat-1", label: "Primary Chat", paused: { status: "stopped" }, item: { id: "p2", text: "Check the edge cases" }, canSteer: false, locked: false },
    { recipientId: "group:room:member-1", label: "@Claude #1", paused: null, item: { id: "g1", text: "Waiting on confirmation" }, canSteer: true, locked: true, active: { phase: "waiting" }, waiting: true },
    { recipientId: "delegated:session-2", label: "@Codex #2", paused: null, item: { id: "g2", text: "Summarize the test output" }, canSteer: true, busy: true, active: { phase: "running" }, locked: false },
  ];
  const rendered = queueChips({ pendingQueueRows: () => rows, control: (key) => calls.push(key) }, { queue: { steering: [], followUp: ["host queued item"], followUpIds: [], followUpRemovable: [] }, capabilities: {} }, theme);
  const nodes = tree(rendered);
  const ids = nodes.map((entry) => entry.idValue).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, "every row and action receives a unique GPUI element id");
  const visible = text(rendered);
  for (const label of ["Primary Chat", "@Claude #1", "#1", "#2", "Review the patch", "Check the edge cases", "diff-shot.png", "Codex reply", "Paused · stopped", "Continue queue", "Waiting", "host queued item"]) {
    assert.ok(visible.includes(label), `queue view shows ${label}`);
  }
  assert.equal(byId(rendered, "pending-edit-p1")?.tip, "Edit this pending message");
  assert.equal(byId(rendered, "pending-remove-g1"), undefined, "a confirmation-waiting item has no duplicate-prone controls");
  assert.equal(byId(rendered, "pending-now-g2")?.tip, "Attempt to send this message during the current turn");
  assert.equal(byId(rendered, "pending-front-p1"), undefined, "the queue head has no Move to front action");

  byId(rendered, "pending-edit-p1").click({}, cx);
  byId(rendered, "pending-remove-p1").click({}, cx);
  byId(rendered, "pending-continue-p1").click({}, cx);
  byId(rendered, "pending-now-g2").click({}, cx);
  assert.deepEqual(calls, ["pending:edit:p1", "pending:remove:p1", "pending:continue:p1", "pending:now:g2"]);
});

test("queue actions only offer Send now while the recipient is running and steerable", () => {
  const rows = [
    { recipientId: "group:g:busy", label: "@Codex #1", busy: true, canSteer: true, locked: false, active: { phase: "running" },
      item: { id: "busy-head", text: "Head" } },
    { recipientId: "group:g:busy", label: "@Codex #1", busy: true, canSteer: true, locked: false, active: { phase: "running" },
      item: { id: "busy-next", text: "Next" } },
    { recipientId: "group:g:dispatching", label: "@Pi #2", busy: true, canSteer: true, locked: false, active: { phase: "dispatching" },
      item: { id: "dispatching-next", text: "Dispatching next" } },
    { recipientId: "group:g:idle", label: "@Claude #1", busy: false, canSteer: true, locked: false,
      item: { id: "idle-head", text: "Idle head" } },
    { recipientId: "group:g:idle", label: "@Claude #1", busy: false, canSteer: true, locked: false,
      item: { id: "idle-next", text: "Idle next" } },
    { recipientId: "group:g:waiting", label: "@Pi #1", busy: true, waiting: true, canSteer: true, locked: false,
      item: { id: "waiting-next", text: "Waiting next" } },
    { recipientId: "group:g:waiting", label: "@Pi #1", busy: true, waiting: true, canSteer: true, locked: false,
      item: { id: "waiting-last", text: "Waiting last" } },
    { recipientId: "group:g:paused", label: "@Agy #1", busy: false, canSteer: true, paused: { status: "stopped" }, locked: false,
      item: { id: "paused-head", text: "Paused head" } },
  ];
  const rendered = queueChips({ pendingQueueRows: () => rows, control() {} }, { queue: {} }, theme);

  assert.equal(byId(rendered, "pending-now-busy-next")?.childNodes[0], "Send now");
  assert.ok(byId(rendered, "pending-actions-busy-next")?.props.flex_wrap, "queue controls wrap at narrow widths");
  assert.equal(byId(rendered, "pending-now-dispatching-next"), undefined, "dispatching work cannot be inserted into");
  assert.equal(byId(rendered, "pending-now-idle-head"), undefined, "a busy-capable but idle recipient cannot claim to send now");
  assert.equal(byId(rendered, "pending-front-idle-head"), undefined, "the idle queue head already has first position");
  assert.equal(byId(rendered, "pending-front-idle-next")?.childNodes[0], "Move to front");
  assert.equal(byId(rendered, "pending-now-waiting-next"), undefined, "confirmation wait cannot be steered");
  assert.equal(byId(rendered, "pending-front-waiting-next"), undefined, "the waiting queue head already has first position");
  assert.equal(byId(rendered, "pending-front-waiting-last")?.childNodes[0], "Move to front");
  assert.equal(byId(rendered, "pending-continue-paused-head")?.childNodes[0], "Continue queue");
  assert.equal(byId(rendered, "pending-now-paused-head"), undefined, "paused work cannot be steered");
});

test("uncertain delivery exposes only explicit retry and mark-sent decisions", () => {
  const calls = [];
  const rows = [{
    recipientId: "delegated:session-3", label: "@Codex #3", busy: false, waiting: false, canSteer: true,
    paused: { status: "uncertain" }, locked: true,
    active: { runId: "qrun-7", itemId: "uncertain-7", phase: "uncertain" },
    item: { id: "uncertain-7", text: "Possibly delivered", images: [{ path: "/tmp/context.png" }], quotes: [{ id: "q7", label: "Earlier answer" }] },
  }, {
    recipientId: "delegated:session-3", label: "@Codex #3", busy: false, waiting: false, canSteer: true,
    paused: { status: "uncertain" }, locked: false,
    active: { runId: "qrun-7", itemId: "uncertain-7", phase: "uncertain" },
    item: { id: "following-7", text: "Later prompt" },
  }];
  const rendered = queueChips({ pendingQueueRows: () => rows, control: (key) => calls.push(key) }, { queue: {} }, theme);
  const visible = text(rendered);
  assert.match(visible, /Delivery status unknown/);
  assert.match(visible, /Check the conversation before retrying/);
  assert.match(visible, /Retry/);
  assert.match(visible, /Mark sent/);
  assert.match(visible, /context\.png/);
  assert.match(visible, /Earlier answer/);
  assert.equal(byId(rendered, "pending-continue-uncertain-7"), undefined, "ordinary Continue cannot bypass delivery confirmation");
  assert.equal(byId(rendered, "pending-now-uncertain-7"), undefined, "uncertain delivery cannot be steered");
  assert.equal(byId(rendered, "pending-edit-uncertain-7"), undefined, "uncertain delivery stays frozen until resolved");
  assert.equal(byId(rendered, "pending-retry-following-7"), undefined, "only the uncertain item gets recovery controls");
  assert.equal(byId(rendered, "pending-edit-following-7")?.tip, "Edit this pending message");
  assert.equal(byId(rendered, "pending-remove-following-7")?.tip, "Remove this pending message");
  assert.equal(byId(rendered, "pending-front-following-7")?.childNodes[0], "Move to front");
  byId(rendered, "pending-retry-uncertain-7").click({}, cx);
  byId(rendered, "pending-markSent-uncertain-7").click({}, cx);
  assert.deepEqual(calls, ["pending:retry:uncertain-7:qrun-7", "pending:markSent:uncertain-7:qrun-7"]);
  assert.equal(byId(rendered, "pending-retry-uncertain-7")?.tip, "Retry may send a duplicate.");
  assert.equal(byId(rendered, "pending-markSent-uncertain-7")?.tip, "Confirm delivery without resending this message.");
  assert.ok(byId(rendered, "pending-actions-uncertain-7")?.props.flex_wrap, "recovery controls wrap at narrow widths");
});
