import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as turnEvents from "../mods/chat/turn-events.js";

import {
  CODEX_REWIND_CONTROL_PREFIX,
  CODEX_REWIND_LIST_CONTROL,
  codexRewindTurnId,
  rewindKeptAnchorIds,
  rewindDraftScopeKey,
  rewindPointRows,
  rewindPreview,
} from "../mods/chat/rewind.js";
import { QUOTE_HEADER, composeOutgoingMessage as composeQuotedMessage, parseQuotedMessage } from "../mods/chat/delegation.js";

const ROOT = new URL("../", import.meta.url);
const mainSource = await readFile(new URL("mods/chat/main.js", ROOT), "utf8");
const menusSource = await readFile(new URL("mods/chat/menus.js", ROOT), "utf8");

function block(source, startMarker, endMarker = null) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected ${startMarker}`);
  const end = endMarker ? source.indexOf(endMarker, start + startMarker.length) : source.length;
  assert.ok(end > start, `expected an end after ${startMarker}`);
  return source.slice(start, end);
}

class FakeElement {
  constructor(kind = "element") { this.kind = kind; this.nodes = []; }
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
  overflow_y_scroll() { return this; }
  rounded() { return this; }
  shadow_md() { return this; }
  border_1() { return this; }
  border_r_1() { return this; }
  border_l_1() { return this; }
  border_t_1() { return this; }
  border_b_1() { return this; }
  border_color() { return this; }
  bg() { return this; }
  text_size() { return this; }
  text_color() { return this; }
  font_medium() { return this; }
  font_semibold() { return this; }
  opacity() { return this; }
  cursor_pointer() { return this; }
  hover() { return this; }
  tooltip() { return this; }
  key_context() { return this; }
  on_action() { return this; }
  on_scroll_wheel() { return this; }
  on_mouse_down_out() { return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

function textIn(node) {
  if (typeof node === "string") return node;
  return node?.nodes?.map(textIn).join("") ?? "";
}

function createPickerClass() {
  const helpers = block(menusSource, "function windowOf(", "export function slashItems(")
    .replaceAll("export function", "function");
  const card = block(menusSource, "function card(", "// menu: {");
  const picker = block(menusSource, "export class Picker {", null).replace("export class", "class");
  const element = () => new FakeElement();
  return new Function(
    "div", "v_flex", "h_flex", "InputState", "Input", "alpha", "icon", "rank", "PLATFORM", "ROWS", "ROW_H", "ROW_H_COMPACT", "uiScale",
    `${helpers}\n${card}\n${picker}\nreturn Picker;`,
  )(
    element, element, element,
    { new: () => ({ value: () => "", on() {}, focus() {}, replace() {}, set_value() {} }) },
    { new: () => new FakeElement("input") },
    (color, opacity) => ({ color, opacity }),
    (name) => Object.assign(new FakeElement("icon"), { iconName: name }),
    (value, query) => String(value ?? "").toLowerCase().includes(String(query ?? "").toLowerCase()) ? 1 : 0,
    { pasteChords: [] }, 8, 28, 32, () => 1,
  );
}

const Picker = createPickerClass();
const REWIND_BROWSE_COMMANDS = new Set(["resume", "fork", "transcript", "copy"]);
const message = (error) => String(error?.message ?? error);
const stripClientEnvelopes = (text) => text;
class NotTaken extends Error {}
const hexId = () => "recovery-id";
const composeOutgoingMessage = composeQuotedMessage;

const ChatView = new Function(
  "View", "Picker", "CODEX_REWIND_LIST_CONTROL", "CODEX_REWIND_CONTROL_PREFIX", "REWIND_BROWSE_COMMANDS",
  "rewindPointRows", "rewindPreview", "rewindKeptAnchorIds", "codexRewindTurnId", "rewindDraftScopeKey", "turnEvents", "samePlan", "message", "NotTaken", "composeOutgoingMessage", "stripClientEnvelopes", "QUOTE_HEADER", "parseQuotedMessage", "hexId",
  `${block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", "")}\n}\nreturn HerdrChat;`,
)(class {}, Picker, CODEX_REWIND_LIST_CONTROL, CODEX_REWIND_CONTROL_PREFIX, REWIND_BROWSE_COMMANDS,
  rewindPointRows, rewindPreview, rewindKeptAnchorIds, codexRewindTurnId, rewindDraftScopeKey, turnEvents, () => true, message, NotTaken, composeOutgoingMessage, stripClientEnvelopes, QUOTE_HEADER, parseQuotedMessage, hexId);

const theme = {
  foreground: "fg", muted: "muted", dim: "dim", hover: "hover", selected: "selected",
  border: "border", input: "input", popover: "popover", surface: "surface", background: "bg",
  accent: "accent", solid: "solid", solid_foreground: "solid-fg", ansi1: "red",
};

function timeline(turns = 6) {
  return Array.from({ length: turns }, (_, index) => {
    const turn = index + 1;
    return [
      { id: `u-${turn}`, kind: "user", text: turn === 2 || turn === 4 ? "Continue" : `prompt ${turn}`, source: "composer" },
      { id: `a-${turn}`, kind: "assistant", text: `answer-${turn}` },
    ];
  }).flat();
}

function fixture({ queueItems = [], initialTurns = 6, initialText = "/rewind", savedDraft = null, quotePrompt = null, dropControlReply = false, sessionFile = "/sessions/original.jsonl" } = {}) {
  const points = Array.from({ length: 6 }, (_, index) => {
    const turn = 6 - index;
    const text = turn === 4 && quotePrompt
      ? composeQuotedMessage("Continue", [quotePrompt])
      : turn === 2 || turn === 4 ? "Continue" : `prompt ${turn}`;
    return { id: `picker-ref-${turn}~native%2Fturn-${turn}`, text };
  });
  let activePoints = [...points];
  const requests = [];
  const admissions = [];
  const flashes = [];
  const data = {
    items: timeline(initialTurns),
    state: { provider: "codex", capabilities: { codexRewind: true }, phase: "idle", sessionFile, dialog: null, dialogsPending: 0 },
    hasOlder: false,
    prepend(items) { this.items = [...items, ...this.items]; },
  };
  const composer = {
    value: initialText, chips: [], quotes: [], recoveries: [], menu: null, focusCount: 0,
    draft() { return { text: this.value, images: this.chips.map((chip) => ({ ...chip })), quotes: [...this.quotes] }; },
    message() { return this.value; },
    delegationTarget() { return null; },
    clear() { this.value = ""; },
    set(value) { this.value = value; },
    addQuote(quote) { this.quotes.push(quote); },
    addRecovery(draft, status) {
      const recovery = { id: `composer-recovery-${this.recoveries.length + 1}`, ...draft, status };
      this.recoveries.push(recovery);
      return recovery;
    },
    removeRecovery(recovery) { this.recoveries = this.recoveries.filter((entry) => entry !== recovery); },
    restoreDraft(draft) {
      this.value = String(draft?.text ?? "");
      this.chips = Array.isArray(draft?.images) ? [...draft.images] : [];
      this.quotes = Array.isArray(draft?.quotes) ? [...draft.quotes] : [];
    },
    hasDraft() { return Boolean(this.value.trim() || this.chips.length || this.quotes.length); },
    focus() { this.focusCount++; },
  };
  let persistedDraft = savedDraft;
  const queue = {
    state: { items: queueItems, paused: null, active: null, editing: null },
    stateFor() { return this.state; },
    pause(_recipient, kind, reason) {
      if (this.state.paused) return false;
      this.state.paused = { status: kind, reason };
      return true;
    },
    restorePause(_recipient, previous) { this.state.paused = previous; },
    rebindPrimarySession() { return null; },
    bindPrimarySession() { return "primary:c-rewind-test"; },
    restoreInterruptedEdit() {},
  };
  const aliases = {
    async load() {},
    resolve(_provider, file) { return file; },
    draft() { return persistedDraft; },
    async saveDraft(_chat, draft) { persistedDraft = { ...draft, recoveries: persistedDraft?.recoveries ?? [] }; },
    async saveRecoveryDraft(_chat, id, draft) {
      const current = persistedDraft ?? { text: "", images: [], quotes: [], recoveries: [] };
      const recovery = { id, ...draft };
      persistedDraft = { ...current, recoveries: [...(current.recoveries ?? []).filter((entry) => entry.id !== id), recovery] };
    },
    async removeRecoveryDraft(_chat, id) {
      if (persistedDraft) persistedDraft = { ...persistedDraft, recoveries: (persistedDraft.recoveries ?? []).filter((entry) => entry.id !== id) };
    },
    async clearDraft() { persistedDraft = null; },
    async link() {},
  };
  const tasks = [];
  const cx = {
    notifies: 0,
    spawn(fn) { const task = Promise.resolve().then(() => fn(cx)); tasks.push(task); return null; },
    notify() { this.notifies++; },
    timer: { after() {} },
  };
  async function settle() {
    while (tasks.length) await Promise.all(tasks.splice(0));
  }
  const chat = Object.create(ChatView.prototype);
  Object.assign(chat, {
    chat: "c-rewind-test", groupMode: false, sub: null, handoff: null, provider: "codex",
    store: data, composer, picker: null, sendQueue: queue, primaryQueueRecipientId: "primary:c-rewind-test",
    primaryQueueSessionFile: data.state.sessionFile, primaryQueueBindingInitialized: data.state.sessionFile !== null,
    rewindAliases: aliases, rewindPending: null, rewindDraftActive: false, rewindDraftSaving: Promise.resolve(),
    rewindDraftKey: null, rewindDraftRequestedSessionFile: null, rewindDraftScopeToken: 0, rewindDraftSaveToken: 0,
    rewindRequiresAttachments: false, rewindBlocked: null, logLines: [],
    editingSendQueue: null, editingQueued: null, debug: { mark() {} }, timeline: { prepended() {}, toBottom() {} },
    dialog: { sync() {} },
    flash(text) { flashes.push(String(text)); },
    admitSend(payload) { admissions.push(payload); return true; },
    async req(op, args) {
      requests.push({ op, args });
      if (op === "send" && args?.text === CODEX_REWIND_LIST_CONTROL) return { disposition: "handled" };
      if (op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)) {
        const selected = String(args.text).slice(CODEX_REWIND_CONTROL_PREFIX.length);
        const index = activePoints.findIndex((point) => point.id === selected);
        if (index < 0) throw new Error("expired rewind choice");
        activePoints = activePoints.slice(index + 1);
        if (dropControlReply) throw new Error("connection closed after Codex applied the rewind");
        return { disposition: "handled" };
      }
      if (op === "fork_points") return { points: activePoints };
      if (op === "switch_session") {
        const kept = activePoints.length;
        data.items = timeline(kept);
        return { disposition: "handled" };
      }
      throw new Error(`Unexpected Chat request: ${op}`);
    },
  });
  return { chat, composer, queue, data, aliases, requests, admissions, flashes, cx, settle, originalPoints: points, savedDraft: () => persistedDraft };
}

async function bindReopenedSession(h) {
  h.chat.afterState(h.cx);
  await h.settle();
  assert.equal(h.chat.rewindDraftKey, null, "a view without a native session has no rewind draft scope");
  assert.equal(h.composer.value, "", "saved rewind drafts wait until the native session file arrives");
  h.data.state.sessionFile = "/sessions/original.jsonl";
  h.chat.afterState(h.cx);
  await h.settle();
}

test("/rewind opens a real turn Picker and cancel leaves the draft, history, and queued messages unchanged", async () => {
  const h = fixture({ queueItems: [{ id: "queued-1", text: "keep me queued" }] });

  h.chat.send(h.cx);
  await h.settle();

  assert.deepEqual(h.admissions, [], "/rewind is handled in the Chat View and never admitted as a model message");
  assert.equal(h.chat.picker?.kind, "rewind");
  assert.equal(h.chat.picker.all.length, 6);
  const continueRows = h.chat.picker.all.filter((item) => item.label === "Continue");
  assert.equal(continueRows.length, 2, "repeated user messages remain separate choices");
  assert.notEqual(continueRows[0].detail, continueRows[1].detail, "nearby turn context distinguishes identical text");

  const turnFourIndex = h.chat.picker.all.findIndex((item) => item.value === h.originalPoints[2].id);
  h.chat.picker.choose(turnFourIndex, h.cx, { via: "click" });
  const previewText = textIn(h.chat.picker.view(theme, () => {}, { width: 560 }));
  assert.equal(h.chat.picker.kind, "rewind-confirm");
  assert.match(previewText, /Turn 4 of 6/);
  assert.match(previewText, /3 kept · 3 removed/);
  assert.match(previewText, /Draft: Continue/);
  assert.match(previewText, /workspace files stay unchanged/);

  h.chat.picker.choose(1, h.cx, { via: "click" });
  await h.settle();
  assert.equal(h.chat.picker, null);
  assert.equal(h.composer.value, "/rewind", "cancelling keeps what was in the composer");
  assert.equal(h.data.items.length, 12, "cancelling leaves all six turns visible");
  assert.equal(h.queue.state.items[0].text, "keep me queued");
  assert.equal(h.queue.state.paused, null, "cancelling restores the queue's prior state");
  assert.equal(h.requests.some(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)), false);
});

test("confirm rewinds once, leaves the selected turn as an unsent editable draft, and restores it after the Chat reopens", async () => {
  const quoteChip = { id: "reply:prior", source: "Primary Agent", label: "Earlier config", text: "Keep the existing workspace changes." };
  const expectedQuote = parseQuotedMessage(composeQuotedMessage("Continue", [quoteChip])).quotes[0];
  const h = fixture({ quotePrompt: quoteChip, queueItems: [{ id: "queued-1", text: "wait for my correction" }] });
  h.chat.send(h.cx);
  await h.settle();

  const picker = h.chat.picker;
  picker.choose(2, h.cx, { via: "click" });
  const confirmation = h.chat.picker;
  assert.equal(confirmation.kind, "rewind-confirm");
  confirmation.choose(0, h.cx, { via: "click" });
  confirmation.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.chat.picker, null);
  assert.equal(h.chat.rewindPending, null);
  assert.equal(h.data.items.length, 6, "only the first three user and assistant turns remain in the reopened session");
  assert.deepEqual(h.data.items.map((item) => item.id), ["u-1", "a-1", "u-2", "a-2", "u-3", "a-3"]);
  assert.equal(h.composer.value, "Continue", "the selected fourth prompt is returned to the Composer");
  assert.deepEqual(h.composer.quotes, [expectedQuote], "the turn's Quote Chip returns as a composer chip");
  assert.equal(h.queue.state.items[0].text, "wait for my correction");
  assert.equal(h.queue.state.paused?.status, "rewind", "confirming preserves the paused queue for explicit continuation");
  assert.equal(h.admissions.length, 0, "confirmation itself never sends the restored prompt");
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 1,
    "a repeated confirmation cannot truncate the session twice");
  assert.deepEqual(h.savedDraft(), { text: "Continue", requiresAttachments: false, quotes: [expectedQuote], recoveries: [] });

  const reopened = fixture({ initialTurns: 3, initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
  await bindReopenedSession(reopened);
  assert.deepEqual(reopened.data.items.map((item) => item.id), ["u-1", "a-1", "u-2", "a-2", "u-3", "a-3"]);
  assert.equal(reopened.composer.value, "Continue", "the unsubmitted edit is available after the Chat view is recreated");
  assert.deepEqual(reopened.composer.quotes, [expectedQuote], "the saved Quote Chip is still editable after the Chat reopens");
  reopened.composer.set("Continue, but with the corrected detail");
  assert.equal(reopened.composer.value, "Continue, but with the corrected detail");
  assert.equal(reopened.admissions.length, 0);
});

test("an unsent composer draft moves to recovery while the rewound prompt becomes the active draft", async () => {
  const h = fixture({ initialText: "unfinished note I had not sent" });
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.composer.value, "Continue", "the selected turn is the active Composer draft");
  assert.equal(h.composer.recoveries.length, 1);
  assert.equal(h.composer.recoveries[0].text, "unfinished note I had not sent");
  assert.equal(h.composer.recoveries[0].label, "Before rewind");
  assert.equal(h.savedDraft().recoveries[0].text, "unfinished note I had not sent");

  const reopened = fixture({ initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
  await bindReopenedSession(reopened);
  assert.equal(reopened.composer.value, "Continue");
  assert.equal(reopened.composer.recoveries.length, 1);
  assert.equal(reopened.composer.recoveries[0].text, "unfinished note I had not sent");
});

test("busy Chat does not open rewind or interrupt its active turn", async () => {
  const h = fixture();
  h.data.state.phase = "working";

  h.chat.send(h.cx);
  await h.settle();

  assert.equal(h.chat.picker, null);
  assert.deepEqual(h.requests, [], "a busy Chat does not contact the Codex rewind controls");
  assert.deepEqual(h.admissions, [], "the command is not forwarded as a model turn");
  assert.match(h.flashes.at(-1), /Wait until Codex is idle/);
  assert.equal(h.data.items.length, 12);
});

test("a lost control reply is resolved by rereading Codex history without applying the cut twice", async () => {
  const h = fixture({ dropControlReply: true });
  h.chat.send(h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.chat.rewindPending, null);
  assert.equal(h.chat.picker, null);
  assert.equal(h.data.items.length, 6, "the reloaded history reflects exactly the selected three turns");
  assert.equal(h.composer.value, "Continue", "the selection becomes an editable draft after verification");
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 1,
    "recovering a dropped reply never reissues the native cut control");
  assert.equal(h.admissions.length, 0, "recovery does not send the restored prompt");
  assert.match(h.flashes.at(-1), /Rewind recovered after reload/);
});

test("ordinary send, queued Send now, and Continue are blocked while rewind is awaiting confirmation", async () => {
  const queued = { id: "queued-1", text: "send after rewind" };
  const h = fixture({ queueItems: [queued] });
  h.chat.send(h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  assert.equal(h.chat.picker.kind, "rewind-confirm");
  const requestsBefore = h.requests.length;
  const admissionsBefore = h.admissions.length;

  h.composer.set("a regular message");
  h.chat.send(h.cx);
  h.chat.pendingQueueControl("now", queued.id, h.cx);
  h.chat.pendingQueueControl("continue", queued.id, h.cx);

  assert.equal(h.chat.picker.kind, "rewind-confirm", "the confirmation remains available to resolve");
  assert.equal(h.chat.rewindPending.status, "confirming");
  assert.equal(h.queue.state.paused?.status, "rewind");
  assert.deepEqual(h.queue.state.items, [queued]);
  assert.equal(h.requests.length, requestsBefore, "none of the blocked actions contacts Codex");
  assert.equal(h.admissions.length, admissionsBefore, "none of the blocked actions dispatches a user prompt");
  assert.match(h.flashes.at(-1), /Wait until the Codex rewind finishes/);
});
