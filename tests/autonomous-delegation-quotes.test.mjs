import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { PREVIEW_MAX } from "../mods/chat/autonomous-delegation.js";
import { cli, complete, enable, createAutonomousFixture, ROOT } from "./autonomous-test-fixture.mjs";

function storeWith() {
  return {
    items: [
      { id: "u1", kind: "user", text: "Please review", ts: 1 },
      { id: "a1", kind: "assistant", text: "## Final plan\n\nShip the smaller diff.\n" + "x".repeat(300), ts: 2 },
      { id: "a2", kind: "assistant", text: "Still streaming partial", streaming: true, ts: 3 },
    ],
  };
}

test("list-quotes fails fast while off and for a forged token", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith() });
  const off = await cli(["list-quotes"], h.env);
  assert.equal(off.code, 3);
  assert.equal(off.body.error.code, "delegation_disabled");
  await enable(h, t);
  const forged = await cli(["list-quotes"], { ...h.env, HERDR_CHAT_DELEGATE_TOKEN: "nope" });
  assert.equal(forged.code, 3);
  assert.equal(forged.body.error.code, "unauthorized");
});

test("list-quotes returns bounded metadata only, burns zero budget, and never creates a run", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith() });
  await enable(h, t);
  const first = await h.auto.dispatch({ provider: "codex", instruction: "Do the work" });
  complete(h, h.controller.runs[0], "Delegation result ".repeat(20));
  const before = await h.auto.budget();
  const listed = await cli(["list-quotes"], h.env);
  assert.equal(listed.code, 0, listed.stdout + listed.stderr);
  assert.ok(Array.isArray(listed.body.quotes));
  assert.equal(h.controller.runs.length, 1, "list-quotes never creates a Delegation Run");
  const after = await h.auto.budget();
  assert.deepEqual(after, before, "list-quotes consumes zero quota");

  const replies = listed.body.quotes.filter((q) => q.source === "Primary Agent");
  const runs = listed.body.quotes.filter((q) => q.source === "Delegation Run");
  assert.deepEqual(replies.map((q) => q.ref), ["reply:a1"], "a streaming reply is never quotable");
  assert.deepEqual(runs.map((q) => q.ref), [`run:${first.runId}`]);
  assert.equal(runs[0].status, "completed");
  for (const quote of listed.body.quotes) {
    assert.ok(quote.label);
    assert.ok(quote.preview.length <= PREVIEW_MAX, `preview ${quote.preview.length} > ${PREVIEW_MAX}`);
    assert.equal("text" in quote, false, "full bodies never leave the client");
  }
});

test("last_reply resolves the newest finalized reply and travels as a real Quote Chip block", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith() });
  await enable(h, t);
  const result = await cli(["dispatch", "--provider", "codex", "--instruction", "Write tests", "--quote", "last_reply"], h.env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const run = h.controller.runs[0];
  assert.match(run.text, /^Write tests\n\n--- Quote · Primary Agent · /);
  assert.match(run.text, /Ship the smaller diff\./);
  assert.doesNotMatch(run.text, /Still streaming partial/, "an in-progress turn is never quoted");
  assert.match(run.text, /--- End Quote ---$/);
});

test("reply:<itemId> resolves a finalized reply and one unknown reference fails the whole dispatch closed with zero quota", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith() });
  await enable(h, t);
  const byId = await cli(["dispatch", "--provider", "codex", "--instruction", "Use it", "--quote", "reply:a1"], h.env);
  assert.equal(byId.code, 0);
  assert.match(h.controller.runs[0].text, /Ship the smaller diff\./);

  const before = await h.auto.budget();
  const unknown = await cli(["dispatch", "--provider", "codex", "--instruction", "Use it", "--quote", "reply:nope"], h.env);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.body.error.code, "unknown_quote_ref");
  assert.equal(h.controller.runs.length, 1, "no Delegation Run is created");
  const after = await h.auto.budget();
  assert.equal(after.perChat, before.perChat, "a bad reference burns zero per-Chat quota");
  assert.equal(after.perTurn, before.perTurn, "a bad reference burns zero per-turn quota");
  assert.equal(after.concurrent, before.concurrent);
});

test("last_run and run:<runId> require a terminal run with output; a running run fails closed", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith(), settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 10, maxPerChat: 20 } } });
  await enable(h, t);
  const completed = await h.auto.dispatch({ provider: "codex", instruction: "First" });
  complete(h, h.controller.runs[0], "First result body");
  const running = await h.auto.dispatch({ provider: "codex", instruction: "Second" });

  const byLast = await cli(["dispatch", "--provider", "claude", "--instruction", "Continue", "--quote", "last_run"], h.env);
  assert.equal(byLast.code, 0);
  assert.match(h.controller.runs[2].text, /First result body/, "last_run skips a still-running run");

  const byRun = await cli(["dispatch", "--provider", "claude", "--instruction", "Continue", "--quote", `run:${completed.runId}`], h.env);
  assert.equal(byRun.code, 0);
  assert.match(h.controller.runs[3].text, /First result body/);

  const incomplete = await cli(["dispatch", "--provider", "claude", "--instruction", "Continue", "--quote", `run:${running.runId}`], h.env);
  assert.equal(incomplete.code, 2);
  assert.equal(incomplete.body.error.code, "run_not_completed");
  assert.equal(h.controller.runs.length, 4, "an incomplete reference launches nothing");
});

test("Turn-1 has no last_reply, and inline agent-authored { label, text } payloads are rejected", async (t) => {
  const h = await createAutonomousFixture(t, { store: { items: [] } });
  await enable(h, t);
  const empty = await cli(["dispatch", "--provider", "codex", "--instruction", "Start", "--quote", "last_reply"], h.env);
  assert.equal(empty.code, 2);
  assert.equal(empty.body.error.code, "unknown_quote_ref");
  const inline = await cli(["dispatch", "--provider", "codex", "--instruction", "Start", "--quote", '{"label":"x","text":"fabricated"}'], h.env);
  assert.equal(inline.code, 2);
  assert.equal(inline.body.error.code, "invalid_quote");
  assert.equal(h.controller.runs.length, 0);
});

test("a user-stopped run is terminal but never quotable", async (t) => {
  const h = await createAutonomousFixture(t, { store: storeWith(), settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 10, maxPerChat: 20 } } });
  await enable(h, t);
  const stopped = await h.auto.dispatch({ provider: "codex", instruction: "Stop me" });
  await h.controller.stop(stopped.runId);
  assert.equal(h.controller.runs[0].status, "stopped");
  const last = await cli(["dispatch", "--provider", "claude", "--instruction", "Continue", "--quote", "last_run"], h.env);
  assert.equal(last.code, 2);
  assert.equal(last.body.error.code, "unknown_quote_ref");
  const byId = await cli(["dispatch", "--provider", "claude", "--instruction", "Continue", "--quote", `run:${stopped.runId}`], h.env);
  assert.equal(byId.code, 2);
  assert.equal(byId.body.error.code, "unknown_quote_ref");
  const listed = await cli(["list-quotes"], h.env);
  assert.deepEqual(listed.body.quotes.filter((q) => q.source === "Delegation Run"), []);
});

test("the quotes surface never touches the Composer and never auto-dispatches a Primary Agent turn", async () => {
  const source = await readFile(path.join(ROOT, "mods", "chat", "autonomous-delegation.js"), "utf8");
  assert.doesNotMatch(source, /addQuote\(/, "autonomous Quote Chips never mutate the Composer tray");
  assert.doesNotMatch(source, /composer/, "the coordinator has no access to the Composer draft");
  assert.doesNotMatch(source, /controller\.send\(/, "completed runs never push a turn back to the Primary Agent");
});
