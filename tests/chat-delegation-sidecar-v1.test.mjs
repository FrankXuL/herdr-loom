import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar, SIDECAR_VERSION, sidecarFileName } from "../mods/chat/sidecar.js";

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

function fakeAdapter() {
  const channels = new Map();
  return {
    channel: (sessionId) => channels.get(sessionId),
    startHost: async ({ id, onUpdate }) => {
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

async function manifestOf(dir) {
  const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1, "one manifest per Chat and primary session file");
  return JSON.parse(await readFile(path.join(dir, files[0]), "utf8"));
}

test("the optional Delegation Run fields survive the sidecar and a restart at SIDECAR_VERSION 1", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-v1-fields-");
  const primary = "/native/primary-v1.jsonl";
  const adapter = fakeAdapter();
  const persist = sidecar("c-v1", dir);
  const controller = controllerWith(adapter, { persist });
  await controller.setPrimarySession(primary);

  // A prompt with two images, then steered by a second Enter.
  const first = await controller.dispatch({ provider: "codex", text: "Compare the screenshots", images: ["/tmp/a.png", "/tmp/b.png"] });
  const steering = await controller.dispatch({
    sessionId: first.sessionId, text: "Compare only the visible area", images: [], mode: "auto",
  });

  // A turn the person continued in the Peek dialog, finished with its model and duration.
  adapter.channel(first.sessionId)({ externalTurn: "start", runId: "x-peek-1", text: "Now the header", progress: "Working" }, null);
  adapter.channel(first.sessionId)({
    status: "completed", result: "The header is 48px", model: "codex/gpt-5-codex", durationMs: 1500,
  }, "x-peek-1");
  adapter.channel(first.sessionId)({ externalTurn: "start", runId: "x-peek-empty", text: "Inspect this" }, null);
  adapter.channel(first.sessionId)({ status: "completed", result: null, noFinalReply: true, partial: "last readable output" }, "x-peek-empty");
  await persist.flush();

  const manifest = await manifestOf(dir);
  assert.equal(manifest.version, SIDECAR_VERSION, "the new optional fields need no schema bump");
  const saved = new Map(manifest.runs.map((entry) => [entry.id, entry]));
  assert.equal(saved.get(first.id).imageCount, 2, "a prompt's image count is recorded");
  assert.equal(saved.get(first.id).steered, true);
  assert.equal(saved.get(steering.id).steered, undefined, "an unsteered turn writes no steered marker");
  assert.equal(saved.get("x-peek-1").external, true, "a Peek turn is recorded as external");
  assert.deepEqual(
    { status: saved.get("x-peek-empty").status, result: saved.get("x-peek-empty").result, noFinalReply: saved.get("x-peek-empty").noFinalReply, partial: saved.get("x-peek-empty").partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
    "missing-final-answer details survive without turning partial text into a successful result",
  );
  assert.deepEqual(
    { model: saved.get("x-peek-1").model, durationMs: saved.get("x-peek-1").durationMs },
    { model: "codex/gpt-5-codex", durationMs: 1500 },
  );

  const reloaded = controllerWith(fakeAdapter(), { persist: sidecar("c-v1", dir) });
  await reloaded.setPrimarySession(primary);
  const byId = new Map(reloaded.runs.map((run) => [run.id, run]));
  assert.deepEqual(
    { imageCount: byId.get(first.id).imageCount, steered: byId.get(first.id).steered, external: byId.get(first.id).external },
    { imageCount: 2, steered: true, external: false },
    "the steered prompt reads back with its images",
  );
  assert.deepEqual(
    { external: byId.get("x-peek-1").external, model: byId.get("x-peek-1").model, durationMs: byId.get("x-peek-1").durationMs },
    { external: true, model: "codex/gpt-5-codex", durationMs: 1500 },
    "the Peek turn reads back as external with its model and duration",
  );
  assert.deepEqual(
    { status: byId.get("x-peek-empty").status, result: byId.get("x-peek-empty").result, noFinalReply: byId.get("x-peek-empty").noFinalReply, partial: byId.get("x-peek-empty").partial },
    { status: "completed", result: null, noFinalReply: true, partial: "last readable output" },
  );
  await reloaded.close();
  await persist.close();
  await controller.close();
});

test("a legacy v1 manifest without the optional fields loads with defaults and no migration", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-v1-legacy-");
  const primary = "/native/primary-legacy.jsonl";
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, sidecarFileName("c-legacy", primary)), JSON.stringify({
    version: SIDECAR_VERSION, chatId: "c-legacy", sessionFile: primary,
    sessions: [{ id: "s-legacy", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: "/native/legacy.jsonl", status: "open", promoted: false }],
    runs: [
      { id: "c-old", sessionId: "s-legacy", provider: "codex", label: "codex #1", ts: 5, anchorItemId: "it-1", text: "Older prompt", status: "running", result: null },
      { id: "c-done", sessionId: "s-legacy", provider: "codex", label: "codex #1", ts: 6, text: "Older prompt two", status: "completed", result: "the saved answer" },
    ],
  }));

  const persist = sidecar("c-legacy", dir);
  const controller = controllerWith(fakeAdapter(), { persist });
  await controller.setPrimarySession(primary);

  const older = controller.runs.find(({ id }) => id === "c-old");
  assert.deepEqual(
    {
      status: older.status, imageCount: older.imageCount, external: older.external,
      steered: older.steered, model: older.model, durationMs: older.durationMs,
    },
    { status: "stopped", imageCount: 0, external: false, steered: false, model: null, durationMs: null },
    "an interrupted legacy turn reads as stopped with empty optional fields",
  );
  assert.equal(controller.runs.find(({ id }) => id === "c-done").result, "the saved answer");
  await controller.close();
  await persist.close();
});

test("wrong-typed or unknown optional run fields are dropped instead of breaking the Chat", async (t) => {
  const dir = await tempDir(t, "herdr-sidecar-v1-types-");
  const primary = "/native/primary-types.jsonl";
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, sidecarFileName("c-types", primary)), JSON.stringify({
    version: SIDECAR_VERSION, chatId: "c-types", sessionFile: primary,
    sessions: [{ id: "s-types", provider: "codex", ordinal: 1, label: "codex #1", sessionFile: "/native/types.jsonl", status: "open", promoted: false }],
    runs: [{
      id: "c-types", sessionId: "s-types", provider: "codex", label: "codex #1", ts: 5, text: "Typed", status: "completed",
      result: "answer", imageCount: "3", external: "yes", steered: 1, model: 7, durationMs: "slow", mystery: { nested: true },
    }],
  }));

  const persist = sidecar("c-types", dir);
  const controller = controllerWith(fakeAdapter(), { persist });
  await controller.setPrimarySession(primary);
  const run = controller.runs[0];

  assert.deepEqual(
    { imageCount: run.imageCount, external: run.external, steered: run.steered, model: run.model, durationMs: run.durationMs },
    { imageCount: 0, external: false, steered: false, model: null, durationMs: null },
    "only well-typed values reach the timeline",
  );
  assert.equal(Object.hasOwn(run, "mystery"), false, "unknown fields are dropped as before");
  assert.equal(run.result, "answer");
  await controller.close();
  await persist.close();
});
