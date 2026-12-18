import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  GROUP_DEFAULT_TITLE, groupAggregate, groupEntry, groupTitle, memberOrphanReason, memberTarget,
} from "../mods/chat/group-controller.js";
import { GroupController } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";
import { GROUPS_SHARED, GroupCatalog, MemberContextPublisher } from "../mods/chat/context-publish.js";

// A real filesystem where every write is a same-directory temp file renamed into
// place and the expected contents are checked first: the app adapter's CAS.
function realIo(dir) {
  const readFileUncapped = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    readFile: readFileUncapped,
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
  return {
    started,
    installedProviders: async () => providers,
    async startHost({ memberId, provider, label, onUpdate }) {
      const handle = {
        memberId, provider, label, address: `t-${memberId}`, updates: onUpdate, sent: [], closed: false,
        store: { state: { model: { name: "GPT-5" }, usage: { percent: 12, contextTokens: 3000, contextWindow: 25000 } } },
        async send(payload) { handle.sent.push(payload); return { disposition: "queued" }; },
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "herdr-group-topology-"));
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

test("a Group Chat's title is the locked rename, else the first instruction cut to 32, else the default", () => {
  const snapshot = (over = {}) => ({ title: null, titleLocked: false, turns: [], ...over });
  assert.equal(groupTitle(snapshot()), GROUP_DEFAULT_TITLE, "an untouched Group Chat keeps the spec's default");
  assert.equal(GROUP_DEFAULT_TITLE, "Group Chat");

  const first = snapshot({ turns: [{ text: "  outline the store  ", status: "completed" }] });
  assert.equal(groupTitle(first), "outline the store");

  const long = snapshot({ turns: [{ text: "Refactor the whole Group Chat snapshot store today" }] });
  const shown = groupTitle(long);
  assert.equal(shown.length, 32, "a tab name budget of 32 characters");
  assert.ok(shown.endsWith("…"));

  assert.equal(groupTitle(snapshot({ title: "Design", titleLocked: true, turns: [{ text: "later work" }] })),
    "Design", "a manual rename outranks the first instruction");
  assert.equal(groupTitle(snapshot({ title: "Design", titleLocked: false, turns: [{ text: "later work" }] })),
    "later work", "an unlocked title never pins the tab");
  assert.equal(groupTitle(snapshot({ turns: [{ text: "/compact" }, { text: "a real prompt" }] })),
    "a real prompt", "a host /builtin is not an instruction");

  const multi = groupTitle(snapshot({ turns: [{ text: "first line\nsecond line" }] }));
  assert.ok(!multi.includes("\n"), "a multi-line instruction is one line");
  assert.equal(multi, "first line second line");
});

test("a Group Chat's status is blocked > working > done > idle and each blocked or errored member counts once", () => {
  const row = (over = {}) => ({ id: "s-1", provider: "codex", label: "codex #1", status: "open", promoted: false, state: "idle", failed: false, warm: true, ...over });

  assert.deepEqual(groupAggregate([]), { status: "idle", blockedCount: 0 });
  assert.deepEqual(groupAggregate([row()]), { status: "idle", blockedCount: 0 });
  assert.deepEqual(groupAggregate([row({ state: "working" })]), { status: "working", blockedCount: 0 });
  assert.deepEqual(groupAggregate([row({ state: "working" }), row({ id: "s-2", state: "blocked" })]),
    { status: "blocked", blockedCount: 1 }, "a member waiting on the person outranks work in progress");
  assert.deepEqual(groupAggregate([row({ state: "blocked", failed: true })]),
    { status: "blocked", blockedCount: 1 }, "blocked and errored is one member, not two");
  assert.deepEqual(groupAggregate([row({ failed: true })]),
    { status: "blocked", blockedCount: 1 }, "a live member whose newest turn failed needs the person");
  assert.deepEqual(groupAggregate([row({ state: "cold", failed: true })]),
    { status: "idle", blockedCount: 0 }, "a hibernated member has nothing to answer");
  assert.deepEqual(groupAggregate([row({ promoted: true, state: "blocked" }), row({ status: "closed", state: "blocked" })]),
    { status: "idle", blockedCount: 0 }, "a promoted or closed member left the Group Chat");
  assert.deepEqual(groupAggregate([row()], { unseenDone: true }), { status: "done", blockedCount: 0 },
    "a finished reply is news until its tab is looked at");
  assert.deepEqual(groupAggregate([row()], { unseenDone: false }), { status: "idle", blockedCount: 0 });
  assert.deepEqual(groupAggregate([row({ state: "working" })], { unseenDone: true }), { status: "working", blockedCount: 0 },
    "still-running work outranks a finished reply");
});

test("the published entry is the exact shape the workbench consumers read", () => {
  const entry = groupEntry({
    groupId: "g-1",
    snapshot: { cwd: "/work/repo", updatedAt: 42, title: null, titleLocked: false, turns: [{ text: "design the store" }] },
    tab: "tab-3", pane: "pane-1", space: "space-2",
    rows: [{ id: "s-1", provider: "codex", label: "codex #1", status: "open", promoted: false, state: "working", failed: false, warm: true }],
    now: 7,
  });
  assert.deepEqual(Object.keys(entry).sort(),
    ["blockedCount", "cwd", "groupId", "members", "pane", "space", "status", "tab", "title", "titleLocked", "updatedAt"].sort());
  assert.equal(entry.groupId, "g-1");
  assert.equal(entry.title, "design the store", "the chat runtime derives the title; consumers never do");
  assert.equal(entry.titleLocked, false, "an auto title is not the person's, so the tab may derive its own");
  assert.equal(entry.tab, "tab-3");
  assert.equal(entry.pane, "pane-1");
  assert.equal(entry.space, "space-2");
  assert.equal(entry.cwd, "/work/repo");
  assert.equal(entry.status, "working");
  assert.equal(entry.blockedCount, 0);
  assert.equal(entry.updatedAt, 42, "the snapshot's own stamp, so equally urgent groups sort newest first");
  assert.deepEqual(entry.members, [{ id: "s-1", provider: "codex", label: "codex #1", status: "working", warm: true }]);
});

test("the shared catalog merges one entry per group, drops a closed one, and never rewrites an unchanged payload", () => {
  const cache = new Map();
  const writes = [];
  const readShared = (key) => cache.get(key);
  const setShared = (key, value) => { writes.push(key); cache.set(key, value); };
  const catalog = new GroupCatalog({ readShared, setShared });
  const entry = { groupId: "g-1", title: "A", tab: "t1", pane: "p1", space: "s1", cwd: "/w", status: "idle", blockedCount: 0, members: [], updatedAt: 1 };

  assert.equal(catalog.publish(entry), true, "the first publish writes the published catalog");
  assert.equal(writes.length, 1);
  assert.equal(writes[0], GROUPS_SHARED);
  assert.equal(GROUPS_SHARED, "quartz.chat.groups");
  assert.deepEqual(cache.get(GROUPS_SHARED), { "g-1": entry });

  assert.equal(catalog.publish({ ...entry }), false, "an unchanged entry is not written again");
  assert.equal(catalog.publish({ ...entry, status: "working" }), true);
  assert.equal(cache.get(GROUPS_SHARED)["g-1"].status, "working");

  catalog.publish({ ...entry, groupId: "g-2", pane: "p2" });
  assert.deepEqual(Object.keys(cache.get(GROUPS_SHARED)).sort(), ["g-1", "g-2"], "one entry per open Group Chat");

  assert.equal(catalog.unpublish("g-1"), true, "closing a Group Chat unregisters it immediately");
  assert.deepEqual(Object.keys(cache.get(GROUPS_SHARED)), ["g-2"]);
  assert.equal(catalog.unpublish("g-1"), false, "a second close writes nothing");

  catalog.close();
  assert.deepEqual(cache.get(GROUPS_SHARED), {}, "closing the view leaves no stale entry behind");
});

test("closing one window never deletes a peer window's entry for the same Group Chat", () => {
  const cache = new Map();
  const readShared = (key) => cache.get(key);
  const setShared = (key, value) => { cache.set(key, value); };
  const first = new GroupCatalog({ readShared, setShared });
  const second = new GroupCatalog({ readShared, setShared });
  const base = { groupId: "g-1", tab: "t1", pane: "p1", space: "s1", cwd: "/w", status: "idle", blockedCount: 0, members: [], updatedAt: 1 };

  first.publish({ ...base, title: "first window" });
  second.publish({ ...base, title: "second window", updatedAt: 2 });
  assert.equal(cache.get(GROUPS_SHARED)["g-1"].title, "second window");

  assert.equal(first.unpublish("g-1"), false, "the stale writer leaves the peer's newer entry alone");
  assert.equal(cache.get(GROUPS_SHARED)["g-1"].title, "second window");

  assert.equal(second.close(), true, "the window that owns the current entry still removes it");
  assert.deepEqual(cache.get(GROUPS_SHARED), {});
});

test("a warm member's context metrics publish under both its terminal and its chat id, and go on release", () => {
  const cache = new Map();
  const readShared = (key) => cache.get(key);
  const setShared = (key, value) => cache.set(key, value);
  const publisher = new MemberContextPublisher({ readShared, setShared, now: () => 500 });

  assert.equal(publisher.publish("s-1", { terminalAddress: "t9", usage: { percent: 40, contextTokens: 8000, contextWindow: 20000 }, model: { name: "GPT-5" } }), true);
  const context = cache.get("quartz.chat.context");
  assert.equal(context.t9.pct, 40, "the sidebar resolves a member by its terminal address");
  assert.equal(context["chat:s-1"].pct, 40, "and by its chat id when the terminal moved");
  assert.equal(context["chat:s-1"].updatedAt, 500);

  assert.equal(publisher.publish("s-1", { terminalAddress: "t9", usage: { percent: 40, contextTokens: 8000, contextWindow: 20000 }, model: { name: "GPT-5" } }), false,
    "an unchanged reading is not republished");

  publisher.release("s-1");
  assert.deepEqual(cache.get("quartz.chat.context"), {}, "a hibernated member leaves no context bars behind");
  assert.equal(publisher.publish("s-1", { terminalAddress: "t9", usage: { percent: 1 } }), true, "a relaunched member publishes again");
  publisher.close();
  assert.deepEqual(cache.get("quartz.chat.context"), {});
});

test("a Group Member terminal is an orphan exactly when its group has no open Group Chat pane", () => {
  const member = (over = {}) => ({ address: "t1", state: "live", labels: { "herdr-chat.role": "group-member", "herdr-chat.group": "g-1" }, ...over });

  assert.equal(memberOrphanReason(member(), new Set(["g-1"])), null, "its Group Chat is open: it stays warm");
  const reason = memberOrphanReason(member(), new Set(["g-2"]));
  assert.match(reason, /orphan Group Member t1/);
  assert.match(reason, /g-1/);
  assert.equal(memberOrphanReason(member({ state: "stopped" }), new Set()), null, "a dead terminal is nothing to reap");
  assert.equal(memberOrphanReason(member({ labels: { "herdr-chat.role": "host", "herdr-chat.chat": "s-1" } }), new Set()),
    null, "a promoted host is a normal Chat's, never a Group Chat's to reap");
  assert.match(memberOrphanReason(member({ labels: { "herdr-chat.role": "group-member" } }), new Set(["g-1"])),
    /no Group Chat/, "a member that names no group can never be adopted");
});

test("a live Group Chat publishes its own entry on open and on every durable change, and unregisters on close", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const cache = new Map();
  const catalog = new GroupCatalog({ readShared: (key) => cache.get(key), setShared: (key, value) => cache.set(key, value) });
  controller.onChange = () => publish();

  const place = { tab: "tab-1", pane: "pane-1", space: "space-1" };
  const publish = () => catalog.publish(controller.entry({ ...place }));
  publish();
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].pane, "pane-1");
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].status, "idle");
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].title, GROUP_DEFAULT_TITLE);

  const member = controller.active()[0];
  await controller.dispatch({ target: memberTarget(member), text: "outline the store" });
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].status, "working", "a Member Turn in flight is working");
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].title, "outline the store", "the first instruction names the group");

  const host = adapter.started.find((entry) => entry.memberId === member.id);
  assert.ok(host, "the dispatch starts the member's host");
  host.updates({ status: "completed", result: "Three seams." }, controller.state().turns[0].id);
  await until(() => controller.state().turns[0].status === "completed", "the turn settles");
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].status, "done", "a finished reply is news until the tab gets focus");

  controller.seen();
  publish();
  assert.equal(cache.get(GROUPS_SHARED)["g-test"].status, "idle", "focus clears the unseen done");

  catalog.close();
  assert.equal(cache.get(GROUPS_SHARED)["g-test"], undefined, "closing the tab unregisters the group at once");
});
