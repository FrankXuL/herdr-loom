import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GroupController, memberTarget } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";

// A real filesystem where every write is a same-directory temp file renamed into
// place and the expected contents are checked first: the app adapter's CAS.
function realIo(dir) {
  const readFileUncapped = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    readFile: readFileUncapped,
    unlink: async (file) => {
      try { await unlink(file); } catch {}
    },
    write: async (file, text, expected = null) => {
      if ((await readFileUncapped(file)) !== (expected ?? null)) {
        const conflict = new Error("CAS conflict");
        conflict.conflict = true;
        throw conflict;
      }
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

function fakeAdapter({ providers = ["codex", "claude"] } = {}) {
  const started = [];
  let failNext = null;
  return {
    started,
    failNextStart(error) { failNext = error ?? new Error("host did not start"); },
    installedProviders: async () => providers,
    async startHost({ memberId, provider, label, sessionFile = null, onUpdate }) {
      if (failNext) {
        const error = failNext;
        failNext = null;
        throw error;
      }
      const handle = {
        memberId, provider, label, address: `t-${memberId}`, sessionFile, updates: onUpdate, sent: [], closed: false,
        disposition: "queued",
        store: { state: { commands: [], model: { name: "GPT-5" }, usage: { percent: 3 } } },
        async send(payload) { handle.sent.push(payload); return { disposition: handle.disposition }; },
        async answer() {},
        async stop() {},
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

async function makeGroup({ seed = [] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "herdr-group-lifecycle-"));
  const io = realIo(dir);
  const store = new GroupStore({ dir: `${dir}/groups`, groupId: "g-test", io, now: () => 1000 });
  await store.load();
  const adapter = fakeAdapter();
  const controller = new GroupController({
    groupId: "g-test", cwd: "/work", store, startHost: adapter, now: () => 1000, io, onChange: () => {},
  });
  await controller.load();
  for (const provider of seed) await controller.addMember(provider);
  return { controller, adapter, store, dir };
}

const until = async (predicate, what) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const byProvider = (controller, provider) => controller.active().find((member) => member.provider === provider);
const hostFor = (adapter, member) => {
  const host = adapter.started.find((entry) => entry.memberId === member.id);
  assert.ok(host, `a host for ${member.label}`);
  return host;
};

async function permissionTurn(controller, adapter, member, { text = "inspect the change", id = "approval" } = {}) {
  const turn = await controller.dispatch({ target: memberTarget(member), text });
  const host = hostFor(adapter, member);
  host.updates({ status: "running" }, turn.id);
  const dialog = {
    id, method: "permission", title: "Allow command?",
    choices: [{ id: "allow", kind: "allow", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
  };
  // Connection.#emitDialog mirrors the Host's current snapshot into the
  // controller callback; the stale Host store remains available after Stop.
  host.store.state.dialog = dialog;
  host.store.state.waiting = { id, method: "permission", title: dialog.title };
  host.updates({ dialog }, null);
  return { turn, host, dialog };
}
async function peerExchange(controller, adapter, member, text, result) {
  const turn = await controller.dispatch({ target: memberTarget(member), text });
  const host = hostFor(adapter, member);
  host.updates({ status: "completed", result }, turn.id);
  await until(() => controller.state().turns.find((entry) => entry.id === turn.id)?.status === "completed", "the peer turn settles");
  return host;
}

test("a brand-new Group Member whose first prompt never reached a host is reaped, and its ordinal stays burned", async () => {
  const { controller, adapter, dir } = await makeGroup();
  adapter.failNextStart(new Error("the provider is not installed"));

  await assert.rejects(
    controller.dispatch({ target: { kind: "provider", provider: "codex", label: "codex" }, text: "outline the store" }),
    /not installed/,
  );
  assert.deepEqual(controller.members(), [], "a member that never started a valid turn leaves no roster row");
  assert.deepEqual(controller.state().turns, [], "nor a placeholder turn the person would have to read");
  const reopened = new GroupStore({ dir: `${dir}/groups`, groupId: "g-test", io: realIo(dir), now: () => 2000 });
  await reopened.load();
  assert.deepEqual(reopened.state().members, [], "a cold load of the emptied Group Chat resurrects nobody");
  assert.equal(reopened.error(), null);

  const next = await controller.addMember("codex");
  assert.equal(next.label, "codex #2", "the burned ordinal is never reused");
});

test("closing a member with no history reaps it; one that already answered keeps its turns as Closed", async () => {
  const { controller, adapter } = await makeGroup();
  const fresh = await controller.addMember("codex");
  controller.closeMember(fresh.id);
  await until(() => controller.members().length === 0, "the unused member is reaped");

  const busy = await controller.addMember("claude");
  await peerExchange(controller, adapter, busy, "review the seam", "It holds.");
  controller.closeMember(busy.id);
  const closed = controller.member(busy.id);
  assert.equal(closed.status, "closed", "a member with history stays on the roster, hibernated");
  assert.equal(controller.active().length, 0, "and is gone from the @ menu");
  assert.equal(controller.state().turns.length, 1, "its Member Turn is preserved");
  assert.equal(controller.pill(busy.id), null, "a Closed member takes no new pill");
  assert.equal(controller.history().some((entry) => entry.id === busy.id), true, "it enters the roster's history");
});

test("stopping a Group Member clears its approval after the Host emits Stopped", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const [codex, claude] = controller.active();
  const { turn, host } = await permissionTurn(controller, adapter, codex, { id: "approval-stop-success" });
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, true);

  // Host.stop() finishes each accepted run by emitting a terminal status frame.
  // That frame does not include a dialog update, matching Host.stop's contract.
  host.stop = async () => host.updates({ status: "stopped" }, turn.id);
  await controller.stopMember(codex.id);

  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).status, "stopped");
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, false,
    "the stopped turn no longer advertises an approval that cannot be answered");
  assert.equal(controller.runs().find((entry) => entry.id === turn.id).dialog, null);
  const next = await controller.dispatch({ target: memberTarget(codex), text: "continue after stop" });
  assert.equal(next.status, "starting", "the same Group Member accepts a follow-up after Stop");
  host.store.state.dialog = { id: "new-approval", method: "permission", title: "Allow another command?", choices: [{ id: "allow", kind: "allow", label: "Allow" }] };
  host.updates({ dialog: host.store.state.dialog }, null);
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, true,
    "a new approval from the same warm Host is not hidden with the stale one");
  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "wait for the new approval" }), /needs you/);
  const other = await controller.dispatch({ target: memberTarget(claude), text: "check independently" });
  assert.equal(other.status, "starting", "another Group Member remains independently usable");
});
test("a failed live Group Member Host.stop preserves its approval and active turn", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const [codex, claude] = controller.active();
  const { turn, host, dialog: approval } = await permissionTurn(controller, adapter, codex, { id: "approval-stop-failure" });
  host.stop = async () => { throw new Error("abort request failed"); };

  await assert.rejects(controller.stopMember(codex.id), /abort request failed/);
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).status, "running",
    "a still-live Host retains ownership of the turn after abort fails");
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, true,
    "the approval remains visible and answerable");
  assert.equal(controller.runs().find((entry) => entry.id === turn.id).dialog?.id, approval.id);
  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "do not send while approval waits" }), /needs you/);
  const other = await controller.dispatch({ target: memberTarget(claude), text: "check independently" });
  assert.equal(other.status, "starting", "another Group Member remains independently usable");
});
test("a successful Host.stop without a terminal receipt uses the stopped fallback and clears its old approval", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const { turn, host } = await permissionTurn(controller, adapter, codex, { text: "stop without event", id: "approval-no-terminal" });
  host.updates({ streamText: "last readable output" }, turn.id);
  host.stop = async () => {};

  await controller.stopMember(codex.id);
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).status, "stopped",
    "the fallback settles a Host that stops without a terminal event");
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).result, "last readable output");
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, false);
  assert.equal(controller.runs().find((entry) => entry.id === turn.id).dialog, null);
  const next = await controller.dispatch({ target: memberTarget(codex), text: "next turn" });
  assert.equal(next.status, "starting", "the old Host snapshot does not block the next turn");
});
test("a stopped Host acknowledgement leaves old and shared-body cursors unchanged", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const prior = await controller.dispatch({ target: memberTarget(codex), text: "keep this turn" });
  const host = hostFor(adapter, codex);
  host.updates({ status: "completed", result: "prior accepted answer" }, prior.id);
  const cursor = controller.member(codex.id).syncedBodySeq;

  host.disposition = "stopped";
  const stopped = await controller.dispatch({ target: memberTarget(codex), text: "Host stopped this prompt" });
  const turns = controller.state().turns;

  assert.equal(turns.find((turn) => turn.id === prior.id).status, "completed");
  assert.equal(turns.find((turn) => turn.id === prior.id).steered, undefined);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.userBodySeq, null, "the Host did not accept the stopped prompt into shared context");
  assert.equal(controller.member(codex.id).syncedBodySeq, cursor, "a stopped ACK cannot consume the prior shared-body delta");
});
test("failed Member Turns preserve their trailing live text without promoting it to a final answer", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "fail after progress" });
  const host = hostFor(adapter, codex);
  host.updates({ streamText: "last readable output" }, turn.id);
  host.updates({ status: "failed", error: "provider ended" }, turn.id);

  const failed = controller.state().turns.find((entry) => entry.id === turn.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "provider ended");
  assert.equal(failed.result, "last readable output");
});
test("a steered Member Turn has no duplicate reply body", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const prior = await controller.dispatch({ target: memberTarget(codex), text: "first prompt" });
  const host = hostFor(adapter, codex);
  host.disposition = "started";
  host.updates({ status: "running", streamText: "old partial reply" }, prior.id);

  const steered = await controller.dispatch({ target: memberTarget(codex), text: "steering prompt", mode: "auto" });
  const old = controller.state().turns.find((turn) => turn.id === prior.id);

  assert.equal(old.status, "stopped");
  assert.equal(old.steered, true);
  assert.equal(old.result, null);
  assert.equal(old.replyBodySeq, null, "the superseded turn does not publish a reply in shared context");
  assert.equal(steered.status, "running");
});
test("a rejected stop from a Host that is confirmed dead settles and clears its approval", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const { turn, host } = await permissionTurn(controller, adapter, codex, { text: "host exits during stop", id: "approval-dead-host" });
  host.stop = async () => { host.closed = true; throw new Error("abort failed after host exit"); };

  await controller.stopMember(codex.id);
  assert.equal(controller.state().turns.find((entry) => entry.id === turn.id).status, "stopped");
  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, false);
  assert.equal(controller.runs().find((entry) => entry.id === turn.id).dialog, null);
});
test("dispatch waits for Stop to finish before sending a new turn to the same Host", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "first turn" });
  const host = hostFor(adapter, codex);
  host.updates({ status: "running" }, turn.id);
  let finishStop;
  host.stop = async () => {
    host.updates({ status: "stopped" }, turn.id);
    await new Promise((resolve) => { finishStop = resolve; });
  };

  const stopping = controller.stopMember(codex.id);
  await until(() => controller.state().turns.find((entry) => entry.id === turn.id).status === "stopped", "the Host terminal before Stop returns");
  const sentBefore = host.sent.length;
  const dispatching = controller.dispatch({ target: memberTarget(codex), text: "next turn" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.sent.length, sentBefore, "the new prompt does not reach a Host while its Stop is still in flight");
  finishStop();
  await stopping;
  const next = await dispatching;
  assert.equal(next.status, "starting");
  assert.equal(host.sent.length, sentBefore + 1, "the new turn is sent after Stop settles");
});
test("a fresh approval update during Stop remains available after the old turn settles", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const [codex] = controller.active();
  const { turn, host } = await permissionTurn(controller, adapter, codex, { id: "approval-before-stop" });
  let finishStop;
  host.stop = async () => {
    host.updates({ status: "stopped" }, turn.id);
    await new Promise((resolve) => { finishStop = resolve; });
  };

  const stopping = controller.stopMember(codex.id);
  await until(() => controller.state().turns.find((entry) => entry.id === turn.id).status === "stopped", "the old turn terminal");
  const nextApproval = {
    id: "approval-after-stop-start", method: "permission", title: "Allow follow-up?",
    choices: [{ id: "allow", kind: "allow", label: "Allow" }],
  };
  host.store.state.dialog = nextApproval;
  host.updates({ dialog: nextApproval }, null);
  finishStop();
  await stopping;

  assert.equal(controller.recipientState(`group:g-test:${codex.id}`).waiting, true);
  assert.equal(controller.status(codex.id), "blocked", "the fresh approval remains visible to the Group Member");
  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "respect the fresh approval" }), /needs you/);
});
test("the native Group Member Stop action reports controller failures", async () => {
  const source = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");
  const start = source.indexOf("  stopMember(id, cx) {");
  const end = source.indexOf("\n  closeMember(id, cx)", start);
  assert.ok(start >= 0 && end > start, "the Group Member Stop handler exists");
  const method = source.slice(start, end);
  const stopMember = new Function("message", `return ({ ${method} }).stopMember`)((error) => error?.message ?? String(error));
  const flashes = [];
  const calls = [];
  let task = null;
  let notifications = 0;
  const cx = {
    spawn(callback) { task = callback(cx); },
    notify() { notifications++; },
  };
  const view = {
    group: { async stopMember(id) { calls.push(id); throw new Error("abort refused"); } },
    debug: { mark() {} },
    flash(text) { flashes.push(text); },
  };

  stopMember.call(view, "member-1", cx);
  await task;
  assert.deepEqual(calls, ["member-1"]);
  assert.deepEqual(flashes, ["Stop Group Member: abort refused"]);
  assert.equal(notifications, 1, "the native view refreshes after showing the stop failure");
});
test("handled and pending Host receipts settle only at their real terminal boundaries", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const [codex, claude] = controller.active();
  await controller.warmMember(codex.id);
  await controller.warmMember(claude.id);
  const codexHost = hostFor(adapter, codex);
  codexHost.send = async (payload) => {
    codexHost.sent.push(payload);
    // A handled command is already complete when the Host acknowledges it.
    codexHost.updates({ status: "completed", result: "command handled" }, payload.runId);
    return { disposition: "handled" };
  };
  const handled = await controller.dispatch({ target: memberTarget(codex), text: "/help" });
  assert.equal(controller.state().turns.find((entry) => entry.id === handled.id).status, "completed");

  const claudeHost = hostFor(adapter, claude);
  let resolveAcceptance;
  let enteredSend;
  const accepted = new Promise((resolve) => { resolveAcceptance = resolve; });
  const entered = new Promise((resolve) => { enteredSend = resolve; });
  claudeHost.send = async (payload) => {
    claudeHost.sent.push(payload);
    enteredSend();
    // HostClient.send waits for actual prompt acceptance before returning `pending`.
    await accepted;
    return { disposition: "pending" };
  };
  const dispatching = controller.dispatch({ target: memberTarget(claude), text: "accepted after echo" });
  await entered;
  const pending = controller.state().turns.find((entry) => entry.memberId === claude.id);
  assert.equal(pending.status, "starting", "a send waiting for host acceptance is not yet running or terminal");
  claudeHost.updates({ status: "running" }, pending.id);
  resolveAcceptance();
  await dispatching;
  assert.equal(controller.state().turns.find((entry) => entry.id === pending.id).status, "running",
    "the accepted pending receipt cannot leave dispatch hanging or overwrite the Host's running event");
});
test("closing a member that was only warmed for Peek ends its host and reaps it", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const codex = byProvider(controller, "codex");
  await controller.warmMember(codex.id);
  assert.equal(adapter.started.length, 1, "Peek warms the member's host without a turn");
  controller.closeMember(codex.id);
  await until(() => controller.members().length === 0, "the never-asked member is reaped");
  assert.equal(adapter.started[0].closed, true, "and its host is not left running");
});

test("closing a Group Chat hibernates unpromoted members but never stops a promoted tab's host", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, codex, "one", "answer one");
  await peerExchange(controller, adapter, claude, "two", "answer two");

  const claudeHost = adapter.started.find((host) => host.memberId === claude.id);
  const promoted = controller.promoteMember(claude.id);
  assert.equal(promoted.promoted, true);

  await controller.shutdown();
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);
  assert.equal(codexHost.closed, true, "a hibernated member's host ends");
  assert.equal(claudeHost.closed, false, "a promoted tab's host is its own Chat's to end");
  assert.equal(controller.member(codex.id).status, "open", "hibernation is not Close: the member stays open");
  assert.equal(controller.member(claude.id).promoted, true);
});

test("a Reopened member catches up the body it missed before its next prompt", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");

  // Seed the shared body, then let claude sync up to it: its first envelope is
  // what moves its cursor, exactly as a member's second prompt does.
  await peerExchange(controller, adapter, codex, "seed prompt", "seed answer");
  const claudeHost = await peerExchange(controller, adapter, claude, "first design", "first answer");
  assert.ok(controller.member(claude.id).syncedBodySeq > 0, "claude saw the seeded exchange");
  claudeHost.updates({ sessionFile: "/sessions/claude-1.jsonl" });
  await until(() => controller.member(claude.id).sessionFile === "/sessions/claude-1.jsonl", "the native file lands");

  controller.closeMember(claude.id);
  assert.equal(controller.member(claude.id).status, "closed");
  await peerExchange(controller, adapter, codex, "missed prompt", "missed answer");
  controller.reopenMember(claude.id);
  assert.equal(controller.member(claude.id).status, "open", "Reopen is a cold open, not a warm host");
  assert.equal(controller.warm(claude.id), false, "no host until the next prompt");

  await controller.dispatch({ target: memberTarget(controller.member(claude.id)), text: "back again" });
  const hosts = adapter.started.filter((entry) => entry.memberId === claude.id);
  assert.equal(hosts.length, 2, "the reopened member starts a fresh host");
  const host = hosts[hosts.length - 1];
  assert.equal(host.sessionFile, "/sessions/claude-1.jsonl", "a cold member resumes its own native session");
  const text = host.sent[host.sent.length - 1].text;
  assert.ok(text.startsWith("back again\n\n[[herdr:group-context v=1 mode=delta"), text.slice(0, 120));
  assert.match(text, /missed prompt/, "the turns it missed while Closed travel in the delta");
  assert.match(text, /missed answer/);
  assert.ok(!text.includes("seed prompt"), "what it already saw is not replayed");
});
