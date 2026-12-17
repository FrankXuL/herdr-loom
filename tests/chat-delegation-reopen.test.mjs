import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar } from "../mods/chat/sidecar.js";

function realIo(dir) {
  return {
    read: async (file) => {
      try { return await readFile(file, "utf8"); } catch { return null; }
    },
    write: async (file, text) => {
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

function tempDir(t, prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function fakeAdapter() {
  const started = [];
  const channels = new Map();
  return {
    started,
    channel: (sessionId) => channels.get(sessionId),
    startHost: async ({ id, provider, label, sessionFile, onUpdate }) => {
      started.push({ id, provider, label, sessionFile });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async () => ({ disposition: "started" }),
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => {},
        isAlive: () => true,
      };
    },
  };
}

function controllerWith(adapter, { persist = null } = {}) {
  let tick = 1_000;
  return new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: adapter.startHost,
    now: () => (tick += 100),
    persist,
  });
}

function sidecar(chatId, dir) {
  return new DelegationSidecar({ chatId, dir, io: realIo(dir) });
}

const PRIMARY = "/native/primary-reopen.jsonl";

test("Reopen restores a Closed Delegated Session to cold open without launching a host or Peek", async (t) => {
  const dir = await tempDir(t, "herdr-reopen-");
  const adapter = fakeAdapter();
  const persist = sidecar("c-reopen", dir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession(PRIMARY);

  const run = await controller.dispatch({ provider: "codex", text: "Build the index", images: [] });
  adapter.channel(run.sessionId)({ sessionFile: "/native/closed-codex.jsonl" }, null);
  adapter.channel(run.sessionId)({ status: "completed", result: "Built" }, run.id);
  assert.equal(await controller.closeSession(run.sessionId), true);
  assert.equal(controller.sessionState(run.sessionId).status, "closed");

  assert.equal(await controller.reopenSession(run.sessionId), true);
  const reopened = controller.sessionState(run.sessionId);
  assert.equal(reopened.status, "open", "Reopen brings the session back to open");
  assert.equal(reopened.terminal, null, "Reopen never launches a host: the session stays cold");
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null],
    "the only host ever started is the one the original prompt launched");
  assert.equal(reopened.resumable, true);
  assert.equal(reopened.reopenable, false);
  assert.ok(controller.openSessions().some(({ id }) => id === run.sessionId),
    "a reopened session is an @ target again");
  assert.equal(controller.runs.find(({ id }) => id === run.id).sessionClosed, false,
    "its Delegation Runs stop reading as closed");
  assert.equal(await controller.reopenSession(run.sessionId), false, "Reopen on an open session is a no-op");
  assert.equal(await controller.reopenSession("s-unknown"), false);

  // The reopened state reaches the sidecar: a reload shows the same open session.
  await persist.flush();
  const reloaded = controllerWith(fakeAdapter(), { persist: sidecar("c-reopen", dir) });
  await reloaded.setPrimarySession(PRIMARY);
  assert.equal(reloaded.sessionState(run.sessionId).status, "open");
  assert.equal(reloaded.sessionState(run.sessionId).terminal, null);
  await reloaded.close();

  // And the cold session continues on its saved native conversation like any other.
  const followUp = await controller.dispatch({ sessionId: run.sessionId, text: "Index it again", images: [] });
  assert.equal(followUp.sessionId, run.sessionId);
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null, "/native/closed-codex.jsonl"],
    "the continuation relaunches exactly one host on the saved conversation");
  await persist.close();
  await controller.close();
});

test("Reopen refuses a Closed Delegated Session that saved no conversation", async () => {
  const adapter = fakeAdapter();
  const controller = controllerWith(adapter);
  await controller.setPrimarySession(PRIMARY);
  const run = await controller.dispatch({ provider: "codex", text: "No file", images: [] });
  adapter.channel(run.sessionId)({ status: "completed", result: "Done" }, run.id);
  assert.equal(await controller.closeSession(run.sessionId), true);

  assert.equal(controller.sessionState(run.sessionId).reopenable, false);
  assert.equal(await controller.reopenSession(run.sessionId), false,
    "there is no saved conversation to restore");
  assert.equal(controller.sessionState(run.sessionId).status, "closed", "the card stays a snapshot");
  assert.deepEqual(adapter.started.map(({ sessionFile }) => sessionFile), [null], "nothing was launched");
  await controller.close();
});
