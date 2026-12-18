import assert from "node:assert/strict";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";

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

function controllerWith(adapter, extra = {}) {
  let tick = 1_000;
  return new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: adapter.startHost,
    now: () => (tick += 100),
    ...extra,
  });
}

test("a turn continued in Peek anchors at the parent Chat's latest position", async () => {
  const adapter = fakeAdapter();
  let latest = "item-1";
  const controller = controllerWith(adapter, { latestAnchor: () => latest });
  const first = await controller.dispatch({ provider: "codex", text: "First task", images: [], anchorItemId: "anchor-1" });
  adapter.channel(first.sessionId)({ status: "completed", result: "First answer" }, first.id);

  // The person kept chatting with the Primary Agent and then continued in Peek.
  latest = "item-9";
  adapter.channel(first.sessionId)({ externalTurn: "start", runId: "x-peek-2", text: "Continue here", progress: "Working" }, null);
  const turn = controller.runs.find((run) => run.id === "x-peek-2");
  assert.ok(turn, "the Peek turn is appended");
  assert.equal(turn.id, "x-peek-2");
  assert.equal(turn.anchorItemId, "item-9", "the Peek turn lands where the person was reading");
  assert.equal(turn.external, true, "and reads as from Peek");
  assert.equal(controller.runs[0].anchorItemId, "anchor-1", "the earlier turn keeps its own anchor");
  await controller.close();
});

test("a controller without a view keeps the session's first anchor", async () => {
  const adapter = fakeAdapter();
  const controller = controllerWith(adapter);
  const first = await controller.dispatch({ provider: "codex", text: "First task", images: [], anchorItemId: "anchor-1" });
  adapter.channel(first.sessionId)({ status: "completed", result: "First answer" }, first.id);
  adapter.channel(first.sessionId)({ externalTurn: "start", runId: "x-peek-3", text: "Continue", progress: "Working" }, null);

  assert.equal(controller.runs.find((run) => run.id === "x-peek-3").anchorItemId, "anchor-1",
    "a view that cannot name its newest item keeps the old session-level anchor");
  await controller.close();
});

test("an empty latest anchor falls back to the first run's anchor", async () => {
  const adapter = fakeAdapter();
  const controller = controllerWith(adapter, { latestAnchor: () => null });
  const first = await controller.dispatch({ provider: "codex", text: "First task", images: [], anchorItemId: "anchor-1" });
  adapter.channel(first.sessionId)({ status: "completed", result: "First answer" }, first.id);
  adapter.channel(first.sessionId)({ externalTurn: "start", runId: "x-peek-4", text: "Continue", progress: "Working" }, null);

  assert.equal(controller.runs.find((run) => run.id === "x-peek-4").anchorItemId, "anchor-1");
  await controller.close();
});
