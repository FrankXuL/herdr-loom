import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AutonomousDelegation } from "../mods/chat/autonomous-delegation.js";
import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar, SIDECAR_VERSION } from "../mods/chat/sidecar.js";
import { cli } from "./autonomous-test-fixture.mjs";

const PRIMARY = "/native/primary-gaps.jsonl";

// Real filesystem: every write is a same-directory temp file renamed into place,
// exactly the atomic primitive the app adapter uses.
function realIo() {
  return {
    read: async (file) => {
      try { return await readFile(file, "utf8"); } catch { return null; }
    },
    write: async (file, text) => {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
    list: async (dir) => {
      try { return await readdir(dir); } catch { return []; }
    },
    unlink: async (file) => { await rm(file, { force: true }); },
    mkdir: async (dir) => { await mkdir(dir, { recursive: true }); },
  };
}

async function stateRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "herdr-gaps-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return { root, stateDir: path.join(root, "herdr-chat") };
}

// A host that reports exactly what it is asked to: an address, the native
// session file it was launched on, and an update channel back to the controller.
function fakeAdapter() {
  const channels = new Map();
  const started = [];
  const shutdowns = [];
  return {
    started,
    shutdowns,
    channel: (id) => channels.get(id),
    startHost: async ({ id, provider, label, sessionFile, onUpdate }) => {
      started.push({ id, provider, label, sessionFile });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async () => ({ disposition: "started" }),
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => { shutdowns.push(id); },
      };
    },
  };
}

function controllerWith(adapter, { persist = null, openTab = null, attachHost = null, onChange = null } = {}) {
  return new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: adapter.startHost,
    attachHost,
    now: () => 1_000,
    persist,
    openTab,
    ...(onChange ? { onChange } : {}),
  });
}

function sidecar(chatId, stateDir) {
  return new DelegationSidecar({ chatId, dir: path.join(stateDir, "delegations"), io: realIo() });
}

async function autonomous(chatId, stateDir, controller) {
  const auto = new AutonomousDelegation({
    chatId,
    dir: path.join(stateDir, "delegation-ipc", chatId),
    stateDir,
    cli: "/tmp/herdr-delegate",
    controller,
    store: { items: [] },
    io: realIo(),
    settings: async () => ({}),
    now: () => 2_000,
  });
  await auto.ready;
  return auto;
}

test("autonomous ownership survives a Chat reload while a manual session gains no marker", async (t) => {
  const { stateDir } = await stateRoot(t);
  const chatId = "c-owner";

  const first = fakeAdapter();
  const persistA = sidecar(chatId, stateDir);
  const chatA = controllerWith(first, { persist: persistA });
  await chatA.setPrimarySession(PRIMARY);
  const autoA = await autonomous(chatId, stateDir, chatA);
  await autoA.enable();

  const accepted = await autoA.dispatch({ provider: "codex", instruction: "First pass" });
  const sid = accepted.sessionId;
  const manual = await chatA.dispatch({ provider: "codex", text: "Manual task", images: [] });
  first.channel(sid)({ sessionFile: "/native/gaps-codex.jsonl" }, null);
  first.channel(sid)({ status: "completed", result: "First answer" }, accepted.runId);
  await persistA.flush();

  const files = (await readdir(path.join(stateDir, "delegations"))).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  const manifest = JSON.parse(await readFile(path.join(stateDir, "delegations", files[0]), "utf8"));
  assert.equal(manifest.version, SIDECAR_VERSION, "the ownership marker needs no schema bump");
  const byId = new Map(manifest.sessions.map((session) => [session.id, session]));
  assert.equal(byId.get(sid).autonomous, true);
  assert.equal(Object.hasOwn(byId.get(manual.sessionId), "autonomous"), false,
    "a manual @agent session writes no marker at all");
  assert.equal(chatA.sessionState(sid).autonomous, true);

  // A Chat reload (or a restart): the same manifest, a brand-new controller.
  const second = fakeAdapter();
  const persistB = sidecar(chatId, stateDir);
  const chatB = controllerWith(second, { persist: persistB });
  await chatB.setPrimarySession(PRIMARY);
  assert.deepEqual(second.started, [], "restoration is still cold");
  assert.equal(chatB.sessionState(sid).autonomous, true, "the marker is restored");
  assert.equal(chatB.sessionState(manual.sessionId).autonomous, false, "a manual session never reads as owned");

  const autoB = await autonomous(chatId, stateDir, chatB);
  await autoB.enable();
  const loop = autoB.run({
    watchFolder: () => new Promise((resolve) => setTimeout(() => resolve([]), 20)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  t.after(() => { autoB.stop(); return loop.catch(() => {}); });
  const env = await autoB.env();

  assert.deepEqual(autoB.listSessions().sessions.map(({ sessionId }) => sessionId), [sid],
    "list-sessions finds the restored autonomous session, never the manual one");
  const listed = await cli(["list-sessions"], env);
  assert.equal(listed.code, 0, listed.stdout + listed.stderr);
  assert.deepEqual(listed.body.sessions.map(({ sessionId }) => sessionId), [sid],
    "the real CLI lists only the restored autonomous session after the reload");

  const continued = await cli(["dispatch", "--session", sid, "--instruction", "Follow up"], env);
  assert.equal(continued.code, 0, continued.stdout + continued.stderr);
  assert.equal(continued.body.sessionId, sid, "--session continues an owned session after the reload");
  assert.deepEqual(second.started.map(({ sessionFile }) => sessionFile), ["/native/gaps-codex.jsonl"],
    "the cold restored host relaunches on its saved native conversation");
  assert.equal(chatB.runs.at(-1).sessionId, sid, "both restored cards survive and the follow-up lands on the owned one");

  const hijack = await cli(["dispatch", "--session", manual.sessionId, "--instruction", "Hijack"], env);
  assert.equal(hijack.code, 2, "a manual session restored in the same scope still refuses autonomous continuation");
  assert.equal(hijack.body.error.code, "invalid_target");

  await persistB.close();
  await persistA.close();
  await chatB.close();
  await chatA.close();
});

test("a card the person Closed reopens from its saved native conversation only when asked", async (t) => {
  const { stateDir } = await stateRoot(t);
  const chatId = "c-reopen";

  const adapter = fakeAdapter();
  const persist = sidecar(chatId, stateDir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession(PRIMARY);
  const run = await controller.dispatch({ provider: "codex", text: "Build the index", images: [] });
  adapter.channel(run.sessionId)({ sessionFile: "/native/closed-codex.jsonl" }, null);
  adapter.channel(run.sessionId)({ status: "completed", result: "Built" }, run.id);
  assert.equal(await controller.closeSession(run.sessionId), true);

  const closed = controller.sessionState(run.sessionId);
  assert.equal(closed.status, "closed");
  assert.equal(closed.reopenable, true, "a closed card with a saved conversation offers Reopen");
  assert.equal(await controller.peek(run.sessionId), null, "a bare Peek still treats the closed card as a snapshot");
  assert.equal(adapter.started.length, 1, "the default Peek never relaunches a closed session");

  const peeked = await controller.peek(run.sessionId, { reopenClosed: true });
  assert.equal(peeked.terminal, `t-${run.sessionId}`);
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null, "/native/closed-codex.jsonl"],
    "Reopen relaunches the host on the saved conversation");
  const reopened = controller.sessionState(run.sessionId);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.reopenable, false);
  assert.equal(reopened.resumable, true);
  assert.equal(controller.runs.find(({ id }) => id === run.id).sessionClosed, false, "its card stops reading as closed");
  assert.ok(controller.openSessions().some(({ id }) => id === run.sessionId), "the reopened session is an @ target again");

  // The reopened state reaches the sidecar: a reload shows the same open card.
  await persist.flush();
  const persistB = sidecar(chatId, stateDir);
  const reloaded = controllerWith(fakeAdapter(), { persist: persistB });
  await reloaded.setPrimarySession(PRIMARY);
  assert.equal(reloaded.sessionState(run.sessionId).status, "open");
  assert.equal(reloaded.sessionState(run.sessionId).reopenable, false);
  await persistB.close();
  await reloaded.close();

  // A closed session with no saved conversation has nothing to reopen.
  const orphanAdapter = fakeAdapter();
  const orphanPersist = sidecar("c-orphan", stateDir);
  const orphan = controllerWith(orphanAdapter, { persist: orphanPersist });
  await orphan.setPrimarySession("/native/primary-orphan.jsonl");
  const bare = await orphan.dispatch({ provider: "codex", text: "No file", images: [] });
  orphanAdapter.channel(bare.sessionId)({ status: "completed", result: "Done" }, bare.id);
  assert.equal(await orphan.closeSession(bare.sessionId), true);
  assert.equal(orphan.sessionState(bare.sessionId).reopenable, false);
  assert.equal(await orphan.peek(bare.sessionId, { reopenClosed: true }), null);
  assert.deepEqual(orphanAdapter.started.map(({ sessionFile }) => sessionFile), [null],
    "an unreopenable closed card starts nothing");
  await orphanPersist.close();
  await orphan.close();

  await persist.close();
  await controller.close();
});

test("a promoted session's tab host is observed from the parent Chat and never shut down by it", async (t) => {
  const { stateDir } = await stateRoot(t);
  const chatId = "c-observe";

  const adapter = fakeAdapter();
  const attached = [];
  const observers = [];
  const opened = [];
  const persist = sidecar(chatId, stateDir);
  const controller = controllerWith(adapter, {
    persist,
    openTab: async (target) => opened.push(target),
    attachHost: async ({ id, terminal, onUpdate }) => {
      attached.push({ id, terminal });
      const host = {
        address: terminal,
        observer: true,
        closes: 0,
        shuts: 0,
        async send() {},
        async stop() {},
        close() { host.closes += 1; },
        shutdown() { host.shuts += 1; },
        isAlive: () => true,
        onUpdate,
      };
      observers.push(host);
      return host;
    },
  });
  await controller.setPrimarySession(PRIMARY);
  const run = await controller.dispatch({ provider: "codex", text: "Grow up", images: [] });
  adapter.channel(run.sessionId)({ sessionFile: "/native/promoted-codex.jsonl" }, null);
  adapter.channel(run.sessionId)({ status: "completed", result: "Grown" }, run.id);
  assert.equal((await controller.promote(run.sessionId)).ok, true);

  // The promoted tab's view owns that host now: the parent has forgotten it.
  adapter.channel(run.sessionId)({ hostExited: true }, null);
  assert.equal(controller.sessionState(run.sessionId).terminal, null);
  assert.equal(await controller.attachPromoted(run.sessionId, "t-tab"), true);
  assert.deepEqual(attached, [{ id: run.sessionId, terminal: "t-tab" }]);
  assert.equal(controller.sessionState(run.sessionId).terminal, "t-tab");
  assert.equal(await controller.attachPromoted(run.sessionId, "t-tab"), false, "one observer per promoted session");

  // A turn the person starts in the tab becomes a Delegation Run on the card.
  const before = controller.runs.length;
  observers[0].onUpdate({ externalTurn: "start", runId: "x-tab-1", text: "Continue there", progress: "Working" }, null);
  assert.equal(controller.runs.length, before + 1);
  assert.equal(controller.runs.at(-1).sessionId, run.sessionId);
  assert.equal(controller.runs.at(-1).text, "Continue there");

  // Leaving the scope, or closing the Chat, only disconnects the observer.
  await controller.setPrimarySession("/native/other-primary.jsonl");
  assert.deepEqual({ closes: observers[0].closes, shuts: observers[0].shuts }, { closes: 1, shuts: 0 },
    "a scope switch disconnects the client and never ends the tab's host");
  await controller.close();
  assert.deepEqual({ closes: observers[0].closes, shuts: observers[0].shuts }, { closes: 1, shuts: 0 });

  // Only a promoted session is observed: a manual open session is not.
  const manualAdapter = fakeAdapter();
  const manual = controllerWith(manualAdapter, { attachHost: async () => { throw new Error("must not attach"); } });
  await manual.setPrimarySession(PRIMARY);
  const plain = await manual.dispatch({ provider: "codex", text: "Plain", images: [] });
  assert.equal(await manual.attachPromoted(plain.sessionId, "t-plain"), false);
  await manual.close();

  await persist.close();
});

test("attachPromoted deduplicates concurrent calls and closes observers arriving after a scope switch", async (t) => {
  const { stateDir } = await stateRoot(t);
  const adapter = fakeAdapter();
  const persist = sidecar("c-race-observe", stateDir);
  let releaseAttach;
  const attachGate = new Promise((resolve) => { releaseAttach = resolve; });
  let attachCalls = 0;
  let closedCount = 0;
  const controller = controllerWith(adapter, {
    persist,
    openTab: async () => {},
    attachHost: async ({ terminal }) => {
      attachCalls += 1;
      await attachGate;
      return {
        address: terminal,
        observer: true,
        close() { closedCount += 1; },
        shutdown() {},
        isAlive: () => true,
      };
    },
  });
  await controller.setPrimarySession(PRIMARY);
  const run = await controller.dispatch({ provider: "codex", text: "Race", images: [] });
  adapter.channel(run.sessionId)({ sessionFile: "/native/race-codex.jsonl" }, null);
  adapter.channel(run.sessionId)({ status: "completed", result: "Done" }, run.id);
  await controller.promote(run.sessionId);
  adapter.channel(run.sessionId)({ hostExited: true }, null);

  const first = controller.attachPromoted(run.sessionId, "t-tab");
  const duplicate = await controller.attachPromoted(run.sessionId, "t-tab");
  assert.equal(duplicate, false, "concurrent attachPromoted calls deduplicate");
  assert.equal(attachCalls, 1, "only one attachHost call is made");

  // Switch scope before attachHost settles: the late observer must close itself instead of leaking.
  await controller.setPrimarySession("/native/other-race.jsonl");
  releaseAttach();
  assert.equal(await first, false);
  assert.equal(closedCount, 1, "a late observer after a scope switch closes immediately");
  await controller.close();
  await persist.close();
});

test("reopening a Closed card rolls back to closed if its host fails to start", async (t) => {
  const { stateDir } = await stateRoot(t);
  const persist = sidecar("c-rollback", stateDir);
  let launches = 0;
  const channels = new Map();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ id, onUpdate }) => {
      launches += 1;
      if (launches > 1) throw new Error("provider binary missing");
      channels.set(id, onUpdate);
      return { address: `t-${id}`, send: async () => ({ disposition: "started" }), stop: async () => {}, close() {}, shutdown: async () => {} };
    },
    persist,
  });
  await controller.setPrimarySession(PRIMARY);
  const run = await controller.dispatch({ provider: "codex", text: "Task", images: [] });
  channels.get(run.sessionId)({ sessionFile: "/native/rollback.jsonl" }, null);
  channels.get(run.sessionId)({ status: "completed", result: "Ok" }, run.id);
  await controller.closeSession(run.sessionId);

  const result = await controller.peek(run.sessionId, { reopenClosed: true });
  assert.equal(result.reason, "failed");
  assert.equal(result.terminal, null);
  assert.equal(controller.sessionState(run.sessionId).status, "closed", "failed Reopen stays closed");
  assert.equal(controller.sessionState(run.sessionId).reopenable, true);
  assert.equal(controller.runs[0].sessionClosed, true);
  assert.deepEqual(controller.openSessions(), [], "failed Reopen does not re-add the session to @");
  await controller.close();
  await persist.close();
});
