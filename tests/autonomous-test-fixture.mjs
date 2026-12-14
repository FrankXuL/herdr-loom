// Shared real-seam fixture for the opt-in autonomous delegation tests: a real
// temporary IPC mailbox, the real Node CLI, the real DelegationController and
// DelegationSidecar, and a fake host adapter that reports what it is told.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AutonomousDelegation } from "../mods/chat/autonomous-delegation.js";
import { DelegationController } from "../mods/chat/delegation.js";
import { DelegationSidecar } from "../mods/chat/sidecar.js";

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const CLI = path.join(ROOT, "runtime", "herdr-chat", "bin", "herdr-delegate.mjs");

export function realIo() {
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

export function tempDir(t, prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix)).then((dir) => dir);
}

// A host that reports exactly what it is asked to: an address, the native
// session file it was launched on, and an update channel back to the controller.
export function fakeAdapter({ send = async () => ({ disposition: "started" }), startHost = null } = {}) {
  const channels = new Map();
  const started = [];
  const sends = [];
  return {
    started,
    sends,
    channel: (id) => channels.get(id),
    startHost: startHost ?? (async ({ id, provider, label, onUpdate }) => {
      started.push({ id, provider, label });
      channels.set(id, onUpdate);
      return {
        address: `t-${id}`,
        send: async (payload) => {
          sends.push(payload);
          return send(payload);
        },
        answer: async () => ({}),
        stop: async () => ({}),
        close() {},
        shutdown: async () => {},
      };
    }),
  };
}

export function cli(args, env) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 20_000 }, (error, stdout, stderr) => {
      let body = null;
      try { body = JSON.parse(stdout.trim()); } catch {}
      resolve({ code: error?.code ?? 0, body, stdout, stderr, ms: Date.now() - started });
    });
  });
}

export function startLoop(auto, t) {
  const loop = auto.run({
    watchFolder: () => new Promise((resolve) => setTimeout(() => resolve([]), 20)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  t.after(() => { auto.stop(); return loop.catch(() => {}); });
  return loop;
}

export async function createAutonomousFixture(t, {
  chatId = "c-auto",
  skill = "# Rules\n\nDelegate independent test writing to codex.\n",
  settings = {},
  installedProviders = ["codex", "claude"],
  adapter = fakeAdapter(),
  store = { items: [] },
  cli: cliOption = CLI,
} = {}) {
  const root = await tempDir(t, "herdr-auto-");
  const stateDir = path.join(root, "herdr-chat");
  const dir = path.join(stateDir, "delegation-ipc", chatId);
  const skillPath = path.join(stateDir, "skills", "agent-delegation", "SKILL.md");
  await mkdir(path.dirname(skillPath), { recursive: true });
  if (skill != null) await writeFile(skillPath, skill);
  const sidecarDir = path.join(stateDir, "delegations");
  const persist = new DelegationSidecar({ chatId, dir: sidecarDir, io: realIo() });
  let auto = null;
  const controller = new DelegationController({
    installedProviders: async () => installedProviders,
    startHost: adapter.startHost,
    now: () => 1_000,
    persist,
    onChange: () => auto?.syncRuns(controller.runs),
  });
  await controller.setPrimarySession("/native/primary.jsonl");
  const changes = [];
  const notices = [];
  auto = new AutonomousDelegation({
    chatId,
    dir,
    stateDir,
    cli: cliOption,
    controller,
    store,
    io: realIo(),
    skillPath,
    settings: async () => settings,
    now: () => 2_000,
    onChange: () => changes.push(true),
    onNotice: (notice) => notices.push(notice),
  });
  await auto.ready;
  const env = await auto.env();
  t.after(async () => {
    auto.stop();
    await persist.close().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  return { root, stateDir, dir, skillPath, persist, adapter, controller, auto, env, changes, notices };
}

export async function enable(h, t) {
  const result = await h.auto.enable();
  if (!result.ok) throw new Error(`enable failed: ${result.code}`);
  startLoop(h.auto, t);
  return result;
}

export function complete(h, run, result = `${run.text ?? "run"} done`) {
  h.adapter.channel(run.sessionId)({ status: "completed", result }, run.id);
}

export function fail(h, run, error = "host exploded") {
  h.adapter.channel(run.sessionId)({ status: "failed", error }, run.id);
}

export async function manifest(h) {
  await h.persist.flush();
  const files = (await readdir(path.join(h.stateDir, "delegations"))).filter((name) => name.endsWith(".json"));
  if (!files.length) return null;
  return JSON.parse(await readFile(path.join(h.stateDir, "delegations", files[0]), "utf8"));
}
