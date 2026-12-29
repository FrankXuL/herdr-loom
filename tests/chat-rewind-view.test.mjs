import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as turnEvents from "../mods/chat/turn-events.js";

import {
  CODEX_REWIND_CONTROL_PREFIX,
  CODEX_REWIND_LIST_CONTROL,
  rewindImageDetails,
  codexRewindTurnId,
  encodeRewindPointText,
  rewindContextPreview,
  rewindPointTimestampMs,
  rewindImageMarker,
  rewindKeptAnchorIds,
  rewindDraftScopeKey,
  rewindPointRows,
  rewindPreview,
} from "../mods/chat/rewind.js";
import { QUOTE_HEADER, composeOutgoingMessage as composeQuotedMessage, parseQuotedMessage } from "../mods/chat/delegation.js";
import { allNodes, loadCards } from "./helpers/chat-cards-fixture.mjs";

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
  max_h(value) { this.maxHeight = value; return this; }
  whitespace_normal() { this.wrapsText = true; return this; }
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
  "View", "Picker", "div", "CODEX_REWIND_LIST_CONTROL", "CODEX_REWIND_CONTROL_PREFIX", "REWIND_BROWSE_COMMANDS", "PROVIDER_NAMES",
  "rewindPointRows", "rewindPreview", "rewindContextPreview", "rewindKeptAnchorIds", "rewindPointTimestampMs", "rewindImageMarker", "codexRewindTurnId", "rewindImageDetails", "rewindDraftScopeKey", "turnEvents", "samePlan", "message", "NotTaken", "composeOutgoingMessage", "stripClientEnvelopes", "QUOTE_HEADER", "parseQuotedMessage", "hexId", "keyHint", "oneLine", "baseName", "plural", "relTime", "tildePath",
  `${block(mainSource, "export default class HerdrChat extends View {", "\n}\n\n// The open picker in the debug dump").replace("export default", "")}\n}\nreturn HerdrChat;`,
)(class {}, Picker, () => new FakeElement(), CODEX_REWIND_LIST_CONTROL, CODEX_REWIND_CONTROL_PREFIX, REWIND_BROWSE_COMMANDS,
  { codex: "Codex", pi: "Pi", claude: "Claude Code", agy: "Agy", myflicker: "MyFlicker" },
  rewindPointRows, rewindPreview, rewindContextPreview, rewindKeptAnchorIds, rewindPointTimestampMs, rewindImageMarker, codexRewindTurnId, rewindImageDetails, rewindDraftScopeKey, turnEvents, () => true, message, NotTaken, composeOutgoingMessage, stripClientEnvelopes, QUOTE_HEADER, parseQuotedMessage, hexId, () => "resume",
  (value) => String(value ?? "").replace(/\s+/g, " ").trim(), (value) => String(value ?? "").split("/").at(-1),
  (count, unit) => `${count} ${count === 1 ? unit : `${unit}s`}`, () => "", (value) => value);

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

function fixture({ queueItems = [], initialTurns = 6, initialText = "/rewind", savedDraft = null, quotePrompt = null, dropControlReply = false, applyFailureBeforeCut = false, switchFailures = 0, sessionFile = "/sessions/original.jsonl", nextSessionFile = null, provider = "codex", capabilities = null, commands = [], replacementHistory = null, reboundRecipient = null, attachFailures = [] } = {}) {
  const activeCapabilities = capabilities ?? (provider === "codex" ? { codexRewind: true } : {});
  const listControl = CODEX_REWIND_LIST_CONTROL.replace("codex-rewind", `${provider}-rewind`);
  const controlPrefix = CODEX_REWIND_CONTROL_PREFIX.replace("codex-rewind", `${provider}-rewind`);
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
  const attachCalls = [];
  const historyReads = [];
  const aliasLinks = [];
  const data = {
    items: timeline(initialTurns),
    state: { provider, capabilities: activeCapabilities, commands, phase: "idle", sessionFile, dialog: null, dialogsPending: 0 },
    hasOlder: false,
    get(id) { return this.items.find((item) => item.id === id) ?? null; },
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
    all() { return this.state.items.map((item) => ({ recipientId: "primary:c-rewind-test", item, active: null })); },
    stateFor() { return this.state; },
    pause(_recipient, kind, reason) {
      if (this.state.paused) return false;
      this.state.paused = { status: kind, reason };
      return true;
    },
    restorePause(_recipient, previous) { this.state.paused = previous; },
    rebindPrimarySession() { return reboundRecipient; },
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
    async link(...args) { aliasLinks.push(args); },
    resolvedHistory(activeProvider, reference) {
      historyReads.push([activeProvider, reference]);
      return replacementHistory;
    },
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
    chat: "c-rewind-test", groupMode: false, sub: null, handoff: null, provider,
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
      if (op === "send" && args?.text === listControl) return { disposition: "handled" };
      if (op === "send" && String(args?.text ?? "").startsWith(controlPrefix)) {
        const selected = String(args.text).slice(controlPrefix.length);
        const index = activePoints.findIndex((point) => point.id === selected);
        if (index < 0) throw new Error("expired rewind choice");
        if (applyFailureBeforeCut) throw new Error("connection failed before applying the rewind");
        activePoints = activePoints.slice(index + 1);
        if (dropControlReply) throw new Error("connection closed after Codex applied the rewind");
        return { disposition: "handled" };
      }
      if (op === "fork_points") return { points: activePoints.map(({ id, text }) => ({ id, text })) };
      if (op === "attach_image") {
        attachCalls.push(args.path);
        if (attachFailures.includes(args.path)) throw new Error("original file is missing");
        return { path: `/attached/${String(args.path).split("/").at(-1)}`, size: { w: 800, h: 600 } };
      }
      if (op === "switch_session") {
        if (switchFailures > 0) { switchFailures--; throw new Error("history reload disconnected"); }
        const kept = activePoints.length;
        data.items = timeline(kept);
        if (nextSessionFile) data.state.sessionFile = nextSessionFile;
        return { disposition: "handled" };
      }
      throw new Error(`Unexpected Chat request: ${op}`);
    },
  });
  return { chat, composer, queue, data, aliases, requests, admissions, flashes, attachCalls, historyReads, aliasLinks, cx, settle, originalPoints: points, savedDraft: () => persistedDraft };
}

async function bindReopenedSession(h, sessionFile = "/sessions/original.jsonl") {
  h.chat.afterState(h.cx);
  await h.settle();
  assert.equal(h.chat.rewindDraftKey, null, "a view without a native session has no rewind draft scope");
  assert.equal(h.composer.value, "", "saved rewind drafts wait until the native session file arrives");
  h.data.state.sessionFile = sessionFile;
  h.chat.afterState(h.cx);
  await h.settle();
}

test("/rewind opens a real turn Picker and cancel leaves the draft, history, and queued messages unchanged", async () => {
  const h = fixture({ queueItems: [{ id: "queued-1", text: "keep me queued" }] });
  const source = h.data.items.find((item) => item.id === "u-4");
  source.ts = 4200;
  source.images = 1;
  source.imagePaths = ["/history/cancelled.png"];
  const imagePoint = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-4"));
  imagePoint.id = "picker-ref-4:4200~native%2Fturn-4";
  imagePoint.text = encodeRewindPointText({ text: source.text, reply: "answer 4", exact: false, requiresAttachments: true });

  h.chat.clientCommand("rewind", "", h.cx);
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
  assert.deepEqual(h.attachCalls, [], "cancelling never copies selected images into the Host");
  assert.equal(h.requests.some(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)), false);
});

test("/resume hides replaced Claude snippets and offers a safe synthetic row while the target JSONL is pending", async () => {
  const sourcePath = "/sessions/original.jsonl";
  const replacementPath = "/sessions/replacement.jsonl";
  const h = fixture({ provider: "claude", capabilities: { claudeRewind: true }, sessionFile: replacementPath, initialText: "" });
  h.aliases.resolve = (_provider, reference) => reference === sourcePath ? replacementPath : reference;
  h.aliases.recovery = (_provider, reference) => reference === sourcePath
    ? { sourcePath, replacementPath, pending: true }
    : null;
  h.chat.req = async (operation, args) => {
    assert.equal(operation, "sessions");
    if (args.query === "old prompt") return { loading: false, sessions: [{
      path: sourcePath, name: "SECRET old title", firstMessage: "SECRET old prompt", modified: 1, messageCount: 6, cwd: "/work", here: true,
    }] };
    return { loading: false, sessions: [{
      path: sourcePath, name: "SECRET old title", firstMessage: "SECRET old prompt", modified: 1, messageCount: 6, cwd: "/work", here: true,
    }] };
  };

  h.chat.openSessionsPicker(h.cx);
  await h.settle();
  assert.deepEqual(h.flashes, [], "the session reload should not have failed");
  assert.equal(h.chat.picker.all.length, 1);
  assert.equal(h.chat.picker.all[0].value, replacementPath, "the old /resume row points to the latest pending replacement");
  assert.equal(h.chat.picker.all[0].label, "Rewound Claude Code session");
  assert.doesNotMatch(`${h.chat.picker.all[0].label} ${h.chat.picker.all[0].meta}`, /SECRET/,
    "a missing replacement never carries the old title, preview, count, or modified time into the visible row");

  h.chat.picker.query = "old prompt";
  h.chat.picker.onQuery(h.cx);
  await h.settle();
  assert.equal(h.chat.picker.all.length, 0, "a query that matches only the removed prompt cannot reveal the old session");

  h.chat.picker.query = "";
  h.chat.req = async () => ({ loading: false, sessions: [
    { path: sourcePath, name: "SECRET old title", firstMessage: "SECRET old prompt", modified: 1, messageCount: 6, cwd: "/work", here: true },
    { path: replacementPath, name: "Corrected conversation", firstMessage: "corrected prompt", modified: 2, messageCount: 7, cwd: "/work", here: true },
  ] });
  h.chat.picker.onQuery(h.cx);
  await h.settle();
  assert.deepEqual(h.chat.picker.all.map((item) => item.value), [replacementPath],
    "once the replacement transcript is in the list, /resume shows only its real row");
  assert.equal(h.chat.picker.all[0].label, "Corrected conversation");
});

for (const provider of ["agy", "myflicker"]) {
  test(`/resume cold-loads ${provider} aliases before exposing saved session rows`, async () => {
    const sourcePath = `/sessions/${provider}-source.jsonl`;
    const replacementPath = `/sessions/${provider}-replacement.jsonl`;
    const h = fixture({ provider, capabilities: { [`${provider}Rewind`]: true }, sessionFile: replacementPath, initialText: "" });
    let aliasMapLoaded = false;
    let aliasLoads = 0;
    h.aliases.load = async () => {
      aliasLoads += 1;
      aliasMapLoaded = true;
    };
    h.aliases.resolve = (_provider, reference) => aliasMapLoaded && reference === sourcePath ? replacementPath : reference;
    h.chat.req = async () => ({ loading: false, sessions: [
      { path: sourcePath, name: `SECRET ${provider} source title`, firstMessage: "source-only text", modified: 1, messageCount: 4, cwd: "/work" },
      { path: replacementPath, name: `Correct ${provider} replacement`, firstMessage: "corrected text", modified: 2, messageCount: 5, cwd: "/work" },
    ] });

    h.chat.openSessionsPicker(h.cx);
    await h.settle();
    assert.equal(aliasLoads, 1, "the first /resume query loads the durable map even in a newly opened UI");
    assert.deepEqual(h.chat.picker.all.map((row) => row.value), [replacementPath],
      "the old source is collapsed into its already-listed replacement");
    assert.equal(h.chat.picker.all[0].label, `Correct ${provider} replacement`);
    assert.doesNotMatch(textIn(h.chat.picker.view(theme, () => {}, { width: 240 })), /SECRET|source-only text/,
      "the cached source title and first message are not shown after alias resolution");
  });
}

test("confirm rewinds once, leaves the selected turn as an unsent editable draft, and restores it after the Chat reopens", async () => {
  const quoteChip = { id: "reply:prior", source: "Primary Agent", label: "Earlier config", text: "Keep the existing workspace changes." };
  const expectedQuote = parseQuotedMessage(composeQuotedMessage("Continue", [quoteChip])).quotes[0];
  const h = fixture({ quotePrompt: quoteChip, queueItems: [{ id: "queued-1", text: "wait for my correction" }] });
  const selectedBody = h.originalPoints.find((point) => point.id.endsWith("native%2Fturn-4")).text;
  const setImageTurn = (turn, timestampMs, paths) => {
    const source = h.data.items.find((item) => item.id === `u-${turn}`);
    source.text = selectedBody;
    source.ts = timestampMs;
    source.images = paths.length;
    source.imagePaths = paths;
    source.imageSizes = paths.map(() => 800);
    const point = h.originalPoints.find((candidate) => candidate.id.endsWith(`native%2Fturn-${turn}`));
    point.id = `picker-ref-${turn}:${timestampMs}~native%2Fturn-${turn}`;
    point.text = encodeRewindPointText({ text: selectedBody, reply: `answer-${turn}`, exact: false, requiresAttachments: true });
  };
  setImageTurn(2, 2200, ["/history/turn-2.png"]);
  setImageTurn(4, 4200, ["/history/turn-4-a.png", "/history/turn-4-b.png"]);
  h.chat.clientCommand("rewind", "", h.cx);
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
  assert.deepEqual(h.attachCalls, ["/history/turn-4-a.png", "/history/turn-4-b.png"],
    "the native timestamp selects the correct image turn despite a duplicate body");
  assert.deepEqual(h.composer.chips.map(({ path }) => path), ["/attached/turn-4-a.png", "/attached/turn-4-b.png"]);
  assert.equal(h.queue.state.items[0].text, "wait for my correction");
  assert.equal(h.queue.state.paused?.status, "rewind", "confirming preserves the paused queue for explicit continuation");
  assert.equal(h.admissions.length, 0, "confirmation itself never sends the restored prompt");
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 1,
    "a repeated confirmation cannot truncate the session twice");
  assert.deepEqual(h.savedDraft(), {
    text: "Continue", requiresAttachments: false,
    images: [
      { path: "/attached/turn-4-a.png", size: { w: 800, h: 600 } },
      { path: "/attached/turn-4-b.png", size: { w: 800, h: 600 } },
    ],
    quotes: [expectedQuote], recoveries: [],
  });

  const reopened = fixture({ initialTurns: 3, initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
  await bindReopenedSession(reopened);
  assert.deepEqual(reopened.data.items.map((item) => item.id), ["u-1", "a-1", "u-2", "a-2", "u-3", "a-3"]);
  assert.equal(reopened.composer.value, "Continue", "the unsubmitted edit is available after the Chat view is recreated");
  assert.deepEqual(reopened.composer.chips.map(({ path }) => path), ["/attached/turn-4-a.png", "/attached/turn-4-b.png"],
    "the attached files return with the saved editable draft after a restart");
  assert.deepEqual(reopened.composer.chips.map(({ size }) => size), [{ w: 800, h: 600 }, { w: 800, h: 600 }],
    "the original pixel dimensions return with the saved draft after a restart");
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

test("a blocked rewind can only verify the applied cut and keeps queued sends paused", async () => {
  const queued = { id: "queued-after-rewind", text: "send after verification" };
  const h = fixture({ queueItems: [queued], switchFailures: 2 });
  h.chat.send(h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked);
  const appliesBefore = h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length;
  h.chat.pendingQueueControl("continue", queued.id, h.cx);
  h.chat.pendingQueueControl("now", queued.id, h.cx);
  h.composer.set("a direct message must wait");
  h.chat.send(h.cx);
  assert.equal(h.admissions.length, 0);
  h.composer.set("/rewind");
  h.chat.send(h.cx);
  await h.settle();
  assert.equal(h.chat.rewindBlocked, null, `${h.flashes.at(-1)} :: ${JSON.stringify(h.requests.filter(({ op }) => op === "switch_session"))}`);
  assert.equal(h.chat.rewindPending, null);
  assert.equal(h.composer.value, "Continue");
  assert.equal(h.savedDraft().text, "Continue", "verified recovery persists the selected editable draft");
  assert.equal(h.queue.state.paused?.status, "rewind");
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, appliesBefore,
    "/rewind retries history verification without reapplying the cut");
  assert.equal(h.admissions.length, 0);
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 1);
});

test("a blocked applied rewind survives restart as an unsendable selected draft until read-only verification", async () => {
  const quote = { id: "answer:before", source: "Primary Agent", label: "Earlier context", text: "keep this quote" };
  const imagePath = "/tmp/rewind-selected-but-missing.png";
  const h = fixture({ initialText: "unsent original note", switchFailures: 2, attachFailures: [imagePath], quotePrompt: quote });
  h.composer.quotes = [{ id: "answer:original", source: "Primary Agent", label: "Original quote", text: "original context" }];
  const selectedPoint = h.originalPoints.find((point) => point.id.endsWith("native%2Fturn-4"));
  selectedPoint.id += `#1:${encodeURIComponent(JSON.stringify([imagePath]))}`;
  selectedPoint.text = encodeRewindPointText({ text: composeQuotedMessage("Continue", [quote]), reply: "answer 4", exact: false, requiresAttachments: true });
  const originalRequest = h.chat.req;
  h.chat.req = async (operation, args) => {
    const result = await originalRequest(operation, args);
    if (operation === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)) {
      h.data.state.sessionFile = "/sessions/reverted-active.jsonl";
    }
    return result;
  };
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked);
  assert.equal(h.composer.value, "Continue");
  assert.equal(h.composer.quotes[0]?.text, quote.text);

  const reopened = fixture({
    initialText: "", savedDraft: h.savedDraft(), sessionFile: null, attachFailures: [imagePath],
    reboundRecipient: "primary:c-rewind-restarted-active",
  });
  const reopenedRequest = reopened.chat.req;
  reopened.chat.req = async (operation, args) => {
    if (operation === "send" && args?.text === CODEX_REWIND_LIST_CONTROL) return { disposition: "handled" };
    if (operation === "fork_points") return { points: ["turn-3", "turn-2", "turn-1"].map((turn) => ({ id: `picker-${turn}~native%2F${turn}`, text: turn })) };
    return reopenedRequest(operation, args);
  };
  await bindReopenedSession(reopened, "/sessions/reverted-active.jsonl");
  assert.ok(reopened.chat.rewindBlocked, "the applied-but-unverified guard is restored on reopen");
  assert.equal(reopened.composer.value, "Continue");
  assert.equal(reopened.composer.quotes[0]?.text, quote.text);
  reopened.chat.send(reopened.cx);
  await reopened.settle();
  assert.equal(reopened.admissions.length, 0, "restart cannot send the unverified correction into either history");

  reopened.composer.set("/rewind");
  reopened.chat.send(reopened.cx);
  await reopened.settle();
  assert.equal(reopened.chat.rewindBlocked, null, `${reopened.flashes.at(-1)} ${JSON.stringify(reopened.requests)}`);
  assert.equal(reopened.composer.value, "Continue");
  assert.equal(reopened.composer.quotes[0]?.text, quote.text);
  assert.equal(reopened.composer.chips.length, 0);
  assert.equal(reopened.chat.rewindRequiresAttachments, true);
  assert.match(reopened.flashes.at(-1), /unavailable|need to be added/i);
  assert.equal(reopened.savedDraft().recoveries[0].text, "unsent original note");
  assert.equal(reopened.admissions.length, 0);
});

test("a blocked rewind that did not apply restores the original draft and clears its restart checkpoint", async () => {
  const queued = { id: "queued-after-restart", text: "keep queued" };
  const quote = { id: "original:quote", source: "Primary Agent", label: "Original", text: "original quote" };
  const originalImage = { path: "/tmp/original-draft.png", size: { w: 400, h: 300 } };
  const h = fixture({ queueItems: [queued], initialText: "unfinished original", applyFailureBeforeCut: true, switchFailures: 3 });
  h.composer.chips = [originalImage];
  h.composer.quotes = [quote];
  h.queue.state.paused = { status: "stopped", reason: "user pause" };
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked);

  const reopened = fixture({ initialText: "", savedDraft: h.savedDraft(), sessionFile: null, queueItems: [queued] });
  const originalRequest = reopened.chat.req;
  reopened.chat.req = async (operation, args) => {
    if (operation === "send" && args?.text === CODEX_REWIND_LIST_CONTROL) return { disposition: "handled" };
    if (operation === "fork_points") return { points: ["turn-6", "turn-5", "turn-4", "turn-3", "turn-2", "turn-1"].map((turn) => ({ id: `picker-${turn}~native%2F${turn}`, text: turn })) };
    return originalRequest(operation, args);
  };
  await bindReopenedSession(reopened);
  assert.ok(reopened.chat.rewindBlocked);
  reopened.composer.set("/rewind");
  reopened.chat.send(reopened.cx);
  await reopened.settle();

  assert.equal(reopened.chat.rewindBlocked, null);
  assert.equal(reopened.composer.value, "unfinished original");
  assert.deepEqual(reopened.composer.chips, [originalImage]);
  assert.deepEqual(reopened.composer.quotes, [quote]);
  assert.deepEqual(reopened.queue.state.paused, { status: "stopped", reason: "user pause" });
  assert.deepEqual(reopened.queue.state.items, [queued]);
  assert.equal(reopened.savedDraft().rewindBlocked, undefined);
  assert.equal(reopened.admissions.length, 0);
  assert.equal(reopened.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 0);
});

test("a restarted context rewind stays blocked when committed prefix differs from the saved bounded preview", async () => {
  const h = fixture({ provider: "myflicker", capabilities: { myflickerRewind: true }, initialText: "unsent original", switchFailures: 2 });
  const originalRequest = h.chat.req;
  h.chat.req = async (operation, args) => {
    const result = await originalRequest(operation, args);
    if (operation === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX.replace("codex", "myflicker"))) {
      h.data.state.sessionFile = "/sessions/myflicker-reverted-active.jsonl";
    }
    return result;
  };
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked);

  const reopened = fixture({ provider: "myflicker", capabilities: { myflickerRewind: true }, initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
  reopened.aliases.resolvedHistory = () => ({
    sourcePath: "/sessions/original.jsonl", sourceId: "source", replacementId: "replacement",
    beforeTurnId: "native/turn-4", mode: "context",
    prefix: [{ id: "native/turn-3", text: "changed prior text", reply: "changed prior answer" }],
  });
  const reopenedRequest = reopened.chat.req;
  reopened.chat.req = async (operation, args) => {
    if (operation === "send" && args?.text === CODEX_REWIND_LIST_CONTROL.replace("codex", "myflicker")) return { disposition: "handled" };
    if (operation === "fork_points") return { points: ["turn-3", "turn-2", "turn-1"].map((turn) => ({ id: `picker-${turn}~native%2F${turn}`, text: turn })) };
    return reopenedRequest(operation, args);
  };
  await bindReopenedSession(reopened, "/sessions/myflicker-reverted-active.jsonl");
  assert.ok(reopened.chat.rewindBlocked);
  assert.equal(reopened.composer.value, "Continue");
  reopened.composer.set("/rewind");
  reopened.chat.send(reopened.cx);
  await reopened.settle();
  assert.ok(reopened.chat.rewindBlocked, "mismatched committed context cannot clear the send guard");
  assert.equal(reopened.composer.value, "/rewind");
  assert.equal(reopened.admissions.length, 0);
  assert.match(reopened.flashes.at(-1), /does not match|no longer matches the verified preview/);
});

test("an in-memory context rewind retry uses the full preview and can finish after reconnect", async () => {
  const replacement = "/sessions/myflicker-reverted-active.jsonl";
  let aliasCommitted = false;
  const h = fixture({
    provider: "myflicker",
    capabilities: { myflickerRewind: true },
    initialText: "unsent original",
    switchFailures: 2,
    nextSessionFile: replacement,
    reboundRecipient: "primary:c-rewind-context-retry",
  });
  h.aliases.resolve = (_provider, file) => aliasCommitted && file === "/sessions/original.jsonl" ? replacement : file;
  h.aliases.resolvedHistory = (provider, reference) => {
    const pending = h.chat.rewindPending;
    return {
      sourcePath: "/sessions/original.jsonl",
      replacementPath: replacement,
      beforeTurnId: pending?.beforeTurnId,
      mode: "context",
      prefix: pending?.preview?.context?.prefix ?? [],
    };
  };
  const originalRequest = h.chat.req;
  h.chat.req = async (operation, args, ...rest) => {
    const result = await originalRequest(operation, args, ...rest);
    if (operation === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX.replace("codex", "myflicker"))) {
      aliasCommitted = true;
    }
    return result;
  };
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked, "both apply-time switch attempts failed");
  assert.equal(h.chat.rewindBlocked.sessionFile, replacement,
    "the blocked checkpoint follows the Host-committed replacement alias");
  assert.equal(h.savedDraft().rewindBlocked.originSessionFile, "/sessions/original.jsonl");
  assert.equal(h.savedDraft().rewindBlocked.sessionFile, replacement,
    "the saved retry target remains distinct from the native origin path");
  assert.equal(Object.hasOwn(h.chat.rewindBlocked.pending, "contextReference"), false,
    "the live pending rewind retains its full preview rather than the restart summary fields");

  h.composer.set("/rewind");
  h.chat.send(h.cx);
  await h.settle();

  assert.equal(h.chat.rewindBlocked, null, h.flashes.at(-1));
  assert.equal(h.data.state.sessionFile, replacement);
  assert.ok(h.requests.some(({ op, args }) => op === "switch_session" && args.path === replacement),
    "retry switches to the freshly resolved canonical path");
  assert.equal(h.composer.value, "Continue");
  assert.match(h.flashes.at(-1), /Rewind complete/);
  assert.equal(h.admissions.length, 0, "verification restores an editable draft without sending it");
});

test("blocked recovery restores the original draft when reloaded history is unchanged", async () => {
  const queued = { id: "queued-before-rewind", text: "send after recovery" };
  const quote = { id: "reply:old", source: "Primary Agent", label: "old quote", text: "quoted context" };
  const h = fixture({ queueItems: [queued], initialText: "unsent original text", applyFailureBeforeCut: true, switchFailures: 3 });
  h.composer.chips = [{ path: "/tmp/original.png", size: { w: 400, h: 300 } }];
  h.composer.quotes = [quote];
  h.queue.state.paused = { status: "stopped", reason: "user pause" };
  const originalDraft = h.composer.draft();
  h.chat.clientCommand("rewind", "", h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.ok(h.chat.rewindBlocked);
  assert.match(h.flashes.at(-1), /\/rewind/);
  for (let attempt = 0; attempt < 4 && h.chat.rewindBlocked; attempt++) {
    h.composer.set("/rewind");
    h.chat.send(h.cx);
    await h.settle();
  }
  assert.equal(h.chat.rewindBlocked, null, h.flashes.at(-1));
  assert.deepEqual(h.composer.draft(), originalDraft);
  assert.equal(h.chat.rewindDraftActive, false);
  assert.equal(h.chat.rewindRequiresAttachments, false);
  assert.deepEqual(h.queue.state.paused, { status: "stopped", reason: "user pause" });
  assert.deepEqual(h.queue.state.items, [queued]);
  assert.equal(h.savedDraft().text, "", "the unapplied selected correction draft is removed");
  assert.deepEqual(h.savedDraft().images, []);
  assert.deepEqual(h.savedDraft().quotes, []);
  assert.equal(h.requests.filter(({ op, args }) => op === "send" && String(args?.text ?? "").startsWith(CODEX_REWIND_CONTROL_PREFIX)).length, 1);
  assert.equal(h.admissions.length, 0);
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

test("the hovered duplicate prompt opens a distinguishable picker and never guesses by text or row position", async () => {
  const h = fixture();
  const target = h.data.items.find((item) => item.id === "u-4");
  assert.equal(h.chat.canRewindItem(target), true);
  assert.equal(h.chat.canRewindItem({ ...target }), false, "a detached lookalike is not a bound timeline entry");
  assert.equal(h.chat.canRewindItem({ ...target, source: "external" }), false);
  assert.equal(h.chat.canRewindItem({ ...target, from: "outside" }), false);
  assert.equal(h.chat.canRewindItem({ ...target, parent: "assistant" }), false);

  const { actions } = loadCards({}, ["actions"]);
  const rendered = actions(target, null, {
    t: theme, hover: target.id,
    canRewindItem: (item) => h.chat.canRewindItem(item),
    rewindItem: (item, cx) => h.chat.openRewindForItem(item, cx),
  }, { time: false });
  allNodes(rendered).find((node) => node.idValue === "rewind-u-4").click({}, h.cx);
  await h.settle();

  assert.equal(h.chat.picker.kind, "rewind");
  assert.equal(h.chat.picker.title, "Choose the matching turn");
  assert.match(h.chat.picker.hint, /Clicked: “Continue”/);
  assert.match(h.chat.picker.hint, /Previous: “prompt 3”/);
  assert.match(h.chat.picker.hint, /Next: “prompt 5”/);
  assert.match(h.chat.picker.hint, /whole-turn boundary/);
  const duplicatePrompts = h.chat.picker.all.filter((item) => item.label === "Continue");
  assert.deepEqual(duplicatePrompts.map((item) => item.meta), ["Turn 4 of 6", "Turn 2 of 6"]);
  assert.notEqual(duplicatePrompts[0].detail, duplicatePrompts[1].detail, "adjacent messages distinguish identical prompts");
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
    "opening the hover entry never applies a cutpoint");

  const selected = h.chat.picker.all.find((item) => item.value === h.originalPoints[2].id);
  h.chat.picker.choose(h.chat.picker.all.indexOf(selected), h.cx, { via: "click" });
  assert.equal(h.chat.rewindPending.row.value, h.originalPoints[2].id, "the selected choice retains its opaque stable ref");
  h.chat.picker.choose(1, h.cx, { via: "click" });
  await h.settle();
  assert.equal(h.data.items.length, 12);
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
    "cancel leaves the session untouched");
});

test("the message rewind button carries the selected attachment through the shared confirmation flow", async () => {
  const h = fixture({ initialText: "" });
  const source = h.data.items.find((item) => item.id === "u-4");
  source.ts = 4200;
  source.images = 1;
  source.imagePaths = ["/history/selected-button.png"];
  source.imageSizes = [{ w: 900, h: 700 }];
  const point = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-4"));
  point.id = "picker-ref-4:4200~native%2Fturn-4";
  point.text = encodeRewindPointText({ text: source.text, reply: "reply /hidden/payload.png", exact: false, requiresAttachments: true });

  assert.equal(h.chat.openRewindForItem(source, h.cx), true);
  await h.settle();
  assert.equal(h.chat.picker.kind, "rewind-confirm", "the button uses the exact timestamp, text and image count to select one turn");
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.deepEqual(h.attachCalls, ["/history/selected-button.png"], "only the Host timeline image path is copied");
  assert.deepEqual(h.composer.chips.map(({ path }) => path), ["/attached/selected-button.png"]);
  assert.equal(h.savedDraft().text, source.text);
  assert.equal(h.admissions.length, 0, "restoring the selected attachment does not send the draft");
});

test("ambiguous native timestamp and body never assign a clicked message's image to another turn", async () => {
  const h = fixture({ initialText: "" });
  const source = h.data.items.find((item) => item.id === "u-4");
  source.text = "same visible body";
  source.ts = 4200;
  source.images = 1;
  source.imagePaths = ["/history/only-u4.png"];
  const encode = (turn) => {
    const point = h.originalPoints.find((item) => item.id.endsWith(`native%2Fturn-${turn}`));
    point.id = `picker-ref-${turn}:4200~native%2Fturn-${turn}`;
    point.text = encodeRewindPointText({ text: source.text, reply: `answer-${turn}`, exact: false, requiresAttachments: true });
  };
  encode(4);
  encode(2);

  h.chat.openRewindForItem(source, h.cx);
  await h.settle();
  assert.equal(h.chat.picker.kind, "rewind", "a duplicate native timestamp/body keeps manual selection open");
  const otherTurn = h.chat.picker.all.findIndex((row) => row.turn === 2);
  h.chat.picker.choose(otherTurn, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.deepEqual(h.attachCalls, [], "the clicked row's file is not assigned to the other native cut");
  assert.deepEqual(h.composer.chips, []);
  assert.equal(h.savedDraft().requiresAttachments, true, "uncertain files remain reported as missing");
  assert.match(h.flashes.at(-1), /original attachments are unavailable/);
  assert.equal(h.admissions.length, 0);
});

test("a hovered message opens its preview only when native timestamp and text identify one cutpoint", async () => {
  const h = fixture({ initialText: "" });
  const source = h.data.items.find((item) => item.id === "u-4");
  source.ts = 4200;
  h.originalPoints[2].id = "native-ref:4200~turn-4";
  const delegationCalls = [];
  h.chat.delegation = { runs: [], async rewindPrimarySession(...args) { delegationCalls.push(args); } };
  assert.equal(rewindPointTimestampMs(h.originalPoints[2].id), 4200);

  assert.equal(h.chat.openRewindForItem(source, h.cx), true);
  await h.settle();
  assert.equal(h.chat.picker.kind, "rewind-confirm", "one exact native timestamp+text match can go straight to confirmation");
  assert.match(h.chat.picker.title, /Turn 4 of 6/);
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
    "an exact hover match still waits for confirmation");
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();
  assert.equal(h.data.items.length, 6);
  assert.deepEqual(delegationCalls[0][2], { cutTimestamp: 4200 },
    "the verified native point timestamp is passed to Delegation pruning as optional metadata");

  const ambiguous = fixture({ initialText: "" });
  const duplicateSource = ambiguous.data.items.find((item) => item.id === "u-4");
  duplicateSource.ts = 4200;
  ambiguous.originalPoints[2].id = "native-ref-a:4200~turn-4";
  ambiguous.originalPoints[4].id = "native-ref-b:4200~turn-2";
  ambiguous.chat.openRewindForItem(duplicateSource, ambiguous.cx);
  await ambiguous.settle();
  assert.equal(ambiguous.chat.picker.kind, "rewind", "two identical timestamp+text candidates keep manual selection");
  assert.equal(ambiguous.chat.picker.all.filter((row) => row.label === "Continue").length, 2);
  assert.match(ambiguous.chat.picker.hint, /Clicked: “Continue”/);
  assert.equal(ambiguous.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false);
});

test("a same-turn supplementary timeline item stays out of native choices and does not block rewind without Delegation Runs", async () => {
  const h = fixture({ initialText: "" });
  const supplementary = { id: "u-4-follow-up", kind: "user", source: "composer", text: "One more detail" };
  const assistant = h.data.items.findIndex((item) => item.id === "a-4");
  h.data.items.splice(assistant, 0, supplementary);
  const calls = [];
  h.chat.delegation = {
    runs: [],
    async rewindPrimarySession(...args) { calls.push(args); },
  };

  assert.equal(h.chat.openRewindForItem(supplementary, h.cx), true);
  await h.settle();
  assert.equal(h.chat.picker.all.length, 6, "native choices remain one per independently rewindable whole turn");
  assert.equal(h.chat.picker.all.some((row) => row.label === "One more detail"), false,
    "a supplementary timeline message is not presented as its own native turn");
  assert.match(h.chat.picker.hint, /whole-turn boundary/);

  const turnFour = h.chat.picker.all.findIndex((row) => row.value === h.originalPoints[2].id);
  h.chat.picker.choose(turnFour, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), true,
    "native rewind can safely return to the beginning of the whole selected turn");
  assert.deepEqual(h.data.items.map((item) => item.id), ["u-1", "a-1", "u-2", "a-2", "u-3", "a-3"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], new Set(), "there are no Delegation anchors to map when the timeline has an extra user row");
});

test("menu, slash, and hovered message share the same picker for all five capable providers", async () => {
  const rewindCapabilities = [
    ["codex", "codexRewind"], ["pi", "piRewind"], ["claude", "claudeRewind"],
    ["agy", "agyRewind"], ["myflicker", "myflickerRewind"],
  ];
  for (const [provider, capability] of rewindCapabilities) {
    const menu = fixture({ provider, capabilities: { [capability]: true }, initialText: "" });
    menu.chat.control("chat-action:rewind", menu.cx);
    await menu.settle();
    const command = fixture({ provider, capabilities: { [capability]: true }, initialText: "/rewind" });
    command.chat.send(command.cx);
    await command.settle();
    const hover = fixture({ provider, capabilities: { [capability]: true }, initialText: "" });
    assert.equal(hover.chat.openRewindForItem(hover.data.items.find((item) => item.id === "u-4"), hover.cx), true);
    await hover.settle();

    for (const entry of [menu, command, hover]) assert.equal(entry.chat.picker.kind, "rewind", `${provider} entry opens picker`);
    const rows = (entry) => entry.chat.picker.all.map(({ value, label, meta, detail }) => ({ value, label, meta, detail }));
    assert.deepEqual(rows(menu), rows(command), `${provider} menu and slash agree`);
    assert.deepEqual(rows(menu), rows(hover), `${provider} hover and menu agree`);
    assert.equal(menu.admissions.length + command.admissions.length + hover.admissions.length, 0,
      `${provider} entry points stay within the Chat View`);
  }
});

test("all five rewind entry points stay unavailable without their matching provider capability", async () => {
  const rewindCapabilities = [
    ["codex", "codexRewind"], ["pi", "piRewind"], ["claude", "claudeRewind"],
    ["agy", "agyRewind"], ["myflicker", "myflickerRewind"],
  ];
  for (const [provider, capability] of rewindCapabilities) {
    const h = fixture({ provider, capabilities: {}, initialText: "/rewind" });
    const target = h.data.items.find((item) => item.id === "u-4");
    assert.equal(h.chat.rewindProviderId(), null, `${provider} has no active rewind wrapper`);
    assert.equal(h.chat.canRewindItem(target), false, `${provider} hover action is unavailable`);
    assert.equal(h.chat.openRewindForItem(target, h.cx), false);
    h.chat.send(h.cx);
    await h.settle();
    assert.equal(h.requests.length, 0, `${provider} slash command sends no rewind control`);
    assert.equal(h.admissions.length, 0, `${provider} slash command is not admitted to the model`);
    assert.match(h.flashes.at(-1), /rewind support/i);

    const wrongCapability = rewindCapabilities.find(([, other]) => other !== capability)[1];
    const mismatched = fixture({ provider, capabilities: { [wrongCapability]: true } });
    assert.equal(mismatched.chat.rewindProviderId(), null, `${provider} ignores ${wrongCapability}`);
  }
});

test("/rewind owns a dynamic command with the same name and keeps arguments and Peek local", async () => {
  const h = fixture({ commands: [{ name: "rewind", source: "dynamic", handler: "session", argv: ["agent-tool"] }] });
  const command = h.chat.commandList().filter((entry) => entry.name === "rewind");
  assert.equal(command.length, 1);
  assert.equal(command[0].handler, "client");
  h.composer.set("/rewind --force");
  h.chat.send(h.cx);
  await h.settle();
  assert.equal(h.requests.length, 0, "arguments cannot be forwarded to the provider command");
  assert.equal(h.admissions.length, 0);
  assert.match(h.flashes.at(-1), /Use \/rewind on its own/);

  const peek = fixture({ initialText: "/rewind" });
  peek.chat.sub = "peek-terminal";
  peek.chat.send(peek.cx);
  await peek.settle();
  assert.equal(peek.requests.length, 0, "Peek cannot dispatch a rewind request");
  assert.match(peek.flashes.at(-1), /Primary Chat/);
});

test("Pi and Claude rewind controls require their Loom capability and use provider-specific control strings", async () => {
  for (const [provider, capability] of [["pi", "piRewind"], ["claude", "claudeRewind"]]) {
    const h = fixture({ provider, capabilities: { [capability]: true } });
    assert.equal(h.chat.rewindUnavailableReason(), null, `${provider} is enabled only by its Loom wrapper capability`);
    assert.equal(h.chat.commandList().find((command) => command.name === "rewind")?.handler, "client");
    assert.equal(h.chat.openRewindPicker(h.cx), true);
    await h.settle();
    assert.equal(h.requests[0].args.text, `\u0000herdr-loom:${provider}-rewind:list:v1`);
    assert.equal(h.chat.picker.kind, "rewind");
    h.chat.picker.choose(2, h.cx, { via: "click" });
    h.chat.picker.choose(0, h.cx, { via: "click" });
    await h.settle();
    assert.equal(h.requests.find(({ args }) => String(args?.text ?? "").includes(":apply:v1:"))?.args.text,
      `\u0000herdr-loom:${provider}-rewind:apply:v1:${h.originalPoints[2].id}`);
    assert.equal(h.chat.rewindDraftKey, rewindDraftScopeKey(provider, "/sessions/original.jsonl"));
  }

  const unwrapped = fixture({ provider: "pi", capabilities: { codexRewind: true } });
  assert.match(unwrapped.chat.rewindUnavailableReason(), /Pi rewind support/);
  unwrapped.chat.openRewindPicker(unwrapped.cx);
  await unwrapped.settle();
  assert.equal(unwrapped.requests.length, 0, "a Codex capability cannot enable Pi rewind");
});

test("Agy and MyFlicker rewind controls require their matching capability and use provider-specific commands", async () => {
  for (const [provider, capability] of [["agy", "agyRewind"], ["myflicker", "myflickerRewind"]]) {
    const h = fixture({ provider, capabilities: { [capability]: true } });
    assert.equal(h.chat.rewindUnavailableReason(), null, `${provider} is enabled only by its Loom wrapper capability`);
    assert.equal(h.chat.openRewindPicker(h.cx), true);
    await h.settle();
    assert.equal(h.requests[0].args.text, `\u0000herdr-loom:${provider}-rewind:list:v1`);
    assert.equal(h.chat.picker.kind, "rewind");
  }

  for (const provider of ["agy", "myflicker"]) {
    const unwrapped = fixture({ provider, capabilities: { codexRewind: true } });
    assert.match(unwrapped.chat.rewindUnavailableReason(), new RegExp(`${provider} rewind support`, "i"));
    unwrapped.chat.openRewindPicker(unwrapped.cx);
    await unwrapped.settle();
    assert.equal(unwrapped.requests.length, 0, "another provider's capability cannot enable an ACP rewind");
  }
});

test("Picker can show the complete scrollable body preview and return by keyboard", () => {
  const fullText = `first included user turn\n${"context text ".repeat(180)}last included assistant reply`;
  let backCount = 0;
  const picker = new Picker("rewind-preview", "Full context", [{ value: "back", label: "Back to confirmation" }], () => {}, {
    twoLevel: true,
    getSubPane: () => ({
      title: "Full context preview",
      subtitle: "Included rounds 1–3 · tools and attachments are omitted",
      canGoBack: true,
      body: () => new FakeElement("preview-body").id("rewind-context-preview-body")
        .max_h(260).overflow_y_scroll().whitespace_normal().child(fullText),
    }),
    onBack: () => { backCount++; return true; },
  });
  const rendered = picker.view(theme, () => {}, { width: 240 });
  const fakeNodes = (node) => [node, ...(node?.nodes ?? []).flatMap(fakeNodes)];
  const body = fakeNodes(rendered).find((node) => node.idValue === "rewind-context-preview-body");

  assert.ok(body, "the subpane renders its full preview body");
  assert.equal(body.maxHeight, 260);
  assert.equal(body.wrapsText, true);
  assert.ok(body.kind === "preview-body");
  assert.match(textIn(rendered), /first included user turn/);
  assert.match(textIn(rendered), /last included assistant reply/);
  assert.equal(picker.back({}), true, "the compact Picker routes its keyboard back action");
  assert.equal(backCount, 1);
});

test("Agy uses a verified exact point and waits for explicit confirmation before applying it", async () => {
  const h = fixture({ provider: "agy", capabilities: { agyRewind: true }, initialText: "" });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({
      text: turn === 4 ? "prompt-4".repeat(120) : `prompt-${turn}`,
      reply: `answer-${turn}`,
      exact: turn === 4,
    });
  }

  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  assert.equal(target.exact, true);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });

  assert.equal(h.chat.picker.kind, "rewind-confirm");
  assert.match(h.chat.picker.title, /Rewind before Turn 4 of 6/);
  const confirmationText = textIn(h.chat.picker.view(theme, () => {}, { width: 240 }));
  assert.match(confirmationText, /3 kept · 3 removed/);
  assert.match(confirmationText, /Files unchanged/);
  assert.match(confirmationText, /editable draft\. It is not sent automatically/i,
    "long draft details do not hide the no-auto-send notice");
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
    "choosing an exact point only opens its confirmation");
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "") === `\u0000herdr-loom:agy-rewind:apply:v1:${target.value}`), true);
  assert.equal(h.composer.value, "prompt-4".repeat(120));
  assert.equal(h.admissions.length, 0, "exact rewind restores an editable draft without sending it");
});

test("Agy context-only points and every MyFlicker point require an explicit text-rebuild confirmation", async () => {
  for (const [provider, exact] of [["agy", false], ["myflicker", true]]) {
    const capability = provider === "agy" ? "agyRewind" : "myflickerRewind";
    const h = fixture({ provider, capabilities: { [capability]: true }, initialText: "unsent correction" });
    for (const point of h.originalPoints) {
      const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
      point.text = encodeRewindPointText({
        text: turn === 4 ? "original correction" : `prompt-${turn}`,
        reply: `final-answer-${turn}`,
        exact: turn === 4 ? exact : false,
        requiresAttachments: turn === 4,
      });
    }

    h.chat.openRewindPicker(h.cx);
    await h.settle();
    const target = h.chat.picker.all.find((row) => row.turn === 4);
    assert.equal(target.exact, exact);
    h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });

    assert.equal(h.chat.picker.kind, "rewind-confirm");
    assert.match(h.chat.picker.title, /Start new chat/);
    assert.ok(h.chat.picker.all.some((choice) => /Start new chat/i.test(choice.label)));
    assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
      "selecting a context point never applies it before explicit confirmation");
    const cancel = h.chat.picker.all.findIndex((choice) => choice.value === "cancel");
    h.chat.picker.choose(cancel, h.cx, { via: "click" });
    await h.settle();

    assert.equal(h.chat.rewindPending, null);
    assert.equal(h.data.state.sessionFile, "/sessions/original.jsonl");
    assert.equal(h.composer.value, "unsent correction");
    assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false,
      "cancel leaves the source session and draft untouched");
  }
});

test("context confirmation exposes the exact bounded reference, omitted range and lost state before user confirmation", async () => {
  const queued = { id: "queued-context", text: "send after review" };
  const h = fixture({ provider: "myflicker", capabilities: { myflickerRewind: true }, initialText: "", queueItems: [queued] });
  const sourceTurns = new Map([
    [1, { text: `omitted-oldest-turn ${"old context ".repeat(2_200)}`, reply: "old final reply", requiresAttachments: true }],
    [2, { text: "included-user-turn-2", reply: "included-final-reply-2", requiresAttachments: true }],
    [3, { text: "included-user-turn-3", reply: "included-final-reply-3", requiresAttachments: false }],
    [4, { text: "corrected-turn-4 ".repeat(120), reply: "final-answer-4", requiresAttachments: true }],
    [5, { text: "removed-turn-5", reply: "tool-secret-from-removed-turn", requiresAttachments: false }],
    [6, { text: "removed-turn-6", reply: "final-answer-6", requiresAttachments: false }],
  ]);
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ ...sourceTurns.get(turn), exact: false });
  }
  const expectedContext = rewindContextPreview([
    { id: "native/turn-1", ...sourceTurns.get(1) },
    { id: "native/turn-2", ...sourceTurns.get(2) },
    { id: "native/turn-3", ...sourceTurns.get(3) },
  ]);
  assert.equal(expectedContext.omitted.count, 1);
  assert.equal(expectedContext.included.count, 2);

  h.chat.openRewindPicker(h.cx);
  await h.settle();
  assert.equal(h.queue.state.paused?.status, "rewind");
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  assert.match(textIn(h.chat.picker.view(theme, () => {}, { width: 240 })), /Keep 3 · remove 3/);
  const confirmationText = textIn(h.chat.picker.view(theme, () => {}, { width: 240 }));
  assert.match(h.chat.picker.title, /Start new chat with prior text/);
  assert.match(confirmationText, /Next send only · files unchanged/);
  assert.match(confirmationText, /Included rounds 2–3 · Omitted round 1/);
  assert.match(confirmationText, /appended once after your correction on your next manual send/i);
  assert.equal(h.chat.rewindPending.preview.context.reference, expectedContext.reference);

  const preview = h.chat.picker.all.findIndex((choice) => choice.value === "preview");
  assert.ok(preview >= 0, "the confirmation offers a full context preview");
  h.chat.picker.choose(preview, h.cx, { via: "click" });
  assert.equal(h.chat.picker.kind, "rewind-preview");
  const fullPreview = textIn(h.chat.picker.view(theme, () => {}, { width: 240 }));
  assert.match(fullPreview, /Correction draft \(editable before sending\):\s*corrected-turn-4/);
  assert.ok(fullPreview.includes(expectedContext.reference), "the body is the exact helper output used for the Host reference");
  assert.match(fullPreview, /Omitted round 1/);
  assert.match(fullPreview, /included-final-reply-2/);
  assert.match(fullPreview, /included-final-reply-3/);
  assert.doesNotMatch(fullPreview, /omitted-oldest-turn|tool-secret-from-removed-turn/);
  assert.match(fullPreview, /Tools and approvals are not restored\. Earlier attachments are not included/i);
  assert.match(fullPreview, /Selected message attachments are restored when available/i);
  assert.match(fullPreview, /selected attachment files are checked after confirmation/i);

  h.chat.picker.choose(null, h.cx, { via: "enter" });
  assert.equal(h.chat.picker.kind, "rewind-confirm", "Enter returns from the preview to explicit confirmation");
  const cancel = h.chat.picker.all.findIndex((choice) => choice.value === "cancel");
  h.chat.picker.choose(cancel, h.cx, { via: "click" });
  await h.settle();
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false);
  assert.equal(h.data.state.sessionFile, "/sessions/original.jsonl");
  assert.equal(h.queue.state.paused, null, "cancel restores the existing queue pause state");
  assert.deepEqual(h.queue.state.items, [queued]);
});

test("first-turn and over-limit context previews clearly show when no previous text will be carried", async () => {
  for (const targetTurn of [1, 2]) {
    const h = fixture({ provider: "myflicker", capabilities: { myflickerRewind: true }, initialText: "" });
    for (const point of h.originalPoints) {
      const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
      point.text = encodeRewindPointText({
        text: turn === 1 ? `oversized-old-turn ${"long source text ".repeat(2_100)}` : `prompt-${turn}`,
        reply: `final-answer-${turn}`,
        exact: false,
      });
    }

    h.chat.openRewindPicker(h.cx);
    await h.settle();
    const target = h.chat.picker.all.find((row) => row.turn === targetTurn);
    h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
    assert.equal(h.chat.rewindPending.preview.context.reference, "");
    if (targetTurn === 1) {
      assert.equal(h.chat.rewindPending.preview.context.omitted, null);
      assert.match(textIn(h.chat.picker.view(theme, () => {}, { width: 240 })), /No earlier rounds before this turn/);
    } else {
      assert.equal(h.chat.rewindPending.preview.context.omitted.count, 1);
      assert.match(textIn(h.chat.picker.view(theme, () => {}, { width: 240 })), /No earlier rounds fit the 24,000-character limit/);
    }

    const preview = h.chat.picker.all.findIndex((choice) => choice.value === "preview");
    h.chat.picker.choose(preview, h.cx, { via: "click" });
    const previewText = textIn(h.chat.picker.view(theme, () => {}, { width: 240 }));
    assert.match(previewText, /No earlier conversation text will be carried/);
    assert.match(previewText, /No earlier user text or final replies are carried/);
    h.chat.closePicker(h.cx);
    assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false);
  }
});

test("confirmed MyFlicker rebuild keeps the Host-committed alias and restores only the editable correction draft", async () => {
  const h = fixture({
    provider: "myflicker",
    capabilities: { myflickerRewind: true },
    initialText: "unsent composer draft",
    nextSessionFile: "/sessions/replacement.jsonl",
    reboundRecipient: "primary:c-rewind-test-replacement",
  });
  const turns = Array.from({ length: 6 }, (_, index) => ({
    id: `native/turn-${index + 1}`,
    text: `prompt-${index + 1}`,
    reply: `answer-${index + 1}`,
    requiresAttachments: index === 1,
    timestampMs: 2_000 + index,
  }));
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.id = `picker-ref-${turn}:${turns[turn - 1].timestampMs}~native%2Fturn-${turn}`;
    point.text = encodeRewindPointText({ ...turns[turn - 1], exact: false });
  }
  const prefix = rewindContextPreview(turns.slice(0, 3)).prefix;
  h.aliases.resolvedHistory = (provider, reference) => {
    h.historyReads.push([provider, reference]);
    return {
      sourcePath: "/sessions/original.jsonl",
      sourceId: "source-native-id",
      replacementId: "replacement-native-id",
      beforeTurnId: "native/turn-4",
      mode: "context",
      cwd: "/workspace/synthetic",
      prefix,
    };
  };

  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  const confirm = h.chat.picker.all.findIndex((choice) => choice.value === "confirm");
  h.chat.picker.choose(confirm, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "") === `\u0000herdr-loom:myflicker-rewind:apply:v1:${target.value}`), true);
  assert.deepEqual(h.historyReads, [["myflicker", "/sessions/replacement.jsonl"]]);
  assert.deepEqual(h.aliasLinks, [], "the View leaves the Host-verified alias and prefix untouched");
  assert.deepEqual(prefix.map(({ id }) => id), ["native/turn-1", "native/turn-2", "native/turn-3"]);
  assert.equal(h.chat.rewindDraftKey, rewindDraftScopeKey("myflicker", "/sessions/replacement.jsonl"));
  assert.equal(h.composer.value, "prompt-4");
  assert.equal(h.savedDraft().text, "prompt-4");
  assert.equal(h.savedDraft().recoveries[0].text, "unsent composer draft");
  assert.equal(h.admissions.length, 0, "the correction remains unsent after the replacement is loaded");
});

test("MyFlicker context replacement with an empty prefix still checks the selected beforeTurnId", async () => {
  const h = fixture({
    provider: "myflicker",
    capabilities: { myflickerRewind: true },
    initialText: "",
    nextSessionFile: "/sessions/myflicker-wrong-turn.jsonl",
    replacementHistory: {
      sourcePath: "/sessions/original.jsonl",
      sourceId: "source-native-id",
      replacementId: "replacement-native-id",
      beforeTurnId: "native/turn-2",
      mode: "context",
      prefix: [],
    },
    reboundRecipient: "primary:c-rewind-test-myflicker-wrong-turn",
  });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ text: `prompt-${turn}`, reply: `answer-${turn}`, exact: false });
  }
  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 1);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  const confirm = h.chat.picker.all.findIndex((choice) => choice.value === "confirm");
  h.chat.picker.choose(confirm, h.cx, { via: "click" });
  await h.settle();

  assert.notEqual(h.chat.rewindBlocked, null, "an empty prefix cannot hide a changed context cutpoint");
  assert.equal(h.admissions.length, 0, "the selected first-turn draft is not admitted after the cutpoint mismatch");
  assert.match(h.flashes.at(-1), /Sending is blocked/);
});

test("rewind keeps available selected images and reports partial or missing files", async () => {
  for (const scenario of [
    {
      label: "partial",
      failures: ["/history/turn-4-b.png"],
      available: ["/attached/turn-4-a.png"],
      notice: /Some original attachments are unavailable/,
    },
    {
      label: "all missing",
      failures: ["/history/turn-4-a.png", "/history/turn-4-b.png"],
      available: [],
      notice: /The original attachments are unavailable/,
    },
  ]) {
    const h = fixture({ initialText: "", attachFailures: scenario.failures });
    const source = h.data.items.find((item) => item.id === "u-4");
    source.ts = 4200;
    source.text = "prompt 4";
    source.images = 2;
    source.imagePaths = ["/history/turn-4-a.png", "/history/turn-4-b.png"];
    source.imageSizes = [{ w: 700, h: 500 }, { w: 800, h: 600 }];
    const point = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-4"));
    point.id = "picker-ref-4:4200~native%2Fturn-4";
    point.text = encodeRewindPointText({ text: "prompt 4", reply: "answer 4", exact: false, requiresAttachments: true });

    h.chat.clientCommand("rewind", "", h.cx);
    await h.settle();
    const target = h.chat.picker.all.find((row) => row.turn === 4);
    assert.deepEqual({
      timestamp: rewindPointTimestampMs(target.value), sourceTimestamp: source.ts,
      text: target.text, sourceText: source.text, rowHasImage: target.requiresAttachments,
      sourceImageCount: h.chat.rewindItemAttachmentCount(source), sameSession: h.data.state.sessionFile === h.chat.rewindPending.oldSessionFile,
      canRewind: h.chat.canRewindItem(source),
    }, {
      timestamp: 4200, sourceTimestamp: 4200, text: "prompt 4", sourceText: "prompt 4", rowHasImage: true,
      sourceImageCount: 2, sameSession: true, canRewind: true,
    }, scenario.label);
    assert.equal(h.chat.rewindTimelineItemForRow(target, h.chat.rewindPending)?.id, "u-4", `${scenario.label}: timestamp, text and attachment count map the selected timeline row`);
    h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
    h.chat.picker.choose(0, h.cx, { via: "click" });
    await h.settle();

    assert.deepEqual(h.attachCalls, ["/history/turn-4-a.png", "/history/turn-4-b.png"], `${scenario.label}: selected files are offered to attach_image`);
    assert.deepEqual(h.composer.chips.map(({ path }) => path), scenario.available, scenario.label);
    assert.equal(h.savedDraft().requiresAttachments, true, `${scenario.label}: missing files remain marked for the editable draft`);
    assert.deepEqual(h.savedDraft().images.map(({ path }) => path), scenario.available, `${scenario.label}: available files persist`);
    assert.equal(h.composer.value, "prompt 4", `${scenario.label}: the text remains editable`);
    assert.equal(h.admissions.length, 0, `${scenario.label}: restoring images never sends the draft`);
    assert.match(h.flashes.at(-1), scenario.notice, `${scenario.label}: the user is told what could not be restored`);
    if (scenario.label === "partial") {
      const reopened = fixture({ initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
      await bindReopenedSession(reopened);
      assert.equal(reopened.composer.value, "prompt 4", "the partially restored text remains editable after restart");
      assert.deepEqual(reopened.composer.chips.map(({ path }) => path), scenario.available,
        "available images remain attached to the draft after restart");
      assert.match(reopened.flashes.at(-1), /original attachments still need to be added/);
      assert.equal(reopened.admissions.length, 0);
    }
  }
});

test("confirmed Codex rewind restores the selected native image, not an ambiguous same-second timeline image", async () => {
  const nativeImagePath = "/tmp/herdr-chat-codex-images/native-turn-4.png";
  const h = fixture({ initialText: "" });
  const turn2 = h.data.items.find((item) => item.id === "u-2");
  const turn4 = h.data.items.find((item) => item.id === "u-4");
  for (const [item, path] of [[turn2, "/timeline/turn-2-copy.png"], [turn4, "/timeline/turn-4-copy.png"]]) {
    item.text = "Continue";
    item.ts = 4200;
    item.images = 1;
    item.imagePaths = [path];
  }
  const nativePoint = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-4"));
  nativePoint.id = `picker-ref-4:4200~native%2Fturn-4#1:${encodeURIComponent(JSON.stringify([nativeImagePath]))}`;
  nativePoint.text = encodeRewindPointText({ text: "Continue", reply: "answer 4", exact: false, requiresAttachments: true });
  const previousPoint = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-2"));
  previousPoint.id = `picker-ref-2:4200~native%2Fturn-2#1:${encodeURIComponent(JSON.stringify(["/tmp/herdr-chat-codex-images/native-turn-2.png"]))}`;
  previousPoint.text = encodeRewindPointText({ text: "Continue", reply: "answer 2", exact: false, requiresAttachments: true });

  h.chat.openRewindForItem(turn4, h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  assert.equal(target.requiresAttachments, true);
  assert.equal(rewindImageDetails(target.value).imageFiles[0].path, nativeImagePath);
  assert.equal(h.chat.rewindTimelineItemForRow(target, h.chat.rewindPending), null,
    "same text, second-precision timestamp and image count cannot guess between the two timeline rows");
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.deepEqual(h.attachCalls, [nativeImagePath]);
  assert.deepEqual(h.composer.chips.map(({ path }) => path), ["/attached/native-turn-4.png"]);
  assert.equal(h.savedDraft().requiresAttachments, false);
  assert.equal(h.savedDraft().images[0].path, "/attached/native-turn-4.png");
  assert.equal(h.admissions.length, 0, "restoration does not send the correction");
  assert.ok(h.requests.findIndex((request) => request.op === "attach_image")
    > h.requests.findIndex((request) => request.op === "send" && String(request.args.text).includes(":apply:v1:")),
  "the verified native file is copied only after the confirmed native cutpoint applies");

  const reopened = fixture({ initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
  await bindReopenedSession(reopened);
  assert.equal(reopened.composer.value, "Continue");
  assert.deepEqual(reopened.composer.chips.map(({ path }) => path), ["/attached/native-turn-4.png"]);
  reopened.composer.set("corrected continuation");
  reopened.chat.send(reopened.cx);
  await reopened.settle();
  assert.equal(reopened.admissions.length, 1);
  assert.deepEqual(reopened.admissions[0].images.map(({ path }) => path), ["/attached/native-turn-4.png"]);
  assert.equal(reopened.admissions[0].images.length, 1, "the ordinary editable send carries the restored image once");
});

test("MyFlicker rewind uses native image paths after confirmation", () => {
  const confirmation = block(mainSource, "const nativeImageDetails =", "pending.selectedImageFiles =");
  assert.match(confirmation, /"myflicker"/);
});

test("confirmed Pi rewind restores only its native embedded image and warns when the temporary copy is missing", async () => {
  const nativeImagePath = "/tmp/herdr-chat-pi-rewind-images/native-turn-4.png";
  const nativeImageRef = `#1:${encodeURIComponent(JSON.stringify([nativeImagePath]))}`;
  for (const missing of [false, true]) {
    const h = fixture({
      provider: "pi", capabilities: { piRewind: true }, initialText: "",
      attachFailures: missing ? [nativeImagePath] : [],
    });
    const point = h.originalPoints.find((item) => item.id.endsWith("native%2Fturn-4"));
    point.id = `picker-ref-4:4200~native%2Fturn-4${nativeImageRef}`;
    point.text = `Continue${rewindImageMarker("pi")}`;
    h.chat.openRewindPicker(h.cx);
    await h.settle();
    const target = h.chat.picker.all.find((row) => row.turn === 4);
    assert.equal(rewindImageDetails(target.value).imageCount, 1);
    h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
    h.chat.picker.choose(0, h.cx, { via: "click" });
    await h.settle();

    if (missing) {
      assert.deepEqual(h.composer.chips, []);
      assert.equal(h.savedDraft().requiresAttachments, true);
      assert.match(h.flashes.at(-1), /original attachments are unavailable/);
      const reopened = fixture({ provider: "pi", capabilities: { piRewind: true }, initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
      await bindReopenedSession(reopened);
      assert.match(reopened.flashes.at(-1), /original attachments still need to be added/);
      assert.equal(reopened.composer.value, "Continue");
    } else {
      assert.deepEqual(h.attachCalls, [nativeImagePath]);
      assert.deepEqual(h.composer.chips.map(({ path }) => path), ["/attached/native-turn-4.png"]);
      assert.equal(h.savedDraft().requiresAttachments, false);
      const reopened = fixture({ provider: "pi", capabilities: { piRewind: true }, initialText: "", savedDraft: h.savedDraft(), sessionFile: null });
      await bindReopenedSession(reopened);
      reopened.composer.set("corrected continuation");
      reopened.chat.send(reopened.cx);
      await reopened.settle();
      assert.deepEqual(reopened.admissions[0].images.map(({ path }) => path), ["/attached/native-turn-4.png"]);
    }
  }
});

test("confirmed Agy exact replacement uses the Host-committed alias without rewriting the cutpoint", async () => {
  const h = fixture({
    provider: "agy",
    capabilities: { agyRewind: true },
    initialText: "",
    nextSessionFile: "/sessions/agy-replacement.jsonl",
    replacementHistory: {
      sourcePath: "/sessions/original.jsonl",
      sourceId: "agy-source-native-id",
      replacementId: "agy-replacement-native-id",
      beforeTurnId: "native/turn-4",
      mode: "exact",
      cwd: "/workspace/synthetic",
    },
    reboundRecipient: "primary:c-rewind-test-agy-replacement",
  });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ text: `prompt-${turn}`, reply: `answer-${turn}`, exact: turn === 4 });
  }
  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.deepEqual(h.historyReads, [["agy", "/sessions/agy-replacement.jsonl"]]);
  assert.deepEqual(h.aliasLinks, [], "the View does not replace Host-verified exact cutpoint metadata");
  assert.equal(h.chat.rewindDraftKey, rewindDraftScopeKey("agy", "/sessions/agy-replacement.jsonl"));
  assert.equal(h.composer.value, "prompt-4");
  assert.equal(h.admissions.length, 0);
});

test("Agy exact replacement with a changed cutpoint cannot commit the selected draft", async () => {
  const h = fixture({
    provider: "agy",
    capabilities: { agyRewind: true },
    initialText: "",
    nextSessionFile: "/sessions/agy-wrong-cutpoint.jsonl",
    replacementHistory: {
      sourcePath: "/sessions/original.jsonl",
      sourceId: "agy-source-native-id",
      replacementId: "agy-replacement-native-id",
      beforeTurnId: "native/turn-3",
      mode: "exact",
      cwd: "/workspace/synthetic",
    },
    reboundRecipient: "primary:c-rewind-test-agy-wrong-cutpoint",
  });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ text: `prompt-${turn}`, reply: `answer-${turn}`, exact: turn === 4 });
  }
  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.notEqual(h.chat.rewindBlocked, null, "a replacement committed at another cutpoint blocks sending");
  assert.equal(h.admissions.length, 0, "the selected turn is not admitted as a send after the cutpoint mismatch");
  assert.match(h.flashes.at(-1), /Sending is blocked/);
});

test("a failed Agy exact apply reloads a fresh context choice and never applies it without new confirmation", async () => {
  const h = fixture({ provider: "agy", capabilities: { agyRewind: true }, initialText: "" });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ text: `prompt-${turn}`, reply: `answer-${turn}`, exact: turn === 4 });
  }
  const oldToken = h.originalPoints.find((point) => /turn-4$/.test(point.id)).id;
  const nativeTargetId = codexRewindTurnId(oldToken);
  const request = h.chat.req.bind(h.chat);
  h.chat.req = async (op, args) => {
    if (op === "send" && args.text === `\u0000herdr-loom:agy-rewind:apply:v1:${oldToken}`) {
      h.requests.push({ op, args });
      const point = h.originalPoints.find((candidate) => candidate.id === oldToken);
      point.id = "fresh-context-ref~native%2Fturn-4";
      point.text = encodeRewindPointText({ text: "prompt-4", reply: "answer-4", exact: false });
      throw new Error("unsupported exact cut");
    }
    return request(op, args);
  };

  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const exactRow = h.chat.picker.all.find((row) => row.turn === 4);
  assert.equal(exactRow.exact, true);
  h.chat.picker.choose(h.chat.picker.all.indexOf(exactRow), h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.data.state.sessionFile, "/sessions/original.jsonl");
  assert.equal(h.chat.picker.kind, "rewind", "the unchanged source is listed again with a fresh context token");
  const contextRow = h.chat.picker.all.find((row) => row.turn === 4);
  assert.equal(contextRow.exact, false);
  assert.notEqual(contextRow.value, oldToken);
  assert.equal(codexRewindTurnId(contextRow.value), nativeTargetId);
  assert.equal(h.requests.filter(({ args }) => String(args?.text ?? "").includes(":apply:v1:")).length, 1,
    "the exact failure is not retried and the fresh context token is not silently applied");

  h.chat.picker.choose(h.chat.picker.all.indexOf(contextRow), h.cx, { via: "click" });
  assert.match(h.chat.picker.title, /Start new chat/);
  assert.equal(h.requests.filter(({ args }) => String(args?.text ?? "").includes(":apply:v1:")).length, 1,
    "the user still has to confirm the newly listed body rebuild");
});

test("a failed MyFlicker context apply leaves the original session and correction draft without fallback", async () => {
  const h = fixture({ provider: "myflicker", capabilities: { myflickerRewind: true }, initialText: "unsent correction" });
  for (const point of h.originalPoints) {
    const turn = Number(point.id.match(/turn-(\d+)$/)?.[1]);
    point.text = encodeRewindPointText({ text: `prompt-${turn}`, reply: `answer-${turn}`, exact: false });
  }
  const applyPrefix = "\u0000herdr-loom:myflicker-rewind:apply:v1:";
  const request = h.chat.req.bind(h.chat);
  h.chat.req = async (op, args) => {
    if (op === "send" && String(args?.text ?? "").startsWith(applyPrefix)) {
      h.requests.push({ op, args });
      throw new Error("replacement session could not be created");
    }
    return request(op, args);
  };

  h.chat.openRewindPicker(h.cx);
  await h.settle();
  const target = h.chat.picker.all.find((row) => row.turn === 4);
  h.chat.picker.choose(h.chat.picker.all.indexOf(target), h.cx, { via: "click" });
  const confirm = h.chat.picker.all.findIndex((choice) => choice.value === "confirm");
  h.chat.picker.choose(confirm, h.cx, { via: "click" });
  await h.settle();

  assert.equal(h.data.state.sessionFile, "/sessions/original.jsonl");
  assert.equal(h.chat.rewindPending, null);
  assert.equal(h.chat.picker, null);
  assert.equal(h.composer.value, "unsent correction");
  assert.equal(h.requests.filter(({ args }) => String(args?.text ?? "").startsWith(applyPrefix)).length, 1,
    "a failed context apply is not retried with another token or mode");
  assert.deepEqual(h.aliasLinks, []);
  assert.match(h.flashes.at(-1), /Rewind was not applied/);
});

test("turn rows and previews remove the active provider's attachment marker", async () => {
  const h = fixture({ provider: "pi", capabilities: { piRewind: true }, initialText: "" });
  h.originalPoints[2].text += rewindImageMarker("pi");
  h.chat.openRewindPicker(h.cx);
  await h.settle();

  const row = h.chat.picker.all.find((item) => item.value === h.originalPoints[2].id);
  assert.equal(row.label, "Continue", "the provider marker is not shown as prompt text");
  assert.equal(row.requiresAttachments, true);
  h.chat.picker.choose(h.chat.picker.all.indexOf(row), h.cx, { via: "click" });
  const confirmationText = textIn(h.chat.picker.view(theme, () => {}, { width: 560 }));
  assert.match(confirmationText, /selected attachment files are checked after confirmation/);
  h.chat.picker.choose(1, h.cx, { via: "click" });
  await h.settle();
  assert.equal(h.requests.some(({ args }) => String(args?.text ?? "").includes(":apply:v1:")), false);
});

test("Claude uses the wrapper-committed replacement alias and saves the selected draft without rewriting metadata", async () => {
  const replacementHistory = {
    sourcePath: "/sessions/claude-original.jsonl",
    sourceId: "source-session-id",
    beforeTurnId: "native/turn-4",
    beforeAssistantId: "assistant-turn-3",
    replacementId: "replacement-session-id",
    replacementPath: "/sessions/claude-replacement.jsonl",
    pending: true,
  };
  const h = fixture({
    provider: "claude",
    capabilities: { claudeRewind: true },
    sessionFile: replacementHistory.sourcePath,
    nextSessionFile: replacementHistory.replacementPath,
    replacementHistory,
    reboundRecipient: "primary:c-rewind-test-replacement",
  });
  h.chat.openRewindPicker(h.cx);
  await h.settle();
  h.chat.picker.choose(2, h.cx, { via: "click" });
  h.chat.picker.choose(0, h.cx, { via: "click" });
  await h.settle();

  assert.deepEqual(h.historyReads, [["claude", replacementHistory.replacementPath]],
    "the View reads wrapper metadata after the replacement path arrives");
  assert.deepEqual(h.aliasLinks, [], "the View preserves the wrapper's committed alias instead of rewriting it");
  assert.equal(h.chat.rewindDraftKey, rewindDraftScopeKey("claude", replacementHistory.replacementPath));
  assert.equal(h.savedDraft().text, "Continue", "the selected correction remains available as the active draft");
  assert.equal(h.requests.some(({ op, args }) => op === "switch_session" && args.path === replacementHistory.sourcePath), true,
    "the View asks the wrapper to switch from the old path and lets the adapter map the replacement");
});
