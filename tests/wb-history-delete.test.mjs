import assert from "node:assert/strict";
import { execFile as nodeExecFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

import { deleteSession } from "../mods/wb-history/history-cli.mjs";

const execFile = promisify(nodeExecFile);
const uuid = "11111111-2222-3333-4444-555555555555";

const exists = (file) => stat(file).then(() => true, () => false);
async function mkdirFor(file) {
  await mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
}

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "wb-history-delete-"));
  const home = join(root, "home");
  const appHome = join(root, "app");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(appHome, { recursive: true })]);
  return { root, home, appHome };
}

test("Claude delete removes the transcript and its task list, and refuses paths outside the history root", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const file = join(home, ".claude", "projects", "encoded", `${uuid}.jsonl`);
    await mkdirFor(file);
    await writeFile(file, "{}\n");
    const tasks = join(home, ".claude", "tasks", uuid, "1.json");
    await mkdirFor(tasks);
    await writeFile(tasks, "{}");

    const result = await deleteSession({ provider: "claude", ref: file, cwd, home, env: {}, appHome });
    assert.equal(result.deleted, true);
    assert.equal(result.provider, "claude");
    assert.equal(await exists(file), false);
    assert.equal(await exists(tasks), false, "Claude's per-session task directory goes with the transcript");

    const outside = join(home, "secret.jsonl");
    await writeFile(outside, "{}\n");
    await assert.rejects(
      deleteSession({ provider: "claude", ref: outside, cwd, home, env: {}, appHome }),
      /outside the provider's history root/,
    );
    assert.equal(await exists(outside), true, "a path outside the provider root is never deleted");

    await assert.rejects(
      deleteSession({ provider: "claude", ref: join(home, ".claude", "projects", "encoded", "missing.jsonl"), cwd, home, env: {}, appHome }),
      /session file not found/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex delete removes its rollout file and stale rewind aliases", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const file = join(home, ".codex", "sessions", "2026", "12", "27", `rollout-2026-12-27T10-00-00-${uuid}.jsonl`);
    await mkdirFor(file);
    await writeFile(file, "{}\n");
    const source = join(home, ".codex", "sessions", "2026", "12", "27", `rollout-2026-12-27T09-00-00-${uuid}.jsonl`);
    const aliasFile = join(appHome, "data", "herdr-chat", "rewind-session-aliases.json");
    await mkdirFor(aliasFile);
    await writeFile(aliasFile, JSON.stringify({
      version: 1,
      aliases: { codex: { [source]: file }, claude: { keep: "/elsewhere.jsonl" } },
      rewindHistory: { codex: { [file]: { cwd } } },
    }));

    const result = await deleteSession({ provider: "codex", ref: file, cwd, home, env: {}, appHome });
    assert.equal(result.deleted, true);
    assert.equal(await exists(file), false);
    const aliases = JSON.parse(await readFile(aliasFile, "utf8"));
    assert.equal(aliases.aliases.codex, undefined, "the deleted session's alias entry is gone");
    assert.deepEqual(aliases.aliases.claude, { keep: "/elsewhere.jsonl" }, "other providers' aliases stay");
    assert.equal(aliases.rewindHistory.codex, undefined, "the deleted session's rewind metadata is gone");

    const wrongShape = join(home, ".codex", "sessions", "2026", "12", "27", "not-a-rollout.jsonl");
    await mkdirFor(wrongShape);
    await writeFile(wrongShape, "{}\n");
    await assert.rejects(
      deleteSession({ provider: "codex", ref: wrongShape, cwd, home, env: {}, appHome }),
      /not a Codex rollout transcript/,
    );
    assert.equal(await exists(wrongShape), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Antigravity delete removes its conversation database, sidecars, and brain transcript", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const profileRoot = join(home, ".gemini", "antigravity-cli");
    const db = join(profileRoot, "conversations", `${uuid}.db`);
    const brain = join(profileRoot, "brain", uuid, ".system_generated", "logs", "transcript.jsonl");
    await mkdirFor(db);
    await mkdirFor(brain);
    await Promise.all([writeFile(db, "db"), writeFile(`${db}-wal`, "wal"), writeFile(brain, "{}\n")]);

    const result = await deleteSession({ provider: "agy", ref: db, cwd, home, env: {}, appHome });
    assert.equal(result.deleted, true);
    assert.equal(await exists(db), false);
    assert.equal(await exists(`${db}-wal`), false);
    assert.equal(await exists(join(profileRoot, "brain", uuid)), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi and MyFlicker delete their JSONL transcripts and MyFlicker lock files", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const piFile = join(home, ".pi", "agent", "sessions", "--encoded--", `${uuid}.jsonl`);
    const myFile = join(home, ".myflicker", "projects", "slug", `${uuid}.jsonl`);
    const myLock = join(home, ".myflicker", "projects", "slug", `${uuid}.lock`);
    await Promise.all([mkdirFor(piFile), mkdirFor(myFile)]);
    await Promise.all([writeFile(piFile, "{}\n"), writeFile(myFile, "{}\n"), writeFile(myLock, "{}")]);

    assert.equal((await deleteSession({ provider: "pi", ref: piFile, cwd, home, env: {}, appHome })).deleted, true);
    assert.equal(await exists(piFile), false);

    assert.equal((await deleteSession({ provider: "myflicker", ref: myFile, cwd, home, env: {}, appHome })).deleted, true);
    assert.equal(await exists(myFile), false);
    assert.equal(await exists(myLock), false, "the lock beside the transcript is removed too");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deleting a Group Chat removes its snapshot and its hidden member transcripts", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const groupId = "g-12345678";
    const memberFile = join(home, ".claude", "projects", "encoded", `${uuid}.jsonl`);
    await mkdirFor(memberFile);
    await writeFile(memberFile, "{}\n");
    const snapshotFile = join(appHome, "data", "herdr-chat", "groups", `${groupId}.json`);
    await mkdirFor(snapshotFile);
    await writeFile(snapshotFile, JSON.stringify({
      version: 1,
      id: groupId,
      cwd,
      title: "Design sync",
      titleLocked: false,
      createdAt: 1,
      updatedAt: 2,
      nextBodySeq: 1,
      nextByProvider: {},
      members: [{
        id: "s-12345678",
        provider: "claude",
        ordinal: 1,
        label: "claude #1",
        sessionFile: memberFile,
        status: "closed",
        promoted: false,
        syncedBodySeq: 0,
        lastActiveAt: 1,
      }],
      turns: [],
    }));

    const result = await deleteSession({ provider: "groups", ref: groupId, cwd, home, env: {}, appHome });
    assert.equal(result.deleted, true);
    assert.equal(result.provider, "groups");
    assert.equal(await exists(snapshotFile), false);
    assert.equal(await exists(memberFile), false, "the suppressed member transcript does not resurface after deleting the group");

    await assert.rejects(deleteSession({ provider: "groups", ref: groupId, cwd, home, env: {}, appHome }), /snapshot not found/);
    await assert.rejects(deleteSession({ provider: "groups", ref: "../escape", cwd, home, env: {}, appHome }), /invalid group chat id/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history-cli delete runs from the command line and reports the deleted session", async () => {
  const { root, home, appHome } = await scratch();
  try {
    const cwd = join(home, "project");
    await mkdir(cwd, { recursive: true });
    const file = join(home, ".claude", "projects", "encoded", `${uuid}.jsonl`);
    await mkdirFor(file);
    await writeFile(file, "{}\n");
    const cli = fileURLToPath(new URL("../mods/wb-history/history-cli.mjs", import.meta.url));
    const cleanEnv = { ...process.env, HOME: home };
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_HOME", "PI_CODING_AGENT_SESSION_DIR", "TAKUMI_CONFIG_HOME"]) delete cleanEnv[name];
    const output = await execFile(process.execPath, [
      cli, "delete", "--provider", "claude", "--ref", file, "--cwd", cwd, "--home", home, "--app-home", appHome,
    ], { env: cleanEnv });
    assert.equal(JSON.parse(output.stdout).deleted, true);
    assert.equal(await exists(file), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
