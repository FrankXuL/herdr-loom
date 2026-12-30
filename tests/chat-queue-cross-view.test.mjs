import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  SendQueueCoordinator,
  delegatedRecipientId,
  groupRecipientId,
  planSendAdmission,
  primaryRecipientId,
} from "../mods/chat/send-queue.js";
import { composeOutgoingMessage } from "../mods/chat/delegation.js";
import { planMemberSend } from "../mods/chat/group-controller.js";
import * as turnEvents from "../mods/chat/turn-events.js";

const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function methodBody(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `expected ${signature}`);
  const open = source.indexOf(") {", start) + 2;
  let depth = 0, quote = null, escaped = false, lineComment = false, blockComment = false;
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
    else if (ch === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not find the end of ${signature}`);
}

function mainMethods(openOverlay) {
  const names = ["composerQueueState", "queueRuntime", "pendingQueueRows", "admitSend", "drainRecipient", "submitQueueTicket", "recipientSettled", "send", "sendDelegation", "sendMember", "peekDelegation", "peekMember", "guardRewindPending"];
  const methods = names.map((name) => methodBody(`  ${name}(`)).join(",\n");
  return new Function(
    "delegatedRecipientId", "groupRecipientId", "primaryRecipientId", "planSendAdmission", "planMemberSend", "composeOutgoingMessage", "openOverlay", "MOD", "NotTaken", "message", "turnEvents",
    `return { ${methods} };`,
  )(delegatedRecipientId, groupRecipientId, primaryRecipientId, planSendAdmission, planMemberSend, composeOutgoingMessage, openOverlay, "chat",
  class NotTaken extends Error {}, (error) => String(error?.message ?? error), turnEvents);
}

function queueFixture() {
  const overlays = [];
  const methods = mainMethods((overlay) => overlays.push(overlay));
  const backing = { value: { version: 1, recipients: {} } };
  let id = 0;
  const makeView = ({ chat, queueOwnerChatId = chat, peekRecipientId = null, peekRecipientTarget = null, peekGroupId = null, groupMode = false, busy = false, target = null, sub = null }) => {
    const view = Object.assign(Object.create(methods), {
      chat, queueOwnerChatId, peekRecipientId, peekRecipientTarget, peekGroupId, groupMode, groupId: groupMode ? "g-test" : null, sub, peekMode: Boolean(sub),
      sendQueue: new SendQueueCoordinator({ read: () => backing.value, write: (value) => { backing.value = value; }, createId: () => `queued-${++id}`, now: () => id }),
      composer: {
        delegationTarget: () => target,
        value: "queued work", chips: [], quotes: [],
        message() { return this.value; },
        draft() { return { ...(target ?? {}), kind: groupMode ? "member" : "session", message: this.value, images: [], quotes: [] }; },
        holdDraft() { return "draft-token"; }, releaseDraft() {}, hasDraft() { return false; }, restoreDraft() {}, clear() {},
      },
      timeline: { toBottom() {} }, debug: { mark() {} },
      store: { state: { phase: busy ? "working" : "idle", capabilities: { steer: false }, items: [] }, items: [], working() { return this.state.phase === "working"; } },
      delegation: {
        recipientState: () => ({ busy, waiting: false, capabilities: { steer: false } }),
        resolveRecipient: async () => ({ recipientId: delegatedRecipientId(target.sessionId), target }),
        dispatch: async (args) => { view.dispatched.push(args); return { status: "running" }; },
      },
      group: {
        recipientState: () => ({ busy, waiting: false, capabilities: { steer: false } }),
        resolveRecipient: async () => ({ recipientId: groupRecipientId("g-test", target.memberId), memberId: target.memberId, target }),
        dispatch: async (args) => { view.dispatched.push(args); return { status: "running" }; },
      },
      dispatched: [],
      flash() {},
      dismissToast() {},
      delegationOpenError: () => "",
      delegationOpenLevel: () => "error",
      latestPrimaryItemId() { return "primary-turn-1"; },
    });
    return view;
  };
  return { makeView, overlays };
}

function cx() {
  return { notify() {}, spawn(fn) { this.pending = fn(this); } };
}

async function sharedRecipientFlow({ groupMode, recipientId, target }) {
  const { makeView, overlays } = queueFixture();
  const ownerChatId = groupMode ? "g-test" : "primary-chat";
  const parentChatId = groupMode ? ownerChatId : "primary-chat";
  const peekChatId = groupMode ? target.memberId : target.sessionId;
  const parent = makeView({ chat: parentChatId, queueOwnerChatId: ownerChatId, groupMode, target });
  parent.delegation.sessionState = () => null;
  parent.delegation.peek = async () => ({ terminal: "delegated-terminal", chat: peekChatId, provider: "codex", label: target.label });
  parent.group.member = () => ({ id: target.memberId, label: target.label, status: "open", promoted: false });
  parent.group.warmMember = async () => ({ address: "group-terminal" });
  parent.group.pill = () => target;
  parent.syncGroupMemberOwners = () => {};
  const parentCx = cx();
  if (groupMode) parent.peekMember(target.memberId, parentCx);
  else parent.peekDelegation(target.sessionId, parentCx);
  await parentCx.pending;
  const peekProps = overlays.at(-1).props;
  assert.equal(peekProps.chat, peekChatId, "the opener gives Peek its own Chat id");
  assert.equal(peekProps.queueOwnerChatId, ownerChatId, "the opener points queue presentation back to the owner");
  assert.equal(peekProps.queueRecipientId, recipientId, "the opener preserves the stable recipient key");
  assert.ok(peekProps.queueRecipientTarget, "the opener carries the target needed after Peek closes");
  if (groupMode) assert.equal(peekProps.queueGroupId, ownerChatId, "the Group Member Peek carries its owning Group Chat id");
  const peek = makeView({ ...peekProps, busy: true, sub: peekProps.peek, peekRecipientId: peekProps.queueRecipientId, peekRecipientTarget: peekProps.queueRecipientTarget, peekGroupId: peekProps.queueGroupId });
  peek.delegation = null;
  peek.group = null;
  peek.req = async () => { throw new Error("Peek must not route to its own host directly"); };
  parent.req = async () => { throw new Error("queued work must not route to the Primary Chat host"); };
  assert.equal(parent.composerQueueState().recipientId, recipientId);
  assert.equal(peek.composerQueueState().recipientId, recipientId);

  // An already active request is owned by the Primary Chat / Group Chat controller.
  const sendContext = cx();
  if (groupMode) parent.sendMember(sendContext);
  else parent.sendDelegation(sendContext);
  await sendContext.pending;
  const currentRunId = parent.sendQueue.active(recipientId).runId;
  assert.equal(parent.dispatched.length, 1);

  // The attached Peek has its own chat id and no target pill or parent controller.
  peek.composer.value = "sent from Peek";
  const peekContext = cx();
  peek.send(peekContext);
  await peekContext.pending;
  assert.equal(peek.pendingQueueRows().length, 1, "Peek reads the pending item from the shared recipient queue");
  assert.equal(peek.pendingQueueRows()[0].recipientId, recipientId);
  assert.equal(parent.pendingQueueRows().length, 1, "the owning view lists a message queued from Peek");

  parent.composer.value = "queued from owner";
  const ownerContext = cx();
  if (groupMode) parent.sendMember(ownerContext);
  else parent.sendDelegation(ownerContext);
  await ownerContext.pending;
  assert.equal(peek.pendingQueueRows().length, 2, "Peek also sees the owner's queued message");
  assert.equal(parent.pendingQueueRows().length, 2, "both entry paths show the same FIFO");

  // The Peek is now closed; the owner's real completion callback drains the same item.
  parent.delegation.recipientState = () => ({ busy: false, waiting: false, capabilities: { steer: false } });
  parent.group.recipientState = () => ({ busy: false, waiting: false, capabilities: { steer: false } });
  const context = cx();
  parent.recipientSettled({ recipientId, runId: currentRunId, status: "completed" }, context);
  await context.pending;
  assert.equal(parent.dispatched.length, 2, "completion routes exactly one Peek message through the owner controller");
  assert.deepEqual(parent.dispatched[1].target, target);
  assert.equal(parent.dispatched[1].text, "sent from Peek");
  assert.equal(parent.dispatched[1].runId, parent.sendQueue.active(recipientId).runId);
  assert.equal(parent.sendQueue.active(recipientId).runId === currentRunId, false);

  parent.recipientSettled({ recipientId, runId: currentRunId, status: "completed" }, context);
  assert.equal(parent.dispatched.length, 2, "a duplicate completion cannot send the queued item twice");
  const queuedRunId = parent.sendQueue.active(recipientId).runId;
  parent.recipientSettled({ recipientId, runId: queuedRunId, status: "completed" }, context);
  await context.pending;
  assert.equal(parent.dispatched.length, 3, "the owner's queued item continues after the Peek item completes");
  assert.deepEqual(parent.dispatched[2].target, target);
  assert.equal(parent.dispatched[2].text, "queued from owner");
  const finalRunId = parent.sendQueue.active(recipientId).runId;
  parent.recipientSettled({ recipientId, runId: finalRunId, status: "completed" }, context);
  assert.equal(parent.sendQueue.active(recipientId), null);
  assert.deepEqual(parent.sendQueue.list(recipientId), []);
  assert.equal(parent.dispatched.length, 3, "no item is routed to a Primary Chat host or another recipient");
}

test("a Delegated Session and its Peek share a queue that the parent routes and settles once", async () => {
  const target = { kind: "session", sessionId: "s-codex", provider: "codex", label: "Codex #1" };
  await sharedRecipientFlow({ groupMode: false, recipientId: delegatedRecipientId(target.sessionId), target });
});

test("a Group Member and its Peek share a queue that the Group Chat routes and settles once", async () => {
  const target = { kind: "member", memberId: "m-codex", sessionId: "m-codex", provider: "codex", label: "Codex #1" };
  await sharedRecipientFlow({ groupMode: true, recipientId: groupRecipientId("g-test", target.memberId), target });
});
