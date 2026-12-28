import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar } from "../mods/chat/sidecar.js";

// Real filesystem: every write is a same-directory temp file renamed into place,
// exactly the atomic primitive the app adapter uses.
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

// A warm Delegated Session host: an address, the native session file it was
// launched on, and an update channel back to the controller.
function fakeAdapter() {
  const started = [];
  const channels = new Map();
  const shutdowns = [];
  const sends = [];
  return {
    started,
    shutdowns,
    sends,
    channel: (sessionId) => channels.get(sessionId),
    startHost: async ({ id, provider, label, sessionFile, onUpdate }) => {
      started.push({ id, provider, label, sessionFile });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async (payload) => { sends.push(payload); return { disposition: "started" }; },
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => { shutdowns.push(id); },
        isAlive: () => true,
      };
    },
  };
}

function controllerWith(adapter, { persist = null } = {}) {
  let tick = 1_000;
  return new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: adapter.startHost,
    now: () => (tick += 100),
    persist,
  });
}

function sidecar(chatId, dir) {
  return new DelegationSidecar({ chatId, dir, io: realIo(dir) });
}

const PRIMARY = "/native/primary-steer.jsonl";

test("steering a running Delegated Session settles the superseded turn as stopped and steered", async (t) => {
  const dir = await tempDir(t, "herdr-steer-");
  const adapter = fakeAdapter();
  const persist = sidecar("c-steer", dir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession(PRIMARY);
  const channel = adapter.channel;

  const first = await controller.dispatch({ provider: "codex", text: "Plan the refactor", images: [] });
  channel(first.sessionId)({ streamText: "Half a plan" }, first.id);
  assert.equal(first.status, "running");
  assert.equal(first.streamText, "Half a plan");
  assert.equal(first.steered, false, "a dispatched turn starts unsteered");

  // Enter on a running session steers it: the new bubble stays, the superseded
  // turn settles as lightweight Stopped with no answer of its own.
  const second = await controller.dispatch({
    sessionId: first.sessionId,
    text: "Plan the refactor around the new parser",
    images: [],
    mode: "auto",
  });
  assert.equal(second.sessionId, first.sessionId, "steering stays in the same Delegated Session");
  assert.deepEqual({ status: first.status, steered: first.steered }, { status: "stopped", steered: true });
  assert.equal(first.result, null, "a steered turn keeps no answer");
  assert.equal(first.streamText, null, "a steered turn drops its partial text");

  // The superseded host turn may still report a final answer; it must never
  // become a second reply on the steered turn.
  channel(first.sessionId)({ status: "completed", result: "The superseded plan" }, first.id);
  assert.equal(first.status, "stopped");
  assert.equal(first.result, null);

  channel(first.sessionId)({ status: "completed", result: "The revised plan", model: "codex/gpt-5-codex", durationMs: 4200 }, second.id);
  assert.deepEqual(
    { status: second.status, result: second.result, model: second.model, durationMs: second.durationMs },
    { status: "completed", result: "The revised plan", model: "codex/gpt-5-codex", durationMs: 4200 },
    "the steering turn answers on its own",
  );

  await persist.flush();
  const reloaded = controllerWith(fakeAdapter(), { persist: sidecar("c-steer", dir) });
  await reloaded.setPrimarySession(PRIMARY);
  const restoredFirst = reloaded.runs.find(({ id }) => id === first.id);
  assert.deepEqual(
    { status: restoredFirst.status, steered: restoredFirst.steered, result: restoredFirst.result },
    { status: "stopped", steered: true, result: null },
    "Steered survives a restart without an answer",
  );
  assert.equal(reloaded.runs.find(({ id }) => id === second.id).result, "The revised plan");
  await reloaded.close();
  await persist.close();
  await controller.close();
});

test("Alt+Enter keeps two independent turns instead of steering the running one", async () => {
  const adapter = fakeAdapter();
  const controller = controllerWith(adapter);
  const first = await controller.dispatch({ provider: "codex", text: "First task", images: [] });

  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Then this", images: [], mode: "followUp" });
  assert.equal(first.status, "running", "a queued follow-up never supersedes the running turn");
  assert.equal(first.steered, false);
  assert.equal(second.steered, false);

  adapter.channel(first.sessionId)({ status: "completed", result: "First answer" }, first.id);
  adapter.channel(first.sessionId)({ status: "completed", result: "Second answer" }, second.id);
  assert.deepEqual([first.result, second.result], ["First answer", "Second answer"],
    "both turns keep their own replies");
  await controller.close();
});

test("steering a session whose first prompt is still starting settles that turn without reviving it", async () => {
  let releaseSend;
  const gate = new Promise((resolve) => { releaseSend = resolve; });
  let sends = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 1_000,
    startHost: async ({ id }) => ({
      address: `t-${id}`,
      // Only the first prompt is held open: the steering prompt is taken at once.
      send: () => (++sends === 1 ? gate.then(() => ({ disposition: "started" })) : Promise.resolve({ disposition: "started" })),
      async stop() {}, close() {}, shutdown: async () => {}, isAlive: () => true,
    }),
  });

  const firstDispatch = controller.dispatch({ provider: "codex", text: "Hurry", images: [] });
  const first = controller.runs[0];
  assert.equal(first.status, "starting");

  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Hurry, but differently", images: [], mode: "auto" });
  releaseSend();
  assert.equal((await firstDispatch).status, "stopped", "the superseded starting turn never becomes running");
  assert.deepEqual({ status: first.status, steered: first.steered }, { status: "stopped", steered: true });
  assert.equal(second.status, "running");
  await controller.close();
});

test("Stop preserves the partial streamed text as a stopped result, before and after a restart", async (t) => {
  const dir = await tempDir(t, "herdr-stop-text-");
  const adapter = fakeAdapter();
  const persist = sidecar("c-stop-text", dir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession(PRIMARY);

  const run = await controller.dispatch({ provider: "codex", text: "Long task", images: [] });
  adapter.channel(run.sessionId)({ sessionFile: "/native/stop-codex.jsonl" }, null);
  adapter.channel(run.sessionId)({ streamText: "Half an ans" }, run.id);
  assert.equal(run.streamText, "Half an ans");

  assert.equal(await controller.stop(run.id), true);
  assert.deepEqual(
    { status: run.status, streamText: run.streamText, result: run.result },
    { status: "stopped", streamText: null, result: "Half an ans" },
    "an aborted turn retains its last readable output as a stopped result",
  );

  // A late answer from the aborted host turn cannot refill the stopped turn.
  adapter.channel(run.sessionId)({ status: "completed", result: "Too late" }, run.id);
  assert.equal(run.result, "Half an ans");

  await persist.flush();
  const reloaded = controllerWith(fakeAdapter(), { persist: sidecar("c-stop-text", dir) });
  await reloaded.setPrimarySession(PRIMARY);
  const restored = reloaded.runs.find(({ id }) => id === run.id);
  assert.deepEqual(
    { status: restored.status, streamText: restored.streamText ?? null, result: restored.result },
    { status: "stopped", streamText: null, result: "Half an ans" },
    "a stopped turn reads identically after a restart",
  );
  await reloaded.close();
  await persist.close();
  await controller.close();
});

test("steering past a pending approval keeps that approval on the turn that needs it", async () => {
  const adapter = fakeAdapter();
  const controller = controllerWith(adapter);
  const first = await controller.dispatch({ provider: "codex", text: "Run the migration", images: [] });
  adapter.channel(first.sessionId)({
    dialog: {
      id: "dlg-1", method: "permission", title: "Run this command?",
      choices: [{ id: "allow", kind: "allow", label: "Allow once" }, { id: "deny", kind: "deny", label: "Deny" }],
    },
  }, null);
  assert.equal(first.dialog?.id, "dlg-1", "the executing turn carries the approval");

  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Actually, wait", images: [], mode: "auto" });
  assert.equal(first.status, "running", "a turn waiting on the person is not superseded");
  assert.equal(first.steered, false);
  assert.equal(first.dialog?.id, "dlg-1", "its approval stays answerable");
  assert.equal(controller.sessionState(first.sessionId).dialog?.id, "dlg-1");
  assert.equal(second.dialog, null, "the new bubble does not steal the approval");
  await controller.close();
});

test("a queued Alt+Enter follow-up is not settled by a later steer", async () => {
  const channels = new Map();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 1_000,
    startHost: async ({ id, onUpdate }) => {
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async ({ mode }) => ({ disposition: mode === "followUp" ? "queued" : "started" }),
        async stop() {}, close() {}, shutdown: async () => {}, isAlive: () => true,
      };
    },
  });

  const first = await controller.dispatch({ provider: "codex", text: "First", images: [] });
  const queued = await controller.dispatch({ sessionId: first.sessionId, text: "After this", images: [], mode: "followUp" });
  assert.equal(queued.status, "starting", "a queued follow-up waits for its own turn");

  const steering = await controller.dispatch({ sessionId: first.sessionId, text: "Instead, this", images: [], mode: "auto" });
  assert.deepEqual({ status: first.status, steered: first.steered }, { status: "stopped", steered: true },
    "the turn actually working is the one a steer supersedes");
  assert.deepEqual({ status: queued.status, steered: queued.steered }, { status: "starting", steered: false },
    "a queued follow-up keeps its own turn");
  assert.equal(steering.status, "running");
  await controller.close();
});
