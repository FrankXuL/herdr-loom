import assert from "node:assert/strict";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar } from "../mods/chat/sidecar.js";
import { complete, createAutonomousFixture, enable } from "./autonomous-test-fixture.mjs";

function createHarness(files = new Map()) {
  const channels = new Map();
  let shutdowns = 0;
  const io = {
    read: async (file) => files.get(file) ?? null,
    write: async (file, text) => { files.set(file, text); },
  };
  const persist = new DelegationSidecar({ dir: "/synthetic/state/delegations", chatId: "rewind-test", io });
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    persist,
    startHost: async ({ id, onUpdate }) => {
      channels.set(id, onUpdate);
      onUpdate({ sessionFile: `/synthetic/delegated/${id}.jsonl` });
      return {
        address: `terminal-${id}`,
        send: async () => ({ disposition: "started" }),
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => { shutdowns += 1; },
        isAlive: () => true,
      };
    },
  });
  return { controller, persist, files, channels, shutdownCount: () => shutdowns };
}

test("rewinding keeps only Delegation Runs with retained anchors, ignores late events, and persists the pruned history", async (t) => {
  const h = createHarness();
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/codex.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);

  const kept = await h.controller.dispatch({ provider: "codex", text: "same task text", images: [], anchorItemId: "primary-item-1" });
  h.channels.get(kept.sessionId)({ status: "completed", result: "kept result" }, kept.id);
  const removed = await h.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "same task text", images: [], anchorItemId: "primary-item-4" });
  h.channels.get(kept.sessionId)({ status: "completed", result: "removed result" }, removed.id);
  const unanchored = await h.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "unanchored", images: [], anchorItemId: null });
  h.channels.get(kept.sessionId)({ status: "completed", result: "unanchored result" }, unanchored.id);
  await h.persist.flush();

  await h.controller.rewindPrimarySession(primarySessionFile, new Set(["primary-item-1", "primary-item-2"]));

  assert.deepEqual(h.controller.runs.map((run) => run.id), [kept.id], "only runs anchored in retained top-level items remain");
  assert.equal(h.controller.runs[0].result, "kept result");
  assert.equal(h.controller.sessionState(kept.sessionId).status, "closed", "the delegated native history cannot be resumed past a removed run");
  assert.equal(h.controller.sessionState(kept.sessionId).resumable, false);
  assert.equal(h.shutdownCount(), 1, "the affected Delegated Session is detached after its active task is finished");

  h.channels.get(kept.sessionId)({ status: "completed", result: "late removed result" }, removed.id);
  h.channels.get(kept.sessionId)({ status: "completed", result: "late unanchored result" }, unanchored.id);
  h.channels.get(kept.sessionId)({ externalTurn: "start", runId: "late-peek-run", text: "late update" }, null);
  assert.deepEqual(h.controller.runs.map((run) => run.id), [kept.id], "late frames cannot recreate a discarded Delegation Run");
  await assert.rejects(
    h.controller.dispatch({ provider: "codex", text: "replay removed id", images: [], runId: removed.id }),
    /removed by Primary Chat rewind/,
  );

  const restarted = createHarness(h.files);
  t.after(() => restarted.controller.close());
  await restarted.controller.setPrimarySession(primarySessionFile);
  assert.deepEqual(restarted.controller.runs.map((run) => run.id), [kept.id], "a restart cannot restore the removed run from the sidecar");
  assert.equal(restarted.controller.sessionState(kept.sessionId).sessionFile, null);
});

test("a replacement Primary Chat path receives the pruned snapshot and the old sidecar stays pruned", async (t) => {
  const files = new Map();
  const original = createHarness(files);
  const replacement = createHarness(files);
  t.after(() => original.controller.close());
  t.after(() => replacement.controller.close());
  const oldFile = "/synthetic/primary/before-rewind.jsonl";
  const newFile = "/synthetic/primary/after-rewind.jsonl";
  await original.controller.setPrimarySession(oldFile);
  const kept = await original.controller.dispatch({ provider: "codex", text: "kept", images: [], anchorItemId: "keep-1" });
  original.channels.get(kept.sessionId)({ status: "completed", result: "kept" }, kept.id);
  const removed = await original.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "removed", images: [], anchorItemId: "drop-2" });
  original.channels.get(kept.sessionId)({ status: "completed", result: "removed" }, removed.id);
  await original.persist.flush();

  await replacement.controller.setPrimarySession(newFile);
  const staleTarget = await replacement.controller.dispatch({ provider: "codex", text: "stale replacement", images: [], anchorItemId: "other-chat-item" });
  replacement.channels.get(staleTarget.sessionId)({ status: "completed", result: "stale target" }, staleTarget.id);
  await replacement.persist.flush();
  await replacement.controller.close();

  await original.controller.rewindPrimarySession(newFile, new Set(["keep-1"]));

  for (const sessionFile of [oldFile, newFile]) {
    const restarted = createHarness(files);
    t.after(() => restarted.controller.close());
    await restarted.controller.setPrimarySession(sessionFile);
    assert.deepEqual(restarted.controller.runs.map((run) => run.id), [kept.id], `only the retained snapshot is visible from ${sessionFile}`);
  }
});

test("an in-progress Delegation Run blocks rewind without stopping or settling it", async (t) => {
  let resolveStart;
  let updates;
  let shutdowns = 0;
  const files = new Map();
  const persist = new DelegationSidecar({
    dir: "/synthetic/state/delegations",
    chatId: "rewind-busy-test",
    io: { read: async (file) => files.get(file) ?? null, write: async (file, text) => { files.set(file, text); } },
  });
  const host = {
    address: "terminal-busy",
    send: async () => ({ disposition: "started" }),
    stop: async () => ({}),
    shutdown: async () => { shutdowns += 1; },
    close() {},
    isAlive: () => true,
  };
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    persist,
    startHost: ({ onUpdate }) => {
      updates = onUpdate;
      return new Promise((resolve) => { resolveStart = () => resolve(host); });
    },
  });
  t.after(() => controller.close());
  await controller.setPrimarySession("/synthetic/primary/busy.jsonl");
  const dispatch = controller.dispatch({ provider: "codex", text: "still running", images: [], anchorItemId: "primary-item" });

  await assert.rejects(controller.rewindPrimarySession("/synthetic/primary/busy.jsonl", new Set()), /Delegation Runs and approvals to finish/);
  assert.equal(shutdowns, 0, "the failed rewind does not stop the delegated host");
  assert.equal(controller.runs[0].status, "starting", "the existing Run is not settled by the failed rewind");

  resolveStart();
  const run = await dispatch;
  updates({ status: "completed", result: "finished normally" }, run.id);
  assert.equal(controller.runs[0].result, "finished normally");
});

test("a Quote Chip reference to a pruned Delegation Run no longer resolves", async (t) => {
  const h = await createAutonomousFixture(t, { store: { items: [] } });
  await enable(h, t);
  const accepted = await h.auto.dispatch({ provider: "codex", instruction: "synthetic task" });
  complete(h, h.controller.runs[0], "synthetic result");
  assert.equal(h.auto.resolveQuoteRef(`run:${accepted.runId}`).label, "codex #1");

  await h.controller.rewindPrimarySession("/native/primary.jsonl", new Set());

  assert.throws(() => h.auto.resolveQuoteRef(`run:${accepted.runId}`), (error) => error.code === "unknown_quote_ref");
});
