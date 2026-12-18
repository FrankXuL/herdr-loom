import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GroupController, memberTarget, promotedTabProps } from "../mods/chat/group-controller.js";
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
  const relabeled = [];
  return {
    started,
    relabeled,
    installedProviders: async () => providers,
    async relabelHost(address) { relabeled.push(address); },
    async startHost({ memberId, provider, label, sessionFile = null, onUpdate }) {
      const handle = {
        memberId, provider, label, sessionFile, updates: onUpdate, sent: [], closed: false, clientClosed: false,
        address: `t-${memberId}`,
        store: { state: { commands: [], model: { name: "GPT-5" }, usage: { percent: 3 } } },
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
  const dir = await mkdtemp(path.join(os.tmpdir(), "herdr-group-promote-"));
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

test("the tab a Promoted member opens is a standard top-level Primary Chat, never a child of the group", () => {
  const props = promotedTabProps({ id: "s-1", provider: "codex", sessionFile: "/sessions/codex-1.jsonl" }, "/work");
  assert.deepEqual(props, { chat: "s-1", provider: "codex", cwd: "/work", session: "/sessions/codex-1.jsonl" });
  assert.ok(!("subagent" in props), "no subagent prop: the host hides and behaves as any top-level Chat");
  assert.ok(!("mode" in props), "a promoted member is no longer a Group Chat");
  assert.ok(!("peek" in props));

  const cold = promotedTabProps({ id: "s-2", provider: "claude", sessionFile: null }, null);
  assert.deepEqual(cold, { chat: "s-2", provider: "claude" }, "without a cwd or a native file the tab still opens");
});

test("promoting a warm member hands its host over as a normal Chat and persists the promote first", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const codex = byProvider(controller, "codex");
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "outline the store" });
  adapter.started.find((host) => host.memberId === codex.id).updates({ status: "completed", result: "It holds." }, turn.id);
  await until(() => controller.state().turns[0].status === "completed", "the turn settles");
  const host = adapter.started.find((entry) => entry.memberId === codex.id);

  const promoted = controller.promoteMember(codex.id);
  assert.deepEqual(adapter.relabeled, [host.address],
    "one hc label turns the Group Member process into a Chat host");
  assert.equal(promoted.promoted, true);
  assert.equal(promoted.warm, true, "the warm host is handed over, never killed with the group");
  assert.equal(promoted.terminal, host.address, "its Open tab focuses the existing host");
  assert.equal(host.closed, false, "Promote never ends the member's process");
  assert.equal(host.clientClosed, true, "the group's client and timers are disconnected");

  const stored = controller.member(codex.id);
  assert.equal(stored.promoted, true, "the promote is durable before the tab opens");
  assert.equal(controller.warm(codex.id), false, "the controller no longer owns the host");
  assert.deepEqual(controller.active(), [], "a promoted member takes no @pill any more");
  assert.equal(controller.entry({ pane: "p1" }).members.length, 0, "nor a slot in the published roster");
});

test("promoting a cold member with a native file opens the tab directly, with no Group Member launch", async () => {
  const { controller, adapter, dir } = await makeGroup({ seed: ["claude"] });
  const claude = byProvider(controller, "claude");
  const turn = await controller.dispatch({ target: memberTarget(claude), text: "review it" });
  const host = adapter.started.find((entry) => entry.memberId === claude.id);
  host.updates({ sessionFile: "/sessions/claude-1.jsonl" }, turn.id);
  host.updates({ status: "completed", result: "Done." }, turn.id);
  await until(() => controller.member(claude.id).sessionFile === "/sessions/claude-1.jsonl", "the native file lands");
  // A fresh app start: the Group Chat is hibernated (no host) but the
  // conversation, native file and all, is on disk.
  await controller.shutdown();
  const freshAdapter = fakeAdapter();
  const freshStore = new GroupStore({ dir: `${dir}/groups`, groupId: "g-test", io: realIo(dir), now: () => 2000 });
  const restarted = new GroupController({
    groupId: "g-test", cwd: "/work", store: freshStore, startHost: freshAdapter, now: () => 2000, onChange: () => {},
  });
  await restarted.load();
  const adapter2 = freshAdapter;

  const promoted = restarted.promoteMember(claude.id);
  assert.deepEqual(adapter2.relabeled, [], "nothing is warm to relabel");
  assert.equal(adapter2.started.length, 0, "no intermediate role=group-member launch");
  assert.equal(promoted.sessionFile, "/sessions/claude-1.jsonl", "the tab resumes the native session itself");
  assert.equal(promoted.warm, false);
  assert.deepEqual(promotedTabProps(promoted, "/work"),
    { chat: claude.id, provider: "claude", cwd: "/work", session: "/sessions/claude-1.jsonl" });
  assert.equal(restarted.member(claude.id).promoted, true);
});

// The real adapter's Promote call, exercised where its argv is built. The host
// itself is faked: `hc` records what the app would run.
const connectionSource = await readFile(new URL("../mods/chat/connection.js", import.meta.url), "utf8");
const storeSource = await readFile(new URL("../mods/chat/store.js", import.meta.url), "utf8");
const utilSource = await readFile(new URL("../mods/chat/util.js", import.meta.url), "utf8");
const moduleBody = (source) => source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

class FakeLink {
  constructor() {
    this.closed = false;
    this.queue = [[
      { t: "welcome", v: 1 },
      { t: "snapshot", seq: 0, state: { phase: "idle", editorText: null }, items: [] },
    ].map((record) => JSON.stringify(record))];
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

function loadConnection({ config = {} } = {}) {
  const files = new Map([["/app/mods/chat/config.json", JSON.stringify(config)]]);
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
    async (file) => files.get(file) ?? null, () => ({}), setShared, shared, randomUUID, randomUUID);
  const { Store } = new Function("typedText", `${moduleBody(storeSource)}\nreturn { Store };`)(util.typedText);
  const connection = new Function(
    "appHome", "hc", "knownAgents", "readTextFile", "terminals", "openLink", "Store",
    "DEFAULT_PROVIDER", "MOD", "PROVIDERS", "hexId", "message", "typedText", "providerFromAgentKey", "providerRegistryReady", "Date",
    `${moduleBody(connectionSource)}\nreturn { groupAdapter };`,
  )(
    () => "/app",
    async (args) => {
      started.push(args);
      return { code: 0, stdout: JSON.stringify({ address: "t-member" }), stderr: "" };
    },
    async () => [],
    async (file) => files.get(file) ?? null,
    () => [{ address: "t-member", state: "live", argv: ["herdr-chat-host"], labels: { "herdr-chat.chat": "s-1" } }],
    async () => new FakeLink(),
    Store, util.DEFAULT_PROVIDER, util.MOD, util.PROVIDERS, util.hexId, util.message, util.typedText, util.providerFromAgentKey, util.providerRegistryReady,
    { now: () => 1_000 },
  );
  return { ...connection, started };
}

test("Promote relabels the member's own host as a normal Chat host and clears its group", async () => {
  const runtime = loadConnection({ config: { host: "/app/bin/herdr-chat-host.mjs", node: "/opt/node", hc: "/opt/hc", codex: "codex" } });
  const adapter = runtime.groupAdapter({ cx: { spawn: () => {}, sleep: async () => {} }, cwd: "/work/tree", groupId: "g-1" });

  await adapter.relabelHost("t-member");

  assert.deepEqual(runtime.started[0],
    ["label", "t-member", "herdr-chat.role=host", "herdr-chat.group="],
    "`key=` removes a label: the host stops being a Group Member and becomes a top-level Chat's");
});

test("a closed member cannot be promoted: Reopen is its only way back", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex"] });
  const codex = byProvider(controller, "codex");
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "outline the store" });
  adapter.started.find((host) => host.memberId === codex.id).updates({ status: "completed", result: "It holds." }, turn.id);
  await until(() => controller.state().turns[0].status === "completed", "the turn settles");
  controller.closeMember(codex.id);
  await until(() => controller.member(codex.id).status === "closed", "the member closes");

  const promoted = controller.promoteMember(codex.id);
  assert.equal(promoted.error, "closed", "a closed member has no host to hand over");
  assert.equal(promoted.promoted, false, "it must never claim a tab it cannot fill (spec #34 2C)");
  assert.deepEqual(adapter.relabeled, [], "and no host label is written");
  assert.deepEqual(controller.history().map((member) => [member.id, member.status, member.promoted]),
    [[codex.id, "closed", false]], "it stays in History, where Reopen reaches it");
});
