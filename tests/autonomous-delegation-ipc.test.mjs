import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AutonomousDelegation } from "../mods/chat/autonomous-delegation.js";
import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar, SIDECAR_VERSION } from "../mods/chat/sidecar.js";
import { CLI, ROOT, cli, createAutonomousFixture, enable, manifest, realIo, startLoop } from "./autonomous-test-fixture.mjs";


test("herdr-delegate fails fast locally while autonomous delegation is off and holds zero watches", async (t) => {
  const h = await createAutonomousFixture(t);
  let watches = 0;
  await h.auto.run({ watchFolder: () => { watches += 1; return Promise.resolve([]); } });
  assert.equal(watches, 0, "an off Chat never starts a folder watch");
  const off = await cli(["dispatch", "--provider", "codex", "--instruction", "Write a test"], h.env);
  assert.equal(off.code, 3);
  assert.equal(off.body.error.code, "delegation_disabled");
  assert.ok(off.ms < 2_000, `fail-fast should be milliseconds, took ${off.ms}ms`);
  assert.equal(h.controller.runs.length, 0);
});

test("depth-1: a process without the primary host environment cannot delegate", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const missing = await cli(["dispatch", "--provider", "codex", "--instruction", "Write a test"], {
    HERDR_CHAT_DELEGATE_DIR: "",
    HERDR_CHAT_DELEGATE_TOKEN: "",
  });
  assert.equal(missing.code, 3);
  assert.equal(missing.body.error.code, "delegation_disabled");
  assert.equal(h.controller.runs.length, 0);
});

test("a mismatched token is rejected without dispatching", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const forged = await cli(["dispatch", "--provider", "codex", "--instruction", "Write a test"], { ...h.env, HERDR_CHAT_DELEGATE_TOKEN: "someone-else" });
  assert.equal(forged.code, 3);
  assert.equal(forged.body.error.code, "unauthorized");
  assert.equal(h.controller.runs.length, 0);
});

test("dispatch returns a synchronous non-blocking acceptance and starts a fresh provider-only Delegated Session", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const accepted = await cli(["dispatch", "--provider", "codex", "--instruction", "Write the missing regression test"], h.env);
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
  assert.equal(accepted.body.ok, true);
  assert.equal(accepted.body.provider, "codex");
  assert.equal(accepted.body.label, "codex #1");
  assert.equal(accepted.body.status, "starting");
  assert.match(accepted.body.runId, /^c-/);
  assert.equal("sessionId" in accepted.body, false, "the response never leaks a sessionId");
  assert.equal(h.controller.runs.length, 1);
  assert.equal(h.controller.runs[0].provider, "codex");
  assert.equal(h.controller.runs[0].text, "Write the missing regression test");
  assert.equal(h.adapter.started.length, 1, "a brand-new Delegated Session starts in the background");

  await h.persist.flush();
  const files = (await readdir(path.join(h.stateDir, "delegations"))).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  const manifest = JSON.parse(await readFile(path.join(h.stateDir, "delegations", files[0]), "utf8"));
  assert.equal(manifest.version, SIDECAR_VERSION);
  assert.deepEqual(Object.keys(manifest.sessions[0]).sort(), ["id", "label", "ordinal", "promoted", "provider", "sessionFile", "status"].sort());
  assert.deepEqual(Object.keys(manifest.runs[0]).sort(), ["anchorItemId", "error", "id", "label", "provider", "result", "sessionClosed", "sessionId", "status", "text", "ts"].sort());
});

test("sessionId and kind: session are hard-rejected before any run exists", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const byId = await cli(["dispatch", "--provider", "codex", "--instruction", "Hi", "--session-id", "s-12345678"], h.env);
  assert.equal(byId.code, 2);
  assert.equal(byId.body.error.code, "invalid_target");
  const byKind = await cli(["dispatch", "--provider", "codex", "--instruction", "Hi", "--kind", "session"], h.env);
  assert.equal(byKind.code, 2);
  assert.equal(byKind.body.error.code, "invalid_target");
  assert.equal(h.controller.runs.length, 0);
  assert.equal(h.adapter.started.length, 0);
});

test("an unknown or uninstalled provider is hard-rejected before any run exists", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const unknown = await cli(["dispatch", "--provider", "nope", "--instruction", "Hi"], h.env);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.body.error.code, "invalid_provider");
  assert.equal(h.controller.runs.length, 0);
});

test("a mod reload adopts the live host's token while a fresh Chat still starts off", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
  assert.equal(gate.enabled, true);

  const reloaded = new AutonomousDelegation({
    chatId: "c-auto",
    dir: h.dir,
    stateDir: h.stateDir,
    token: "a-brand-new-token",
    cli: CLI,
    controller: h.controller,
    store: { items: [] },
    io: realIo(),
    skillPath: h.skillPath,
    settings: async () => ({}),
  });
  await reloaded.ready;
  const env = await reloaded.env();
  assert.equal(env.HERDR_CHAT_DELEGATE_TOKEN, h.env.HERDR_CHAT_DELEGATE_TOKEN, "the live primary host keeps its token");
  const afterReload = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
  assert.equal(afterReload.enabled, false, "a reloaded Chat starts with autonomous delegation off");
  const off = await cli(["dispatch", "--provider", "codex", "--instruction", "Hi"], env);
  assert.equal(off.body.error.code, "delegation_disabled");
});

test("the poll fallback releases every pending folder watch", async (t) => {
  const h = await createAutonomousFixture(t);
  await h.auto.enable();
  let cancelled = 0;
  const loop = h.auto.run({
    watchFolder: () => {
      const watch = new Promise((resolve) => setTimeout(() => resolve([]), 1_000));
      watch.cancel = () => { cancelled += 1; };
      return watch;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  await h.auto.disable();
  await loop;
  assert.ok(cancelled >= 1, "a poll-fallback win cancels its watch instead of leaking it");
});

test("closing the Chat writes gate.json disabled and releases the watch", async (t) => {
  const h = await createAutonomousFixture(t);
  await enable(h, t);
  await h.auto.shutdown();
  const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
  assert.equal(gate.enabled, false);
  assert.equal(h.auto.isEnabled(), false);
  const off = await cli(["dispatch", "--provider", "codex", "--instruction", "Late"], h.env);
  assert.equal(off.body.error.code, "delegation_disabled", "a late CLI fails fast after shutdown");
});

test("autonomousIo retries a stale CAS write instead of swallowing it", async () => {
  const main = await readFile(path.join(ROOT, "mods", "chat", "main.js"), "utf8");
  const start = main.indexOf("function autonomousIo()");
  const end = main.indexOf("\n}\n\n// A timeline item", start);
  assert.ok(start >= 0 && end > start);
  const makeIo = new Function("readTextFile", "writeTextFile", "fs",
    `${main.slice(start, end)}\n}\nreturn autonomousIo;`);
  let attempts = 0;
  const writes = [];
  const writeTextFile = async (path, text) => {
    attempts += 1;
    if (attempts <= 2) throw new Error("stale snapshot");
    writes.push([path, text]);
  };
  const io = makeIo(async () => "old", writeTextFile, { mkdir: async () => {}, readdir: async () => [], unlink: async () => {} })();
  await io.write("/x/gate.json", "new");
  assert.equal(attempts, 3, "two CAS conflicts are retried, the third write lands");
  assert.deepEqual(writes, [["/x/gate.json", "new"]]);
});

test("CLI parsing accepts --flag=value and instructions that start with dashes", async (t) => {
  const h = await createAutonomousFixture(t, { settings: { autoDelegation: { maxPerTurn: 10, maxConcurrent: 10, maxPerChat: 20 } } });
  await enable(h, t);
  for (const [args, expected] of [
    [["dispatch", "--provider=codex", "--instruction=--edge case"], "--edge case"],
    [["dispatch", "--provider", "codex", "--instruction", "---literal dashes"], "---literal dashes"],
  ]) {
    const result = await cli(args, h.env);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const run = h.controller.runs.at(-1);
    assert.equal(run.text.replace(/\n\n--- Quote[\s\S]*$/, ""), expected);
  }
});

test("enabling works without SKILL.md and appends optional global SKILL.md guidance when present", async (t) => {
  for (const skill of [null, "   \n"]) {
    const h = await createAutonomousFixture(t, { skill });
    const result = await h.auto.enable();
    assert.equal(result.ok, true);
    assert.equal(h.auto.isEnabled(), true);
    const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
    assert.equal(gate.enabled, true);

    const envelope = h.auto.takeTurnEnvelope();
    assert.match(envelope, /herdr-delegate/);
    assert.match(envelope, /Installed providers: codex, claude/);
    assert.doesNotMatch(envelope, /Additional delegation guidance/);

    await h.auto.sessionChanged();
    const rearmed = h.auto.takeTurnEnvelope();
    assert.match(rearmed, /herdr-delegate/);
    assert.doesNotMatch(rearmed, /Additional delegation guidance/);
  }

  const withSkill = await createAutonomousFixture(t, { skill: "# Guidance\n\nPrefer codex for reviews.\n" });
  const enabled = await withSkill.auto.enable();
  assert.equal(enabled.ok, true);
  const envelope = withSkill.auto.takeTurnEnvelope();
  assert.match(envelope, /Additional delegation guidance \(SKILL\.md\):/);
  assert.match(envelope, /Prefer codex for reviews\./);
});
