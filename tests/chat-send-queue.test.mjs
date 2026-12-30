import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  SendQueueCoordinator,
  delegatedRecipientId,
  groupRecipientId,
  planSendAdmission,
  primaryRecipientId,
} from "../mods/chat/send-queue.js";
import { composeOutgoingMessage } from "../mods/chat/delegation.js";
import { planMemberSend } from "../mods/chat/group-controller.js";
import { rewindDraftScopeKey, RewindSessionAliases } from "../mods/chat/rewind.js";
import * as turnEvents from "../mods/chat/turn-events.js";
import { CHAT_TURN_SCENARIOS, scenarioUpserts } from "./helpers/chat-turn-scenarios.mjs";

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
class NotTaken extends Error {}

function extractMethod(name) {
  const start = mainSource.indexOf(`  ${name}(`);
  assert.ok(start >= 0, `expected main method ${name}`);
  const open = mainSource.indexOf(") {", start) + 2;
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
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
    else if (ch === "}" && --depth === 0) return mainSource.slice(start, i + 1);
  }
  assert.fail(`could not find end of ${name}`);
}

const mainMethods = new Function(
  "primaryRecipientId", "delegatedRecipientId", "groupRecipientId", "planMemberSend", "planSendAdmission", "composeOutgoingMessage", "NotTaken", "message", "owners", "turnEvents", "rewindDraftScopeKey", "DEFAULT_PROVIDER", "unregisterChatView",
`return { ${["queueRuntime", "queueRecipientVisible", "pendingQueueRows", "admitSend", "drainRecipient", "submitQueueTicket", "recipientSettled", "observePrimaryQueue", "pendingQueueControl", "cancelSendQueueEdit", "queueEditTargetMatches", "guardRewindPending", "send", "sendDelegation", "sendMember", "abort", "fire", "syncPrimaryQueueScope", "caps", "providerId", "rewindProviderId", "rewindDraftSnapshot", "syncRewindDraftScope", "restoreRewindDraft", "persistRewindDraft", "control", "close"].map(extractMethod).join(",\n")} };`,
)(primaryRecipientId, delegatedRecipientId, groupRecipientId, planMemberSend, planSendAdmission, composeOutgoingMessage, NotTaken, (error) => String(error?.message ?? error), new Map(), turnEvents, rewindDraftScopeKey, "codex", () => {});

let nextViewId = 0;

function primaryView({ phase = "idle", steer = false, request = async () => ({ disposition: "started" }), backing = { value: { version: 1, recipients: {} } } } = {}) {
  const viewId = ++nextViewId;
  let nextId = 0;
  const calls = [];
  const flashes = [];
  const view = Object.assign(Object.create(mainMethods), {
    chat: "chat-main", queueOwnerChatId: "chat-main", groupMode: false, sub: null,
    primarySessionFile: null, primaryQueueRecipientId: primaryRecipientId("chat-main"),
    primaryQueueSessionFile: null, primaryQueueBindingInitialized: false,
    sendQueue: new SendQueueCoordinator({ read: () => backing.value, write: (value) => { backing.value = value; }, createId: (prefix) => `view-${viewId}-${prefix}-${++nextId}`, now: () => nextId }),
    composer: {
      value: "", chips: [], quotes: [], recoveries: [],
      hasDraft() { return Boolean(this.value || this.chips.length || this.quotes.length); },
      restoreDraft(draft) { this.value = draft.text ?? ""; this.chips = [...(draft.images ?? [])]; this.quotes = [...(draft.quotes ?? [])]; },
      delegationTarget: () => null,
      message() { return this.value; },
      clear() { this.value = ""; this.chips = []; this.quotes = []; },
      demoteDelegation() { return false; },
      focus() {},
      set(text) { this.value = text; },
    },
    store: {
      state: { phase, capabilities: { steer }, items: [], dialog: null, dialogsPending: false },
      items: [],
      working() { return this.state.phase === "working" || this.state.phase === "compacting"; },
    },
    calls,
    flashes,
    fire() {},
    req(op, args, cx, options) { calls.push({ op, args, options }); return request({ op, args, view, cx, calls }); },
    timeline: { toBottom() {} },
    debug: { mark() {} },
    flash(text) { flashes.push(text); },
    providerName: () => "Codex",
    commandList: () => [],
    updater: { canRestart: () => false },
    autonomous: null,
    viewer: false, termbar: false, uid: `test-view-${viewId}`,
    unregisterPromotedTab() {},
    groupScrolls: new Map(), agentStepsScrolls: new Map(), toolBodyScrolls: new Map(),
    latestPrimaryItemId: () => "primary-latest",
  });
  return view;
}

function sendCx() {
  const pending = [];
  const cx = {
    notify() {},
    spawn(fn) { const job = Promise.resolve().then(() => fn(cx)); pending.push(job); return job; },
    async flush() { while (pending.length) await Promise.all(pending.splice(0)); },
  };
  return cx;
}

function queueHarness() {
  let state = {};
  let next = 0;
  const queue = new SendQueueCoordinator({
    read: () => state,
    write: (value) => { state = value; },
    now: () => 1000 + next,
    createId: (prefix) => `${prefix}-${++next}`,
  });
  return { queue, get state() { return state; } };
}

test("a rewind correction stays with its native session across /new and restores when that session reopens", async () => {
  let fileText = null;
  const aliases = new RewindSessionAliases({
    path: "/state/rewind-session-aliases.json",
    io: {
      async readFile() { return fileText; },
      async write(_path, next, expected) {
        if (expected !== fileText) throw Object.assign(new Error("changed"), { conflict: true });
        fileText = next;
      },
    },
  });
  const originalKey = rewindDraftScopeKey("codex", "/sessions/original.jsonl");
  await aliases.saveDraft(originalKey, { text: "edit the rewound turn" });
  const view = primaryView();
  view.store.state.capabilities.codexRewind = true;
  Object.assign(view, {
    provider: "codex", rewindAliases: aliases, rewindDraftActive: false,
    rewindDraftSaving: Promise.resolve(), rewindDraftKey: null,
    rewindDraftRequestedSessionFile: null, rewindDraftScopeToken: 0,
    rewindDraftSaveToken: 0, rewindRequiresAttachments: false, rewindPending: null,
    flash() {}, log() {},
  });
  const cx = sendCx();

  view.syncRewindDraftScope("/sessions/original.jsonl", cx);
  await cx.flush();
  assert.equal(view.composer.value, "edit the rewound turn");
  assert.equal(view.rewindDraftActive, true);

  view.composer.value = "/new";
  const persistCx = { notify() {}, timer: { after(_ms, callback) { callback(persistCx); return { cancel() {} }; } } };
  view.persistRewindDraft(persistCx);
  await view.rewindDraftSaving;
  assert.equal(aliases.draft(originalKey).text, "edit the rewound turn", "the /new command does not replace the saved correction");

  view.syncRewindDraftScope("/sessions/new.jsonl", cx);
  await cx.flush();
  const newKey = rewindDraftScopeKey("codex", "/sessions/new.jsonl");
  assert.equal(view.composer.value, "");
  assert.equal(aliases.draft(newKey), null, "the old correction is not copied into a new Codex session");
  assert.equal(aliases.draft(originalKey).text, "edit the rewound turn");

  view.syncRewindDraftScope("/sessions/original.jsonl", cx);
  await cx.flush();
  assert.equal(view.composer.value, "edit the rewound turn", "reopening the original native session restores its correction");
});

test("ordinary send admission sends only for an idle empty recipient; explicit send now alone can steer", () => {
  assert.equal(planSendAdmission({ busy: false, hasPending: false }), "send");
  assert.equal(planSendAdmission({ busy: true, hasPending: false }), "enqueue");
  assert.equal(planSendAdmission({ busy: false, hasPending: true }), "enqueue");
  assert.equal(planSendAdmission({ waiting: true, canSteer: true, sendNow: true }), "moveToFront");
  assert.equal(planSendAdmission({ busy: true, canSteer: false, sendNow: true }), "moveToFront");
  assert.equal(planSendAdmission({ busy: true, canSteer: true, sendNow: true }), "steer");
  assert.equal(planSendAdmission({ busy: false, hasPending: true, canSteer: true, sendNow: true }), "moveToFront");
});

test("each provider and recipient has its own FIFO, preserving attachment and Quote Chip references", () => {
  const { queue } = queueHarness();
  const codex = delegatedRecipientId("session-codex-1");
  const claude = delegatedRecipientId("session-claude-1");
  const groupMember = groupRecipientId("group-a", "member-1");
  const quote = { id: "q-1", source: "Delegation Run", text: "keep this reference" };
  const images = [{ path: "/tmp/a.png", size: 42 }];
  const first = queue.enqueue(codex, { text: "/review inspect this", images, quotes: [quote], target: { kind: "session", id: "session-codex-1" }, route: "delegated", ownerChatId: "chat-a" });
  const second = queue.enqueue(codex, { text: "second", images: [], target: { kind: "session", id: "session-codex-1" }, route: "delegated", ownerChatId: "chat-a" });
  const other = queue.enqueue(claude, { text: "other provider" });
  const member = queue.enqueue(groupMember, { text: "group task", target: { kind: "member", id: "member-1" } });

  assert.deepEqual(queue.list(codex).map((item) => item.id), [first.id, second.id]);
  assert.deepEqual(queue.list(claude).map((item) => item.id), [other.id]);
  assert.deepEqual(queue.list(groupMember).map((item) => item.id), [member.id]);
  assert.deepEqual(queue.list(codex)[0].images, images);
  assert.deepEqual(queue.list(codex)[0].quotes, [quote]);
  assert.deepEqual(queue.list(codex)[0].target, { kind: "session", id: "session-codex-1" });
  assert.equal(queue.list(codex)[0].route, "delegated");
  assert.equal(queue.list(codex)[0].ownerChatId, "chat-a");
});

test("one completion drains exactly one next item and duplicate idle notifications cannot resubmit it", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-a");
  const first = queue.enqueue(recipient, { text: "one" });
  const second = queue.enqueue(recipient, { text: "two" });
  const started = queue.beginNext(recipient);
  assert.equal(started.item.id, first.id);
  assert.equal(queue.accept(recipient, started.runId), true);
  assert.equal(queue.settle({ recipientId: recipient, runId: started.runId, status: "completed" }), true);

  const next = queue.beginNext(recipient);
  assert.equal(next.item.id, second.id);
  assert.equal(queue.settle({ recipientId: recipient, runId: started.runId, status: "completed" }), false);
  assert.equal(queue.beginNext(recipient), null);
  assert.equal(queue.accept(recipient, next.runId), true);
  assert.equal(queue.active(recipient).runId, next.runId);
  assert.deepEqual(queue.list(recipient), []);
});

test("stop or failure pauses the recipient and keeps only unsubmitted messages until explicit continue", () => {
  const { queue } = queueHarness();
  const recipient = groupRecipientId("group-a", "member-1");
  const first = queue.enqueue(recipient, { text: "first" });
  const second = queue.enqueue(recipient, { text: "second" });
  const started = queue.beginNext(recipient);
  assert.equal(started.item.id, first.id);
  assert.equal(queue.fail(recipient, started.runId, { status: "stopped", reason: "Stopped" }), true);
  assert.deepEqual(queue.list(recipient).map((item) => item.id), [first.id, second.id]);
  assert.equal(queue.beginNext(recipient), null);
  assert.equal(queue.resume(recipient), true);
  assert.equal(queue.beginNext(recipient).item.id, first.id);
});

test("accepted prompts waiting on approval stay reserved and do not dispatch the next item", () => {
  const { queue } = queueHarness();
  const recipient = delegatedRecipientId("session-a");
  queue.enqueue(recipient, { text: "await approval" });
  queue.enqueue(recipient, { text: "later" });
  const started = queue.beginNext(recipient);
  queue.accept(recipient, started.runId);
  assert.equal(queue.wait(recipient, started.runId, "approval"), true);
  assert.equal(queue.beginNext(recipient), null);
  assert.deepEqual(queue.list(recipient).map((item) => item.text), ["later"]);
  assert.equal(queue.settle({ recipientId: recipient, runId: started.runId, status: "completed" }), true);
  assert.equal(queue.beginNext(recipient).item.text, "later");
});

test("a pending acknowledgement retains the full frozen payload until confirmation or rejection", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-a");
  const payload = { text: "pending", images: [{ path: "/tmp/pending.png", size: 21 }], quotes: [{ id: "q-2", text: "quote" }] };
  const item = queue.enqueue(recipient, payload);
  queue.enqueue(recipient, { text: "later" });
  const started = queue.beginNext(recipient);
  assert.equal(queue.accept(recipient, started.runId, { disposition: "pending" }), true);
  assert.deepEqual(queue.list(recipient)[0], item);
  assert.equal(queue.edit(recipient, item.id, { text: "changed" }), null);
  assert.equal(queue.remove(recipient, item.id), false);
  assert.equal(queue.beginNext(recipient), null);
  assert.equal(queue.confirm(recipient, started.runId, { waiting: true, reason: "approval" }), true);
  assert.equal(queue.accept(recipient, started.runId, { disposition: "pending" }), true, "a late pending ack cannot undo a confirmed echo");
  assert.deepEqual(queue.list(recipient).map((entry) => entry.text), ["later"]);
  assert.equal(queue.settle({ recipientId: recipient, runId: started.runId, status: "completed" }), true);
  assert.equal(queue.beginNext(recipient).item.text, "later");
});

test("an empty stopped recipient has no stale pause that blocks the next ordinary send", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-a");
  const item = queue.enqueue(recipient, { text: "already submitted" });
  const started = queue.beginNext(recipient);
  queue.accept(recipient, started.runId);
  assert.equal(queue.settle({ recipientId: recipient, runId: started.runId, status: "stopped" }), true);
  assert.deepEqual(queue.stateFor(recipient), { items: [], active: null, paused: null, editing: null });
  assert.equal(planSendAdmission({ busy: false, hasPending: false, active: false }), "send");
  assert.ok(item.id);
});

test("Primary Chat settlement uses the final item, ignores old tool failures, and respects stop/error/waiting", () => {
  const baseItemIds = new Set(["old-answer"]);
  const old = { id: "old-answer", kind: "assistant", stopReason: "settled" };
  const failedTool = { id: "tool-failure", kind: "assistant", stopReason: "error" };
  const tail = { id: "tail-answer", kind: "assistant", stopReason: "settled" };
  const final = (items) => turnEvents.evidence(items, { baseIds: baseItemIds }).final;
  assert.equal(turnEvents.decideTurn({ phase: "idle", busySeen: true, accepted: true, final: final([old]) }).status, "completed");
  assert.equal(turnEvents.decideTurn({ phase: "idle", final: final([old, failedTool, tail]) }).status, "completed");
  assert.equal(turnEvents.decideTurn({ phase: "idle", final: final([old, { id: "aborted", kind: "assistant", stopReason: "aborted" }]) }).status, "stopped");
  assert.equal(turnEvents.decideTurn({ phase: "idle", accepted: true, final: final([old, { id: "error", kind: "assistant", stopReason: "error" }]) }).status, "failed");
  assert.equal(turnEvents.decideTurn({ phase: "idle", busySeen: true, accepted: true, waiting: true, final: final([old]) }).status, null);
  assert.equal(turnEvents.decideTurn({ phase: "idle", final: final([old]) }).status, null, "a repeated idle snapshot cannot finish an old run");
});

test("queue rows can be edited, removed, and moved to front only within their recipient", () => {
  const { queue } = queueHarness();
  const one = primaryRecipientId("chat-one");
  const two = primaryRecipientId("chat-two");
  const a = queue.enqueue(one, { text: "a", images: [{ path: "/a.png" }] });
  const b = queue.enqueue(one, { text: "b" });
  const c = queue.enqueue(two, { text: "c" });
  assert.equal(queue.edit(one, a.id, { text: "edited", images: [] }).text, "edited");
  assert.equal(queue.moveToFront(one, b.id), true);
  assert.deepEqual(queue.list(one).map((item) => item.id), [b.id, a.id]);
  assert.equal(queue.remove(one, c.id), false);
  assert.equal(queue.remove(two, c.id), true);
});

test("an uncertain dispatch is locked and cannot be retried by repeated idle edges", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-a");
  const item = queue.enqueue(recipient, { text: "possibly delivered" });
  const started = queue.beginNext(recipient);
  assert.equal(queue.fail(recipient, started.runId, { status: "uncertain", uncertain: true }), true);
  assert.equal(queue.beginNext(recipient), null);
  assert.equal(queue.edit(recipient, item.id, { text: "edited" }), null);
  assert.equal(queue.remove(recipient, item.id), false);
  assert.equal(queue.settle({ recipientId: recipient, runId: "older-run", status: "completed" }), false);
});

test("uncertain delivery needs a run-scoped UI choice to retry or mark sent", async () => {
  const retryView = primaryView();
  const retryRecipient = retryView.primaryQueueRecipientId;
  const uncertain = retryView.sendQueue.enqueue(retryRecipient, { text: "possibly delivered" });
  retryView.sendQueue.enqueue(retryRecipient, { text: "after uncertain" });
  const attempt = retryView.sendQueue.beginNext(retryRecipient);
  retryView.sendQueue.fail(retryRecipient, attempt.runId, { status: "uncertain", uncertain: true });
  const idleCx = sendCx();
  retryView.observePrimaryQueue(idleCx);
  retryView.observePrimaryQueue(idleCx);
  await idleCx.flush();
  assert.equal(retryView.calls.length, 0, "idle snapshots do not retry an uncertain delivery");

  retryView.control(`pending:retry:${uncertain.id}:${attempt.runId}`, idleCx);
  await idleCx.flush();
  assert.deepEqual(retryView.calls.map((call) => call.args.text), ["possibly delivered"]);
  const retriedRunId = retryView.sendQueue.active(retryRecipient).runId;
  assert.notEqual(retriedRunId, attempt.runId);
  retryView.control(`pending:markSent:${uncertain.id}:${attempt.runId}`, idleCx);
  assert.equal(retryView.sendQueue.active(retryRecipient).runId, retriedRunId, "a stale control cannot settle the retried run");

  const sentView = primaryView();
  const sentRecipient = sentView.primaryQueueRecipientId;
  const delivered = sentView.sendQueue.enqueue(sentRecipient, { text: "already delivered" });
  sentView.sendQueue.enqueue(sentRecipient, { text: "after confirmed" });
  const uncertainRun = sentView.sendQueue.beginNext(sentRecipient);
  sentView.sendQueue.fail(sentRecipient, uncertainRun.runId, { status: "uncertain", uncertain: true });
  const sentCx = sendCx();
  sentView.control(`pending:markSent:${delivered.id}:${uncertainRun.runId}`, sentCx);
  await sentCx.flush();
  assert.deepEqual(sentView.calls.map((call) => call.args.text), ["after confirmed"], "Mark sent drains the next item without retransmitting the uncertain one");
});

test("editing a pending row removes it from the runnable FIFO until it is saved or canceled", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-a");
  const first = queue.enqueue(recipient, { text: "first" });
  const second = queue.enqueue(recipient, { text: "second" });
  assert.equal(queue.beginEdit(recipient, first.id).text, "first");
  assert.equal(queue.beginNext(recipient), null, "the recipient queue holds its order while an item is edited");
  assert.equal(queue.cancelEdit(recipient, first.id), true);
  assert.deepEqual(queue.list(recipient).map((item) => item.id), [first.id, second.id]);
  const ticket = queue.beginNext(recipient);
  queue.fail(recipient, ticket.runId, { status: "notTaken" });
  assert.equal(queue.resume(recipient), true);
  const editing = queue.beginEdit(recipient, first.id);
  assert.equal(queue.edit(recipient, first.id, { rawText: "edited" }).rawText, "edited");
  assert.deepEqual(queue.list(recipient).map((item) => item.id), [first.id, second.id]);
  assert.equal(editing.id, first.id);
});

test("the Primary Chat sender accepts an idle turn, queues a quick repeat, and repeated idle frames dispatch it once", async () => {
  const view = primaryView();
  const recipient = primaryRecipientId(view.chat);
  const firstCx = sendCx();
  view.composer.value = "first turn";
  view.send(firstCx);
  await firstCx.flush();
  const firstRunId = view.sendQueue.active(recipient).runId;
  assert.deepEqual(view.calls.map((call) => call.args.text), ["first turn"]);

  const secondCx = sendCx();
  view.composer.value = "quick repeat";
  view.send(secondCx);
  await secondCx.flush();
  assert.equal(view.calls.length, 1, "an active queue run prevents a quick repeat from racing directly to the host");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["quick repeat"]);

  const firstAnswer = [
    { id: "user-first", kind: "user", source: "composer", text: "first turn" },
    { id: "assistant-first", kind: "assistant", streaming: false, stopReason: "settled" },
  ];
  view.store.items = firstAnswer;
  view.store.state.items = firstAnswer;
  view.store.state.phase = "idle";
  const settledCx = sendCx();
  view.observePrimaryQueue(settledCx);
  await settledCx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["first turn", "quick repeat"]);
  const secondRunId = view.sendQueue.active(recipient).runId;
  assert.notEqual(secondRunId, firstRunId);
  view.observePrimaryQueue(settledCx);
  view.observePrimaryQueue(settledCx);
  await settledCx.flush();
  assert.equal(view.calls.length, 2, "repeated idle snapshots cannot duplicate the next queue item");
  view.recipientSettled({ recipientId: recipient, runId: firstRunId, status: "completed", external: true }, settledCx);
  assert.equal(view.sendQueue.active(recipient).runId, secondRunId,
    "a late external completion for the old run cannot settle the newly dispatched queue item");
  assert.equal(view.calls.length, 2);
});

test("a rebuilt Primary Chat observes and drains one shared queue head exactly once", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = primaryView({ backing });
  const ownerCx = sendCx();
  const recipient = primaryRecipientId(owner.chat);
  owner.composer.value = "owner turn";
  owner.send(ownerCx);
  await ownerCx.flush();
  const oldRunId = owner.sendQueue.active(recipient).runId;

  const user = { id: "owner-user", kind: "user", source: "composer", text: "owner turn" };
  owner.store.items = [user];
  owner.store.state.items = owner.store.items;
  owner.store.state.phase = "working";
  owner.observePrimaryQueue(ownerCx);
  owner.composer.value = "first queued";
  owner.send(ownerCx);
  await ownerCx.flush();
  owner.composer.value = "second queued";
  owner.send(ownerCx);
  await ownerCx.flush();
  owner.close();

  const replacement = primaryView({ backing, phase: "working" });
  const replacementCx = sendCx();
  replacement.store.items = [user];
  replacement.store.state.items = replacement.store.items;
  replacement.observePrimaryQueue(replacementCx, { snapshot: true });
  replacement.store.items = [user, { id: "owner-answer", kind: "assistant", streaming: false, stopReason: "settled" }];
  replacement.store.state.items = replacement.store.items;
  replacement.store.state.phase = "idle";
  replacement.observePrimaryQueue(replacementCx);
  await replacementCx.flush();
  replacement.observePrimaryQueue(replacementCx);
  await replacementCx.flush();

  assert.deepEqual(replacement.calls.map((call) => call.args.text), ["first queued"]);
  const replacementRunId = replacement.sendQueue.active(recipient).runId;
  assert.notEqual(replacementRunId, oldRunId);
  replacement.recipientSettled({ recipientId: recipient, runId: oldRunId, status: "completed", external: true }, replacementCx);
  assert.equal(replacement.sendQueue.active(recipient).runId, replacementRunId, "a stale callback cannot settle the replacement run");
  assert.deepEqual(replacement.sendQueue.list(recipient).map((item) => item.text), ["second queued"]);
});

test("a rebuilt Primary Chat recovers a stranded stopped edit without resuming the backlog", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = primaryView({ backing });
  owner.syncPrimaryQueueScope("session-A");
  const recipient = owner.primaryQueueRecipientId;
  const image = { path: "/attachments/old.png", size: 73 };
  const quote = { id: "reply:old", source: "Primary Agent", text: "old quote" };
  const before = owner.sendQueue.enqueue(recipient, { text: "older queued", route: "primary", ownerChatId: owner.chat });
  const editing = owner.sendQueue.enqueue(recipient, { text: "old waiting message", images: [image], quotes: [quote], route: "primary", ownerChatId: owner.chat });
  const after = owner.sendQueue.enqueue(recipient, { text: "newer queued", route: "primary", ownerChatId: owner.chat });
  assert.equal(owner.sendQueue.pause(recipient, "stopped"), true);
  assert.ok(owner.sendQueue.beginEdit(recipient, editing.id));
  owner.editingSendQueue = null;

  const view = primaryView({ backing });
  const cx = sendCx();
  view.composer.value = "draft typed in replacement view";
  view.syncPrimaryQueueScope("session-A");
  assert.equal(view.primaryQueueRecipientId, recipient);
  assert.equal(view.composer.value, "draft typed in replacement view", "binding does not overwrite a new composer draft");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.id), [before.id, editing.id, after.id]);
  assert.deepEqual(view.sendQueue.list(recipient)[1].images, [image]);
  assert.deepEqual(view.sendQueue.list(recipient)[1].quotes, [quote]);
  assert.equal(view.sendQueue.stateFor(recipient).editing, null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
  assert.deepEqual(view.calls, [], "restoring the view must not submit the paused backlog");

  view.composer.value = "fresh follow-up";
  view.composer.chips = [{ ...image }];
  view.composer.quotes = [{ ...quote }];
  assert.equal(view.send(cx), true, "a fresh message remains sendable beside an abandoned edit");
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["fresh follow-up\n\n--- Quote · Primary Agent · reply ---\nold quote\n--- End Quote ---"]);
  assert.deepEqual(view.calls[0].args.images, [image.path]);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.id), [before.id, editing.id, after.id]);
  assert.equal(view.sendQueue.stateFor(recipient).editing, null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
  assert.equal(view.composer.value, "");

  const freshUser = { id: "fresh-followup-user", kind: "user", source: "composer", text: "fresh follow-up" };
  view.store.items = [freshUser];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  view.store.items = [freshUser, { id: "fresh-followup-answer", kind: "assistant", streaming: false, stopReason: "settled" }];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(view.sendQueue.active(recipient), null);
  assert.deepEqual(view.calls.map((call) => call.args.text), ["fresh follow-up\n\n--- Quote · Primary Agent · reply ---\nold quote\n--- End Quote ---"], "settling the fresh follow-up still does not drain the stopped backlog");

  view.pendingQueueControl("continue", before.id, cx);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), [
    "fresh follow-up\n\n--- Quote · Primary Agent · reply ---\nold quote\n--- End Quote ---",
    "older queued",
  ]);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.id), [editing.id, after.id]);
});

test("a running Primary Chat can recover a shared stopped edit when its local edit handle was lost", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing });
  const recipient = view.primaryQueueRecipientId;
  const item = view.sendQueue.enqueue(recipient, { text: "stranded edit", route: "primary", ownerChatId: view.chat });
  view.sendQueue.pause(recipient, "stopped");
  view.sendQueue.beginEdit(recipient, item.id);
  view.editingSendQueue = null;
  view.composer.value = "new message";
  const cx = sendCx();
  assert.equal(view.send(cx), true);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["new message"]);
  assert.deepEqual(view.sendQueue.list(recipient).map((queued) => queued.id), [item.id]);
  assert.equal(view.sendQueue.stateFor(recipient).editing, null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
});

test("a fresh stopped follow-up does not take another recipient's active edit", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing });
  const recipient = view.primaryQueueRecipientId;
  const otherRecipient = primaryRecipientId("other-chat");
  const pending = view.sendQueue.enqueue(otherRecipient, { text: "owned elsewhere", route: "primary", ownerChatId: "other-chat" });
  view.sendQueue.pause(otherRecipient, "stopped");
  assert.ok(view.sendQueue.beginEdit(otherRecipient, pending.id));
  view.sendQueue.enqueue(recipient, { text: "old backlog", route: "primary", ownerChatId: view.chat });
  view.sendQueue.pause(recipient, "stopped");
  view.composer.value = "fresh message";
  const cx = sendCx();
  assert.equal(view.send(cx), true);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["fresh message"]);
  assert.equal(view.sendQueue.stateFor(otherRecipient).editing.item.id, pending.id);
  assert.equal(view.sendQueue.stateFor(otherRecipient).paused.status, "stopped");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["old backlog"]);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
});

test("a blocked stopped follow-up preserves the composer and never takes another recipient's edit", () => {
  const view = primaryView();
  const recipient = view.primaryQueueRecipientId;
  const otherRecipient = delegatedRecipientId("other-session");
  const local = view.sendQueue.enqueue(recipient, { text: "stopped primary edit", route: "primary", ownerChatId: view.chat });
  view.sendQueue.pause(recipient, "stopped");
  view.sendQueue.beginEdit(recipient, local.id);
  view.editingSendQueue = { recipientId: recipient, id: local.id, route: "primary", target: null };
  const other = view.sendQueue.enqueue(otherRecipient, { text: "delegated edit", route: "delegated", ownerChatId: view.chat });
  view.sendQueue.pause(otherRecipient, "stopped");
  view.sendQueue.beginEdit(otherRecipient, other.id);
  view.composer.value = "keep this unsent draft";
  const cx = sendCx();
  const input = { recipientId: recipient, route: "primary", text: "keep this unsent draft", cx };

  assert.equal(view.admitSend(input), false);
  assert.equal(view.composer.value, "keep this unsent draft");
  assert.match(view.flashes.at(-1), /queued edit/);
  assert.equal(view.sendQueue.stateFor(recipient).editing.item.id, local.id);
  assert.equal(view.sendQueue.stateFor(otherRecipient).editing.item.id, other.id);
  assert.deepEqual(view.calls, []);
  assert.throws(() => view.admitSend({ ...input, recipientId: otherRecipient, route: "delegated", composerCleared: true }), /queued edit/);
  assert.equal(view.sendQueue.stateFor(recipient).editing.item.id, local.id);
  assert.equal(view.sendQueue.stateFor(otherRecipient).editing.item.id, other.id);
  assert.deepEqual(view.calls, []);
});

test("a handled primary acknowledgement drains the next prompt", async () => {
  let resolveFirst;
  const view = primaryView({ request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : ({ disposition: "started" }) });
  const recipient = primaryRecipientId(view.chat);
  const cx = sendCx();
  view.composer.value = "handled builtin";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  view.composer.value = "queued behind handled";
  view.send(cx);
  await Promise.resolve();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["handled builtin"]);

  resolveFirst({ disposition: "handled" });
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["handled builtin", "queued behind handled"]);
  assert.equal(view.sendQueue.list(recipient).length, 0);
});

test("a fresh send bypasses an old stopped backlog; Continue drains only its first item", async () => {
  const view = primaryView();
  const recipient = primaryRecipientId(view.chat);
  const startCx = sendCx();
  view.composer.value = "active turn";
  view.send(startCx);
  await startCx.flush();
  const stoppedRunId = view.sendQueue.active(recipient).runId;
  const firstOld = view.sendQueue.enqueue(recipient, { text: "old backlog one" });
  view.sendQueue.enqueue(recipient, { text: "old backlog two" });
  const activeUser = { id: "active-user", kind: "user", source: "composer", text: "active turn" };
  view.store.items = [activeUser];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(startCx);
  view.abort(startCx);
  view.store.items = [activeUser, { id: "active-aborted", kind: "assistant", streaming: false, stopReason: "aborted" }];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(startCx);
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
  assert.ok(stoppedRunId);

  view.composer.value = "fresh after stop";
  view.send(startCx);
  await startCx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["active turn", "fresh after stop"]);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["old backlog one", "old backlog two"]);

  view.store.items = [
    ...view.store.items,
    { id: "fresh-user", kind: "user", source: "composer", text: "fresh after stop" },
    { id: "fresh-answer", kind: "assistant", streaming: false, stopReason: "settled" },
  ];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(startCx);
  await startCx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["active turn", "fresh after stop"], "fresh completion does not drain stopped backlog");

  view.pendingQueueControl("continue", firstOld.id, startCx);
  await startCx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["active turn", "fresh after stop", "old backlog one"]);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["old backlog two"]);
});

test("a stopped pending acknowledgement can be retried without unpausing its older backlog", async () => {
  const view = primaryView({ request: ({ calls }) => ({ disposition: calls.length === 1 ? "pending" : "started" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "pending prompt";
  view.send(cx);
  await cx.flush();
  const pendingRun = view.sendQueue.active(recipient);
  assert.equal(pendingRun.phase, "waiting");
  const backlog = view.sendQueue.enqueue(recipient, { text: "older backlog" });

  view.store.state.phase = "working";
  view.abort(cx);
  view.store.state.phase = "idle";
  view.store.items = [];
  view.store.state.items = [];
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient)?.phase, "uncertain", "Stop without host echo keeps the pending prompt recoverable");
  const uncertainRun = view.sendQueue.active(recipient).runId;
  const uncertainItem = view.sendQueue.list(recipient).find((item) => item.text === "pending prompt");
  assert.ok(uncertainItem);

  view.control(`pending:retry:${uncertainItem.id}:${uncertainRun}`, cx);
  await cx.flush();
  const retryRun = view.sendQueue.active(recipient);
  assert.notEqual(retryRun?.runId, uncertainRun);
  assert.equal(retryRun?.phase, "running");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.id), [backlog.id]);

  view.store.items = [
    { id: "retry-user-1", kind: "user", source: "composer", text: "pending prompt" },
    { id: "retry-answer-1", kind: "assistant", streaming: false, stopReason: "settled" },
  ];
  view.store.state.items = view.store.items;
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped", "resolving the pending prompt does not resume the prior backlog");
  assert.deepEqual(view.calls.map((call) => call.args.text), ["pending prompt", "pending prompt"]);

  view.control(`pending:continue:${backlog.id}`, cx);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["pending prompt", "pending prompt", "older backlog"]);
});

test("Primary Session scope hides another session's queue and rejects stale item controls", () => {
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing });
  const legacyRecipient = primaryRecipientId(view.chat);
  const image = { path: "/attachments/a.png", size: 37 };
  const itemA = view.sendQueue.enqueue(legacyRecipient, {
    text: "only in session A", images: [image], route: "primary", ownerChatId: view.chat,
  });
  view.syncPrimaryQueueScope("session-A");
  const recipientA = view.primaryQueueRecipientId;
  assert.deepEqual(view.sendQueue.list(recipientA).map((item) => item.id), [itemA.id], "initial null-to-file binding preserves the existing Primary Chat queue");
  assert.deepEqual(view.pendingQueueRows().map(({ item }) => item.id), [itemA.id]);

  view.syncPrimaryQueueScope("session-B");
  const recipientB = view.primaryQueueRecipientId;
  assert.notEqual(recipientB, recipientA);
  assert.deepEqual(view.pendingQueueRows(), [], "session B does not show session A's queue rows");
  view.pendingQueueControl("remove", itemA.id, sendCx());
  assert.equal(view.sendQueue.list(recipientA)[0].id, itemA.id, "a stale A row control cannot mutate its queue while B is active");

  const itemB = view.sendQueue.enqueue(recipientB, { text: "only in session B", route: "primary", ownerChatId: view.chat });
  view.syncPrimaryQueueScope("session-A");
  assert.equal(view.primaryQueueRecipientId, recipientA);
  assert.deepEqual(view.pendingQueueRows().map(({ item }) => item.id), [itemA.id]);
  assert.deepEqual(view.sendQueue.list(recipientA)[0].images, [image]);
  assert.notEqual(itemA.id, itemB.id);
});

test("a first Primary Session binding keeps an active queue edit cancellable and saveable", () => {
  const backing = { value: { version: 1, recipients: {} } };
  const cancelView = primaryView({ backing });
  const legacyRecipient = cancelView.primaryQueueRecipientId;
  const image = { path: "/attachments/edit.png", size: 73 };
  const item = cancelView.sendQueue.enqueue(legacyRecipient, {
    text: "original with image", images: [image], route: "primary", ownerChatId: cancelView.chat,
  });
  cancelView.toComposer = (text, images = []) => { cancelView.composer.value = text; cancelView.composer.chips = images.map((entry) => ({ ...entry })); };
  const cancelCx = sendCx();

  cancelView.pendingQueueControl("edit", item.id, cancelCx);
  assert.equal(cancelView.editingSendQueue.recipientId, legacyRecipient);
  cancelView.syncPrimaryQueueScope("session-A");
  const recipientA = cancelView.primaryQueueRecipientId;
  assert.equal(cancelView.editingSendQueue.recipientId, recipientA, "the view edit follows the coordinator's migrated edit entry");
  assert.equal(cancelView.cancelSendQueueEdit(cancelCx), true);
  assert.equal(cancelView.sendQueue.list(recipientA)[0].id, item.id, "cancel restores the exact item after first binding");

  const saveView = primaryView({ backing: { value: { version: 1, recipients: {} } } });
  const saveLegacyRecipient = saveView.primaryQueueRecipientId;
  const savedItem = saveView.sendQueue.enqueue(saveLegacyRecipient, {
    text: "original with image", images: [image], route: "primary", ownerChatId: saveView.chat,
  });
  saveView.toComposer = (text, images = []) => { saveView.composer.value = text; saveView.composer.chips = images.map((entry) => ({ ...entry })); };
  const saveCx = sendCx();
  saveView.pendingQueueControl("edit", savedItem.id, saveCx);
  saveView.syncPrimaryQueueScope("session-A");
  const saveRecipientA = saveView.primaryQueueRecipientId;
  assert.equal(saveView.editingSendQueue.recipientId, saveRecipientA);
  saveView.store.state.phase = "working";
  saveView.composer.value = "saved after binding";
  assert.equal(saveView.send(saveCx), true);
  assert.equal(saveView.sendQueue.list(saveRecipientA)[0].text, "saved after binding");
  assert.deepEqual(saveView.sendQueue.list(saveRecipientA)[0].images, [image]);

  saveView.pendingQueueControl("edit", savedItem.id, saveCx);
  assert.ok(saveView.editingSendQueue);
  saveView.syncPrimaryQueueScope("session-B");
  assert.equal(saveView.editingSendQueue, null, "a real session switch cancels the active edit safely");
  assert.equal(saveView.composer.value, "", "switching session clears the edited prompt and attachment references");
  assert.deepEqual(saveView.pendingQueueRows(), [], "session B cannot see A's restored edit");
  saveView.syncPrimaryQueueScope("session-A");
  assert.deepEqual(saveView.pendingQueueRows().map(({ item: row }) => row.id), [savedItem.id]);
  assert.deepEqual(saveView.sendQueue.list(saveRecipientA)[0].images, [image]);
});

test("a late handled acknowledgement from Primary Session A cannot settle or drain session B", async () => {
  let resolveA;
  const view = primaryView({ request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveA = resolve; })
    : ({ disposition: "started" }) });
  const cx = sendCx();
  view.syncPrimaryQueueScope("session-A");
  const recipientA = view.primaryQueueRecipientId;
  view.composer.value = "A active";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  view.composer.value = "A backlog";
  view.send(cx);
  await Promise.resolve();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["A active"]);

  view.syncPrimaryQueueScope("session-B");
  const recipientB = view.primaryQueueRecipientId;
  view.composer.value = "B active";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const runB = view.sendQueue.active(recipientB).runId;
  assert.deepEqual(view.calls.map((call) => call.args.text), ["A active", "B active"]);

  resolveA({ disposition: "handled" });
  await cx.flush();
  assert.equal(view.sendQueue.active(recipientB).runId, runB, "A's late ACK cannot settle B's active run");
  assert.deepEqual(view.sendQueue.list(recipientA).map((item) => item.text), ["A backlog"]);
  assert.deepEqual(view.calls.map((call) => call.args.text), ["A active", "B active"], "A backlog never dispatches into B");

  view.syncPrimaryQueueScope("session-A");
  view.observePrimaryQueue(cx, { scopeChanged: true });
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["A active", "B active", "A backlog"], "returning to A drains its idle queue head once");
  assert.equal(view.sendQueue.active(recipientB).runId, runB, "returning to A does not settle B's active run");
  assert.deepEqual(view.sendQueue.list(recipientA), []);
});

test("a handled acknowledgement captured before first session binding drains the preserved queue", async () => {
  let resolveFirst;
  const view = primaryView({ request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : ({ disposition: "started" }) });
  const cx = sendCx();
  const legacyRecipient = view.primaryQueueRecipientId;
  view.composer.value = "before first file";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  view.composer.value = "queue head preserved by bind";
  view.send(cx);
  await Promise.resolve();
  view.syncPrimaryQueueScope("session-A");
  const scopedRecipient = view.primaryQueueRecipientId;
  assert.notEqual(scopedRecipient, legacyRecipient);

  resolveFirst({ disposition: "handled" });
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["before first file", "queue head preserved by bind"]);
  assert.equal(view.sendQueue.list(scopedRecipient).length, 0);
});

test("a NotTaken failure captured before first session binding restores its payload into the bound recipient", async () => {
  let rejectFirst;
  const view = primaryView({ request: () => new Promise((_resolve, reject) => { rejectFirst = reject; }) });
  const cx = sendCx();
  const legacyRecipient = view.primaryQueueRecipientId;
  view.composer.value = "before first file";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const runId = view.sendQueue.active(legacyRecipient).runId;

  const echo = { id: "first-bind-user", kind: "user", source: "composer", text: "before first file" };
  view.store.items = [echo];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(legacyRecipient)?.accepted, true, "the optimistic user echo confirms the send");
  view.syncPrimaryQueueScope("session-A");
  const scopedRecipient = view.primaryQueueRecipientId;
  assert.equal(view.sendQueue.active(scopedRecipient)?.runId, runId);

  rejectFirst(new NotTaken("host returned the prompt"));
  await cx.flush();
  assert.equal(view.sendQueue.active(scopedRecipient), null);
  assert.equal(view.sendQueue.stateFor(scopedRecipient).paused.status, "notTaken");
  assert.deepEqual(view.sendQueue.list(scopedRecipient).map((item) => ({ text: item.text, recipientId: item.recipientId })), [
    { text: "before first file", recipientId: scopedRecipient },
  ]);
  assert.deepEqual(view.pendingQueueRows().map(({ item }) => item.text), ["before first file"]);
  assert.equal(view.primaryQueueAttempt, null, "the bound run's local attempt is cleaned up");
  assert.match(view.flashes.at(-1) ?? "", /Queue paused · host returned the prompt/, "the active bound view receives the failure notice");
});

test("a rebuilt idle Primary Chat releases an accepted run with no backlog before a fresh send", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = primaryView({ backing });
  const ownerCx = sendCx();
  const recipient = primaryRecipientId(owner.chat);
  owner.composer.value = "owner turn";
  owner.send(ownerCx);
  await ownerCx.flush();
  const oldRunId = owner.sendQueue.active(recipient).runId;
  owner.store.state.phase = "working";
  owner.observePrimaryQueue(ownerCx);
  owner.close();

  const replacement = primaryView({ backing, phase: "idle" });
  const replacementCx = sendCx();
  replacement.observePrimaryQueue(replacementCx, { snapshot: true });
  replacement.composer.value = "fresh after reopen";
  replacement.send(replacementCx);
  await replacementCx.flush();
  assert.deepEqual(replacement.calls.map((call) => call.args.text), ["fresh after reopen"]);
  assert.notEqual(replacement.sendQueue.active(recipient)?.runId, oldRunId);
});

test("an ordinary idle patch cannot settle a just-started turn before working is observed", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = primaryView({ backing });
  const ownerCx = sendCx();
  const recipient = primaryRecipientId(owner.chat);
  owner.composer.value = "just started";
  owner.send(ownerCx);
  await ownerCx.flush();
  const oldRunId = owner.sendQueue.active(recipient).runId;
  const pending = owner.sendQueue.enqueue(recipient, { text: "wait for real completion" });

  const otherView = primaryView({ backing, phase: "idle" });
  const otherCx = sendCx();
  otherView.observePrimaryQueue(otherCx);
  await otherCx.flush();
  assert.equal(otherView.calls.length, 0, "an ordinary idle patch is not a fresh lifecycle snapshot");
  assert.equal(otherView.sendQueue.active(recipient).runId, oldRunId);
  assert.deepEqual(otherView.sendQueue.list(recipient).map((item) => item.id), [pending.id]);
});

test("a rebuilt idle snapshot preserves stop or failure evidence and requires Continue for backlog", async () => {
  for (const scenario of [
    { name: "aborted", stopReason: "aborted", phase: "idle", expected: "stopped", requestStop: false, drain: false },
    { name: "error", stopReason: "error", phase: "error", expected: "failed", requestStop: false, drain: false },
    { name: "requested stop without tail", stopReason: null, phase: "idle", expected: "stopped", requestStop: true, drain: false },
    { name: "settled after historical and nested errors", stopReason: "settled", phase: "idle", expected: "completed", requestStop: false, drain: true },
  ]) {
    const backing = { value: { version: 1, recipients: {} } };
    const owner = primaryView({ backing });
    const ownerCx = sendCx();
    const recipient = owner.primaryQueueRecipientId;
    owner.composer.value = `${scenario.name} active`;
    owner.send(ownerCx);
    await ownerCx.flush();
    const user = { id: `user-${scenario.name}`, kind: "user", source: "composer", text: `${scenario.name} active` };
    owner.store.items = [user];
    owner.store.state.items = owner.store.items;
    owner.store.state.phase = "working";
    owner.observePrimaryQueue(ownerCx);
    const queued = owner.sendQueue.enqueue(recipient, { text: `${scenario.name} backlog` });
    if (scenario.requestStop) owner.abort(ownerCx);
    owner.close();

    const replacement = primaryView({ backing, phase: scenario.phase });
    const replacementCx = sendCx();
    replacement.store.items = scenario.stopReason
      ? [
        user,
        { id: `old-aborted-${scenario.name}`, kind: "assistant", streaming: false, stopReason: "aborted" },
        { id: `final-${scenario.name}`, kind: "assistant", streaming: false, stopReason: scenario.stopReason },
        { id: `nested-error-${scenario.name}`, parent: "agent-1", kind: "assistant", streaming: false, stopReason: "error" },
      ]
      : [user];
    replacement.store.state.items = replacement.store.items;
    if (scenario.phase === "error") replacement.store.state.error = new Error("replayed error");
    replacement.observePrimaryQueue(replacementCx, { snapshot: true });
    await replacementCx.flush();

    if (scenario.drain) {
      assert.deepEqual(replacement.calls.map((call) => call.args.text), [`${scenario.name} backlog`], "only the latest top-level settled turn drains");
      assert.ok(replacement.sendQueue.active(recipient)?.runId);
    } else {
      assert.equal(replacement.calls.length, 0, `${scenario.name} evidence must not auto-send backlog`);
      assert.equal(replacement.sendQueue.active(recipient), null);
      assert.equal(replacement.sendQueue.stateFor(recipient).paused.status, scenario.expected);
      assert.deepEqual(replacement.sendQueue.list(recipient).map((item) => item.id), [queued.id]);
      replacement.control(`pending:continue:${queued.id}`, replacementCx);
      await replacementCx.flush();
      assert.deepEqual(replacement.calls.map((call) => call.args.text), [`${scenario.name} backlog`]);
    }
  }
});

test("a restored busy Primary Chat queues behind its ambient round and drains only after idle", async () => {
  const view = primaryView({ phase: "working", steer: true });
  const recipient = primaryRecipientId(view.chat);
  const cx = sendCx();
  view.composer.value = "after restored turn";
  view.send(cx);
  await cx.flush();
  assert.equal(view.calls.length, 0, "ordinary Enter does not steer even when the runtime supports it");
  const ambientRunId = view.sendQueue.active(recipient).runId;
  assert.equal(view.sendQueue.active(recipient).observed, true);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["after restored turn"]);

  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["after restored turn"]);
  assert.notEqual(view.sendQueue.active(recipient).runId, ambientRunId);
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(view.calls.length, 1);
});

test("a host echo wins over a late pending ACK and a denied waiting round pauses later messages", async () => {
  let resolveFirst;
  const view = primaryView({ request: () => new Promise((resolve) => { resolveFirst = resolve; }) });
  const recipient = primaryRecipientId(view.chat);
  const firstCx = sendCx();
  view.composer.value = "approval prompt";
  view.send(firstCx);
  await Promise.resolve();
  await Promise.resolve();
  const runId = view.sendQueue.active(recipient).runId;

  const secondCx = sendCx();
  view.composer.value = "after approval";
  view.send(secondCx);
  await secondCx.flush();
  assert.equal(view.calls.length, 1);

  const echoed = [{ id: "user-approval", kind: "user", source: "composer", text: "approval prompt" }];
  view.store.items = echoed;
  view.store.state.items = echoed;
  view.store.state.phase = "working";
  view.store.state.dialogsPending = true;
  view.observePrimaryQueue(firstCx);
  assert.equal(view.sendQueue.active(recipient).runId, runId);
  assert.equal(view.sendQueue.active(recipient).accepted, true);
  assert.equal(view.sendQueue.active(recipient).phase, "waiting");

  resolveFirst({ disposition: "pending" });
  await firstCx.flush();
  assert.equal(view.sendQueue.active(recipient).accepted, true, "a late pending ACK cannot undo the observed echo");
  assert.equal(view.sendQueue.active(recipient).phase, "waiting");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["after approval"]);

  view.store.state.dialogsPending = false;
  view.store.state.phase = "idle";
  const denied = [...echoed, { id: "assistant-denied", kind: "assistant", streaming: false, stopReason: "aborted" }];
  view.store.items = denied;
  view.store.state.items = denied;
  view.observePrimaryQueue(firstCx);
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["after approval"]);
  assert.equal(view.calls.length, 1, "a rejected confirmation cannot auto-send the next message");
});

test("only explicit Send now steers, and a rejected steer restores the prior Primary round", async () => {
  const view = primaryView({ phase: "working", steer: true, request: async () => { throw new NotTaken("not taken"); } });
  const recipient = primaryRecipientId(view.chat);
  const cx = sendCx();
  view.composer.value = "steer attempt";
  view.send(cx, "auto", { sendNow: true });
  await cx.flush();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].args.mode, "auto", "the explicit action alone uses the steer path");
  const active = view.sendQueue.active(recipient);
  assert.equal(active?.observed, true, "the ambient round is restored after a rejected steer");
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "notTaken");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["steer attempt"]);
  assert.equal(view.primaryQueueAttempt?.runId, active.runId);
});

function childView(backing, { peekMode = true, ...options } = {}) {
  const chat = "sub-session";
  return Object.assign(primaryView({ backing, ...options }), {
    chat, queueOwnerChatId: chat, sub: { address: "agent-terminal" }, peekMode,
    peekRecipientId: delegatedRecipientId(chat),
    peekRecipientTarget: { kind: "session", sessionId: chat, provider: "myflicker", label: "myflicker" },
  });
}

function finishedChildTurn(view, stopReason = "stop") {
  view.store.items = view.store.state.items = [
    { id: "previous-user", kind: "user", source: "composer", text: "previous" },
    { id: "previous-answer", kind: "assistant", streaming: false, stopReason },
  ];
}

test("a reopened Peek releases a previously accepted turn and dispatches only one pending head across views", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const peek = childView(backing);
  const recipient = peek.peekRecipientId;
  const queue = peek.sendQueue;
  const enqueue = (text) => queue.enqueue(recipient, { route: "delegated", target: peek.peekRecipientTarget, text });
  // Persisted before Peek recorded a transcript boundary, including a previous Send now.
  enqueue("first");
  queue.accept(recipient, queue.beginNext(recipient).runId);
  const previous = enqueue("previous");
  queue.accept(recipient, queue.beginSteer(recipient, previous.id).runId);
  const pending = enqueue("resume here");
  const tail = enqueue("wait for next completion");
  const other = delegatedRecipientId("other-session");
  const untouched = queue.enqueue(other, { text: "another recipient" });
  const cx = sendCx();
  finishedChildTurn(peek);
  peek.observePrimaryQueue(cx);
  assert.equal(queue.active(recipient).itemId, previous.id, "an idle patch alone cannot settle another view's turn");
  peek.observePrimaryQueue(cx, { snapshot: true });
  peek.observePrimaryQueue(cx, { snapshot: true });
  await cx.flush();
  assert.deepEqual(peek.calls.map(({ args }) => args), [{ text: "resume here", mode: "followUp" }]);
  assert.equal(queue.active(recipient).itemId, pending.id);
  peek.close();

  const tab = childView(backing, { peekMode: false });
  finishedChildTurn(tab);
  tab.observePrimaryQueue(cx, { snapshot: true });
  await cx.flush();
  assert.equal(tab.calls.length, 0, "the same snapshot cannot release the new head before it starts working");
  assert.equal(queue.active(recipient).itemId, pending.id);
  assert.deepEqual(queue.list(recipient).map((item) => item.id), [tail.id]);
  tab.store.items.push({ id: "next-user", kind: "user", source: "composer", text: pending.text },
    { id: "next-answer", kind: "assistant", streaming: false, stopReason: "stop" });
  tab.observePrimaryQueue(cx, { snapshot: true });
  await cx.flush();
  assert.deepEqual(tab.calls.map(({ args }) => args.text), [tail.text]);
  assert.deepEqual(queue.list(other), [untouched]);
});

test("a child reopened after completion with no backlog sends a fresh message immediately", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = childView(backing);
  const cx = sendCx();
  owner.composer.value = "previous";
  owner.send(cx);
  await cx.flush();
  owner.close();
  const peek = childView(backing);
  finishedChildTurn(peek);
  peek.observePrimaryQueue(cx, { snapshot: true });
  peek.composer.value = "fresh after reopen";
  peek.send(cx);
  await cx.flush();
  assert.deepEqual(peek.calls.map(({ args }) => args.text), ["fresh after reopen"]);
});

test("a reopened Peek preserves the backlog on Stop, failure, pending approval or unconfirmed delivery", async () => {
  for (const scenario of [
    { stopReason: "aborted", paused: "stopped" },
    { stopReason: "error", paused: "failed" },
    { notice: true, paused: "failed" },
    { uncertain: true, paused: "uncertain" },
    { dispatching: true }, { dialog: true }, { disposition: "queued" }, { disposition: "pending" },
    { held: true }, { unfinished: true },
  ]) {
    const peek = childView();
    const recipient = peek.peekRecipientId;
    const queue = peek.sendQueue;
    queue.enqueue(recipient, { text: "previous" });
    const { runId } = queue.beginNext(recipient);
    if (scenario.uncertain) queue.fail(recipient, runId, { uncertain: true });
    else if (!scenario.dispatching) queue.accept(recipient, runId, { disposition: scenario.disposition });
    const pending = queue.enqueue(recipient, { text: "do not send" });
    const cx = sendCx();
    finishedChildTurn(peek, scenario.stopReason);
    if (scenario.dialog) peek.store.state.dialog = { method: "permission" };
    if (scenario.held) peek.store.held = true;
    if (scenario.unfinished) peek.store.items.at(-1).streaming = true;
    if (scenario.notice) peek.store.items.push({ id: "failed", kind: "notice", level: "error", source: "host" });
    peek.observePrimaryQueue(cx, { snapshot: true });
    await cx.flush();
    assert.equal(peek.calls.length, 0);
    assert.equal(queue.list(recipient).at(-1).id, pending.id);
    assert.equal(queue.stateFor(recipient).paused?.status, scenario.paused);
    if (!scenario.paused || scenario.uncertain) assert.equal(queue.active(recipient).runId, runId);
    else assert.equal(queue.active(recipient), null);
  }
});

test("an independent subagent Connection observes its round and drains its own shared recipient queue", async () => {
  const view = childView(undefined, { phase: "working", peekMode: false });
  const recipient = view.peekRecipientId;
  const cx = sendCx();
  view.composer.value = "sent from independent tab";
  view.send(cx);
  await cx.flush();
  assert.equal(view.calls.length, 0, "the local Connection waits for its restored turn to finish");
  assert.equal(view.sendQueue.active(recipient).observed, true);

  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].args.text, "sent from independent tab");
  const localRunId = view.sendQueue.active(recipient).runId;
  assert.notEqual(localRunId, null);

  const user = { id: "sub-user", kind: "user", source: "composer", text: "sent from independent tab" };
  view.store.items = [user];
  view.store.state.items = [user];
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  const answer = [user, { id: "sub-answer", kind: "assistant", streaming: false, stopReason: "settled" }];
  view.store.items = answer;
  view.store.state.items = answer;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(view.sendQueue.active(recipient), null, "the subagent's Connection settles its own queue run");
});

test("closing a view restores only its own queued edit; a later owner completion drains the original FIFO", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const owner = primaryView({ backing });
  const recipient = delegatedRecipientId("session-edit");
  const target = { kind: "session", sessionId: "session-edit", provider: "codex", label: "Codex #1" };
  const first = owner.sendQueue.enqueue(recipient, { text: "current turn", target, route: "delegated", ownerChatId: owner.chat });
  const active = owner.sendQueue.beginNext(recipient);
  owner.sendQueue.accept(recipient, active.runId);
  const pending = owner.sendQueue.enqueue(recipient, { text: "original queued text", target, route: "delegated", ownerChatId: owner.chat });

  const peek = primaryView({ backing });
  const edited = peek.sendQueue.beginEdit(recipient, pending.id);
  peek.editingSendQueue = { recipientId: recipient, id: edited.id, route: "delegated", target };
  peek.composer.value = "unsaved changes";
  const other = primaryView({ backing });
  other.close();
  assert.equal(peek.sendQueue.stateFor(recipient).editing.item.id, pending.id, "closing another view does not cancel this edit");

  peek.close();
  assert.deepEqual(owner.sendQueue.list(recipient).map((item) => [item.id, item.text]), [[pending.id, "original queued text"]]);
  assert.equal(first.id, active.item.id);
  owner.delegation = {
    recipientState: () => ({ busy: false, waiting: false, capabilities: { steer: false } }),
    dispatch: async (args) => { owner.dispatched = [...(owner.dispatched ?? []), args]; return { status: "running" }; },
  };
  const cx = sendCx();
  owner.recipientSettled({ recipientId: recipient, runId: active.runId, status: "completed" }, cx);
  await cx.flush();
  assert.equal(owner.dispatched.length, 1);
  assert.equal(owner.dispatched[0].text, "original queued text");
  assert.equal(owner.dispatched[0].target.sessionId, target.sessionId);
});

test("a second queue edit cannot replace the first view's active edit", () => {
  const view = primaryView();
  const recipient = primaryRecipientId(view.chat);
  const first = view.sendQueue.enqueue(recipient, { text: "first" });
  const second = view.sendQueue.enqueue(recipient, { text: "second" });
  view.sendQueue.beginEdit(recipient, first.id);
  view.editingSendQueue = { recipientId: recipient, id: first.id, route: "primary", target: null };
  view.pendingQueueControl("edit", second.id, sendCx());
  assert.equal(view.sendQueue.stateFor(recipient).editing.item.id, first.id);
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.id), [second.id]);
  assert.match(view.flashes.at(-1), /Save or cancel/);
});

test("editing cannot change the queued recipient or add a delegation route to a Primary item", () => {
  const view = primaryView();
  const primary = primaryRecipientId(view.chat);
  const primaryItem = view.sendQueue.enqueue(primary, { text: "primary draft", route: "primary", ownerChatId: view.chat });
  view.sendQueue.beginEdit(primary, primaryItem.id);
  view.editingSendQueue = { recipientId: primary, id: primaryItem.id, route: "primary", target: null };
  const newTarget = { kind: "session", sessionId: "other-session", provider: "codex", label: "Codex #2" };
  view.composer.delegationTarget = () => newTarget;
  view.composer.value = "@codex #2 changed recipient";
  const cx = sendCx();
  view.send(cx);
  assert.equal(view.calls.length, 0);
  assert.equal(view.composer.value, "@codex #2 changed recipient", "the draft stays available for cancel or correction");
  assert.equal(view.sendQueue.stateFor(primary).editing.item.id, primaryItem.id);
  assert.match(view.flashes.at(-1), /Cancel this edit/);

  const delegated = delegatedRecipientId("saved-session");
  const target = { kind: "session", sessionId: "saved-session", provider: "codex", label: "Codex #1" };
  const delegatedItem = view.sendQueue.enqueue(delegated, { text: "delegated draft", target, route: "delegated", ownerChatId: view.chat });
  view.sendQueue.beginEdit(delegated, delegatedItem.id);
  view.sendQueue.cancelEdit(primary, primaryItem.id);
  view.editingSendQueue = { recipientId: delegated, id: delegatedItem.id, route: "delegated", target };
  view.composer.delegationTarget = () => null;
  view.composer.value = "missing target pill";
  view.send(cx);
  assert.deepEqual(view.sendQueue.stateFor(delegated).editing.item, delegatedItem);
  assert.equal(view.calls.length, 0, "removing the saved route cannot send through Primary Chat");
});

test("saving and canceling a busy queue edit preserves text; Stop pauses it until Continue", async () => {
  const view = primaryView({ phase: "working" });
  const recipient = primaryRecipientId(view.chat);
  const original = view.sendQueue.enqueue(recipient, { text: "original queued text", route: "primary", ownerChatId: view.chat });
  const setupCx = sendCx();
  view.observePrimaryQueue(setupCx);
  const activeRunId = view.sendQueue.active(recipient).runId;

  view.sendQueue.beginEdit(recipient, original.id);
  view.editingSendQueue = { recipientId: recipient, id: original.id, route: "primary", target: null };
  view.composer.value = "edited queued text";
  const editCx = sendCx();
  view.send(editCx);
  await editCx.flush();
  assert.equal(view.sendQueue.list(recipient)[0].text, "edited queued text");
  assert.equal(view.calls.length, 0, "saving an edit while busy only updates its queued item");

  view.sendQueue.beginEdit(recipient, original.id);
  view.editingSendQueue = { recipientId: recipient, id: original.id, route: "primary", target: null };
  view.composer.value = "unsaved text";
  assert.equal(view.cancelSendQueueEdit(sendCx()), true);
  assert.equal(view.sendQueue.list(recipient)[0].text, "edited queued text", "Cancel edit restores the saved queue item");

  view.recipientSettled({ recipientId: recipient, runId: activeRunId, status: "stopped" }, setupCx);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "stopped");
  const continueCx = sendCx();
  view.store.state.phase = "idle";
  view.pendingQueueControl("continue", original.id, continueCx);
  await continueCx.flush();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].args.text, "edited queued text");
});

test("editing the same item from a Peek does not inject a new @ prefix", () => {
  const view = primaryView();
  view.sub = { address: "session-terminal" };
  view.peekRecipientId = delegatedRecipientId("session-edit");
  const target = { kind: "session", sessionId: "session-edit", provider: "codex", label: "Codex #1" };
  const item = view.sendQueue.enqueue(view.peekRecipientId, { text: "stored body", rawText: "stored body", target, route: "delegated", ownerChatId: "chat-parent" });
  let setCalled = false;
  view.composer.set = () => { setCalled = true; };
  view.toComposer = (text) => { view.composer.value = text; };
  view.pendingQueueControl("edit", item.id, sendCx());
  assert.equal(setCalled, false);
  assert.equal(view.composer.value, "stored body");
  assert.equal(view.queueEditTargetMatches(null), true, "Peek routes the edit to its saved recipient without a pill");
});

test("a stop or failure stays paused while its only pending item is being edited", () => {
  for (const status of ["stopped", "failed"]) {
    const { queue } = queueHarness();
    const recipient = primaryRecipientId(`chat-${status}`);
    queue.enqueue(recipient, { text: "active" });
    const active = queue.beginNext(recipient);
    assert.equal(queue.accept(recipient, active.runId), true);
    const pending = queue.enqueue(recipient, { text: "pending" });
    assert.equal(queue.beginEdit(recipient, pending.id)?.text, "pending");

    assert.equal(queue.settle({ recipientId: recipient, runId: active.runId, status }), true);
    assert.equal(queue.cancelEdit(recipient, pending.id), true);
    assert.equal(queue.beginNext(recipient), null, `${status} keeps the canceled edit paused`);
    assert.equal(queue.resume(recipient), true, `${status} can be continued explicitly`);
    assert.equal(queue.beginNext(recipient)?.item.id, pending.id);
  }
});

test("removing the last unsent item clears a stopped queue so a fresh send can start", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-removable-pause");
  const pending = queue.enqueue(recipient, { text: "remove me" });
  assert.equal(queue.pause(recipient, "stopped"), true);
  assert.equal(queue.remove(recipient, pending.id), true);
  assert.equal(queue.stateFor(recipient).paused, null);

  const fresh = queue.enqueue(recipient, { text: "new input" });
  assert.equal(queue.beginNext(recipient)?.item.id, fresh.id);
});

test("rewind keeps old queued work paused while a fresh correction sends and the session scope moves", () => {
  const { queue } = queueHarness();
  const oldRecipient = queue.bindPrimarySession("chat-rewind", "/old-rollout.jsonl");
  const oldItem = queue.enqueue(oldRecipient, { text: "old queued follow-up", route: "primary" });
  assert.equal(queue.pause(oldRecipient, "rewind", "Check this queued message after rewind"), true);

  const correction = queue.beginRewindFollowup(oldRecipient, { text: "corrected message", route: "primary" });
  assert.equal(correction.item.text, "corrected message");
  assert.deepEqual(queue.stateFor(oldRecipient).items.map((item) => item.id), [correction.item.id, oldItem.id]);
  assert.equal(queue.accept(oldRecipient, correction.runId), true);
  assert.equal(queue.settle({ recipientId: oldRecipient, runId: correction.runId, status: "completed" }), true);
  assert.equal(queue.beginNext(oldRecipient), null, "rewind leaves the previous FIFO paused");

  const nextRecipient = queue.rebindPrimarySession("chat-rewind", "/old-rollout.jsonl", "/new-rollout.jsonl");
  assert.notEqual(nextRecipient, oldRecipient);
  assert.equal(queue.stateFor(oldRecipient).items.length, 0);
  assert.deepEqual(queue.stateFor(nextRecipient).items.map((item) => item.id), [oldItem.id]);
  assert.equal(queue.stateFor(nextRecipient).paused.status, "rewind");
  assert.equal(queue.resume(nextRecipient), true);
  assert.equal(queue.beginNext(nextRecipient)?.item.id, oldItem.id);
});

test("canceling rewind restores the queue pause that was already present", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-rewind-cancel");
  queue.enqueue(recipient, { text: "pending" });
  queue.pause(recipient, "stopped", "Stopped by the person");
  const previous = queue.stateFor(recipient).paused;
  queue.pause(recipient, "rewind", "Rewind preview");
  assert.equal(queue.restorePause(recipient, previous), true);
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
});

test("dispatch failure and confirmation rejection pause a pending edit until it is canceled", () => {
  for (const failure of ["dispatch", "confirmation"]) {
    const { queue } = queueHarness();
    const recipient = primaryRecipientId(`chat-${failure}`);
    queue.enqueue(recipient, { text: "active" });
    const active = queue.beginNext(recipient);
    queue.accept(recipient, active.runId);
    if (failure === "confirmation") queue.wait(recipient, active.runId, "confirmation");
    const pending = queue.enqueue(recipient, { text: "pending" });
    queue.beginEdit(recipient, pending.id);

    if (failure === "confirmation") assert.equal(queue.rejectPending(recipient, active.runId), true);
    else assert.equal(queue.fail(recipient, active.runId, { status: "failed" }), true);
    assert.equal(queue.cancelEdit(recipient, pending.id), true);
    assert.equal(queue.beginNext(recipient), null, `${failure} keeps the pending edit paused`);
    assert.equal(queue.resume(recipient), true);
    assert.equal(queue.beginNext(recipient)?.item.id, pending.id);
  }
});

// Route contract tests use the shipped Chat methods and one shared in-memory
// SendQueueCoordinator. The two capability policies stand for the three
// insertable and two non-insertable built-in capability combinations; no
// provider executable or runtime is started here.
function routeView(kind, steer, request = async () => ({ disposition: "started" })) {
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, phase: "working", steer, request });
  const recipientId = kind === "primary" ? primaryRecipientId(view.chat)
    : kind === "group" ? groupRecipientId("group-test", "member-test")
      : delegatedRecipientId("session-test");
  const target = kind === "group"
    ? { kind: "member", memberId: "member-test", sessionId: "member-test", label: "member-test", provider: "Codex" }
    : { kind: "session", sessionId: "session-test", label: "codex #1", provider: "Codex" };
  let busy = true;
  let waiting = false;
  const dispatches = [];
  const fakeController = {
    recipientState: () => ({ busy, waiting, capabilities: { steer } }),
    resolveRecipient: async () => ({ recipientId, target }),
    dispatch: async ({ text, mode, runId }) => {
      dispatches.push({ text, mode, runId });
      return { status: "running", disposition: "started" };
    },
  };
  view.groupMode = kind === "group";
  view.groupId = "group-test";
  view.group = kind === "group" ? fakeController : null;
  view.delegation = kind === "delegated" ? fakeController : null;
  view.sub = kind === "peek";
  view.peekRecipientId = kind === "peek" ? recipientId : null;
  view.peekRecipientTarget = kind === "peek" ? target : null;
  view.store.state.capabilities = { steer };
  view.store.state.phase = "working";
  view.dispatches = dispatches;
  view.setBusy = (value, isWaiting = false) => {
    busy = value;
    waiting = isWaiting;
    view.store.state.phase = value ? "working" : "idle";
    view.store.state.dialog = isWaiting ? { method: "permission" } : null;
    view.store.state.dialogsPending = isWaiting;
  };
  const body = { target: kind === "delegated" || kind === "group" ? target : null };
  view.composer.value = "";
  view.composer.chips = [];
  view.composer.quotes = [];
  view.composer.delegationTarget = () => body.target;
  view.composer.message = () => view.composer.value;
  view.composer.set = (text, nextTarget = body.target) => { body.target = nextTarget; view.composer.value = text; };
  view.composer.draft = () => ({ kind: "session", label: target.label, sessionId: target.sessionId, provider: target.provider,
    message: view.composer.value, images: view.composer.chips.map((image) => ({ ...image })), quotes: [...view.composer.quotes] });
  view.composer.holdDraft = () => "draft";
  view.composer.releaseDraft = () => {};
  view.composer.hasDraft = () => false;
  view.composer.restoreDraft = () => {};
  view.composer.addRecovery = () => {};
  view.composer.clear = () => { body.target = null; view.composer.value = ""; view.composer.chips = []; view.composer.quotes = []; };
  return {
    view, recipientId, target,
    setText: (text) => { body.target = kind === "delegated" || kind === "group" ? target : null; view.composer.value = text; },
    setBusy: (value, isWaiting = false) => view.setBusy(value, isWaiting),
  };
}

async function routeEnter(route, text, cx, options = {}) {
  route.setText(text);
  route.view.send(cx, "auto", options);
  await cx.flush();
}

function primarySteerReplay(kind, { id = kind, request } = {}) {
  const route = routeView(kind, true, request);
  const { view, recipientId } = route;
  const cx = sendCx();
  const oldUser = { id: `${id}-old-user`, kind: "user", source: "composer", text: "old running" };
  const oldStream = { id: `${id}-old-stream`, kind: "assistant", streaming: true, text: "old partial" };
  view.store.items = [oldUser, oldStream];
  view.store.state.items = view.store.items;
  const routeName = kind === "primary" ? "primary" : "delegated";
  const previous = view.sendQueue.enqueue(recipientId, { route: routeName, ownerChatId: view.chat, text: "old running" });
  const running = view.sendQueue.beginNext(recipientId);
  view.sendQueue.accept(recipientId, running.runId);
  view.sendQueue.enqueue(recipientId, { route: previous.route, ownerChatId: view.chat, text: "ordinary backlog" });
  const selected = view.sendQueue.enqueue(recipientId, { route: previous.route, ownerChatId: view.chat, text: "Send now item" });
  return { route, view, recipientId, cx, oldUser, oldStream, selected };
}

test("Primary, Delegated, Group Member, and Peek share FIFO admission under dynamically reported steering capability", async () => {
  const kinds = ["primary", "delegated", "group", "peek"];
  const capabilityPolicies = [true, false];
  for (const steer of capabilityPolicies) for (const kind of kinds) {
    const route = routeView(kind, steer);
    const { view, recipientId } = route;
    const cx = sendCx();
    view.sendQueue.enqueue(recipientId, { route: kind === "group" ? "group" : kind === "primary" ? "primary" : "delegated", target: route.target, text: "already running" });
    const active = view.sendQueue.beginNext(recipientId);
    assert.ok(active, `${kind}: establish an already-running synthetic turn`);
    view.sendQueue.accept(recipientId, active.runId);

    await routeEnter(route, "first queued", cx);
    await routeEnter(route, "second queued", cx);
    const queued = view.sendQueue.list(recipientId);
    assert.deepEqual(queued.map((item) => item.text), ["first queued", "second queued"], `${kind}: busy Enter is FIFO`);
    assert.ok(queued.every((item) => item.route === (kind === "primary" ? "primary" : kind === "group" ? "group" : "delegated")), `${kind}: route identity is retained`);
    if (kind !== "primary") assert.ok(queued.every((item) => item.target?.sessionId === route.target.sessionId), `${kind}: target identity is retained`);
    const outputTexts = () => kind === "primary" || kind === "peek" ? view.calls.map((call) => call.args.text) : view.dispatches.map((call) => call.text);
    assert.deepEqual(outputTexts(), [], `${kind}: busy Enter does not call the fake Host controller`);

    route.setBusy(false);
    view.recipientSettled({ recipientId, runId: active.runId, status: "completed" }, cx);
    await cx.flush();
    assert.deepEqual(outputTexts(), ["first queued"], `${kind}: one completion dispatches one queue head`);
    const firstRun = view.sendQueue.active(recipientId).runId;
    view.recipientSettled({ recipientId, runId: firstRun, status: "completed" }, cx);
    await cx.flush();
    assert.deepEqual(outputTexts(), ["first queued", "second queued"], `${kind}: next completion dispatches the next FIFO item`);
  }
});

test("Send now steers only a steer-capable active recipient; otherwise it only moves that row to the front", async () => {
  for (const kind of ["primary", "delegated", "group", "peek"]) for (const steer of [true, false]) {
    const route = routeView(kind, steer);
    const { view, recipientId } = route;
    const cx = sendCx();
    view.sendQueue.enqueue(recipientId, { route: kind === "group" ? "group" : kind === "primary" ? "primary" : "delegated", target: route.target, text: "already running" });
    const active = view.sendQueue.beginNext(recipientId);
    view.sendQueue.accept(recipientId, active.runId);
    const first = view.sendQueue.enqueue(recipientId, { route: kind === "group" ? "group" : kind === "primary" ? "primary" : "delegated", target: route.target, ownerChatId: view.queueOwnerChatId, text: "earlier" });
    const selected = view.sendQueue.enqueue(recipientId, { route: first.route, target: route.target, ownerChatId: view.queueOwnerChatId, text: "send now" });
    view.pendingQueueControl("now", selected.id, cx);
    await cx.flush();
    if (steer) {
      const calls = kind === "primary" || kind === "peek" ? view.calls.map(({ args }) => [args.text, args.mode]) : view.dispatches.map(({ text, mode }) => [text, mode]);
      assert.deepEqual(calls, [["send now", "auto"]], `${kind}: explicit Send now uses steer`);
    } else {
      assert.equal(view.dispatches.length, 0, `${kind}: unsupported steering never dispatches early`);
      assert.equal(view.calls.length, 0, `${kind}: Primary Chat and Peek do not call the Host while waiting`);
      assert.deepEqual(view.sendQueue.list(recipientId).map((item) => item.text), ["send now", "earlier"], `${kind}: explicit Send now only moves the selected item to the head`);
    }
  }
});

test("Primary and Peek Send now reconcile queued ACK/echo when final output reuses a streaming ID, gets a new ID, or is absent", async () => {
  for (const kind of ["primary", "peek"]) for (const finalShape of ["same-streaming-id", "new-id", "no-final"]) {
    const { view, recipientId, cx, oldUser, oldStream, selected } = primarySteerReplay(kind, {
      request: ({ calls }) => ({ disposition: calls.length === 1 ? "queued" : "started" }),
    });

    view.pendingQueueControl("now", selected.id, cx);
    await cx.flush(); // the fake Host returns its real queued disposition ACK
    assert.equal(view.sendQueue.active(recipientId)?.phase, "waiting", `${kind}/${finalShape}: queued ACK is retained`);
    assert.equal(view.primaryQueueAttempt?.ackDisposition, "queued");

    const echo = { id: `${kind}-queued-echo`, kind: "user", source: "queued", text: "Send now item" };
    const final = finalShape === "same-streaming-id"
      ? { ...oldStream, streaming: false, stopReason: "settled", text: "old final" }
      : finalShape === "new-id"
        ? { id: `${kind}-new-final`, kind: "assistant", streaming: false, stopReason: "settled", text: "new final" }
        : null;
    view.store.items = [oldUser, echo, ...(final ? [final] : [])];
    view.store.state.items = view.store.items;
    view.setBusy(false);
    view.observePrimaryQueue(cx);
    await cx.flush();

    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"],
      `${kind}/${finalShape}: the matching queued echo from the still-working round releases one backlog item`);
    assert.equal(view.sendQueue.active(recipientId)?.phase, "running", `${kind}/${finalShape}: the following ordinary item is active`);
    assert.equal(view.sendQueue.list(recipientId).length, 0, `${kind}/${finalShape}: the accepted backlog item left local storage`);
  }
});

test("queued ACK without a matching echo cannot release backlog, while a matching echo keeps an abort stopped", async () => {
  for (const kind of ["primary", "peek"]) for (const echoText of [null, "unrelated prompt"]) {
    const { view, recipientId, cx, oldUser, selected } = primarySteerReplay(kind, {
      id: `${kind}-negative`, request: ({ calls }) => ({ disposition: calls.length === 1 ? "queued" : "started" }),
    });
    view.pendingQueueControl("now", selected.id, cx);
    await cx.flush();

    // No echo or a non-matching queued echo is not evidence that this Send now entered the active turn.
    view.store.items = [oldUser, ...(echoText ? [{ id: `${kind}-wrong-echo`, kind: "user", source: "queued", text: echoText }] : [])];
    view.store.state.items = view.store.items;
    view.setBusy(false);
    view.observePrimaryQueue(cx);
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], `${kind}/${echoText ?? "no echo"}: unmatched ACK leaves backlog parked`);
    assert.equal(view.sendQueue.active(recipientId)?.phase, "waiting", `${kind}/${echoText ?? "no echo"}: queued ACK remains unresolved without a match`);
  }

  const { view, recipientId, cx, oldUser, oldStream, selected } = primarySteerReplay("primary", {
    id: "primary-abort", request: ({ calls }) => ({ disposition: calls.length === 1 ? "queued" : "started" }),
  });
  view.pendingQueueControl("now", selected.id, cx);
  await cx.flush();
  const echo = { id: "primary-queued-echo-abort", kind: "user", source: "queued", text: "Send now item" };
  view.store.items = [oldUser, echo, { ...oldStream, streaming: false, stopReason: "aborted" }];
  view.store.state.items = view.store.items;
  view.setBusy(false);
  view.observePrimaryQueue(cx);
  assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], "an aborted old turn never releases the local backlog");
  assert.equal(view.sendQueue.active(recipientId), null);
  assert.equal(view.sendQueue.stateFor(recipientId).paused.status, "stopped");
  assert.equal(view.sendQueue.list(recipientId)[0]?.text, "ordinary backlog");
});

test("a matching queued echo observed while working still settles when its queued ACK arrives after idle", async () => {
  for (const kind of ["primary", "peek"]) {
    let resolveAck;
    const { view, recipientId, cx, oldUser, oldStream, selected } = primarySteerReplay(kind, {
      id: `${kind}-late-ack`,
      request: ({ calls }) => calls.length === 1
        ? new Promise((resolve) => { resolveAck = resolve; })
        : ({ disposition: "started" }),
    });
    view.pendingQueueControl("now", selected.id, cx);
    await Promise.resolve();
    await Promise.resolve();

    const echo = { id: `${kind}-queued-echo-late-ack`, kind: "user", source: "queued", text: "Send now item" };
    view.store.items = [oldUser, oldStream, echo];
    view.store.state.items = view.store.items;
    view.observePrimaryQueue(cx);
    view.setBusy(false);
    view.observePrimaryQueue(cx);
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], `${kind}: no backlog before Host ACK`);

    resolveAck({ disposition: "queued" });
    await cx.flush();
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"], `${kind}: late ACK consumes recorded same-round echo evidence`);
    assert.equal(view.sendQueue.active(recipientId)?.phase, "running");
  }
});

test("an accepted started Send now releases on the prior working turn's idle edge in either ACK order", async () => {
  for (const kind of ["primary", "peek"]) for (const ackOrder of ["before-idle", "after-idle"]) {
    let resolveAck;
    const { view, recipientId, cx, selected } = primarySteerReplay(kind, {
      id: `${kind}-${ackOrder}-started-no-output`,
      request: ({ calls }) => calls.length === 1 && ackOrder === "after-idle"
        ? new Promise((resolve) => { resolveAck = resolve; })
        : ({ disposition: "started" }),
    });
    view.store.state.phase = "working";
    view.pendingQueueControl("now", selected.id, cx);
    if (ackOrder === "before-idle") await cx.flush();
    else await Promise.resolve();
    assert.equal(view.primaryQueueAttempt?.ignoreAborted, true, `${kind}: steered attempts guard against an old abort`);

    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);
    if (ackOrder === "after-idle") {
      assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], `${kind}: no backlog before ACK`);
      resolveAck({ disposition: "started" });
    }
    await cx.flush();
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"],
      `${kind}/${ackOrder}: started ACK plus the working-to-idle edge settles without echo or final`);
  }
});

test("pending and queued Send now ACKs require their matching echo across both ACK orders", async () => {
  for (const disposition of ["pending", "queued"]) for (const ackOrder of ["before-echo", "after-echo"]) {
    let resolveAck;
    const { view, recipientId, cx, selected } = primarySteerReplay("primary", {
      id: `${disposition}-${ackOrder}`,
      request: ({ calls }) => calls.length === 1 && ackOrder === "after-echo"
        ? new Promise((resolve) => { resolveAck = resolve; }) : ({ disposition }),
    });
    view.store.state.phase = "working";
    view.pendingQueueControl("now", selected.id, cx);
    if (ackOrder === "before-echo") await cx.flush();
    else { await Promise.resolve(); await Promise.resolve(); }

    const echo = { id: `${disposition}-${ackOrder}-echo`, kind: "user", source: "queued", text: "Send now item" };
    view.store.items = [view.store.items[0], view.store.items[1], echo];
    view.store.state.items = view.store.items;
    view.observePrimaryQueue(cx);
    if (ackOrder === "after-echo") {
      view.store.state.phase = "idle";
      view.observePrimaryQueue(cx);
      assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"],
        `${disposition}: an echo with no ACK cannot release backlog`);
      resolveAck({ disposition });
      await cx.flush();
    }
    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);
    await cx.flush();
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"],
      `${disposition}/${ackOrder}: matching echo and working-to-idle release one backlog item`);
  }
});

test("a pending Send now ACK with no echo or output stays parked at idle", async () => {
  for (const kind of ["primary", "peek"]) {
    const { view, recipientId, cx, selected } = primarySteerReplay(kind, {
      id: `${kind}-pending-no-echo`, request: async () => ({ disposition: "pending" }),
    });
    view.store.state.phase = "working";
    view.pendingQueueControl("now", selected.id, cx);
    await cx.flush();
    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);
    await cx.flush();
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], `${kind}: unconfirmed pending cannot drain backlog`);
    assert.equal(view.sendQueue.active(recipientId)?.waitReason, "confirmation");
    assert.equal(view.sendQueue.list(recipientId)[0]?.text, "ordinary backlog");
  }
});

test("a pending Send now cannot claim the old streaming answer before its own echo", async () => {
  for (const kind of ["primary", "peek"]) {
    for (const finalShape of ["same-streaming-id", "new-id"]) {
      const { view, recipientId, cx, oldUser, oldStream, selected } = primarySteerReplay(kind, {
        id: `${kind}-pending-old-stream-final-${finalShape}`, request: async () => ({ disposition: "pending" }),
      });
      view.store.state.phase = "working";
      view.pendingQueueControl("now", selected.id, cx);
      await cx.flush();
      const echo = { id: `${kind}-pending-own-echo-${finalShape}`, kind: "user", source: "queued", text: "Send now item" };
      const p1Final = finalShape === "same-streaming-id"
        ? { ...oldStream, streaming: false, stopReason: "settled", text: "P1 old answer" }
        : { id: `${kind}-p1-new-id-final`, kind: "assistant", streaming: false, stopReason: "settled", text: "P1 old answer" };
      view.store.items = [oldUser, p1Final];
      view.store.state.items = view.store.items;
      view.store.state.phase = "idle";
      view.observePrimaryQueue(cx);
      await cx.flush();

      assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"], `${kind}/${finalShape}: P1 final cannot release P2 backlog`);
      assert.equal(view.sendQueue.active(recipientId)?.waitReason, "confirmation", `${kind}/${finalShape}: P2 pending remains unconfirmed`);
      assert.equal(view.sendQueue.list(recipientId)[0]?.text, "ordinary backlog");

      const p2Final = { id: `${kind}-p2-final-${finalShape}`, kind: "assistant", streaming: false, stopReason: "settled", text: "P2 answer" };
      view.store.items = [oldUser, p1Final, echo, p2Final];
      view.store.state.items = view.store.items;
      view.store.state.phase = "idle";
      view.observePrimaryQueue(cx);
      await cx.flush();
      assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"], `${kind}/${finalShape}: P2 echo and final release backlog`);
    }
  }
});

test("a fresh explicit P2 Host rejection survives P1's later streaming final", async () => {
  const { view, recipientId, cx, oldUser, oldStream, selected } = primarySteerReplay("primary", {
    id: "p2-explicit-rejection", request: async () => ({ disposition: "pending" }),
  });
  const oldNotice = { id: "p1-old-rejection", kind: "notice", source: "host", level: "error", text: "Codex rejected the message: old rejection" };
  view.store.items = [oldUser, oldStream, oldNotice];
  view.store.state.items = view.store.items;
  const previousRun = view.sendQueue.active(recipientId);
  const previousAttempt = {
    runId: previousRun.runId, item: { id: previousRun.itemId, text: "old running" }, accepted: true,
    busySeen: true, stopRequested: false, ackDisposition: "started",
    baseItemIds: new Set([oldUser.id, oldStream.id, oldNotice.id]), baseStreamingIds: new Set([oldStream.id]),
  };
  view.primaryQueueAttempt = previousAttempt;
  view.store.state.phase = "working";
  view.pendingQueueControl("now", selected.id, cx);
  await cx.flush();
  const p2 = view.sendQueue.active(recipientId);
  view.sendQueue.enqueue(recipientId, { route: "primary", text: "later backlog" });

  const nested = { id: "p2-nested-parent", kind: "container" };
  const wrongNotices = [
    { id: "p2-nested-rejection", parent: nested.id, kind: "notice", source: "host", level: "error", text: "Codex rejected the message: nested" },
    { id: "p2-generic-error", kind: "notice", source: "host", level: "error", text: "provider is temporarily unavailable" },
  ];
  view.store.items = [oldUser, oldStream, oldNotice, nested, ...wrongNotices];
  view.store.state.items = view.store.items;
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipientId)?.runId, p2.runId, "nested and generic errors do not reject P2");

  const p1Tool = { id: "p1-tool-after-p2-pending", kind: "tool", text: "P1 tool completed" };
  const p1Text = { id: "p1-new-text-after-p2-pending", kind: "assistant", streaming: true, text: "P1 continues" };
  view.store.items = [...view.store.items, p1Tool, p1Text];
  view.store.state.items = view.store.items;
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipientId)?.runId, p2.runId, "P1 fresh provider output does not confirm pending P2");

  const rejection = { id: "p2-fresh-rejection", kind: "notice", source: "host", level: "error", text: "Codex rejected the message: P2 was not accepted" };
  view.store.items = [...view.store.items, rejection];
  view.store.state.items = view.store.items;
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipientId)?.runId, previousRun.runId, "explicit rejection restores P1's active run");
  assert.equal(view.primaryQueueAttempt, previousAttempt, "explicit rejection restores P1's local attempt");
  assert.equal(view.sendQueue.stateFor(recipientId).paused?.status, "notTaken");
  assert.deepEqual(view.sendQueue.list(recipientId).map((item) => item.text), ["ordinary backlog", "Send now item", "later backlog"],
    "the rejected P2 payload remains intact exactly once");

  view.drainRecipient = () => false;
  view.store.items = [oldUser, { ...oldStream, streaming: false, stopReason: "settled", text: "P1 answer" }, oldNotice, nested, ...wrongNotices, rejection];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipientId), null, "P1 can complete from its own stream even after P2 rejection");
  assert.equal(view.calls.length, 1, "P1 final cannot resend the pending P2 request");
});

test("pending and queued Send now stay parked through approval until their own echo and final", async () => {
  for (const disposition of ["pending", "queued"]) {
    const { view, recipientId, cx, selected } = primarySteerReplay("peek", {
      id: `${disposition}-approval`, request: async () => ({ disposition }),
    });
    view.store.state.phase = "working";
    view.pendingQueueControl("now", selected.id, cx);
    await cx.flush();
    const echo = { id: `${disposition}-approval-echo`, kind: "user", source: "queued", text: "Send now item" };
    view.store.items = [view.store.items[0], echo];
    view.store.state.items = view.store.items;
    view.store.state.phase = "idle";
    view.store.state.dialog = { id: "send-now-approval", method: "permission" };
    view.store.state.dialogsPending = 1;
    view.observePrimaryQueue(cx);
    assert.equal(view.sendQueue.active(recipientId)?.runId != null, true, `${disposition}: approval keeps the turn active`);
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item"]);

    view.store.state.dialog = null;
    view.store.state.dialogsPending = 0;
    view.store.items = [view.store.items[0], echo, { id: `${disposition}-approval-final`, kind: "assistant", streaming: false, stopReason: "settled", text: "done" }];
    view.store.state.items = view.store.items;
    view.observePrimaryQueue(cx);
    await cx.flush();
    assert.deepEqual(view.calls.map((call) => call.args.text), ["Send now item", "ordinary backlog"], `${disposition}: own final releases backlog after approval`);
  }
});

test("late send timeout preserves accepted output, but marks a withdrawn prompt uncertain", async () => {
  for (const finalAlreadyExists of [true, false]) {
    let rejectSend;
    const backing = { value: { version: 1, recipients: {} } };
    const view = primaryView({ backing, request: () => new Promise((_resolve, reject) => { rejectSend = reject; }) });
    const recipient = view.primaryQueueRecipientId;
    const cx = sendCx();
    view.composer.value = finalAlreadyExists ? "output before timeout" : "withdrawn before timeout";
    view.send(cx);
    await Promise.resolve();
    await Promise.resolve();
    const attempt = view.primaryQueueAttempt;
    const prompt = { id: `timeout-user-${finalAlreadyExists}`, kind: "user", source: "composer", text: view.calls[0].args.text };
    view.store.items = [prompt, ...(finalAlreadyExists
      ? [{ id: "timeout-final", kind: "assistant", streaming: false, stopReason: "settled", text: "valid output" }]
      : [])];
    view.store.state.items = view.store.items;
    view.store.state.phase = "working";
    view.observePrimaryQueue(cx);
    assert.equal(view.sendQueue.active(recipient)?.accepted, true);

    if (!finalAlreadyExists) {
      view.store.items = [];
      view.store.state.items = [];
      view.observePrimaryQueue(cx);
    }
    rejectSend(new Error("simulated offline transport timeout"));
    await cx.flush();
    if (finalAlreadyExists) {
      assert.equal(view.sendQueue.active(recipient)?.phase, "running", "valid assistant output remains accepted through a late timeout");
      assert.equal(view.sendQueue.stateFor(recipient).paused, null);
      assert.equal(view.sendQueue.list(recipient).length, 0);
      assert.equal(view.primaryQueueAttempt, attempt);
    } else {
      assert.equal(view.sendQueue.active(recipient)?.phase, "uncertain", "a withdrawn accepted prompt still needs delivery confirmation");
      assert.equal(view.sendQueue.stateFor(recipient).paused.status, "uncertain");
      assert.equal(view.sendQueue.list(recipient)[0]?.text, "withdrawn before timeout");
    }
  }
});

test("a returned pending prompt still awaiting approval is not downgraded to uncertain", async () => {
  const view = primaryView({ request: async () => ({ disposition: "pending" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "awaiting approval";
  view.send(cx);
  await cx.flush();
  const prompt = { id: "pending-approval-user", kind: "user", source: "composer", text: "awaiting approval" };
  view.store.items = [prompt];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.store.state.dialogsPending = true;
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient)?.phase, "waiting");

  view.store.items = [];
  view.store.state.items = [];
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient)?.phase, "waiting", "approval state keeps the accepted attempt reserved");
  assert.equal(view.sendQueue.stateFor(recipient).paused, null);
});

test("another session output cannot suppress a late timeout from the old Primary run", async () => {
  let rejectSend;
  const view = primaryView({ request: () => new Promise((_resolve, reject) => { rejectSend = reject; }) });
  const oldRecipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "old session send";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(view.sendQueue.active(oldRecipient)?.phase, "dispatching");

  view.primaryQueueRecipientId = primaryRecipientId("other-session");
  view.store.items = [
    { id: "other-session-user", kind: "user", source: "composer", text: "different prompt" },
    { id: "other-session-final", kind: "assistant", streaming: false, stopReason: "settled" },
  ];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  rejectSend(new Error("simulated late timeout"));
  await cx.flush();

  assert.equal(view.sendQueue.active(oldRecipient)?.phase, "uncertain", "the old run is classified from its own timeout, not the other session output");
  assert.equal(view.sendQueue.stateFor(oldRecipient).paused.status, "uncertain");
  assert.equal(view.sendQueue.list(oldRecipient)[0]?.text, "old session send");
});

test("a definitive NotTaken after optimistic confirmation restores the full queue payload", () => {
  const { queue } = queueHarness();
  const recipient = primaryRecipientId("chat-not-taken-after-echo");
  const item = queue.enqueue(recipient, { text: "rejected", images: [{ path: "/tmp/rejected.png", size: 12 }], quotes: [{ id: "q", text: "quote" }] });
  queue.enqueue(recipient, { text: "later" });
  const active = queue.beginNext(recipient);
  assert.equal(queue.confirm(recipient, active.runId), true);
  assert.equal(queue.fail(recipient, active.runId, { status: "notTaken", item }), true);
  assert.equal(queue.active(recipient), null);
  assert.equal(queue.stateFor(recipient).paused.status, "notTaken");
  assert.equal(queue.list(recipient).length, 2);
  assert.equal(queue.list(recipient)[0].id, item.id);
  assert.deepEqual(queue.list(recipient).map((queued) => queued.text), ["rejected", "later"]);
  assert.deepEqual(queue.list(recipient)[0].images, [{ path: "/tmp/rejected.png", size: 12 }]);
  assert.deepEqual(queue.list(recipient)[0].quotes, [{ id: "q", text: "quote" }]);
  assert.equal(queue.beginNext(recipient), null, "a definitive rejection never starts the old backlog automatically");
});

test("all four entries respect approval waits and a fresh send after Stop leaves older backlog paused", async () => {
  for (const kind of ["primary", "delegated", "group", "peek"]) {
    const route = routeView(kind, false);
    const { view, recipientId } = route;
    const cx = sendCx();
    const existing = { route: kind === "primary" ? "primary" : kind === "group" ? "group" : "delegated", target: route.target, ownerChatId: view.queueOwnerChatId };
    view.sendQueue.enqueue(recipientId, { ...existing, text: "already running" });
    const active = view.sendQueue.beginNext(recipientId);
    view.sendQueue.accept(recipientId, active.runId);
    await routeEnter(route, "waiting follow-up", cx);
    view.sendQueue.wait(recipientId, active.runId, "approval");
    route.setBusy(false, true);
    assert.equal(view.drainRecipient(recipientId, cx), false, `${kind}: approval wait holds the FIFO head`);
    assert.deepEqual(view.dispatches, [], `${kind}: no controller dispatch while approval is pending`);
    assert.equal(view.calls.length, 0, `${kind}: no host request while approval is pending`);

    route.setBusy(false, false);
    view.recipientSettled({ recipientId, runId: active.runId, status: "stopped" }, cx);
    await routeEnter(route, "fresh after stop", cx);
    const freshCalls = kind === "primary" || kind === "peek" ? view.calls.map((call) => call.args.text) : view.dispatches.map((call) => call.text);
    assert.deepEqual(freshCalls, ["fresh after stop"], `${kind}: a fresh explicit send starts without resuming old backlog`);
    assert.deepEqual(view.sendQueue.list(recipientId).map((item) => item.text), ["waiting follow-up"], `${kind}: the pre-stop backlog stays paused`);
    assert.equal(view.sendQueue.stateFor(recipientId).paused?.status, "stopped", `${kind}: only Continue queue resumes the older item`);
  }
});

test("Primary Chat settles one same-frame working echo with no assistant final across started and pending ACK orderings", async () => {
  for (const disposition of ["started", "pending"]) for (const ackBeforeIdle of [false, true]) {
    let resolveFirst;
    const backing = { value: { version: 1, recipients: {} } };
    const view = primaryView({ backing, request: ({ calls }) => calls.length === 1
      ? new Promise((resolve) => { resolveFirst = resolve; })
      : ({ disposition: "started" }) });
    const recipient = view.primaryQueueRecipientId;
    const cx = sendCx();
    view.composer.value = "first without final";
    view.send(cx);
    await Promise.resolve();
    await Promise.resolve();
    const firstRunId = view.sendQueue.active(recipient).runId;
    view.composer.value = "second after no-final turn";
    view.send(cx);

    const echo = { id: `user-${disposition}-${ackBeforeIdle}`, kind: "user", source: "composer", text: "first without final" };
    const toolOutput = { id: `tool-${disposition}-${ackBeforeIdle}`, kind: "tool", text: "completed tool with no assistant final" };
    view.store.items = [echo, toolOutput];
    view.store.state.items = view.store.items;
    view.store.state.phase = "working";
    view.observePrimaryQueue(cx);
    assert.equal(view.sendQueue.active(recipient).accepted, true, "the single working+user snapshot records the accepted echo");

    if (ackBeforeIdle) {
      resolveFirst({ disposition });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);
    if (!ackBeforeIdle) {
      assert.equal(view.calls.length, 1, "idle before ACK waits for the old request result");
      resolveFirst({ disposition });
    }
    await cx.flush();

    assert.deepEqual(view.calls.map((call) => call.args.text), ["first without final", "second after no-final turn"],
      `${disposition} ACK (${ackBeforeIdle ? "before" : "after"} idle) dispatches exactly one queued follow-up`);
    assert.notEqual(view.sendQueue.active(recipient)?.runId, firstRunId, "the follow-up ACK is isolated to its own run");
    assert.deepEqual(view.sendQueue.list(recipient), []);
  }
});

test("Primary Chat does not drain after an optimistic prompt is revoked by pending rejection", async () => {
  let resolveFirst;
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : ({ disposition: "started" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "rejected optimistic prompt";
  view.composer.chips = [{ path: "/tmp/rejected-image.png", size: 18 }];
  view.composer.quotes = [{ id: "rejected-quote", text: "keep with the returned prompt" }];
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  view.sendQueue.enqueue(recipient, { route: "primary", ownerChatId: view.chat, text: "backlog" });

  const optimistic = { id: "optimistic-user", kind: "user", source: "composer", text: "rejected optimistic prompt" };
  view.store.items = [optimistic];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  resolveFirst({ disposition: "pending" });
  await cx.flush();

  // Host undo flushes user removal + idle first, then editorText in the next patch.
  view.store.items = [];
  view.store.state.items = [];
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.calls.length, 1, "a removed optimistic row is not completion evidence");
  assert.equal(view.sendQueue.active(recipient)?.phase, "uncertain", "a pending return without decisive evidence exposes the existing retry/mark-sent controls");
  assert.equal(view.sendQueue.active(recipient).accepted, false, "uncertain recovery is not treated as an accepted completed run");
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "uncertain");
  const returnedText = view.primaryQueueAttempt.sentText;
  view.store.state.editorText = returnedText;
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(view.calls.length, 1, "returned editor text must not auto-send the backlog");
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "notTaken");
  const queued = view.sendQueue.list(recipient);
  assert.deepEqual(queued.map((item) => item.rawText ?? item.text), ["rejected optimistic prompt", "backlog"]);
  assert.deepEqual(queued[0].images, [{ path: "/tmp/rejected-image.png", size: 18 }]);
  assert.deepEqual(queued[0].quotes, [{ id: "rejected-quote", text: "keep with the returned prompt" }]);
  assert.equal(view.primaryRejectEditorText, returnedText, "the editorText echo is suppressed because the complete payload is back in the paused queue");
});

test("a pending image-only rejection is restored from the Host error notice", async () => {
  let resolveFirst;
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : ({ disposition: "started" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.chips = [{ path: "/tmp/image-only.png", size: 31 }];
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const imageItem = view.sendQueue.list(recipient)[0];
  view.sendQueue.enqueue(recipient, { route: "primary", ownerChatId: view.chat, text: "backlog" });
  const optimistic = { id: "image-only-user", kind: "user", source: "composer", text: "", images: 1 };
  view.store.items = [optimistic];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  resolveFirst({ disposition: "pending" });
  await cx.flush();

  view.store.items = [{ id: "image-rejection-notice", kind: "notice", source: "host", level: "error", text: "Codex rejected the message: cannot accept image" }];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.calls.length, 1, "a rejected image must not release later work");
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "notTaken");
  const queued = view.sendQueue.list(recipient);
  assert.equal(queued.length, 2);
  assert.equal(queued[0].id, imageItem.id);
  assert.deepEqual(queued[0].images, [{ path: "/tmp/image-only.png", size: 31 }]);
});

test("a handled response after the optimistic row does not get mistaken for a rejected prompt", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, request: async () => ({ disposition: "handled" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "handled builtin";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  view.sendQueue.enqueue(recipient, { route: "primary", ownerChatId: view.chat, text: "after handled" });
  const optimistic = { id: "handled-user", kind: "user", source: "composer", text: "handled builtin" };
  view.store.items = [optimistic];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  view.store.items = [];
  view.store.state.items = [];
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await cx.flush();
  assert.deepEqual(view.calls.map((call) => call.args.text), ["handled builtin", "after handled"]);
  assert.equal(view.sendQueue.stateFor(recipient).paused, null);
});

test("an unchanged prior editorText is not treated as a return for a pending prompt", async () => {
  let resolveFirst;
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, request: () => new Promise((resolve) => { resolveFirst = resolve; }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.editorAcked = "same text from an older return";
  view.store.state.editorText = view.editorAcked;
  view.composer.value = view.editorAcked;
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const optimistic = { id: "stale-editor-user", kind: "user", source: "composer", text: view.editorAcked };
  view.store.items = [optimistic];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  resolveFirst({ disposition: "pending" });
  await cx.flush();
  view.store.items = [];
  view.store.state.items = [];
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient)?.phase, "uncertain");
  assert.equal(view.sendQueue.stateFor(recipient).paused.status, "uncertain");
  assert.equal(view.sendQueue.list(recipient)[0].rawText, "same text from an older return");
});

test("a delayed old pending ACK cannot alter the next Primary Chat round", async () => {
  let resolveFirst;
  const backing = { value: { version: 1, recipients: {} } };
  const view = primaryView({ backing, request: ({ calls }) => calls.length === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : ({ disposition: "started" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "first round";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const firstRun = view.sendQueue.active(recipient).runId;
  view.sendQueue.enqueue(recipient, { route: "primary", ownerChatId: view.chat, text: "next round" });

  const echo = { id: "first-round-user", kind: "user", source: "composer", text: "first round" };
  view.store.items = [echo];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  view.store.items = [echo, { id: "first-round-final", kind: "assistant", streaming: false, stopReason: "settled" }];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  await Promise.resolve();
  await Promise.resolve();
  const nextRun = view.sendQueue.active(recipient).runId;
  assert.notEqual(nextRun, firstRun);

  resolveFirst({ disposition: "pending" });
  await cx.flush();
  assert.equal(view.sendQueue.active(recipient).runId, nextRun, "the old ACK is rejected by run identity");
  assert.equal(view.sendQueue.active(recipient).accepted, true);
  assert.deepEqual(view.calls.map((call) => call.args.text), ["first round", "next round"]);
});

test("a revoked uncertain Primary message remains parked across repeated reopen snapshots", () => {
  const backing = { value: { version: 1, recipients: {} } };
  let nextId = 0;
  const createQueue = () => new SendQueueCoordinator({ read: () => backing.value, write: (value) => { backing.value = value; },
    createId: (prefix) => `${prefix}-${++nextId}`, now: () => nextId });
  const recipient = primaryRecipientId("chat-uncertain-reopen");
  const original = createQueue();
  const item = original.enqueue(recipient, { text: "retracted but unresolved", images: [{ path: "/tmp/unresolved.png", size: 17 }] });
  const backlog = original.enqueue(recipient, { text: "older backlog" });
  const active = original.beginNext(recipient);
  original.confirm(recipient, active.runId);
  assert.equal(original.fail(recipient, active.runId, { uncertain: true, allowAccepted: true, item }), true);

  for (let reopen = 0; reopen < 3; reopen++) {
    const view = createQueue();
    const state = view.reconcile(recipient, { busy: false, waiting: false });
    assert.equal(state.action, "uncertain");
    assert.equal(view.active(recipient).accepted, false);
    assert.equal(view.beginNext(recipient), null, "reopening never resends an uncertain item or drains its backlog");
    assert.deepEqual(view.list(recipient).map((queued) => queued.id), [item.id, backlog.id]);
  }
});

test("a fresh Host error notice waits for its ACK before classifying delivery", async () => {
  for (const disposition of ["pending", "started"]) {
    let resolveSend;
    const view = primaryView({ request: () => new Promise((resolve) => { resolveSend = resolve; }) });
    const recipient = view.primaryQueueRecipientId;
    const cx = sendCx();
    view.composer.value = "prompt rejected by Host";
    view.send(cx);
    await Promise.resolve();
    await Promise.resolve();
    const ticket = view.sendQueue.active(recipient);
    view.sendQueue.enqueue(recipient, { route: "primary", text: "backlog" });

    const prompt = { id: `host-reject-user-${disposition}`, kind: "user", source: "composer", text: "prompt rejected by Host" };
    view.store.items = [prompt];
    view.store.state.items = view.store.items;
    view.store.state.phase = "working";
    view.observePrimaryQueue(cx);
    view.store.items = [prompt, { id: `host-reject-notice-${disposition}`, kind: "notice", source: "host", level: "error", text: "provider rejected prompt" }];
    view.store.state.items = view.store.items;
    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);

    assert.equal(view.sendQueue.active(recipient)?.runId, ticket.runId, `${disposition}: an error notice alone waits for the Host ACK`);
    assert.equal(view.calls.length, 1, `${disposition}: the unresolved turn cannot drain backlog`);

    resolveSend({ disposition });
    await cx.flush();
    const entry = view.sendQueue.stateFor(recipient);
    assert.equal(entry.active, null);
    assert.equal(entry.paused?.status, disposition === "pending" ? "notTaken" : "failed");
    assert.deepEqual(entry.items.map((item) => item.text), disposition === "pending"
      ? ["prompt rejected by Host", "backlog"] : ["backlog"]);
    assert.equal(view.calls.length, 1, `${disposition}: Host rejection does not dispatch the next queued message`);
  }
});

test("a pending Host rejection with editorText restores once and preserves the prior attempt", async () => {
  let resolveSend;
  const view = primaryView({ request: () => new Promise((resolve) => { resolveSend = resolve; }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "returned with explicit editorText";
  view.send(cx);
  await Promise.resolve();
  await Promise.resolve();
  const ticket = view.sendQueue.active(recipient);
  assert.ok(ticket);
  view.sendQueue.enqueue(recipient, { route: "primary", text: "backlog" });

  const prompt = { id: "returned-with-error-user", kind: "user", source: "composer", text: "returned with explicit editorText" };
  view.store.items = [prompt];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  resolveSend({ disposition: "pending" });
  await cx.flush();
  const previousAttempt = { runId: "previous-steer-attempt" };
  view.primaryQueueAttempt.previousAttempt = previousAttempt;
  const returnedText = view.primaryQueueAttempt.sentText;

  view.store.items = [{ id: "returned-with-error-notice", kind: "notice", source: "host", level: "error", text: "Host returned this prompt" }];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.store.state.editorText = returnedText;
  view.observePrimaryQueue(cx);

  const entry = view.sendQueue.stateFor(recipient);
  assert.equal(view.primaryRejectEditorText, returnedText, "the explicit editor return is recorded for echo suppression");
  assert.equal(view.primaryQueueAttempt, previousAttempt, "the rejected attempt restores its superseded local attempt");
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(entry.paused?.status, "notTaken");
  assert.deepEqual(entry.items.map((item) => item.text), ["returned with explicit editorText", "backlog"], "the full original payload is restored once");
  assert.equal(view.calls.length, 1, "rejection cannot dispatch backlog");
  assert.equal(view.sendQueue.list(recipient).filter((item) => item.text === "returned with explicit editorText").length, 1);
});

test("reopening a queued Primary ACK ignores same-text history until the anchored next-turn echo arrives", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const original = primaryView({ backing, request: async () => ({ disposition: "queued" }) });
  const recipient = original.primaryQueueRecipientId;
  const oldHistory = { id: "reopen-old-same-text", kind: "user", source: "composer", text: "same queued text" };
  original.store.items = [oldHistory];
  original.store.state.items = original.store.items;
  const originalCx = sendCx();
  original.composer.value = "same queued text";
  original.send(originalCx);
  await originalCx.flush();
  const queuedRun = original.sendQueue.active(recipient);
  assert.equal(queuedRun?.waitReason, "host-queue");
  original.sendQueue.enqueue(recipient, { route: "primary", text: "ordinary backlog" });

  const reopened = primaryView({ backing, request: async () => ({ disposition: "started" }) });
  reopened.store.items = [oldHistory];
  reopened.store.state.items = reopened.store.items;
  const cx = sendCx();
  reopened.observePrimaryQueue(cx, { snapshot: true });
  assert.equal(reopened.sendQueue.active(recipient)?.runId, queuedRun.runId);
  assert.equal(reopened.calls.length, 0, "restore does not dispatch from a repeated idle frame");
  reopened.observePrimaryQueue(cx, { snapshot: true });
  assert.equal(reopened.sendQueue.active(recipient)?.runId, queuedRun.runId, "old same-text history is behind the saved boundary");
  assert.equal(reopened.calls.length, 0, "old history cannot release the backlog");

  const echo = { id: "reopen-new-queued-echo", kind: "user", source: "queued", text: "same queued text" };
  reopened.store.items = [oldHistory, echo];
  reopened.store.state.items = reopened.store.items;
  reopened.store.state.phase = "working";
  reopened.observePrimaryQueue(cx);
  reopened.store.state.phase = "idle";
  reopened.observePrimaryQueue(cx);
  await cx.flush();

  assert.equal(reopened.calls.length, 1, "the anchored echo starts the next FIFO item once");
  assert.equal(reopened.calls[0].args.text, "ordinary backlog");
});

test("a prior approval-to-idle transition cannot release a restored Host-queued run", async () => {
  const backing = { value: { version: 1, recipients: {} } };
  const original = primaryView({ backing, request: async () => ({ disposition: "queued" }) });
  const recipient = original.primaryQueueRecipientId;
  const prior = { id: "prior-turn-user", kind: "user", source: "composer", text: "prior approved turn" };
  original.store.items = [prior];
  original.store.state.items = original.store.items;
  original.composer.value = "queued behind approval";
  const originalCx = sendCx();
  original.send(originalCx);
  await originalCx.flush();
  const queuedRunId = original.sendQueue.active(recipient).runId;
  original.sendQueue.enqueue(recipient, { route: "primary", text: "approval backlog" });

  const reopened = primaryView({ backing, request: async () => ({ disposition: "started" }) });
  reopened.store.items = [prior];
  reopened.store.state.items = reopened.store.items;
  reopened.store.state.phase = "working";
  const cx = sendCx();
  reopened.observePrimaryQueue(cx, { snapshot: true });
  assert.equal(reopened.sendQueue.active(recipient)?.waitReason, "host-queue",
    "a previous busy frame leaves the queued ACK unresolved");
  reopened.store.state.phase = "idle";
  reopened.store.state.dialog = { id: "prior-approval", method: "permission" };
  reopened.store.state.dialogsPending = 1;
  reopened.observePrimaryQueue(cx);
  assert.equal(reopened.sendQueue.active(recipient)?.runId, queuedRunId);
  assert.equal(reopened.sendQueue.active(recipient)?.waitReason, "host-queue");

  reopened.store.state.dialog = null;
  reopened.store.state.dialogsPending = 0;
  reopened.observePrimaryQueue(cx, { snapshot: true });
  await cx.flush();
  assert.equal(reopened.sendQueue.active(recipient)?.runId, queuedRunId,
    "the previous turn becoming idle cannot settle the queued run");
  assert.equal(reopened.sendQueue.active(recipient)?.waitReason, "host-queue");
  assert.equal(reopened.calls.length, 0, "previous turn idle does not dispatch backlog");

  const echo = { id: "queued-after-prior-approval", kind: "user", source: "queued", text: "queued behind approval" };
  reopened.store.items = [prior, echo];
  reopened.store.state.items = reopened.store.items;
  reopened.store.state.phase = "working";
  reopened.observePrimaryQueue(cx);
  reopened.store.state.phase = "idle";
  reopened.observePrimaryQueue(cx);
  await cx.flush();
  assert.equal(reopened.calls.length, 1, "the queued run releases backlog only after its own echo and idle");
  assert.equal(reopened.calls[0].args.text, "approval backlog");
});

test("a pending Quote Chip send matches the exact text sent to the Host", async () => {
  const view = primaryView({ request: async () => ({ disposition: "pending" }) });
  const recipient = view.primaryQueueRecipientId;
  const cx = sendCx();
  view.composer.value = "Explain this excerpt";
  view.composer.quotes = [{ id: "quote-chip-echo", text: "A distinct quoted passage." }];
  view.send(cx);
  await cx.flush();
  const sentText = view.calls[0].args.text;
  assert.notEqual(sentText, "Explain this excerpt", "the Host request contains the structured Quote Chip context");

  const echo = { id: "quote-chip-host-echo", kind: "user", source: "composer", text: sentText };
  view.store.items = [echo];
  view.store.state.items = view.store.items;
  view.store.state.phase = "working";
  view.observePrimaryQueue(cx);
  assert.equal(view.primaryQueueAttempt.promptItemId, echo.id, "matching prioritizes the actual req(send).text");

  const final = { id: "quote-chip-final", kind: "assistant", streaming: false, stopReason: "settled", text: "Explained." };
  view.store.items = [echo, final];
  view.store.state.items = view.store.items;
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);
  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused, null);
});

test("Stop in a Peek settles its active recipient stopped on an idle frame without an assistant item", () => {
  const view = primaryView({ phase: "working" });
  const recipient = delegatedRecipientId("peek-session");
  const cx = sendCx();
  view.sub = "host-peek";
  view.peekMode = true;
  view.peekRecipientId = recipient;
  view.peekRecipientTarget = { kind: "session", sessionId: "peek-session", provider: "codex" };

  const sent = view.sendQueue.enqueue(recipient, { route: "delegated", text: "running in Peek" });
  view.sendQueue.enqueue(recipient, { route: "delegated", text: "after Stop" });
  const ticket = view.sendQueue.beginNext(recipient);
  assert.equal(ticket.item.id, sent.id);
  view.sendQueue.accept(recipient, ticket.runId, { disposition: "started" });
  view.primaryQueueAttempt = {
    runId: ticket.runId, item: sent, accepted: true, busySeen: true, stopRequested: false,
    ackDisposition: "started", baseItemIds: new Set(), baseStreamingIds: new Set(),
  };

  view.abort(cx);
  assert.equal(view.sendQueue.active(recipient).stopRequested, true,
    "Stop in Peek must mark the shared active recipient before the host returns idle");
  view.store.state.phase = "idle";
  view.observePrimaryQueue(cx);

  assert.equal(view.sendQueue.active(recipient), null);
  assert.equal(view.sendQueue.stateFor(recipient).paused?.status, "stopped");
  assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["after Stop"]);
});

test("a definitive NotTaken from Stop restores completion semantics for the same Primary or Peek run", async () => {
  for (const kind of ["primary", "peek"]) {
    const view = primaryView({ phase: "working", request: async ({ op }) => {
      if (op === "abort") throw new NotTaken("not connected to the host");
      return { disposition: "started" };
    } });
    view.fire = mainMethods.fire;
    const recipient = kind === "primary" ? view.primaryQueueRecipientId : delegatedRecipientId("failed-stop-peek");
    if (kind === "peek") {
      view.sub = "host-peek";
      view.peekMode = true;
      view.peekRecipientId = recipient;
    }
    const cx = sendCx();
    const sent = view.sendQueue.enqueue(recipient, { route: kind === "primary" ? "primary" : "delegated", text: "active round" });
    view.sendQueue.enqueue(recipient, { route: kind === "primary" ? "primary" : "delegated", text: "backlog" });
    const ticket = view.sendQueue.beginNext(recipient);
    view.sendQueue.accept(recipient, ticket.runId, { disposition: "started" });
    view.primaryQueueAttempt = {
      runId: ticket.runId, item: sent, accepted: true, busySeen: true, stopRequested: false,
      ackDisposition: "started", baseItemIds: new Set(), baseStreamingIds: new Set(),
    };
    view.drainRecipient = () => false;

    view.abort(cx);
    await cx.flush();
    assert.equal(view.sendQueue.active(recipient)?.stopRequested, false,
      `${kind}: NotTaken must undo only this run's optimistic Stop`);

    const final = { id: `answer-${kind}`, kind: "assistant", text: "finished normally", streaming: false };
    view.store.items = [final];
    view.store.state.items = view.store.items;
    view.store.state.phase = "idle";
    view.observePrimaryQueue(cx);
    assert.equal(view.sendQueue.active(recipient), null, `${kind}: the original run completes normally`);
    assert.equal(view.sendQueue.stateFor(recipient).paused, null, `${kind}: a rejected Stop does not pause backlog`);
    assert.deepEqual(view.sendQueue.list(recipient).map((item) => item.text), ["backlog"]);
  }
});

for (const kind of ["primary", "peek"]) for (const scenario of CHAT_TURN_SCENARIOS) {
  test(`${kind} applies shared ${scenario.id} events once and preserves queue boundaries`, async () => {
    for (const ackOrder of scenario.ackOrders) {
      let resolveAck;
      const disposition = scenario.disposition ?? "started";
      const view = primaryView({
        request: ({ calls }) => calls.length === 1 && ackOrder === "after"
          ? new Promise((resolve) => { resolveAck = resolve; })
          : ({ disposition }),
      });
      const recipientId = kind === "primary" ? view.primaryQueueRecipientId : delegatedRecipientId(`scenario-${scenario.id}`);
      if (kind === "peek") {
        view.sub = "peek-host";
        view.peekMode = true;
        view.peekRecipientId = recipientId;
        view.peekRecipientTarget = { kind: "session", sessionId: `scenario-${scenario.id}`, provider: "codex" };
      }
      const cx = sendCx();
      const promptText = `prompt ${scenario.id}`;
      view.composer.value = promptText;
      view.send(cx);
      await Promise.resolve();
      await Promise.resolve();
      const active = view.sendQueue.active(recipientId);
      assert.ok(active, `${kind}/${scenario.id}/${ackOrder}: Send owns a queue ticket`);
      const backlog = view.sendQueue.enqueue(recipientId, { route: kind === "primary" ? "primary" : "delegated", text: `backlog ${scenario.id}` });
      if (ackOrder === "before") await cx.flush();

      let items = [];
      for (const [step, event] of scenario.events.entries()) {
        items = [...items, ...scenarioUpserts(event, scenario.id, step, promptText)];
        view.store.items = items;
        view.store.state.items = items;
        Object.assign(view.store.state, event.state);
        view.observePrimaryQueue(cx);
        if (ackOrder === "before") await cx.flush();
        else await Promise.resolve();
        if (event.state.dialog || event.state.dialogsPending) {
          assert.equal(view.sendQueue.active(recipientId)?.runId, active.runId, `${kind}/${scenario.id}: approval does not settle the active ticket`);
          assert.equal(view.calls.length, 1, `${kind}/${scenario.id}: approval blocks queue dispatch`);
        }
      }
      if (ackOrder === "after") {
        const hasFinal = scenario.events.some((event, step) => scenarioUpserts(event, scenario.id, step, promptText)
          .some((item) => item.kind === "assistant" && !item.streaming));
        if (!hasFinal) assert.equal(view.calls.length, 1, `${kind}/${scenario.id}: echo without provider output waits for its ACK`);
        resolveAck({ disposition });
        await cx.flush();
      }

      const entry = view.sendQueue.stateFor(recipientId);
      if (["failed", "stopped"].includes(scenario.expectedStatus)) {
        assert.equal(entry.active, null, `${kind}/${scenario.id}/${ackOrder}: terminal state releases the ticket`);
        assert.equal(entry.paused?.status, scenario.expectedStatus, `${kind}/${scenario.id}: failure/stop pauses backlog`);
        assert.deepEqual(entry.items.map((item) => item.text), [`backlog ${scenario.id}`]);
        assert.equal(view.calls.length, 1, `${kind}/${scenario.id}: a failed or stopped round does not send backlog`);
      } else {
        assert.equal(entry.active?.itemId, backlog.id, `${kind}/${scenario.id}: completion drains one FIFO head`);
        assert.equal(view.calls.length, 2, `${kind}/${scenario.id}: duplicate idle cannot send the backlog twice`);
      }
    }
  });
}
