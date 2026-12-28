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
  `return { ${["queueRuntime", "admitSend", "drainRecipient", "submitQueueTicket", "recipientSettled", "observePrimaryQueue", "pendingQueueControl", "cancelSendQueueEdit", "queueEditTargetMatches", "send", "close"].map(extractMethod).join(",\n")} };`,
)(primaryRecipientId, planSendAdmission, primaryRoundSettlement, composeOutgoingMessage, NotTaken, (error) => String(error?.message ?? error), new Map());

function primaryView({ phase = "idle", steer = false, request = async () => ({ disposition: "started" }), backing = { value: { version: 1, recipients: {} } } } = {}) {
  let nextId = 0;
  const calls = [];
  const flashes = [];
  const view = Object.assign(Object.create(mainMethods), {
    chat: "chat-main", queueOwnerChatId: "chat-main", groupMode: false, sub: null,
    sendQueue: new SendQueueCoordinator({ read: () => backing.value, write: (value) => { backing.value = value; }, createId: (prefix) => `${prefix}-${++nextId}`, now: () => nextId }),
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
    req(op, args, cx, options) { calls.push({ op, args, options }); return request({ op, args, view, cx, calls }); },
    timeline: { toBottom() {} },
    debug: { mark() {} },
    flash(text) { flashes.push(text); },
    providerName: () => "Codex",
    commandList: () => [],
    updater: { canRestart: () => false },
    autonomous: null,
    viewer: false, termbar: false, uid: `test-${nextId}`,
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
