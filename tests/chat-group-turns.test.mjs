import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { memberTarget } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";
import { GroupController } from "../mods/chat/group-controller.js";
import { encodeGroupContext } from "../mods/chat/group-context.js";
import { buildRows } from "../mods/chat/rows.js";

// The snapshot store's file access, in memory: the same CAS contract as main.js.
function memoryIo() {
  const files = new Map();
  return {
    files,
    readFile: async (path) => files.get(path) ?? null,
    write: async (path, text) => { files.set(path, text); },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeAdapter({ providers = ["codex", "claude"], disposition = "started", sendGate = null, startError = null } = {}) {
  const started = [];
  let gate = null;
  return {
    started,
    installGate() { gate = deferred(); return gate; },
    installedProviders: async () => providers,
    async startHost({ memberId, provider, label, onUpdate }) {
      if (startError) throw startError;
      if (gate) await gate.promise;
      const handle = {
        memberId, provider, label, address: `t-${memberId}`, updates: onUpdate, sent: [], answers: [], stopped: 0, closed: false,
        store: { state: { commands: [{ name: "compact" }], model: { name: "GPT-5" }, usage: { percent: 12 } } },
        async send(payload) {
          handle.sent.push(payload);
          const gate = Array.isArray(sendGate) ? sendGate.shift() : sendGate;
          return gate ? await gate.promise : { disposition };
        },
        async answer(payload) { handle.answers.push(payload); },
        async stop() { handle.stopped += 1; },
        async shutdown() { handle.closed = true; },
        close() { handle.clientClosed = true; },
        isAlive() { return !handle.closed && !handle.clientClosed; },
        async req() { return { files: [] }; },
      };
      started.push(handle);
      return handle;
    },
  };
}

async function makeGroup({ providers, seed = [], disposition = "started", sendGate = null, startError = null, onRecipientSettled = () => {} } = {}) {
  const io = memoryIo();
  const store = new GroupStore({ dir: "/groups", groupId: "g-test", io, now: () => 1000 });
  await store.load();
  const adapter = fakeAdapter({ providers, disposition, sendGate, startError });
  const changes = [];
  const controller = new GroupController({
    groupId: "g-test", cwd: "/work", store, startHost: adapter, now: () => 1000,
    onChange: () => changes.push(controller.state().turns.length),
    onRecipientSettled,
  });
  await controller.load();
  for (const provider of seed) await controller.addMember(provider);
  return { controller, adapter, store, io, changes };
}

test("a queued recipient run keeps its caller id and settles once at a true terminal", async () => {
  const settled = [];
  const { controller, adapter } = await makeGroup({ seed: ["codex"], disposition: "queued", onRecipientSettled: (event) => settled.push(event) });
  const [member] = controller.active();
  const resolved = await controller.resolveRecipient({ memberId: member.id });
  const repeated = await controller.resolveRecipient(resolved.target);
  assert.equal(repeated.recipientId, resolved.recipientId, "all entry paths share the same stable member recipient id");
  const runId = "qrun-fast-completion";
  const turn = await controller.dispatch({ target: resolved.target, text: "answer", runId });
  const recipientId = `group:g-test:${member.id}`;
  assert.equal(turn.id, runId);
  assert.deepEqual(controller.recipientState(recipientId), {
    busy: true,
    waiting: false,
    capabilities: { steer: false },
  });
  assert.deepEqual(controller.recipientState("group:g-test:missing"), {
    busy: false, waiting: false, capabilities: { steer: false },
  });

  const host = adapter.started[0];
  host.updates({ dialog: { id: "approval-1", method: "permission", title: "Allow?" } }, null);
  assert.equal(controller.recipientState(recipientId).waiting, true);
  assert.deepEqual(settled, [], "approval is a wait, not a turn boundary");
  host.updates({ status: "completed", result: "done" }, runId);
  host.updates({ status: "completed", result: "late duplicate" }, runId);
  await until(() => settled.length === 1, "the recipient settlement callback");
  assert.deepEqual(settled, [{ recipientId, runId, status: "completed" }]);
});

test("a Group Member can finish before dispatch acknowledgement without losing its queue settlement", async () => {
  const sendGate = deferred();
  const settled = [];
  const { controller, adapter } = await makeGroup({ seed: ["codex"], sendGate, onRecipientSettled: (event) => settled.push(event) });
  const [member] = controller.active();
  const runId = "qrun-group-fast";
  const dispatching = controller.dispatch({ target: memberTarget(member), text: "fast answer", runId });
  await until(() => adapter.started[0]?.sent.length === 1, "the host send before acknowledgement");
  adapter.started[0].updates({ status: "completed", result: "done" }, runId);
  await until(() => settled.length === 1, "the terminal callback before acknowledgement");
  sendGate.resolve({ disposition: "started" });
  await dispatching;

  const [turn] = controller.state().turns;
  assert.equal(turn.id, runId);
  assert.equal(turn.status, "completed");
  assert.equal(turn.userBodySeq, 1, "the host terminal proves the accepted prompt entered shared context");
  assert.equal(turn.replyBodySeq, 2, "the fast reply keeps its later shared-body cursor");
  assert.deepEqual(settled, [{ recipientId: `group:g-test:${member.id}`, runId, status: "completed" }]);
});

test("a Peek-started Group Member turn settles the same recipient queue with its external run id", async () => {
  const settled = [];
  const { controller, adapter } = await makeGroup({ seed: ["codex"], onRecipientSettled: (event) => settled.push(event) });
  const [member] = controller.active();
  await controller.dispatch({ target: memberTarget(member), text: "warm" });
  const host = adapter.started[0];
  host.updates({ externalTurn: "start", runId: "peek-run-4", text: "from Peek" }, null);
  const external = controller.state().turns.find((turn) => turn.external);
  assert.ok(external);
  host.updates({ status: "completed", result: "peek answer" }, "peek-run-4");
  await until(() => settled.length === 1, "the Peek turn settlement");
  assert.deepEqual(settled, [{ recipientId: `group:g-test:${member.id}`, runId: "peek-run-4", status: "completed", external: true }]);
});

test("a rejected steer leaves the active Group Member turn intact", async () => {
  const settled = [];
  const { controller, adapter } = await makeGroup({ seed: ["codex"], onRecipientSettled: (event) => settled.push(event) });
  const [member] = controller.active();
  const first = await controller.dispatch({ target: memberTarget(member), text: "first" });
  const host = adapter.started[0];
  host.updates({ status: "running", streamText: "still working" }, first.id);
  host.send = async () => { throw new Error("steer rejected"); };

  await assert.rejects(controller.dispatch({ target: memberTarget(member), text: "second", mode: "auto", runId: "qrun-rejected-steer" }), /steer rejected/);
  assert.equal(controller.state().turns.find((turn) => turn.id === first.id).status, "running");
  assert.deepEqual(settled, [{ recipientId: `group:g-test:${member.id}`, runId: "qrun-rejected-steer", status: "failed" }],
    "only the rejected new turn settles; the older turn remains active");
});

test("overlapping Group Member sends supersede only the prior run after its own ACK", async () => {
  const firstGate = deferred();
  const secondGate = deferred();
  const { controller, adapter } = await makeGroup({ seed: ["codex"], sendGate: [firstGate, secondGate] });
  const [member] = controller.active();
  const firstDispatch = controller.dispatch({ target: memberTarget(member), text: "first", runId: "qrun-overlap-1" });
  await until(() => adapter.started[0]?.sent.length === 1, "first send to reach the host");
  const secondDispatch = controller.dispatch({ target: memberTarget(member), text: "second", runId: "qrun-overlap-2" });
  await until(() => adapter.started[0]?.sent.length === 2, "second send to reach the host");

  secondGate.resolve({ disposition: "started" });
  const second = await secondDispatch;
  firstGate.resolve({ disposition: "started" });
  const first = await firstDispatch;
  assert.equal(controller.state().turns.find((turn) => turn.id === first.id).status, "stopped");
  assert.equal(controller.state().turns.find((turn) => turn.id === first.id).steered, true);
  assert.equal(controller.state().turns.find((turn) => turn.id === second.id).status, "running");
});

test("stopping a Group Member notifies the queue once for each cancelled run", async () => {
  const settled = [];
  const { controller, adapter } = await makeGroup({ seed: ["codex"], onRecipientSettled: (event) => settled.push(event) });
  const [member] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(member), text: "stop me", runId: "qrun-stop" });
  adapter.started[0].updates({ streamText: "last readable text" }, turn.id);
  assert.equal(controller.runs()[0].streamText, "last readable text", "the live stream is present before Stop");
  controller.stopMember(member.id);
  await until(() => settled.length === 1, "the stopped Group Member callback");
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).status, "stopped");
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).result, "last readable text");
  assert.deepEqual(settled, [{ recipientId: `group:g-test:${member.id}`, runId: turn.id, status: "stopped" }]);
});

test("a rejected cold start keeps a queue-reserved Group Member id for continuation", async () => {
  const { controller } = await makeGroup({ startError: new Error("host unavailable") });
  const resolved = await controller.resolveRecipient({ kind: "provider", provider: "codex" }, { create: true });
  assert.ok(resolved?.recipientId);
  await assert.rejects(controller.dispatch({ target: resolved.target, text: "first prompt", runId: "qrun-cold-rejected" }), /host unavailable/);
  assert.equal(controller.member(resolved.memberId).status, "open");
  assert.equal(controller.state().turns.find((turn) => turn.id === "qrun-cold-rejected").status, "failed");
  assert.equal(controller.recipientState(resolved.recipientId).busy, false);
});

const until = async (predicate, what) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test("consecutive sends to two Group Members run at the same time", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = controller.active().find((m) => m.provider === "codex");
  const claude = controller.active().find((m) => m.provider === "claude");
  // The first dispatch warms its host and stays in flight; the second must not wait on it.
  const first = controller.dispatch({ target: memberTarget(codex), text: "review the diff" });
  const second = controller.dispatch({ target: memberTarget(claude), text: "run the tests" });
  await until(() => adapter.started.length === 2 && adapter.started.every((host) => host.sent.length), "both hosts sent");

  const [a, b] = await Promise.all([first, second]);
  assert.equal(adapter.started.length, 2, "one host per member, started independently");
  assert.deepEqual(adapter.started.map((host) => host.sent[0].text).sort(), ["review the diff", "run the tests"]);
  assert.equal(a.status, "running");
  assert.equal(b.status, "running");
  assert.deepEqual(controller.state().turns.map((turn) => turn.userBodySeq), [1, 2]);
});

test("Group Member dispatch retains its Member Turn and telemetry", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [member] = controller.active();
  const turn = await controller.dispatch({
    target: memberTarget(member), text: "Check this diagram", images: [{ path: "/repo/diagram.png" }],
  });
  const host = adapter.started[0];
  host.store.state = {
    model: { name: "GPT-5", contextWindow: 200_000 },
    usage: { contextTokens: 80_000, contextWindow: 200_000, percent: 40 },
    telemetry: { cacheHitPct: 62, cacheReadTokens: 31_000, effectiveInputTokens: 50_000 },
  };
  const [recordedTurn] = controller.state().turns;
  const rosterMember = controller.roster().find((entry) => entry.id === member.id);

  assert.equal(recordedTurn.id, turn.id);
  assert.equal(recordedTurn.text, "Check this diagram");
  assert.equal(recordedTurn.userBodySeq, 1);
  assert.equal(rosterMember.usage.contextTokens, 80_000);
  assert.equal(rosterMember.telemetry.cacheHitPct, 62);
  assert.equal(rosterMember.model, "GPT-5");
  assert.equal(rosterMember.modelInfo.contextWindow, 200_000);
});

test("a member's own host finishes a turn: the Member Turn records the reply", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "explain" });
  const host = adapter.started[0];

  host.updates({ status: "running" }, turn.id);
  await until(() => controller.state().turns[0].status === "running", "the turn works");
  host.updates({ status: "completed", result: "because", model: "GPT-5", durationMs: 42 }, turn.id);

  await until(() => controller.state().turns[0].status === "completed", "the turn settles");
  const [settled] = controller.state().turns;
  assert.equal(settled.result, "because");
  assert.equal(settled.model, "GPT-5");
  assert.equal(settled.durationMs, 42);
  assert.equal(settled.replyBodySeq, 2, "the finalized reply takes the shared body's next cursor");
  assert.equal(controller.status(codex.id), "idle", "a warm host with nothing running is idle");
});

test("a completed Member Turn with no final reply keeps partial text without treating it as the result", async () => {
  const { controller, adapter, store, io } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "continue" });
  adapter.started[0].updates({ status: "completed", result: null, noFinalReply: true, partial: "last readable output" }, turn.id);

  await until(() => controller.state().turns[0].status === "completed", "the empty final answer settles");
  await store.flush();
  const [settled] = controller.state().turns;
  assert.deepEqual(
    { status: settled.status, result: settled.result, noFinalReply: settled.noFinalReply, partial: settled.partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
  );
  const [run] = controller.runs();
  assert.deepEqual(
    { status: run.status, result: run.result, noFinalReply: run.noFinalReply, partial: run.partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
    "the timeline projection retains trailing partial output without turning it into a result",
  );

  const restored = new GroupStore({ dir: "/groups", groupId: "g-test", io, now: () => 1000 });
  await restored.load();
  const [afterRestart] = restored.current.turns;
  assert.deepEqual(
    { status: afterRestart.status, result: afterRestart.result, noFinalReply: afterRestart.noFinalReply, partial: afterRestart.partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
  );
  const restoredController = new GroupController({ groupId: "g-test", cwd: "/work", store: restored, startHost: adapter, now: () => 1000 });
  await restoredController.load();
  const [restoredRun] = restoredController.runs();
  assert.deepEqual(
    { status: restoredRun.status, result: restoredRun.result, noFinalReply: restoredRun.noFinalReply, partial: restoredRun.partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
    "the timeline projection retains the same terminal details after restart",
  );
});

test("a completed Member Turn keeps its rich blocks while its host is warm", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "draw it" });
  const host = adapter.started[0];
  const blocks = [{ type: "markdown", text: "Here it is" }, { type: "code", lang: "js", code: "x()" }];

  host.updates({ status: "completed", result: "Here it is", blocks }, turn.id);
  await until(() => controller.state().turns[0].status === "completed", "the turn settles");

  const [run] = controller.runs();
  assert.deepEqual(run.blocks, blocks, "the finished reply still draws its own blocks");
  assert.equal(run.streamText, null, "the streamed body is gone; only the blocks stay");

  host.updates({ status: "stopped" }, turn.id);
  await until(() => controller.state().turns[0].status === "completed", "a settled turn is never rewritten");
});

test("a blocked member's approval rides its running Member Turn and answers through its host", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "ship it" });
  const host = adapter.started[0];
  host.updates({ status: "running" }, turn.id);
  await until(() => controller.state().turns[0].status === "running", "the turn works");

  host.updates({
    dialog: {
      id: "d1", method: "permission", title: "Run rg?",
      choices: [{ id: "allow", label: "Allow once", kind: "allow" }, { id: "deny", label: "Deny", kind: "deny" }],
    },
  }, null);

  const [run] = controller.runs();
  assert.deepEqual(run.dialog, {
    id: "d1", title: "Run rg?", message: "",
    choices: [{ id: "allow", kind: "allow", label: "Allow once" }, { id: "deny", kind: "deny", label: "Deny" }],
  }, "the Member Turn card gets the inline approval with its host's real ids");
  assert.deepEqual(run.waiting, { id: "d1", method: "permission", title: "Run rg?" });
  const replyRow = buildRows([], { phase: "idle", dialog: null }, controller.runs()).find((row) => row.kind === "delegation-reply");
  assert.equal(replyRow?.dialog?.id, "d1", "the Member Turn's timeline row carries the approval to the card");
  assert.equal(replyRow?.waiting?.method, "permission");

  assert.equal(await controller.answer(codex.id, { choice: "allow", message: "  go ahead  " }), true);
  assert.deepEqual(host.answers, [{ dialog: "d1", choice: "allow", message: "go ahead" }],
    "the choice travels to the member's own host");
  await assert.rejects(controller.answer(codex.id, { choice: "later" }), /Unknown approval choice: later/);

  host.updates({ dialog: null }, null);
  assert.equal(controller.runs()[0].dialog, null, "the host clearing its dialog unhighlights the card");
  await assert.rejects(controller.answer(codex.id, { choice: "allow" }), /not waiting for approval/);
});

test("a question form points a Member Turn at Peek instead of an inline approval", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "ship it" });
  const host = adapter.started[0];
  host.updates({ status: "running" }, turn.id);
  await until(() => controller.state().turns[0].status === "running", "the turn works");

  host.updates({ dialog: { id: "d-q", method: "questions", title: "Three things" } }, null);

  const [run] = controller.runs();
  assert.equal(run.dialog, null, "no inline Allow / Deny for a form the card cannot render");
  assert.deepEqual(run.waiting, { id: "d-q", method: "questions", title: "Three things" });
  await assert.rejects(controller.answer(codex.id, { choice: "allow" }), /not waiting for approval/);
  assert.deepEqual(host.answers, []);
});

test("a Member Turn streams its answer and pulse without writing either to the snapshot", async () => {
  const { controller, adapter, store } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "explain" });
  const host = adapter.started[0];
  host.updates({ status: "running", progress: { text: "Reading src/main.js" } }, turn.id);
  host.updates({ streamText: "Bec" }, turn.id);

  await until(() => controller.runs()[0].streamText === "Bec", "the streamed body shows");
  const [run] = controller.runs();
  assert.deepEqual(run.progress, { text: "Reading src/main.js" }, "the pulse rides the turn");
  assert.equal(run.streamText, "Bec");
  const saved = JSON.parse(store.latest).turns[0];
  assert.equal(saved.streamText, undefined, "the snapshot keeps no streamed text");
  assert.equal(saved.progress, undefined, "and no progress pulse");

  host.updates({ status: "completed", result: "Because" }, turn.id);
  await until(() => controller.runs()[0].status === "completed", "the turn settles");
  assert.equal(controller.runs()[0].streamText, null, "a settled reply replaces its stream");
  assert.equal(controller.runs()[0].progress, null);
});

test("a Member Turn keeps live process details out of the Group snapshot and shared context", async () => {
  const gate = deferred();
  const { controller, adapter, store } = await makeGroup({ seed: ["codex", "claude"], sendGate: gate });
  const [codex, claude] = controller.active();
  const dispatch = controller.dispatch({ target: memberTarget(codex), text: "inspect" });
  await until(() => adapter.started.length === 1, "the codex host starts");
  const host = adapter.started[0];
  const items = [
    { id: "thought-1", kind: "thinking", text: "private reasoning marker", streaming: true },
    { id: "tool-1", kind: "tool", name: "read_file", status: "running", output: "private tool output marker" },
  ];
  host.updates({ progress: "Waiting for previous turn…", processItems: items, lastEventAt: 5100 }, controller.state().turns[0].id);

  const starting = controller.runs()[0];
  assert.equal(starting.status, "starting", "waiting progress does not mark the new Member Turn running");
  assert.equal(starting.progress, "Waiting for previous turn…");
  assert.deepEqual(starting.processItems, items);
  assert.equal(starting.lastEventAt, 5100);
  const repeated = items.map((item) => item.kind === "tool" ? { ...item, output: "another chunk" } : item);
  host.updates({ processItems: repeated, lastEventAt: 5150 }, controller.state().turns[0].id);
  assert.deepEqual(controller.runs()[0].processItems, repeated, "same-name activity still publishes its latest snapshot");
  assert.equal(controller.runs()[0].lastEventAt, 5150);
  const clockBack = [{ id: "tool-1", kind: "tool", name: "read_file", status: "running", output: "clock moved back" }];
  host.updates({ processItems: clockBack, lastEventAt: 5000 }, controller.state().turns[0].id);
  assert.deepEqual(controller.runs()[0].processItems, clockBack, "a wall-clock rollback cannot block the latest host snapshot");
  host.updates({ processItems: [{ ...clockBack[0], output: "same millisecond" }], lastEventAt: 5000 }, controller.state().turns[0].id);
  assert.equal(controller.runs()[0].processItems[0].output, "same millisecond", "same-time events still publish snapshots");
  host.updates({ processItems: [], lastEventAt: 5160 }, controller.state().turns[0].id);
  assert.deepEqual(controller.runs()[0].processItems, [], "an empty full snapshot removes prior live activity");
  host.updates({ processItems: repeated, lastEventAt: 5170 }, controller.state().turns[0].id);

  gate.resolve({ disposition: "started" });
  const turn = await dispatch;
  host.updates({ status: "completed", result: "public final answer", processItems: repeated, lastEventAt: 5200 }, turn.id);
  await until(() => controller.runs()[0].status === "completed", "the Member Turn settles");
  const run = controller.runs()[0];
  assert.deepEqual(run.processItems, repeated, "terminal warm state retains the last process snapshot");
  assert.equal(run.lastEventAt, 5200);
  host.updates({ processItems: [{ id: "late", kind: "tool", name: "old turn" }], lastEventAt: 5300 }, turn.id);
  assert.deepEqual(controller.runs()[0].processItems, repeated, "a late frame cannot change a terminal Member Turn");

  const saved = JSON.parse(store.latest);
  assert.equal(saved.turns[0].processItems, undefined, "the Group snapshot has no live process items");
  assert.equal(saved.turns[0].lastEventAt, undefined, "the Group snapshot has no live event time");
  assert.doesNotMatch(store.latest, /private reasoning marker|private tool output marker/);
  const context = encodeGroupContext({ snapshot: controller.state(), member: claude });
  assert.match(context.text, /public final answer/);
  assert.doesNotMatch(context.text, /private reasoning marker|private tool output marker/);
});

test("Enter on a working member steers it: the superseded turn settles stopped and merged", async () => {
  const { controller, adapter, store } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const first = await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const host = adapter.started[0];
  host.updates({ status: "running", streamText: "half an answer" }, first.id);
  await until(() => controller.runs()[0].status === "running", "the first turn works");

  const second = await controller.dispatch({ target: memberTarget(codex), text: "second" });
  await until(() => controller.state().turns.length === 2, "the steering turn lands");

  const [steered, working] = controller.state().turns;
  assert.equal(steered.status, "stopped", "the superseded turn never hangs running");
  assert.equal(steered.steered, true, "and says it merged into the new prompt");
  assert.equal(steered.result, null, "a steered turn keeps no half answer");
  assert.equal(controller.runs()[0].streamText, null, "its streamed body is dropped with the stop");
  assert.equal(working.id, second.id);
  assert.equal(working.status, "running");
  assert.equal(JSON.parse(store.latest).turns[0].steered, true, "the merge is persisted");
  assert.equal(working.userBodySeq, steered.userBodySeq + 2,
    "the merged prompt takes its own reply cursor, so the answer never reads as its predecessor's");
  assert.equal(steered.replyBodySeq, null, "a merged turn owns no reply of its own");

  // A terminal frame the host queued for the old run must not revive it.
  host.updates({ status: "completed", result: "late answer" }, first.id);
  await new Promise((resolve) => setImmediate(resolve));
  const [stillSteered] = controller.state().turns;
  assert.equal(stillSteered.status, "stopped", "a late terminal frame cannot revive a steered turn");
  assert.equal(stillSteered.steered, true);
  assert.equal(stillSteered.result, null, "and never attaches an answer to it");
  assert.equal(stillSteered.replyBodySeq, null);
});

test("a Stop then a late terminal frame keeps the turn stopped", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "work" });
  const host = adapter.started[0];
  host.updates({ status: "running", streamText: "partial" }, turn.id);
  await until(() => controller.state().turns[0].status === "running", "the turn works");

  controller.stopMember(codex.id);
  host.updates({ status: "stopped" }, turn.id);
  await until(() => controller.state().turns[0].status === "stopped", "the turn stops");
  host.updates({ status: "completed", result: "too late" }, turn.id);
  await new Promise((resolve) => setImmediate(resolve));

  const [stopped] = controller.state().turns;
  assert.equal(stopped.status, "stopped", "a late frame never rolls a stopped turn back to completed");
  assert.equal(stopped.result, "partial", "Stop retains the last readable text without changing its stopped state");
});

test("a queued Alt+Enter follow-up is never superseded by a steer", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const first = await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const host = adapter.started[0];
  host.send = async (payload) => {
    host.sent.push(payload);
    return payload.mode === "followUp" ? { disposition: "queued" } : { disposition: "started" };
  };
  host.updates({ status: "running" }, first.id);
  await until(() => controller.runs()[0].status === "running", "the first turn works");

  const queued = await controller.dispatch({ target: memberTarget(codex), text: "after this", mode: "followUp" });
  await controller.dispatch({ target: memberTarget(codex), text: "instead do this" });

  const [steered, pending, steering] = controller.state().turns;
  assert.equal(steered.steered, true, "the working turn is superseded");
  assert.equal(pending.id, queued.id);
  assert.equal(pending.status, "starting", "the queued follow-up keeps its turn");
  assert.equal(steering.status, "running");
});

test("a host that exits while blocked leaves no approval behind", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "ship it" });
  const host = adapter.started[0];
  host.updates({ status: "running" }, turn.id);
  await until(() => controller.state().turns[0].status === "running", "the turn works");
  host.updates({ dialog: { id: "d1", method: "permission", title: "Run it?", choices: [{ id: "allow", kind: "allow", label: "Allow" }] } }, null);
  await until(() => controller.status(codex.id) === "blocked", "the member blocks");

  host.updates({ hostExited: true }, null);

  assert.notEqual(controller.status(codex.id), "blocked", "a dead host leaves nobody able to answer its approval");
  assert.equal(controller.runs()[0].dialog, null, "and keeps no unanswerable approval on its card");
  assert.equal(controller.runs()[0].waiting, null);
  await controller.dispatch({ target: memberTarget(codex), text: "try again" });
  assert.equal(adapter.started.length, 2, "the next prompt wakes a fresh host");
});

test("a blocked member refuses dispatch and the Group Chat keeps its history", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  await controller.dispatch({ target: memberTarget(codex), text: "ship it" });
  const host = adapter.started[0];
  host.updates({ dialog: { id: "d1", title: "Run rm -rf?" } }, null);
  await until(() => controller.status(codex.id) === "blocked", "the member blocks");

  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "and again" }), /needs you/);
  assert.equal(controller.state().turns.length, 1, "the refused prompt never became a Member Turn");
  assert.equal(host.sent.length, 1);
});

test("a member starts once even when two prompts address it at the same moment", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const gate = adapter.installGate();
  const first = controller.dispatch({ target: memberTarget(codex), text: "one" });
  const second = controller.dispatch({ target: memberTarget(codex), text: "two" });
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(adapter.started.length, 1, "concurrent startup is deduplicated");
  assert.deepEqual(adapter.started[0].sent.map((x) => x.text), ["one", "two"]);
});

test("images travel straight to the addressed member's host", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  await controller.dispatch({ target: memberTarget(codex), text: "", images: ["/tmp/shot.png"], mode: "followUp" });
  assert.deepEqual(adapter.started[0].sent[0].images, ["/tmp/shot.png"]);
  assert.equal(adapter.started[0].sent[0].mode, "followUp");
});

test("an empty prompt and a prompt with no member are both refused before any host starts", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "   " }), /Nothing to send/);
  await assert.rejects(controller.dispatch({ target: null, text: "hello" }), /Address a Group Member/);
  assert.equal(adapter.started.length, 0);
  assert.equal(controller.state().turns.length, 0);
});

test("a new member named by a provider pill is created lazily with the next ordinal", async () => {
  const { controller, adapter, store } = await makeGroup({ seed: ["codex"] });
  const turn = await controller.dispatch({ target: { kind: "provider", provider: "codex", label: "Codex" }, text: "hi" });
  assert.ok(turn.memberId);
  const labels = controller.members().map((m) => m.label);
  assert.deepEqual(labels, ["codex #1", "codex #2"]);
  assert.equal(adapter.started[0].label, "codex #2");
  const saved = JSON.parse(store.latest);
  assert.deepEqual(saved.members.map((m) => m.label), ["codex #1", "codex #2"], "the roster is persisted on the first turn");
});

test("closing a member stops its host, settles its turn, and takes it out of the @ targets", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = controller.active().find((m) => m.provider === "codex");
  const claude = controller.active().find((m) => m.provider === "claude");
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "work" });
  await until(() => adapter.started.length === 1, "the host starts");

  controller.closeMember(codex.id);
  await until(() => controller.member(codex.id).status === "closed", "the member closes");
  await until(() => controller.state().turns[0].status === "stopped", "its turn settles stopped");

  assert.equal(adapter.started[0].closed, true, "its host is shut down");
  assert.deepEqual(controller.active().map((m) => m.id), [claude.id]);
  assert.equal(controller.pill(codex.id), null, "a closed member can no longer be an @pill");
  assert.equal(controller.state().turns[0].memberId, codex.id, "its history stays on the timeline");
  assert.equal(turn.id, controller.state().turns[0].id);

  controller.reopenMember(codex.id);
  await until(() => controller.member(codex.id).status === "open", "it reopens cold");
  assert.ok(controller.pill(codex.id), "reopened members are addressable again");
});

test("promoting a member detaches it: it leaves the roster and keeps its own tab", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = controller.active().find((m) => m.provider === "codex");
  const claude = controller.active().find((m) => m.provider === "claude");
  await controller.dispatch({ target: memberTarget(codex), text: "work" });

  const promoted = controller.promoteMember(codex.id);
  await until(() => controller.member(codex.id).promoted === true, "the member is promoted");
  assert.deepEqual(controller.active().map((m) => m.id), [claude.id]);
  assert.equal(controller.pill(codex.id), null);
  assert.equal(promoted.id, codex.id, "the promoted member is handed back to the view, which opens its tab once");
  assert.deepEqual(controller.history().map((m) => m.id), [codex.id]);
  assert.equal(controller.sessionState(codex.id).promoted, true);
});

test("the composer's ↑ history is the Group Chat's own prompts, envelopes stripped", async () => {
  const { controller } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  await controller.dispatch({ target: memberTarget(codex), text: "second\n\n[[herdr:group-context v=1 mode=full]]\nold turns\n[[/herdr:group-context]]" });
  assert.deepEqual(controller.sentPrompts().map(({ text }) => text), ["second", "first"]);
  assert.deepEqual(controller.sentPrompts().map(({ memberId, label }) => [memberId, label]),
    [[codex.id, "codex #1"], [codex.id, "codex #1"]], "each recalled prompt names the member it was addressed to");
});

test("files come from a warm member's own workspace, else from the Group Chat's cwd", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const local = [];
  controller.filesProvider = async ({ query }) => { local.push(query); return query ? ["src/app.ts"] : ["src/app.ts", "README.md"]; };

  assert.deepEqual(await controller.files("app"), ["src/app.ts"], "no warm member: the Group Chat's cwd answers");
  assert.deepEqual(local, ["app"]);

  adapter.started.length = 0;
  await controller.dispatch({ target: memberTarget(codex), text: "warm up" });
  adapter.started[0].req = async (op, args) => {
    assert.equal(op, "files");
    return { files: [`${args.query}::from-host`] };
  };
  assert.deepEqual(await controller.files("app"), ["app::from-host"], "a warm member's host lists the workspace");
});

// The member host is its own single-provider `herdr-chat-host`: no parent
// terminal, and the labels the workbench resolves a Group Member by.
const connectionSource = await readFile(new URL("../mods/chat/connection.js", import.meta.url), "utf8");
const storeSource = await readFile(new URL("../mods/chat/store.js", import.meta.url), "utf8");
const utilSource = await readFile(new URL("../mods/chat/util.js", import.meta.url), "utf8");
const turnEventsSource = await readFile(new URL("../mods/chat/turn-events.js", import.meta.url), "utf8");
const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
const turnEvents = new Function(`${moduleBody(turnEventsSource)}\nreturn { activity, matchesPrompt, isProviderOutput, evidence, acknowledgement, terminalResult, decideTurn };`)();

// The host's TCP link, faked: the handshake a member host answers with.
class FakeLink {
  constructor(records = null) {
    this.closed = false;
    this.queue = [(records ?? [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", editorText: null }, items: [] },
    ]).map((record) => JSON.stringify(record))];
    this.waiters = [];
  }

  async send() {}

  async next() {
    if (this.queue.length) return this.queue.shift();
    if (this.closed) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close() {
    this.closed = true;
    for (const resolve of this.waiters.splice(0)) resolve(null);
  }
}

const memberTerminal = (labels = {}) => ({
  address: "t-member", name: "s-1", state: "live", argv: ["herdr-chat-host"],
  labels: { "herdr-chat.chat": "s-1", ...labels },
});

function loadConnection({ config = {}, registryEntry = null, terminals = () => [memberTerminal()], linkRecords = null, hcResults = null, onHc = null } = {}) {
  const files = new Map([[`/app/mods/chat/config.json`, JSON.stringify(config)]]);
  const cache = new Map();
  const shared = (key) => cache.get(key);
  const setShared = (key, value) => cache.set(key, value);
  const started = [];
  const records = [{ id: "codex", command: "codex", installed: true, resolvedCommand: "/usr/bin/codex" }];
  const util = new Function(
    "svg", "image", "div", "h_flex", "appHome", "exec", "readTextFile", "settings", "setShared", "shared", "randomBytes", "randomUUID",
    `${moduleBody(utilSource)}\nreturn { MOD, PROVIDERS, DEFAULT_PROVIDER, hexId, message, typedText, providerFromAgentKey, providerRegistryReady };`,
  )(() => ({}), () => ({}), () => ({}), () => ({}), () => "/app",
    async () => ({ code: 0, stdout: JSON.stringify(records), stderr: "" }),
    async (path) => files.get(path) ?? null, () => ({}), setShared, shared, randomUUID, randomUUID);
  const { Store } = new Function("typedText", `${moduleBody(storeSource)}\nreturn { Store };`)(util.typedText);
  const connection = new Function(
    "appHome", "hc", "knownAgents", "readTextFile", "terminals", "openLink", "Store",
    "DEFAULT_PROVIDER", "MOD", "PROVIDERS", "hexId", "message", "typedText", "providerFromAgentKey", "providerRegistryReady", "Date", "turnEvents",
    `${moduleBody(connectionSource)}\nreturn { groupAdapter };`,
  )(
    () => "/app",
    async (args) => {
      started.push(args);
      onHc?.(args);
      return hcResults?.length ? hcResults.shift() : { code: 0, stdout: JSON.stringify({ address: "t-member" }), stderr: "" };
    },
    async () => [],
    async (path) => {
      if (!path.includes("/chats/")) return files.get(path) ?? null;
      const id = path.split("/").at(-1).replace(/\.json$/, "");
      const address = started.length ? "t-member" : null;
      const custom = registryEntry?.(id, { address });
      if (custom !== undefined) return custom == null ? null : JSON.stringify(custom);
      return JSON.stringify({ chat: id, pid: 7, port: 4171, token: "t", terminal: address, startedAt: 1 });
    },
    terminals,
    async () => new FakeLink(linkRecords ?? undefined),
    Store, util.DEFAULT_PROVIDER, util.MOD, util.PROVIDERS, util.hexId, util.message, util.typedText, util.providerFromAgentKey, util.providerRegistryReady,
    { now: () => 1_000 }, turnEvents,
  );
  return { ...connection, started };
}

test("a member host runs with --no-parent and the labels the workbench finds it by", async () => {
  const runtime = loadConnection({ config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" } });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });

  await adapter.startHost({ memberId: "s-1", provider: "codex", label: "codex #1", sessionFile: "/sessions/codex-1.jsonl", onUpdate() {} });

  const argv = runtime.started[0];
  assert.ok(argv.includes("--no-parent"), "a Group Member has no Primary Agent to be a child of");
  assert.ok(!argv.includes("--parent"), "never a fake parent terminal");
  assert.ok(!argv.includes("--outlive-parent"), "a Group Member has no process parent to outlive");
  for (const label of ["herdr-chat.chat=s-1", "herdr-chat.role=group-member", "herdr-chat.group=g-1", "herdr-chat.provider=codex", "herdr-chat.session-label=codex #1"]) {
    assert.ok(argv.includes(label), `missing label ${label}`);
  }
  assert.ok(argv.includes("--session") && argv.includes("/sessions/codex-1.jsonl"), "a cold member resumes its own native session");
});

test("Stop settles a running turn and its queued follow-up together", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const first = await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const host = adapter.started[0];
  host.send = async (payload) => {
    host.sent.push(payload);
    return payload.mode === "followUp" ? { disposition: "queued" } : { disposition: "started" };
  };
  host.updates({ status: "running" }, first.id);
  await until(() => controller.state().turns[0].status === "running", "the first turn works");

  const queued = await controller.dispatch({ target: memberTarget(codex), text: "after", mode: "followUp" });
  controller.stopMember(codex.id);
  await until(() => controller.state().turns.every((turn) => turn.status === "stopped"), "both turns stop");
  assert.equal(controller.state().turns.find((turn) => turn.id === queued.id).status, "stopped",
    "the queued follow-up is settled too, never left hanging");
});

test("Stop during a cold start settles the turn and never revives it", async () => {
  const { controller, adapter } = await makeGroup();
  const codex = await controller.addMember("codex");
  const gate = adapter.installGate();
  const pending = controller.dispatch({ target: { kind: "session", sessionId: codex.id, provider: "codex", label: codex.label }, text: "slow" });
  await until(() => controller.state().turns.length === 1, "the turn is recorded before its host starts");

  controller.stopMember(codex.id);
  gate.resolve();
  await pending.catch(() => {});

  const turn = controller.state().turns[0];
  assert.equal(turn.status, "stopped", "the awaited start never revives a stopped turn");
  assert.equal(turn.result, null);
  assert.equal(adapter.started[0].sent.length, 0,
    "the prompt a Stop cancelled during the cold start is never sent to the host it woke");
});

// ---- a Group Member's warm host survives a reload too (spec #34 / ADR-0005) --

const groupEntry = (id, terminal = "t-member") => ({
  chat: id, pid: 7, port: 4171, token: "t", terminal, provider: "codex", startedAt: 1,
});

test("a reload reattaches the Group Member's warm host without replaying its history as a new turn", async () => {
  const runtime = loadConnection({
    config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" },
    registryEntry: (id) => groupEntry(id),
    terminals: () => [memberTerminal({ "herdr-chat.role": "group-member", "herdr-chat.group": "g-1" })],
    linkRecords: [
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "working", editorText: null }, items: [
        { id: "u-old", kind: "user", ts: 1, text: "sent before the reload", source: "composer" },
        { id: "a-old", kind: "assistant", ts: 2, text: "still going", streaming: true },
      ] },
    ],
  });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });
  const updates = [];

  const host = await adapter.startHost({
    memberId: "s-1", provider: "codex", label: "codex #1",
    onUpdate: (update, runId) => updates.push([update, runId]),
  });

  assert.equal(host.address, "t-member", "the handle names the host that is already running");
  assert.deepEqual(runtime.started, [], "no `hc run --name` is issued after a reload");
  assert.equal(typeof host.req, "function", "the warm host still answers the Group Chat's `@file` menu");
  assert.ok(host.store, "and its conversation state is read from it");
  assert.deepEqual(updates.filter(([update]) => update?.externalTurn), [],
    "the host's own history is never replayed as a new Member Turn");
});

test("another Group Chat's member is never taken back or killed", async () => {
  const otherGroup = memberTerminal({ "herdr-chat.chat": "s-1", "herdr-chat.role": "group-member", "herdr-chat.group": "g-2" });
  const runtime = loadConnection({
    config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" },
    registryEntry: (id, { address }) => groupEntry(id, address ?? "t-member"),
    terminals: () => [otherGroup],
  });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });

  const host = await adapter.startHost({ memberId: "s-1", provider: "codex", label: "codex #1", onUpdate() {} });

  assert.equal(host.address, "t-member", "a fresh member host starts instead of borrowing another group's");
  assert.deepEqual(runtime.started.map((argv) => argv[0]), ["run"], "nothing is killed: the other host is not ours");
});

test("a promoted Group Member refuses a rival host in the parent Group Chat", async () => {
  const promoted = memberTerminal({ "herdr-chat.role": "host" });
  const runtime = loadConnection({
    config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" },
    registryEntry: (id) => groupEntry(id),
    terminals: () => [promoted],
  });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });

  await assert.rejects(adapter.startHost({ memberId: "s-1", provider: "codex", label: "codex #1", onUpdate() {} }),
    /already open in its own tab/);
  assert.deepEqual(runtime.started, [], "neither a rival `hc run` nor a kill of the tab's host");
});

test("a Group Member's own login shell on the name is cleared, and a name_taken race retried once", async () => {
  const zombie = memberTerminal({ "herdr-chat.role": "group-member", "herdr-chat.group": "g-1" });
  let ran = false;
  const runtime = loadConnection({
    config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" },
    registryEntry: (id, { address }) => address ? groupEntry(id) : null,
    terminals: () => (ran ? [zombie] : []),
    onHc: (argv) => { if (argv[0] === "run") ran = true; },
    hcResults: [
      { code: 1, stdout: "", stderr: 'couldn\'t start the host: {"error":{"kind":"name_taken","message":"a live terminal is already named s-1"}}' },
      { code: 0, stdout: "", stderr: "" },
      { code: 0, stdout: JSON.stringify({ address: "t-member" }), stderr: "" },
    ],
  });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });

  const host = await adapter.startHost({ memberId: "s-1", provider: "codex", label: "codex #1", onUpdate() {} });

  assert.deepEqual(runtime.started.map((argv) => argv[0]), ["run", "kill", "run"], "one cleanup, one retry");
  assert.equal(host.address, "t-member");
  assert.equal(runtime.started[1][1], "t-member", "only this member's own labelled terminal goes");
});

test("an unrelated shell that holds the member's name is never killed and the error is surfaced", async () => {
  const stranger = { address: "t-mine", name: "s-1", state: "live", argv: ["-zsh"], labels: {} };
  const runtime = loadConnection({
    config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" },
    registryEntry: () => null,
    terminals: () => [stranger],
    hcResults: [
      { code: 1, stdout: "", stderr: 'couldn\'t start the host: {"error":{"kind":"name_taken","message":"a live terminal is already named s-1"}}' },
    ],
  });
  const cx = { spawn: (fn) => Promise.resolve().then(() => fn(cx)), sleep: async () => {}, timer: { every() {}, after() {} } };
  const adapter = runtime.groupAdapter({ cx, cwd: "/work/tree", groupId: "g-1" });

  await assert.rejects(adapter.startHost({ memberId: "s-1", provider: "codex", label: "codex #1", onUpdate() {} }),
    /name_taken/);
  assert.equal(runtime.started.some((argv) => argv[0] === "kill"), false,
    "a stranger's terminal is never a Group Member's to kill");
  assert.equal(runtime.started.filter((argv) => argv[0] === "run").length, 1, "no blind retry");
});
