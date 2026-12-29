import assert from "node:assert/strict";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar } from "../mods/chat/sidecar.js";
import { complete, createAutonomousFixture, enable } from "./autonomous-test-fixture.mjs";

function createHarness(files = new Map(), { now = Date.now } = {}) {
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
    now,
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

test("rewind preserves a completed Delegation Run when native anchor IDs were rebuilt", async (t) => {
  let now = 1_000;
  const h = createHarness(new Map(), { now: () => now });
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/codex.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);

  const earlier = await h.controller.dispatch({
    provider: "codex", text: "earlier request", images: [], anchorItemId: "u-old-native-id",
  });
  now = 1_500;
  h.channels.get(earlier.sessionId)({ status: "completed", result: "earlier result" }, earlier.id);
  await h.persist.flush();

  const restarted = createHarness(h.files, { now: () => now });
  t.after(() => restarted.controller.close());
  await restarted.controller.setPrimarySession(primarySessionFile);
  assert.equal(restarted.controller.runs[0].terminalAt, 1_500, "the recorded completion time survives sidecar restoration");
  await restarted.controller.rewindPrimarySession(primarySessionFile, new Set(["u-rebuilt-native-id"]), { cutTimestamp: 2_000 });

  assert.deepEqual(restarted.controller.runs.map((run) => run.id), [earlier.id], "timestamp proof keeps earlier history despite regenerated native item IDs");
  assert.equal(restarted.controller.runs[0].result, "earlier result");
});

test("rewind removes a Delegation Run whose retained anchor completed only after the cut", async (t) => {
  let now = 1_000;
  const h = createHarness(new Map(), { now: () => now });
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/codex.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);

  const run = await h.controller.dispatch({ provider: "codex", text: "late completion", images: [], anchorItemId: "retained-anchor" });
  now = 2_500;
  h.channels.get(run.sessionId)({ status: "completed", result: "after the cut" }, run.id);

  await h.controller.rewindPrimarySession(primarySessionFile, new Set(["retained-anchor"]), { cutTimestamp: 2_000 });

  assert.deepEqual(h.controller.runs, [], "the retained anchor cannot authorize a result completed after rewind");
  assert.equal(h.controller.runById.has(run.id), false, "the removed result is no longer addressable");
});

test("rewind without a verified cut timestamp prunes even an exact retained anchor", async (t) => {
  let now = 1_000;
  const h = createHarness(new Map(), { now: () => now });
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/codex.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);

  const run = await h.controller.dispatch({ provider: "codex", text: "unknown cut", images: [], anchorItemId: "retained-anchor" });
  now = 1_500;
  h.channels.get(run.sessionId)({ status: "completed", result: "cannot prove boundary" }, run.id);

  await h.controller.rewindPrimarySession(primarySessionFile, new Set(["retained-anchor"]));

  assert.deepEqual(h.controller.runs, [], "anchor identity alone cannot prove when the result completed");
});

test("legacy sidecars load, but duration is not used to guess a completion timestamp", async (t) => {
  let now = 1_000;
  const h = createHarness(new Map(), { now: () => now });
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/legacy.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);
  const run = await h.controller.dispatch({ provider: "codex", text: "old manifest", images: [], anchorItemId: "retained-anchor" });
  now = 1_500;
  h.channels.get(run.sessionId)({ status: "completed", result: "legacy result", durationMs: 500 }, run.id);
  await h.persist.flush();

  const [sidecarPath, serialized] = h.files.entries().next().value;
  const legacy = JSON.parse(serialized);
  delete legacy.runs[0].terminalAt;
  legacy.runs[0].durationMs = 500;
  h.files.set(sidecarPath, JSON.stringify(legacy));

  const restarted = createHarness(h.files, { now: () => now });
  t.after(() => restarted.controller.close());
  await restarted.controller.setPrimarySession(primarySessionFile);
  assert.equal(restarted.controller.runs[0].terminalAt, null, "older sidecars remain readable without fabricated timing");

  await restarted.controller.rewindPrimarySession(primarySessionFile, new Set(["retained-anchor"]), { cutTimestamp: 2_000 });

  assert.deepEqual(restarted.controller.runs, [], "duration cannot substitute for a recorded terminal time");
});

test("rewinding keeps only Delegation Runs with retained anchors, ignores late events, and persists the pruned history", async (t) => {
  let now = 1_000;
  const h = createHarness(new Map(), { now: () => now });
  t.after(() => h.controller.close());
  const primarySessionFile = "/synthetic/primary/codex.jsonl";
  await h.controller.setPrimarySession(primarySessionFile);

  const kept = await h.controller.dispatch({ provider: "codex", text: "same task text", images: [], anchorItemId: "primary-item-1" });
  now = 1_200;
  h.channels.get(kept.sessionId)({ status: "completed", result: "kept result" }, kept.id);
  now = 2_500;
  const removed = await h.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "same task text", images: [], anchorItemId: "primary-item-4" });
  now = 2_600;
  h.channels.get(kept.sessionId)({ status: "completed", result: "removed result" }, removed.id);
  now = 3_000;
  const unanchored = await h.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "unanchored", images: [], anchorItemId: null });
  now = 3_100;
  h.channels.get(kept.sessionId)({ status: "completed", result: "unanchored result" }, unanchored.id);
  await h.persist.flush();

  await h.controller.rewindPrimarySession(primarySessionFile, new Set(["primary-item-1", "primary-item-2"]), { cutTimestamp: 2_000 });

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
  let originalNow = 1_000;
  const original = createHarness(files, { now: () => originalNow });
  const replacement = createHarness(files, { now: () => 3_000 });
  t.after(() => original.controller.close());
  t.after(() => replacement.controller.close());
  const oldFile = "/synthetic/primary/before-rewind.jsonl";
  const newFile = "/synthetic/primary/after-rewind.jsonl";
  await original.controller.setPrimarySession(oldFile);
  const kept = await original.controller.dispatch({ provider: "codex", text: "kept", images: [], anchorItemId: "keep-1" });
  originalNow = 1_200;
  original.channels.get(kept.sessionId)({ status: "completed", result: "kept" }, kept.id);
  originalNow = 2_500;
  const removed = await original.controller.dispatch({ target: { kind: "session", id: kept.sessionId }, text: "removed", images: [], anchorItemId: "drop-2" });
  originalNow = 2_600;
  original.channels.get(kept.sessionId)({ status: "completed", result: "removed" }, removed.id);
  await original.persist.flush();

  await replacement.controller.setPrimarySession(newFile);
  const staleTarget = await replacement.controller.dispatch({ provider: "codex", text: "stale replacement", images: [], anchorItemId: "other-chat-item" });
  replacement.channels.get(staleTarget.sessionId)({ status: "completed", result: "stale target" }, staleTarget.id);
  await replacement.persist.flush();
  await replacement.controller.close();

  await original.controller.rewindPrimarySession(newFile, new Set(["keep-1"]), { cutTimestamp: 2_000 });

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
