import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeSnapshot } from "../mods/wb-session-restore/state.js";
import { createSessionRestoreDriver } from "../mods/wb-session-restore/runtime.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateCli = path.join(projectRoot, "mods/wb-session-restore/state-cli.mjs");
const aliasesName = "rewind-session-aliases.json";

const providerRegistry = [{
  id: "claude",
  label: "Claude",
  command: "claude",
  transport: "claude",
  history: { driver: "claude-jsonl", rootDir: ".claude/projects", envRoot: "" },
  tuiResumeArgs: ["--resume", "{id}"],
}];
const myflickerRegistry = [{
  id: "myflicker",
  label: "MyFlicker",
  command: "myflicker",
  transport: "acp",
  history: { driver: "myflicker-jsonl", rootDir: ".myflicker/projects", envRoot: "TAKUMI_CONFIG_HOME" },
  tuiResumeArgs: ["-r", "{id}"],
}];

async function writeAliases(appHome, aliases, extra = {}) {
  const aliasFile = path.join(appHome, "data", "herdr-chat", aliasesName);
  await mkdir(path.dirname(aliasFile), { recursive: true });
  await writeFile(aliasFile, JSON.stringify({ version: 1, aliases, ...extra }));
}

async function runRestoreCommand(appHome, pane, registry = providerRegistry) {
  const stdout = execFileSync(process.execPath, [
    stateCli,
    "command",
    JSON.stringify(pane),
    JSON.stringify({ appHome, providerRegistry: registry }),
  ], { encoding: "utf8", env: { ...process.env, HERDR_APP_HOME: appHome } });
  return JSON.parse(stdout);
}

test("restoring a saved Chat pane follows the latest provider-scoped rewind ref", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-loom-rewind-restore-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const oldRef = "/synthetic/claude/old.jsonl";
  const middleRef = "/synthetic/claude/replacement-one.jsonl";
  const latestRef = "/synthetic/claude/replacement-two.jsonl";
  await writeAliases(appHome, {
    claude: { [oldRef]: middleRef, [middleRef]: latestRef },
    codex: { [oldRef]: "/synthetic/codex/other.jsonl" },
  }, {
    rewindHistory: {
      claude: {
        [latestRef]: {
          sourcePath: oldRef,
          sourceId: "old-session",
          beforeAssistantId: "assistant-before-cut",
          replacementId: "latest-session",
          pending: true,
        },
      },
    },
  });

  const action = await runRestoreCommand(appHome, {
    kind: "chat",
    key: "saved-claude-chat",
    chat: "c-saved-chat",
    provider: "claude",
    cwd: "/synthetic/repo",
    sessionFile: oldRef,
    title: "Saved Claude Chat",
  });

  assert.equal(action.args.props.session, latestRef);
  assert.equal(action.providerId, "claude");
  assert.equal(action.sourceRef, oldRef);
  assert.equal(action.resolvedRef, latestRef);
});

test("TUI recovery derives Claude's resume id from the latest aliased ref", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-loom-rewind-restore-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const oldRef = "/synthetic/claude/old.jsonl";
  const latestRef = "/synthetic/claude/latest-session-id.jsonl";
  await writeAliases(appHome, { claude: { [oldRef]: latestRef } });

  const action = await runRestoreCommand(appHome, {
    kind: "agent",
    key: "saved-claude-terminal",
    agent: "claude",
    cwd: "/synthetic/repo",
    sessionId: "old-session-id",
    sessionFile: oldRef,
  });

  assert.deepEqual(action.args.argv, ["claude", "--resume", "latest-session-id"]);
});

test("MyFlicker restore uses its own provider-scoped alias and keeps id-based TUI argv", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-loom-rewind-restore-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const oldRef = "old-myflicker-session";
  const latestRef = "latest-myflicker-session";
  await writeAliases(appHome, {
    myflicker: { [oldRef]: latestRef },
    agy: { [oldRef]: "unrelated-agy-session" },
  });

  const action = await runRestoreCommand(appHome, {
    kind: "agent",
    key: "saved-myflicker-terminal",
    agent: "myflicker",
    cwd: "/synthetic/repo",
    sessionId: oldRef,
  }, myflickerRegistry);

  assert.deepEqual(action.args.argv, ["myflicker", "-r", latestRef]);
  assert.equal(action.providerId, "myflicker");
  assert.equal(action.sourceRef, oldRef);
  assert.equal(action.resolvedRef, latestRef);
});

test("saved TUI recovery resolves a Claude pane before exposing the resume action", async (t) => {
  const appHome = await mkdtemp(path.join(os.tmpdir(), "herdr-loom-rewind-restore-"));
  t.after(() => rm(appHome, { recursive: true, force: true }));
  const oldRef = "/synthetic/claude/old.jsonl";
  const latestRef = "/synthetic/claude/latest-session-id.jsonl";
  await writeAliases(appHome, { claude: { [oldRef]: latestRef } });
  const saved = normalizeSnapshot({
    v: 1,
    savedAt: 1,
    activeSpaceId: "saved-space",
    spaces: [{
      id: "saved-space",
      name: "Repo",
      folder: "/synthetic/repo",
      active: true,
      tabs: [{
        id: "saved-tab",
        name: "Claude terminal",
        layout: { type: "block", id: "saved-pane", paneKey: "saved-claude" },
        panes: [{
          key: "saved-claude",
          kind: "agent",
          agent: "claude",
          cwd: "/synthetic/repo",
          sessionId: "old-session-id",
          sessionFile: oldRef,
          paneId: "saved-pane",
        }],
      }],
    }],
  });
  const prompts = [];
  const driver = createSessionRestoreDriver({
    appHome,
    readState: async () => saved,
    captureInventory: async () => ({ ready: true, currentSpaces: [], liveTerminals: [], providerRegistry }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    stateCli: async (operation, args) => {
      const cliArgs = operation === "command" ? args : [appHome, ...args];
      const stdout = execFileSync(process.execPath, [stateCli, operation, ...cliArgs], { encoding: "utf8" });
      return { code: 0, stdout };
    },
    onPrompt: (plan) => prompts.push(plan),
  });

  const result = await driver.start();

  assert.equal(result.prompt, true);
  assert.deepEqual(prompts[0].actions[0].command.args.argv, ["claude", "--resume", "latest-session-id"]);
});
