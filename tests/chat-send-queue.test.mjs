import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  SendQueueCoordinator,
  delegatedRecipientId,
  groupRecipientId,
  planSendAdmission,
  primaryRoundSettlement,
  primaryRecipientId,
} from "../mods/chat/send-queue.js";
import { composeOutgoingMessage } from "../mods/chat/delegation.js";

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
  "primaryRecipientId", "planSendAdmission", "primaryRoundSettlement", "composeOutgoingMessage", "NotTaken", "message", "owners",
  `return { ${["queueRuntime", "queueRecipientVisible", "pendingQueueRows", "admitSend", "drainRecipient", "submitQueueTicket", "recipientSettled", "observePrimaryQueue", "pendingQueueControl", "cancelSendQueueEdit", "queueEditTargetMatches", "send", "abort", "syncPrimaryQueueScope", "control", "close"].map(extractMethod).join(",\n")} };`,
)(primaryRecipientId, planSendAdmission, primaryRoundSettlement, composeOutgoingMessage, NotTaken, (error) => String(error?.message ?? error), new Map());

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
      value: "", chips: [], quotes: [],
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
  assert.equal(primaryRoundSettlement({ phase: "idle", busySeen: true, baseItemIds, items: [old] }), "completed");
  assert.equal(primaryRoundSettlement({ phase: "idle", baseItemIds, items: [old, failedTool, tail] }), "completed");
  assert.equal(primaryRoundSettlement({ phase: "idle", baseItemIds, items: [old, { id: "aborted", kind: "assistant", stopReason: "aborted" }] }), "stopped");
  assert.equal(primaryRoundSettlement({ phase: "idle", baseItemIds, items: [old, { id: "error", kind: "assistant", stopReason: "error" }] }), "failed");
  assert.equal(primaryRoundSettlement({ phase: "idle", busySeen: true, waiting: true, baseItemIds, items: [old] }), null);
  assert.equal(primaryRoundSettlement({ phase: "idle", baseItemIds, items: [old] }), null, "a repeated idle snapshot cannot finish an old run");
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

test("an independent subagent Connection observes its round and drains its own shared recipient queue", async () => {
  const view = primaryView({ phase: "working" });
  view.chat = "sub-session";
  view.sub = { address: "agent-terminal" };
  view.peekRecipientId = delegatedRecipientId(view.chat);
  view.peekRecipientTarget = { kind: "session", sessionId: view.chat, provider: "codex", label: "Codex #1" };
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
