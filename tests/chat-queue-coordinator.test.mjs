import test from "node:test";
import assert from "node:assert/strict";
import {
  SendQueueCoordinator,
  primaryRecipientId,
} from "../mods/chat/send-queue.js";
import * as turnEvents from "../mods/chat/turn-events.js";

function harness() {
  let stored = null;
  let serial = 0;
  const queue = new SendQueueCoordinator({
    read: () => stored,
    write: (next) => { stored = structuredClone(next); },
    createId: (prefix) => `${prefix}-${++serial}`,
    now: () => 1000 + serial,
  });
  return { queue, get stored() { return stored; } };
}

test("initial session binding migrates the legacy recipient and later file scopes stay isolated", () => {
  const { queue } = harness();
  const legacy = primaryRecipientId("chat-a");
  const initial = queue.bindPrimarySession("chat-a", null);
  assert.equal(initial, legacy);
  const first = queue.enqueue(initial, { text: "belongs to first session" });
  const ticket = queue.beginNext(initial);

  const sessionA = queue.bindPrimarySession("chat-a", "/sessions/a.jsonl");
  assert.notEqual(sessionA, legacy);
  assert.equal(queue.active(sessionA).runId, ticket.runId);
  assert.equal(queue.list(sessionA)[0].recipientId, sessionA, "moved payloads use the current scoped recipient ID");
  assert.equal(queue.accept(legacy, ticket.runId), true, "an ACK captured before binding still resolves to A");
  assert.equal(queue.settle({ recipientId: legacy, runId: ticket.runId, status: "completed" }), true);

  const sessionB = queue.bindPrimarySession("chat-a", "/sessions/b.jsonl");
  assert.notEqual(sessionB, sessionA);
  const bItem = queue.enqueue(sessionB, { text: "belongs to B" });
  assert.deepEqual(queue.list(sessionA), []);
  assert.deepEqual(queue.list(sessionB).map(({ id }) => id), [bItem.id]);
  assert.equal(queue.bindPrimarySession("chat-a", "/sessions/a.jsonl"), sessionA, "A→B→A reopens A's existing scope");
  assert.ok(first.id);
});

test("an unconfirmed dispatch becomes uncertain on idle and only an exact manual action can resolve it", () => {
  const { queue } = harness();
  const recipient = "delegated:session-a";
  const item = queue.enqueue(recipient, { text: "uncertain prompt", images: [{ path: "/x.png" }], quotes: [{ id: "q1" }] });
  const ticket = queue.beginNext(recipient);
  const recovered = queue.reconcile(recipient, { busy: false });
  assert.equal(recovered.action, "uncertain");
  assert.equal(recovered.active.phase, "uncertain");
  assert.equal(recovered.active.runId, ticket.runId);
  assert.equal(queue.beginNext(recipient), null, "idle never resends an unconfirmed dispatch");
  assert.equal(queue.retryUncertain(recipient, item.id, "stale-run"), null);

  const retry = queue.retryUncertain(recipient, item.id, ticket.runId);
  assert.equal(retry.item.id, item.id);
  assert.deepEqual(retry.item.images, [{ path: "/x.png" }]);
  assert.deepEqual(retry.item.quotes, [{ id: "q1" }]);
  assert.notEqual(retry.runId, ticket.runId, "late callbacks from the old attempt are stale");
  assert.equal(queue.settle({ recipientId: recipient, runId: ticket.runId, status: "completed" }), false);
  assert.equal(queue.accept(recipient, retry.runId), true);
  assert.equal(queue.settle({ recipientId: recipient, runId: retry.runId, status: "completed" }), true);

  const uncertain = queue.enqueue(recipient, { text: "mark this sent" });
  const second = queue.beginNext(recipient);
  queue.reconcile(recipient, { busy: false });
  assert.equal(queue.markSent(recipient, uncertain.id, "stale-run"), false);
  assert.equal(queue.markSent(recipient, uncertain.id, second.runId), true);
  assert.equal(queue.active(recipient), null);
});

test("a late trusted ACK or prompt echo resolves uncertain without leaving an invisible pause", () => {
  for (const resolution of ["ack", "echo"]) {
    const { queue } = harness();
    const recipient = `delegated:${resolution}`;
    const item = queue.enqueue(recipient, { text: resolution });
    const ticket = queue.beginNext(recipient);
    queue.reconcile(recipient, { busy: false });
    if (resolution === "ack") assert.equal(queue.accept(recipient, ticket.runId, { disposition: "started" }), true);
    else assert.equal(queue.confirm(recipient, ticket.runId, { waiting: true, reason: "approval" }), true);
    assert.notEqual(queue.stateFor(recipient).active.phase, "uncertain");
    assert.notEqual(queue.stateFor(recipient).paused?.status, "uncertain");
    assert.equal(queue.list(recipient).some(({ id }) => id === item.id), false);
    assert.equal(queue.fail(recipient, ticket.runId, { uncertain: true }), false, "a late request rejection cannot downgrade confirmed delivery");
  }
});

test("pending is not confirmation and a late confirmation restores a detached Stop pause", () => {
  const { queue } = harness();
  const recipient = "primary:chat-late";
  queue.enqueue(recipient, { text: "old backlog" });
  const stopped = queue.beginNext(recipient);
  queue.accept(recipient, stopped.runId);
  queue.enqueue(recipient, { text: "older backlog" });
  queue.requestStop(recipient, stopped.runId);
  queue.reconcile(recipient, { busy: false });

  const followup = queue.beginPausedFollowup(recipient, { text: "new prompt" });
  queue.reconcile(recipient, { busy: false });
  assert.equal(queue.accept(recipient, followup.runId, { disposition: "pending" }), true);
  assert.equal(queue.active(recipient).accepted, false);
  assert.equal(queue.active(recipient).phase, "uncertain");
  assert.equal(queue.list(recipient).some(({ id }) => id === followup.item.id), true);

  assert.equal(queue.accept(recipient, followup.runId), true);
  assert.equal(queue.active(recipient).phase, "running");
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
  assert.equal(queue.fail(recipient, followup.runId, { uncertain: true }), false);
  assert.equal(queue.settle({ recipientId: recipient, runId: followup.runId, status: "completed" }), true);
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
  assert.deepEqual(queue.list(recipient).map(({ text }) => text), ["older backlog"]);
});

test("Stop remains paused after an uncertain pending dispatch is marked sent or retried", () => {
  for (const resolution of ["markSent", "retry"]) {
    const { queue } = harness();
    const recipient = `delegated:stop-${resolution}`;
    const item = queue.enqueue(recipient, { text: "possibly delivered" });
    const first = queue.beginNext(recipient);
    queue.accept(recipient, first.runId, { disposition: "pending" });
    const backlog = queue.enqueue(recipient, { text: "old backlog" });
    queue.requestStop(recipient, first.runId);
    assert.equal(queue.reconcile(recipient, { busy: false }).action, "uncertain");

    if (resolution === "markSent") {
      assert.equal(queue.markSent(recipient, item.id, first.runId), true);
    } else {
      const retry = queue.retryUncertain(recipient, item.id, first.runId);
      assert.ok(retry);
      assert.equal(queue.stateFor(recipient).paused.status, "stopped");
      queue.accept(recipient, retry.runId);
      queue.settle({ recipientId: recipient, runId: retry.runId, status: "completed" });
    }
    assert.equal(queue.stateFor(recipient).paused.status, "stopped");
    assert.deepEqual(queue.list(recipient).map(({ id }) => id), [backlog.id]);
    assert.equal(queue.beginNext(recipient), null, "backlog waits for explicit Continue");
  }
});

test("Stop pause clears when Mark sent or Retry leaves no old backlog", () => {
  for (const resolution of ["markSent", "retry"]) {
    const { queue } = harness();
    const recipient = `delegated:empty-stop-${resolution}`;
    const item = queue.enqueue(recipient, { text: "possibly delivered" });
    const first = queue.beginNext(recipient);
    queue.accept(recipient, first.runId, { disposition: "pending" });
    queue.requestStop(recipient, first.runId);
    queue.reconcile(recipient, { busy: false });

    if (resolution === "markSent") {
      assert.equal(queue.markSent(recipient, item.id, first.runId), true);
    } else {
      const retry = queue.retryUncertain(recipient, item.id, first.runId);
      assert.ok(retry);
      queue.accept(recipient, retry.runId);
      queue.settle({ recipientId: recipient, runId: retry.runId, status: "completed" });
    }
    assert.equal(queue.stateFor(recipient).paused, null);
    const fresh = queue.enqueue(recipient, { text: "fresh work" });
    assert.equal(queue.beginNext(recipient).item.id, fresh.id);
  }
});

test("detached completion clears Stop after its old backlog is removed", () => {
  const { queue } = harness();
  const recipient = "delegated:detached-empty-stop";
  queue.enqueue(recipient, { text: "stopped item" });
  const stopped = queue.beginNext(recipient);
  queue.accept(recipient, stopped.runId);
  const oldBacklog = queue.enqueue(recipient, { text: "old backlog" });
  queue.requestStop(recipient, stopped.runId);
  queue.reconcile(recipient, { busy: false });

  const followup = queue.beginPausedFollowup(recipient, { text: "new direct prompt" });
  queue.accept(recipient, followup.runId);
  assert.equal(queue.remove(recipient, oldBacklog.id), true);
  assert.equal(queue.settle({ recipientId: recipient, runId: followup.runId, status: "completed" }), true);
  assert.equal(queue.stateFor(recipient).paused, null);
  const fresh = queue.enqueue(recipient, { text: "fresh work" });
  assert.equal(queue.beginNext(recipient).item.id, fresh.id);
});

test("restores an interrupted Primary edit in place without sending it or resuming the stopped queue", () => {
  const { queue } = harness();
  const recipient = primaryRecipientId("chat-edit-restore");
  const original = queue.enqueue(recipient, {
    text: "unfinished edit",
    rawText: "@agent unfinished edit",
    images: [{ path: "/image.png", name: "image.png" }],
    quotes: [{ id: "quote-1", text: "quoted" }],
    route: "primary",
    ownerChatId: "chat-edit-restore",
  });
  assert.ok(queue.beginEdit(recipient, original.id));
  queue.pause(recipient, "stopped", "existing stop");

  assert.equal(queue.beginPausedFollowup(recipient, { text: "new message" }), null);
  assert.equal(queue.stateFor(recipient).items.length, 0, "this reproduces the persisted empty-items shape");
  assert.equal(queue.restoreInterruptedEdit(recipient, "chat-edit-restore"), true);

  const restored = queue.list(recipient);
  assert.deepEqual(restored.map(({ text }) => text), ["unfinished edit"]);
  assert.deepEqual(restored[0], { ...original, recipientId: recipient });
  assert.equal(queue.stateFor(recipient).editing, null);
  assert.equal(queue.stateFor(recipient).paused.reason, "existing stop");
  assert.equal(queue.beginNext(recipient), null, "restoration does not send or resume the stopped queue");
  assert.equal(queue.restoreInterruptedEdit(recipient, "chat-edit-restore"), false, "restoration is idempotent");
});

test("restores an interrupted edit at its original queue index", () => {
  const { queue } = harness();
  const recipient = primaryRecipientId("chat-edit-order");
  queue.enqueue(recipient, { text: "before" });
  const editing = queue.enqueue(recipient, { text: "unfinished", ownerChatId: "chat-edit-order", route: "primary" });
  queue.enqueue(recipient, { text: "after" });
  queue.beginEdit(recipient, editing.id);
  queue.restoreInterruptedEdit(recipient, "chat-edit-order");
  assert.deepEqual(queue.list(recipient).map(({ text }) => text), ["before", "unfinished", "after"]);
});

test("interrupted edit restoration checks owner and recipient and leaves other scopes untouched", () => {
  const context = harness();
  const { queue } = context;
  const recipient = primaryRecipientId("chat-owned");
  const otherRecipient = primaryRecipientId("chat-other");
  const delegatedRecipient = "delegated:session-owned";
  const item = queue.enqueue(recipient, { text: "owned edit", ownerChatId: "chat-owned", route: "primary" });
  queue.beginEdit(recipient, item.id);
  queue.enqueue(otherRecipient, { text: "other queue" });
  const delegatedItem = queue.enqueue(delegatedRecipient, { text: "delegated edit", ownerChatId: "chat-owned" });
  queue.beginEdit(delegatedRecipient, delegatedItem.id);
  assert.equal(queue.restoreInterruptedEdit(recipient, "someone-else"), false);
  assert.equal(queue.restoreInterruptedEdit(otherRecipient, "chat-owned"), false);
  assert.equal(queue.restoreInterruptedEdit(delegatedRecipient, "chat-owned"), false);
  assert.equal(context.stored.recipients[recipient].editing.item.id, item.id);
  assert.equal(context.stored.recipients[delegatedRecipient].editing.item.id, delegatedItem.id);
  assert.deepEqual(queue.list(otherRecipient).map(({ text }) => text), ["other queue"]);
});

test("restoring an edit without a pause creates an explicit stopped pause and preserves active state", () => {
  const { queue } = harness();
  const recipient = primaryRecipientId("chat-active-edit");
  const activeMessage = queue.enqueue(recipient, { text: "active" });
  const active = queue.beginNext(recipient);
  queue.accept(recipient, active.runId);
  const editing = queue.enqueue(recipient, { text: "unfinished", ownerChatId: "chat-active-edit", route: "primary" });
  queue.beginEdit(recipient, editing.id);

  assert.equal(queue.restoreInterruptedEdit(recipient, "chat-active-edit"), true);
  assert.equal(queue.active(recipient).runId, active.runId);
  assert.equal(queue.active(recipient).itemId, activeMessage.id);
  assert.deepEqual(queue.stateFor(recipient).paused.status, "stopped");
  assert.equal(queue.stateFor(recipient).paused.reason, "Unfinished edit restored");
  assert.deepEqual(queue.list(recipient).map(({ id }) => id), [editing.id]);
  assert.equal(queue.settle({ recipientId: recipient, runId: active.runId, status: "completed" }), true);
  assert.equal(queue.beginNext(recipient), null, "the restored pause survives completion of the prior active run");
  assert.equal(queue.resume(recipient), true);
  assert.equal(queue.beginNext(recipient).item.id, editing.id, "only explicit Continue releases the restored edit");
});

test("restoring an edit during uncertain delivery keeps uncertainty and prevents backlog drain after resolution", () => {
  const { queue } = harness();
  const recipient = primaryRecipientId("chat-uncertain-edit");
  const possiblySent = queue.enqueue(recipient, { text: "possibly sent" });
  const active = queue.beginNext(recipient);
  queue.fail(recipient, active.runId, { uncertain: true });
  const edit = queue.enqueue(recipient, { text: "unfinished", ownerChatId: "chat-uncertain-edit", route: "primary" });
  queue.beginEdit(recipient, edit.id);

  assert.equal(queue.restoreInterruptedEdit(recipient, "chat-uncertain-edit"), true);
  assert.equal(queue.active(recipient).runId, active.runId);
  assert.equal(queue.active(recipient).phase, "uncertain");
  assert.equal(queue.stateFor(recipient).paused.status, "uncertain");
  assert.equal(queue.markSent(recipient, possiblySent.id, active.runId), true);
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
  assert.equal(queue.beginNext(recipient), null, "resolved delivery does not auto-send the restored edit");
});

test("Primary round settlement ignores nested assistant children", () => {
  const evidence = turnEvents.evidence([
    { id: "nested", kind: "assistant", parent: "tool-parent", stopReason: "error" },
  ]);
  assert.equal(turnEvents.decideTurn({ phase: "idle", final: evidence.final }).status, null);
});

test("accepted work reattaches to its original run while busy and releases on idle", () => {
  const { queue } = harness();
  const recipient = "primary:chat-a";
  queue.enqueue(recipient, { text: "accepted" });
  const ticket = queue.beginNext(recipient);
  queue.accept(recipient, ticket.runId);
  const busy = queue.reconcile(recipient, { busy: true });
  assert.equal(busy.active.runId, ticket.runId);
  assert.equal(busy.active.phase, "running");
  assert.equal(queue.reconcile(recipient, { busy: false }).status, "completed");
  assert.equal(queue.active(recipient), null);
  assert.equal(queue.settle({ recipientId: recipient, runId: ticket.runId, status: "completed" }), false);
});

test("Stop pauses the old FIFO while a new prompt can run and complete independently", () => {
  const { queue } = harness();
  const recipient = "group:g-a:m-a";
  queue.enqueue(recipient, { text: "old work sent before Stop" });
  const inFlight = queue.beginNext(recipient);
  queue.accept(recipient, inFlight.runId);
  queue.enqueue(recipient, { text: "older backlog" });
  queue.requestStop(recipient, inFlight.runId);
  assert.equal(queue.reconcile(recipient, { busy: false }).status, "stopped");
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");

  const followup = queue.beginPausedFollowup(recipient, { text: "new direct prompt", images: [{ path: "/new.png" }] });
  assert.equal(followup.item.text, "new direct prompt");
  assert.equal(queue.accept(recipient, followup.runId), true);
  assert.equal(queue.settle({ recipientId: recipient, runId: followup.runId, status: "completed" }), true);
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
  assert.deepEqual(queue.list(recipient).map(({ text }) => text), ["older backlog"]);
  assert.equal(queue.beginNext(recipient), null);
  assert.equal(queue.resume(recipient), true);
  assert.equal(queue.beginNext(recipient).item.text, "older backlog");
});

test("recovery preserves an explicit unbound /new scope and never overwrites an existing session queue", () => {
  const { queue } = harness();
  const a = queue.bindPrimarySession("chat-b", "/sessions/a.jsonl");
  queue.enqueue(a, { text: "A" });
  const unbound = queue.bindPrimarySession("chat-b", null, { newSession: true });
  queue.enqueue(unbound, { text: "new session before its file exists" });
  const b = queue.bindPrimarySession("chat-b", "/sessions/b.jsonl");
  assert.deepEqual(queue.list(a).map(({ text }) => text), ["A"]);
  assert.deepEqual(queue.list(b).map(({ text }) => text), ["new session before its file exists"]);
  assert.equal(queue.bindPrimarySession("chat-b", "/sessions/a.jsonl"), a);
  assert.deepEqual(queue.list(a).map(({ text }) => text), ["A"]);
});

test("A→null→A merges unbound backlog into A without losing its pause or following B", () => {
  const { queue } = harness();
  const a = queue.bindPrimarySession("chat-c", "/sessions/a.jsonl");
  queue.enqueue(a, { text: "keep in A" });
  const unbound = queue.bindPrimarySession("chat-c", null, { newSession: true });
  const temporary = queue.enqueue(unbound, { text: "belongs to pending new session" });
  queue.pause(unbound, "stopped");
  const backToA = queue.bindPrimarySession("chat-c", "/sessions/a.jsonl");
  assert.equal(backToA, a);
  assert.deepEqual(queue.list(a).map(({ text }) => text), ["keep in A", "belongs to pending new session"]);
  assert.equal(queue.list(a).find(({ id }) => id === temporary.id).recipientId, a);
  assert.equal(queue.stateFor(a).paused.status, "stopped");
  const b = queue.bindPrimarySession("chat-c", "/sessions/b.jsonl");
  assert.deepEqual(queue.list(b), [], "A's return cannot cause unbound work to follow the next B switch");
});

test("session merge appends the whole unbound FIFO and keeps the destination pause", () => {
  const context = harness();
  const { queue } = context;
  const a = queue.bindPrimarySession("chat-fifo", "/sessions/a.jsonl");
  const target = queue.enqueue(a, { text: "destination first" });
  queue.pause(a, "stopped", "destination stop");
  const unbound = queue.bindPrimarySession("chat-fifo", null, { newSession: true });
  const incoming = [
    queue.enqueue(unbound, { text: "unbound first" }),
    queue.enqueue(unbound, { text: "unbound second" }),
  ];
  queue.pause(unbound, "failed", "incoming failure");
  context.stored.recipients[a].items[0].createdAt = 99999;

  queue.bindPrimarySession("chat-fifo", "/sessions/a.jsonl");
  assert.deepEqual(queue.list(a).map(({ id }) => id), [target.id, ...incoming.map(({ id }) => id)]);
  assert.equal(queue.stateFor(a).paused.reason, "destination stop");
});

test("an unbound queue that cannot merge remains mapped to A and never follows a switch to B", () => {
  const context = harness();
  const { queue } = context;
  const a = queue.bindPrimarySession("chat-race", "/sessions/a.jsonl");
  queue.enqueue(a, { text: "A active" });
  const aRun = queue.beginNext(a);
  queue.accept(a, aRun.runId);

  const unbound = queue.bindPrimarySession("chat-race", null, { newSession: true });
  const pending = queue.enqueue(unbound, { text: "visible while unbound" });
  const unboundRun = queue.beginNext(unbound);
  queue.accept(unbound, unboundRun.runId);
  const visible = queue.enqueue(unbound, { text: "still queued" });
  queue.bindPrimarySession("chat-race", "/sessions/a.jsonl");
  assert.equal(context.stored.primaryScopes["chat-race"].unboundKey, unbound);

  const b = queue.bindPrimarySession("chat-race", "/sessions/b.jsonl");
  assert.deepEqual(queue.list(b), []);
  queue.bindPrimarySession("chat-race", "/sessions/b.jsonl");
  assert.equal(context.stored.primaryScopes["chat-race"].unboundSessionFile, "/sessions/a.jsonl");
  assert.equal(queue.active(unbound).runId, unboundRun.runId);
  assert.equal(queue.all().some(({ recipientId, item }) => recipientId === unbound && item.id === visible.id), true);
  assert.equal(queue.list(unbound).some(({ id }) => id === pending.id), false, "accepted item is no longer queued");
  assert.equal(queue.bindPrimarySession("chat-race", null), unbound, "the still active unbound scope remains addressable");

  queue.settle({ recipientId: a, runId: aRun.runId, status: "completed" });
  queue.settle({ recipientId: unbound, runId: unboundRun.runId, status: "completed" });
  queue.bindPrimarySession("chat-race", "/sessions/a.jsonl");
  assert.deepEqual(queue.list(a).map(({ id }) => id), [visible.id], "returning to A recovers A's pending queue");

  const newSession = queue.bindPrimarySession("chat-race", null, { newSession: true });
  const newItem = queue.enqueue(newSession, { text: "belongs to the next new session" });
  assert.equal(context.stored.primaryScopes["chat-race"].unboundSessionFile, undefined);
  const reboundB = queue.bindPrimarySession("chat-race", "/sessions/b.jsonl");
  assert.deepEqual(queue.list(reboundB).map(({ id }) => id), [newItem.id]);
  assert.deepEqual(queue.list(a).map(({ id }) => id), [visible.id], "a fresh /new scope does not inherit A's attribution");
});

test("scope migration preserves editing payloads and routes pre-migration acknowledgements only to the old run", () => {
  const { queue } = harness();
  const legacy = primaryRecipientId("chat-e");
  queue.enqueue(legacy, { text: "active payload" });
  const queued = queue.enqueue(legacy, { text: "accepted" });
  const ticket = queue.beginNext(legacy);
  queue.accept(legacy, ticket.runId);
  const later = queue.enqueue(legacy, { text: "later" });
  const editable = queue.enqueue(legacy, { text: "edit me", images: [{ path: "/edit.png" }], quotes: [{ id: "q" }] });
  const edit = queue.beginEdit(legacy, editable.id);
  const session = queue.bindPrimarySession("chat-e", "/sessions/e.jsonl");
  assert.equal(queue.stateFor(session).editing.item.id, edit.id);
  assert.equal(queue.stateFor(session).editing.item.recipientId, session);
  assert.equal(queue.cancelEdit(session, edit.id), true);
  assert.equal(queue.settle({ recipientId: legacy, runId: ticket.runId, status: "completed" }), true);
  const next = queue.beginNext(session);
  assert.equal(next.item.id, queued.id);
  assert.ok(later.id);
  assert.ok(queued.id);
});

test("a Primary Chat with no queue does not persist empty scope bookkeeping", () => {
  const context = harness();
  const { queue } = context;
  queue.bindPrimarySession("empty", "/sessions/empty.jsonl");
  assert.equal(context.stored, null);
});

test("repeated uncertain reconciliation is a no-op and a detached retry retains Stop pause", () => {
  const { queue } = harness();
  const recipient = "primary:chat-d";
  queue.enqueue(recipient, { text: "old backlog" });
  const stopped = queue.beginNext(recipient);
  queue.accept(recipient, stopped.runId);
  queue.enqueue(recipient, { text: "older backlog" });
  queue.requestStop(recipient, stopped.runId);
  queue.reconcile(recipient, { busy: false });
  const direct = queue.beginPausedFollowup(recipient, { text: "new direct" });
  // Change through the public coordinator to persist the uncertain edge.
  queue.fail(recipient, direct.runId, { uncertain: true, reason: "late ack" });
  const before = queue.stateFor(recipient).paused.at;
  queue.reconcile(recipient, { busy: false });
  assert.equal(queue.stateFor(recipient).paused.at, before, "duplicate idle does not write a new uncertainty timestamp");

  const retry = queue.retryUncertain(recipient, direct.item.id, direct.runId);
  assert.ok(retry);
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
  queue.accept(recipient, retry.runId);
  queue.settle({ recipientId: recipient, runId: retry.runId, status: "completed" });
  assert.equal(queue.stateFor(recipient).paused.status, "stopped");
});
