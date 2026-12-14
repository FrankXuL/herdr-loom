import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { AUTONOMOUS_DEFAULTS, resolveLimits } from "../mods/chat/autonomous-delegation.js";
import { cli, complete, enable, fakeAdapter, createAutonomousFixture, manifest } from "./autonomous-test-fixture.mjs";

async function attempt(auto, payload) {
  try {
    return { ok: true, value: await auto.dispatch(payload) };
  } catch (error) {
    return { ok: false, code: error.code, message: error.message };
  }
}

test("the three limits default conservatively and reject zero, negative, fractional or non-finite overrides", () => {
  assert.deepEqual(resolveLimits({}), AUTONOMOUS_DEFAULTS);
  assert.deepEqual(resolveLimits({ autoDelegation: { maxPerTurn: 0, maxConcurrent: -2, maxPerChat: 1.5 } }), AUTONOMOUS_DEFAULTS);
  assert.deepEqual(resolveLimits({ autoDelegation: { maxPerTurn: Infinity, maxConcurrent: NaN, maxPerChat: "10" } }), AUTONOMOUS_DEFAULTS);
  assert.deepEqual(resolveLimits({ autoDelegation: { maxPerTurn: 4, maxConcurrent: 3, maxPerChat: 20 } }), {
    maxPerTurn: 4, maxConcurrent: 3, maxPerChat: 20,
  });
});

test("the default per-turn limit rejects the third autonomous run while keeping the toggle on", async (t) => {
  const h = await createAutonomousFixture(t);
  await enable(h, t);
  for (let i = 0; i < 2; i++) {
    const ok = await cli(["dispatch", "--provider", "codex", "--instruction", `Task ${i}`], h.env);
    assert.equal(ok.code, 0);
    complete(h, h.controller.runs[i]);
  }
  const blocked = await cli(["dispatch", "--provider", "codex", "--instruction", "Task 3"], h.env);
  assert.equal(blocked.code, 5);
  assert.equal(blocked.body.error.code, "budget_per_turn");
  assert.equal(h.auto.isEnabled(), true, "a per-turn rejection does not revoke the opt-in");
  const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
  assert.equal(gate.enabled, true);
  assert.equal(h.controller.runs.length, 2);
  assert.ok(h.notices.some((notice) => /limit reached/i.test(notice.text)), "a warning notice lands on the timeline");
});

test("the concurrent limit rejects a second active run without revoking the opt-in", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 1, maxPerChat: 10 } } });
  await h.auto.enable();
  const first = await attempt(h.auto, { provider: "codex", instruction: "Long task" });
  assert.equal(first.ok, true);
  const blocked = await attempt(h.auto, { provider: "claude", instruction: "Another" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "budget_concurrent");
  assert.equal(h.auto.isEnabled(), true);
  assert.equal(h.controller.runs.length, 1);
});

test("the per-Chat limit trips the circuit breaker without killing in-flight runs", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 10, maxPerChat: 2 } } });
  await h.auto.enable();
  assert.equal((await attempt(h.auto, { provider: "codex", instruction: "One" })).ok, true);
  assert.equal((await attempt(h.auto, { provider: "codex", instruction: "Two" })).ok, true);
  complete(h, h.controller.runs[0]);
  const inFlight = h.controller.runs[1];
  assert.ok(inFlight.status === "starting" || inFlight.status === "running", "the accepted run is in flight");

  const fused = await attempt(h.auto, { provider: "codex", instruction: "Three" });
  assert.equal(fused.ok, false);
  assert.equal(fused.code, "budget_per_chat");
  assert.equal(h.auto.isEnabled(), false, "window exhaustion fuses the toggle off");
  const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
  assert.equal(gate.enabled, false);
  assert.ok(inFlight.status === "starting" || inFlight.status === "running", "in-flight work is never killed by the breaker");

  // The fuse never touches manual @agent delegation.
  const manual = await h.controller.dispatch({ provider: "codex", text: "Manual task", images: [] });
  assert.equal(manual.text, "Manual task");
});

test("a failed run keeps its counts but releases the concurrent slot", async (t) => {
  const h = await createAutonomousFixture(t, {
    settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 1, maxPerChat: 10 } },
    adapter: fakeAdapter({ send: async () => { throw new Error("host exploded"); } }),
  });
  await h.auto.enable();
  const accepted = await h.auto.dispatch({ provider: "codex", instruction: "Explode" }).then(
    () => true,
    () => false,
  );
  assert.equal(accepted, true, "the acceptance is synchronous; execution failures happen in the background");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.controller.runs[0].status, "failed");
  const budget = await h.auto.budget();
  assert.equal(budget.concurrent, 0, "a terminal run frees its concurrent slot");
  assert.equal(budget.perChat, 1, "a failed run keeps its per-Chat count");
  assert.equal(budget.perTurn, 1, "a failed run keeps its per-turn count");
});

test("a user-stopped run keeps its counts but releases the concurrent slot", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 1, maxPerChat: 10 } } });
  await h.auto.enable();
  const stopped = await h.auto.dispatch({ provider: "codex", instruction: "Stop me" });
  await h.controller.stop(stopped.runId);
  const budget = await h.auto.budget();
  assert.equal(budget.concurrent, 0, "a user-stopped run frees its concurrent slot");
  assert.equal(budget.perChat, 1, "a stopped run keeps its per-Chat count");
  assert.equal(budget.perTurn, 1, "a stopped run keeps its per-turn count");
});

test("a new user turn resets the per-turn window and /new resets the per-Chat window", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 1, maxConcurrent: 10, maxPerChat: 1 } } });
  await h.auto.enable();
  await h.auto.dispatch({ provider: "codex", instruction: "One" });
  await assert.rejects(() => h.auto.dispatch({ provider: "codex", instruction: "Two" }), /per-turn|turn/i);
  h.auto.takeTurnEnvelope();
  let budget = await h.auto.budget();
  assert.equal(budget.perTurn, 0, "the next user message starts a new turn");
  assert.equal(budget.perChat, 1);
  h.auto.resetChatWindow();
  budget = await h.auto.budget();
  assert.equal(budget.perChat, 0, "/new or /resume starts a fresh per-Chat window");
  assert.equal(h.auto.isEnabled(), true, "a window reset never revokes the opt-in by itself");
});

test("a window reset never forgets live concurrent runs", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 2, maxPerChat: 10 } } });
  await h.auto.enable();
  await h.auto.dispatch({ provider: "codex", instruction: "One" });
  await h.auto.dispatch({ provider: "codex", instruction: "Two" });
  h.auto.resetChatWindow();
  const budget = await h.auto.budget();
  assert.equal(budget.concurrent, 2, "live runs still own their slots across /new or /resume");
  const blocked = await attempt(h.auto, { provider: "codex", instruction: "Three" });
  assert.equal(blocked.code, "budget_concurrent");
});

test("a real primary-session switch releases the leaving scope's concurrent slots", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 1, maxPerChat: 10 } } });
  await h.auto.enable();
  await h.auto.dispatch({ provider: "codex", instruction: "Scope A" });
  assert.equal((await h.auto.budget()).concurrent, 1);
  await h.auto.sessionChanged();
  assert.deepEqual(h.auto.timelineNotices(), [], "old warnings never leak into the new conversation");
  assert.match(h.auto.takeTurnEnvelope(), /is enabled/, "an enabled Chat re-arms the activation envelope");
  await h.controller.setPrimarySession("/native/primary-b.jsonl");
  h.auto.reapRuns(h.controller.runs);
  const budget = await h.auto.budget();
  assert.equal(budget.concurrent, 0, "runs retired with the leaving scope release their slots");
  const next = await attempt(h.auto, { provider: "codex", instruction: "Scope B" });
  assert.equal(next.ok, true, "the new scope can still use the freed concurrent slot");
});

test("a closed controller never mistakes an older same-provider run for its own", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 10, maxPerChat: 10 } } });
  await h.auto.enable();
  const first = await h.auto.dispatch({ provider: "codex", instruction: "Old run" });
  complete(h, h.controller.runs[0]);
  h.controller.closed = true;
  const before = await h.auto.budget();
  await assert.rejects(() => h.auto.dispatch({ provider: "codex", instruction: "Closed" }), /could not be created|closed/i);
  const after = await h.auto.budget();
  assert.equal(after.perTurn, before.perTurn, "a rejected creation rolls the per-turn count back");
  assert.equal(after.perChat, before.perChat, "a rejected creation rolls the per-Chat count back");
  assert.equal(after.concurrent, before.concurrent, "a rejected creation rolls the concurrent slot back");
  assert.equal(first.runId, h.controller.runs[0].id, "the older run is never returned");
});

test("guardrail rejections stay in memory and never enter the sidecar manifest", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 1, maxConcurrent: 10, maxPerChat: 10 } } });
  await h.auto.enable();
  await h.auto.dispatch({ provider: "codex", instruction: "One" });
  await assert.rejects(() => h.auto.dispatch({ provider: "codex", instruction: "Two" }));
  const saved = await manifest(h);
  assert.ok(saved, "the admitted run is persisted");
  assert.equal("notices" in saved, false);
  assert.equal(Object.keys(saved).some((key) => /notice|warning/i.test(key)), false);
  assert.equal(saved.runs.length, 1, "a rejected call creates no sidecar row");
  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0].kind, "notice");
  assert.equal(h.notices[0].level, "warning");
});

test("manual @agent delegation bypasses autonomous counters entirely", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 1, maxConcurrent: 1, maxPerChat: 1 } } });
  await h.auto.enable();
  await h.auto.dispatch({ provider: "codex", instruction: "Autonomous" });
  for (let i = 0; i < 3; i++) {
    const run = await h.controller.dispatch({ provider: "claude", text: `Manual ${i}`, images: [] });
    assert.equal(run.text, `Manual ${i}`);
  }
});
