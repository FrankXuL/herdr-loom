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
