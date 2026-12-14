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

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, "runtime", "herdr-chat", "bin", "herdr-delegate.mjs");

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

function tempDir(t, prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function fakeAdapter() {
  const channels = new Map();
  const started = [];
  return {
    started,
    channel: (id) => channels.get(id),
    startHost: async ({ id, provider, label, onUpdate }) => {
      started.push({ id, provider, label });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async () => ({ disposition: "started" }),
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => {},
      };
    },
  };
}

function cli(args, env) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 20_000 }, (error, stdout, stderr) => {
      let body = null;
      try { body = JSON.parse(stdout.trim()); } catch {}
      resolve({ code: error?.code ?? 0, body, stdout, stderr, ms: Date.now() - started });
    });
  });
}

function startLoop(auto, t) {
  const loop = auto.run({
    watchFolder: () => new Promise((resolve) => setTimeout(() => resolve([]), 20)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  t.after(() => { auto.stop(); return loop.catch(() => {}); });
  return loop;
}

async function harness(t, { skill = "# Rules\n\nDelegate independent test writing to codex.\n" } = {}) {
  const root = await tempDir(t, "herdr-auto-");
  const stateDir = path.join(root, "herdr-chat");
  const dir = path.join(stateDir, "delegation-ipc", "c-auto");
  const skillPath = path.join(stateDir, "skills", "agent-delegation", "SKILL.md");
  await mkdir(path.dirname(skillPath), { recursive: true });
  if (skill != null) await writeFile(skillPath, skill);
  const sidecarDir = path.join(stateDir, "delegations");
  const persist = new DelegationSidecar({ chatId: "c-auto", dir: sidecarDir, io: realIo() });
  const adapter = fakeAdapter();
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: adapter.startHost,
    now: () => 1_000,
    persist,
  });
  await controller.setPrimarySession("/native/primary.jsonl");
  const changes = [];
  const notices = [];
  const auto = new AutonomousDelegation({
    chatId: "c-auto",
    dir,
    stateDir,
    cli: CLI,
    controller,
    store: { items: [] },
    io: realIo(),
    skillPath,
    settings: async () => ({}),
    now: () => 2_000,
    onChange: () => changes.push(true),
    onNotice: (notice) => notices.push(notice),
  });
  await auto.ready;
  const env = await auto.env();
  return { root, stateDir, dir, skillPath, persist, adapter, controller, auto, env, changes, notices };
}

test("herdr-delegate fails fast locally while autonomous delegation is off and holds zero watches", async (t) => {
  const h = await harness(t);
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
  const h = await harness(t);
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
  const h = await harness(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const forged = await cli(["dispatch", "--provider", "codex", "--instruction", "Write a test"], { ...h.env, HERDR_CHAT_DELEGATE_TOKEN: "someone-else" });
  assert.equal(forged.code, 3);
  assert.equal(forged.body.error.code, "unauthorized");
  assert.equal(h.controller.runs.length, 0);
});

test("dispatch returns a synchronous non-blocking acceptance and starts a fresh provider-only Delegated Session", async (t) => {
  const h = await harness(t);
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
  const h = await harness(t);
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
  const h = await harness(t);
  await h.auto.enable();
  startLoop(h.auto, t);
  const unknown = await cli(["dispatch", "--provider", "nope", "--instruction", "Hi"], h.env);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.body.error.code, "invalid_provider");
  assert.equal(h.controller.runs.length, 0);
});

test("a mod reload adopts the live host's token while a fresh Chat still starts off", async (t) => {
  const h = await harness(t);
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
  const h = await harness(t);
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

test("enabling refuses to turn on when the managed SKILL.md is missing or empty", async (t) => {
  for (const skill of [null, "   \n"]) {
    const h = await harness(t, { skill });
    const result = await h.auto.enable();
    assert.equal(result.ok, false);
    assert.equal(result.code, "skill_missing");
    assert.equal(result.path, h.skillPath);
    assert.equal(h.auto.isEnabled(), false);
    const gate = JSON.parse(await readFile(path.join(h.dir, "gate.json"), "utf8"));
    assert.equal(gate.enabled, false);
  }
});
