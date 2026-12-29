import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const { findLiveExact, searchLive } = await import(pathToFileURL(path.resolve(testDirectory, "../mods/wb-search/live.mjs")).href);
const sessionId = "11111111-1111-4111-8111-111111111111";
const sessionRef = `/sessions/rollout-${sessionId}.jsonl`;

async function fixture({ terminals = [], details = {}, reads = {}, spaces = [], layout = { spaces: [] }, listFailure = false, getFailures = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wb-omnisearch-live-"));
  const bin = path.join(root, "bin");
  const appHome = path.join(root, "app");
  const data = path.join(root, "fixture.json");
  const calls = path.join(root, "calls.jsonl");
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(path.join(appHome, "data", "herdr-chat", "chats"), { recursive: true });
  await fs.writeFile(data, JSON.stringify({
    list: { hidden_finished: [], terminals },
    details,
    reads,
    spaces: { spaces },
    layout,
    listFailure,
    getFailures,
  }));
const executable = `#!/usr/bin/env node
;(async () => {
const fs = require("node:fs");
const path = require("node:path");
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const data = JSON.parse(fs.readFileSync(process.env.WB_LIVE_FIXTURE, "utf8"));
fs.appendFileSync(process.env.WB_LIVE_CALLS, JSON.stringify({ name, args }) + "\\n");
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
if (name === "herdr-app") { write(data.spaces); process.exit(0); }
const [operation, address] = args;
if (operation === "ls") {
  if (data.listFailure) { process.stderr.write("core unavailable\\n"); process.exit(1); }
  write(data.list); process.exit(0);
}
if (operation === "connect") { write({ id: 2, result: { value: data.layout } }); process.exit(0); }
if (operation === "get") {
  if (data.getFailures.includes(address)) { process.stderr.write("not found\\n"); process.exit(1); }
  if (!data.details[address]) { process.stderr.write("not found\\n"); process.exit(1); }
  write(data.details[address]); process.exit(0);
}
if (operation === "read") {
  const reading = data.reads[address];
  if (!reading) { process.stderr.write("not found\\n"); process.exit(1); }
  if (reading.delayMs) await new Promise((resolve) => setTimeout(resolve, reading.delayMs));
  write({ complete: true, how: "screen", text: reading.text ?? "" }); process.exit(0);
}
process.stderr.write("unsupported mock command\\n");
process.exit(2);
})().catch((error) => { process.stderr.write(String(error) + "\\n"); process.exit(1); });
`;
  for (const name of ["hc", "herdr-app"]) {
    const executablePath = path.join(bin, name);
    await fs.writeFile(executablePath, executable, { mode: 0o755 });
    await fs.chmod(executablePath, 0o755);
  }
  return {
    root,
    appHome,
    calls,
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      HERDR_APP_HOME: appHome,
      WB_LIVE_FIXTURE: data,
      WB_LIVE_CALLS: calls,
    },
    async chat(id, record) {
      await fs.writeFile(path.join(appHome, "data", "herdr-chat", "chats", `${id}.json`), JSON.stringify(record));
    },
    async recordedCalls() {
      const text = await fs.readFile(calls, "utf8").catch(() => "");
      return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    },
    async close() {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

const spaceTree = (terminalRows) => [{
  id: "space-1",
  name: "Project Space",
  folder: "/repo",
  active: true,
  tabs: [{
    id: "tab-1",
    name: "Build tab",
    active: true,
    terminals: terminalRows.map((terminal) => ({ terminal, pane: `pane-${terminal}`, status: "working", app: "codex", name: null, sub_agents: [] })),
  }],
}];

function terminal(address, agent = "codex", turn = 1) {
  return { address, agent, cwd: "/repo", state: "live", turn, where: "local" };
}

function terminalInfo(address, { argv = ["codex"], title = "", labels = {}, turn = 1, status = "working", statusMs = 20 } = {}) {
  return {
    address,
    argv,
    cols: 100,
    created_ms: 10,
    cwd: "/repo",
    foreground: { argv, cwd: "/repo", name: "codex", pid: 200 },
    identity: "local",
    labels,
    name: null,
    pid: 100,
    screen: "recent screen",
    state: "live",
    status,
    status_ms: statusMs,
    title,
    turn,
  };
}

test("live search matches actual HC data by space, tab, agent, title, and recent output", async (t) => {
  const env = await fixture({
    terminals: [terminal("title-hit"), terminal("body-hit"), terminal("space-hit"), terminal("agent-hit")],
    details: {
      "title-hit": terminalInfo("title-hit", { title: "Review deployment plan" }),
      "body-hit": terminalInfo("body-hit", { title: "Background agent" }),
      "space-hit": terminalInfo("space-hit", { title: "Another task" }),
      "agent-hit": terminalInfo("agent-hit", { title: "Another task" }),
    },
    reads: {
      "title-hit": { text: "waiting for confirmation" },
      "body-hit": { text: "I found the uncommon-search-needle in the failing test" },
      "space-hit": { text: "still compiling" },
      "agent-hit": { text: "waiting" },
    },
    spaces: spaceTree(["title-hit", "body-hit", "space-hit", "agent-hit"]),
  });
  t.after(env.close);

  const title = await searchLive({ query: "deployment plan", env: env.env, appHome: env.appHome });
  const body = await searchLive({ query: "uncommon-search-needle", env: env.env, appHome: env.appHome });
  const space = await searchLive({ query: "Project Space", env: env.env, appHome: env.appHome });
  const tab = await searchLive({ query: "Build tab", env: env.env, appHome: env.appHome });
  const agent = await searchLive({ query: "codex", env: env.env, appHome: env.appHome });

  assert.equal(title[0].addr, "title-hit");
  assert.equal(body[0].addr, "body-hit");
  assert.match(body[0].snippet, /uncommon-search-needle/);
  assert.equal(space[0].space, "Project Space");
  assert.equal(tab[0].tab, "Build tab");
  assert.deepEqual(agent.map((row) => row.addr), ["title-hit", "body-hit", "space-hit", "agent-hit"]);
  assert.equal(body[0].output, "I found the uncommon-search-needle in the failing test");
});

test("blank search excludes a caller-supplied focused terminal and sorts working, recent agents first", async (t) => {
  const env = await fixture({
    terminals: [terminal("focused", "codex", 12), terminal("idle-old", "codex", 2), terminal("working-new", "codex", 3)],
    details: {
      focused: terminalInfo("focused", { title: "Focused" }),
      "idle-old": terminalInfo("idle-old", { title: "Idle", status: "idle", statusMs: 15 }),
      "working-new": terminalInfo("working-new", { title: "Working", status: "working", statusMs: 30 }),
    },
    reads: { focused: { text: "focus" }, "idle-old": { text: "old" }, "working-new": { text: "new" } },
    spaces: spaceTree(["focused", "idle-old", "working-new"]),
  });
  t.after(env.close);

  const result = await searchLive({ query: "", exclude: ["focused"], env: env.env, appHome: env.appHome });

  assert.deepEqual(result.map((row) => row.addr), ["working-new", "idle-old"]);
});

test("blank search ranks blocked, working, done, and idle status ahead of recency", async (t) => {
  const env = await fixture({
    terminals: [terminal("blocked"), terminal("working"), terminal("done"), terminal("idle")],
    details: {
      blocked: terminalInfo("blocked", { status: "blocked", statusMs: 1 }),
      working: terminalInfo("working", { status: "working", statusMs: 2 }),
      done: terminalInfo("done", { status: "done", statusMs: 100 }),
      idle: terminalInfo("idle", { status: "idle", statusMs: 200 }),
    },
    reads: { blocked: { text: "blocked" }, working: { text: "working" }, done: { text: "done" }, idle: { text: "idle" } },
    spaces: [{
      id: "space-1",
      name: "Project Space",
      active: true,
      tabs: [{
        id: "tab-1",
        name: "Status tab",
        active: true,
        terminals: ["blocked", "working", "done", "idle"].map((address) => ({
          terminal: address,
          pane: `pane-${address}`,
          status: address,
        })),
      }],
    }],
  });
  t.after(env.close);

  const result = await searchLive({ query: "", env: env.env, appHome: env.appHome });

  assert.deepEqual(result.map((row) => row.addr), ["blocked", "working", "done", "idle"]);
});

test("live search deduplicates Chat and TUI terminals by verified provider session identity", async (t) => {
  const env = await fixture({
    terminals: [terminal("chat-host", "codex", 9), terminal("same-session-tui", "codex", 8)],
    details: {
      "chat-host": terminalInfo("chat-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-one", "--provider", "codex", "--session", sessionRef],
        title: "Active Chat",
        labels: { "herdr-chat.chat": "chat-one", "herdr-chat.role": "host" },
      }),
      "same-session-tui": terminalInfo("same-session-tui", { argv: ["codex", "resume", sessionId], title: "Old TUI" }),
    },
    reads: { "chat-host": { text: "review the active chat" }, "same-session-tui": { text: "review the old terminal" } },
    spaces: spaceTree(["chat-host", "same-session-tui"]),
  });
  t.after(env.close);
  await env.chat("chat-one", { provider: "codex", sessionFile: sessionRef, terminal: "chat-host" });

  const result = await searchLive({ query: "review", env: env.env, appHome: env.appHome });

  assert.equal(result.length, 1);
  assert.equal(result[0].addr, "chat-host");
  assert.equal(result[0].provider, "codex");
  assert.equal(result[0].sessionId, sessionId);
  assert.equal(result[0].sessionRef, sessionRef);
});

test("an excluded Chat address excludes its exact duplicate while exact lookup still finds that Chat", async (t) => {
  const env = await fixture({
    terminals: [terminal("chat-host"), terminal("same-session-tui")],
    details: {
      "chat-host": terminalInfo("chat-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-one", "--provider", "codex", "--session", sessionRef],
        title: "Active Chat",
        labels: { "herdr-chat.chat": "chat-one", "herdr-chat.role": "host" },
      }),
      "same-session-tui": terminalInfo("same-session-tui", { argv: ["codex", "resume", sessionId], title: "Old TUI" }),
    },
    reads: { "chat-host": { text: "chat body" }, "same-session-tui": { text: "terminal body" } },
    spaces: spaceTree(["chat-host", "same-session-tui"]),
  });
  t.after(env.close);
  await env.chat("chat-one", { provider: "codex", sessionFile: sessionRef, terminal: "chat-host" });

  const excluded = await searchLive({ query: "", exclude: ["chat-host"], env: env.env, appHome: env.appHome });
  const beforeExact = await env.recordedCalls();
  const exact = await findLiveExact({ provider: "codex", sessionId, sessionRef, env: env.env, appHome: env.appHome });
  const afterExact = await env.recordedCalls();

  assert.deepEqual(excluded, []);
  assert.equal(exact.length, 1);
  assert.equal(exact[0].addr, "chat-host");
  const exactOnlyCalls = afterExact.slice(beforeExact.length);
  assert.equal(exactOnlyCalls.some((call) => call.name === "hc" && call.args[0] === "read"), false);
});

test("exact lookup maps a hidden Chat host to its Chat pane without guessing its agent or cwd", async (t) => {
  const layout = { spaces: [{ id: "space-1", folder: "/repo", tabs: [{ id: "tab-chat", root: {
    id: "root", type: "block", children: [],
    content: { mod: "chat", props: { chat: "chat-one" } },
  } }] }] };
  const env = await fixture({
    terminals: [terminal("hidden-host", "node")],
    details: {
      "hidden-host": terminalInfo("hidden-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-one", "--provider", "codex", "--session", sessionRef],
        title: "Chat host process",
        labels: { "herdr-chat.chat": "chat-one", "herdr-chat.role": "host" },
      }),
    },
    reads: { "hidden-host": { text: "current Chat content" } },
    spaces: [{ id: "space-1", name: "Chat Project", active: true, tabs: [{ id: "tab-chat", name: "Chat review", active: true, terminals: [] }] }],
    layout,
  });
  t.after(env.close);
  await env.chat("chat-one", { provider: "codex", sessionFile: sessionRef, terminal: "hidden-host" });

  const result = await findLiveExact({ provider: "codex", sessionId, sessionRef, env: env.env, appHome: env.appHome });

  assert.equal(result.length, 1);
  assert.equal(result[0].addr, "hidden-host");
  assert.equal(result[0].chat, "chat-one");
  assert.equal(result[0].chatId, "chat-one");
  assert.equal(result[0].pane, "root");
  assert.equal(result[0].space, "Chat Project");
  assert.equal(result[0].tab, "Chat review");
  const calls = await env.recordedCalls();
  assert.ok(calls.some((call) => call.name === "hc" && call.args[0] === "get" && call.args[1] === "hidden-host"));
});

test("live exact lookup resolves an old Codex reference to its rewound active path", async (t) => {
  const activeRef = `${sessionRef.slice(0, -".jsonl".length)}_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl`;
  const env = await fixture({
    terminals: [terminal("rewound-chat-host", "node")],
    details: {
      "rewound-chat-host": terminalInfo("rewound-chat-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-rewound", "--provider", "codex", "--session", sessionRef],
        title: "Rewound Chat",
        labels: { "herdr-chat.chat": "chat-rewound", "herdr-chat.role": "host" },
      }),
    },
    spaces: spaceTree(["rewound-chat-host"]),
  });
  t.after(env.close);
  await env.chat("chat-rewound", { provider: "codex", sessionId, sessionFile: activeRef, terminal: "rewound-chat-host" });
  await fs.writeFile(path.join(env.appHome, "data", "herdr-chat", "rewind-session-aliases.json"), JSON.stringify({
    version: 1,
    aliases: { codex: { [sessionRef]: activeRef } },
  }));

  const result = await findLiveExact({ provider: "codex", sessionRef, env: env.env, appHome: env.appHome });

  assert.equal(result.length, 1);
  assert.equal(result[0].addr, "rewound-chat-host");
  assert.equal(result[0].sessionRef, activeRef);
});

test("live search hides old MyFlicker refs and never searches one-shot context wrappers", async (t) => {
  const sourceId = "11111111222233334444555555555555";
  const replacementId = "aaaaaaaaBBBBccccDDDDeeeeFFFFFFFF";
  const sourceRef = `/tmp/test/.local/state/herdr-chat/acp/myflicker/${sourceId}.jsonl`;
  const replacementRef = `/tmp/test/.local/state/herdr-chat/acp/myflicker/${replacementId}.jsonl`;
  const env = await fixture({
    terminals: [terminal("old-myflicker-host", "myflicker"), terminal("new-myflicker-host", "myflicker")],
    details: {
      "old-myflicker-host": terminalInfo("old-myflicker-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-old", "--provider", "myflicker", "--session", sourceRef],
        title: "REMOVED_LIVE_TITLE",
        labels: { "herdr-chat.chat": "chat-old", "herdr-chat.role": "host" },
      }),
      "new-myflicker-host": terminalInfo("new-myflicker-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-new", "--provider", "myflicker", "--session", replacementRef],
        title: "REMOVED_LIVE_TITLE",
        labels: { "herdr-chat.chat": "chat-new", "herdr-chat.role": "host" },
      }),
    },
    reads: {
      "old-myflicker-host": { text: "REMOVED_LIVE_COPY_SECRET" },
      "new-myflicker-host": { text: "CURRENT_LIVE_REPLY\n[[herdr:rewind-context v=1 rounds=1]]\nCURRENT_LIVE_REPLY\n[[/herdr:rewind-context]]" },
    },
  });
  t.after(env.close);
  await env.chat("chat-old", { provider: "myflicker", sessionFile: sourceRef, terminal: "old-myflicker-host" });
  await env.chat("chat-new", { provider: "myflicker", sessionFile: replacementRef, terminal: "new-myflicker-host" });
  await fs.writeFile(path.join(env.appHome, "data", "herdr-chat", "rewind-session-aliases.json"), JSON.stringify({
    version: 1,
    aliases: { myflicker: { [sourceRef]: replacementRef } },
    rewindHistory: { myflicker: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "context",
      cwd: "/repo",
      prefix: [{ id: "stable-1", text: "KEEP_PREFIX", reply: "KEEP_REPLY" }],
    } } },
  }));

  assert.deepEqual(await searchLive({ query: "REMOVED_LIVE_COPY_SECRET", env: env.env, appHome: env.appHome }), []);
  assert.deepEqual(await searchLive({ query: "REMOVED_LIVE_TITLE", env: env.env, appHome: env.appHome }), []);
  const current = await searchLive({ query: "CURRENT_LIVE_REPLY", env: env.env, appHome: env.appHome });
  assert.equal(current.length, 1);
  assert.equal(current[0].sessionRef, replacementRef);
  assert.equal((current[0].snippet.match(/CURRENT_LIVE_REPLY/g) ?? []).length, 1);
  const prefix = await searchLive({ query: "KEEP_PREFIX", env: env.env, appHome: env.appHome });
  assert.equal(prefix.length, 1);
  assert.equal(prefix[0].sessionRef, replacementRef);
  assert.match(prefix[0].snippet, /KEEP_PREFIX/);
});

test("live exact lookup preserves a same-ID MyFlicker copy when its cwd differs from the rewind source", async (t) => {
  const sourceId = "11111111222233334444555555555555";
  const replacementId = "aaaaaaaaBBBBccccDDDDeeeeFFFFFFFF";
  const sourceRef = `/tmp/test/.myflicker/projects/source-project/${sourceId}.jsonl`;
  const otherCopyRef = `/tmp/test/.myflicker/projects/other-project/${sourceId}.jsonl`;
  const replacementRef = `/tmp/test/.local/state/herdr-chat/acp/myflicker/${replacementId}.jsonl`;
  const sourceCwd = "/repo/source-project";
  const otherCwd = "/repo/other-project";
  const env = await fixture({
    terminals: [
      { ...terminal("old-source-host", "myflicker"), cwd: sourceCwd },
      { ...terminal("same-id-copy-host", "myflicker"), cwd: otherCwd },
    ],
    details: {
      "old-source-host": {
        ...terminalInfo("old-source-host", {
          argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-old-source", "--provider", "myflicker", "--session", sourceRef],
          labels: { "herdr-chat.chat": "chat-old-source", "herdr-chat.role": "host" },
        }),
        cwd: sourceCwd,
        foreground: { argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-old-source", "--provider", "myflicker", "--session", sourceRef], cwd: sourceCwd },
      },
      "same-id-copy-host": {
        ...terminalInfo("same-id-copy-host", {
          argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-copy", "--provider", "myflicker", "--session", otherCopyRef],
          labels: { "herdr-chat.chat": "chat-copy", "herdr-chat.role": "host" },
        }),
        cwd: otherCwd,
        foreground: { argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-copy", "--provider", "myflicker", "--session", otherCopyRef], cwd: otherCwd },
      },
    },
    reads: {
      "old-source-host": { text: "REMOVED_SOURCE_LIVE_TEXT" },
      "same-id-copy-host": { text: "OTHER_PROJECT_LIVE_COPY" },
    },
  });
  t.after(env.close);
  await env.chat("chat-old-source", { provider: "myflicker", sessionFile: sourceRef, terminal: "old-source-host" });
  await env.chat("chat-copy", { provider: "myflicker", sessionFile: otherCopyRef, terminal: "same-id-copy-host" });
  await fs.writeFile(path.join(env.appHome, "data", "herdr-chat", "rewind-session-aliases.json"), JSON.stringify({
    version: 1,
    aliases: { myflicker: { [sourceRef]: replacementRef } },
    rewindHistory: { myflicker: { [replacementRef]: {
      sourcePath: sourceRef,
      sourceId,
      replacementId,
      mode: "context",
      cwd: sourceCwd,
      prefix: [{ id: "stable-1", text: "KEPT_PREFIX", reply: "KEPT_REPLY" }],
    } } },
  }));

  assert.deepEqual(await searchLive({ query: "REMOVED_SOURCE_LIVE_TEXT", env: env.env, appHome: env.appHome }), []);
  const copy = await searchLive({ query: "OTHER_PROJECT_LIVE_COPY", env: env.env, appHome: env.appHome });
  assert.equal(copy.length, 1);
  assert.equal(copy[0].sessionRef, otherCopyRef);
  const exact = await findLiveExact({ provider: "myflicker", sessionId: sourceId, sessionRef: otherCopyRef, env: env.env, appHome: env.appHome });
  assert.equal(exact.length, 1);
  assert.equal(exact[0].sessionRef, otherCopyRef);
});

test("HC enumeration failure is distinct from a confirmed empty live set", async (t) => {
  const env = await fixture({ listFailure: true });
  t.after(env.close);

  await assert.rejects(searchLive({ query: "", env: env.env, appHome: env.appHome }), /hc ls/);
  await assert.rejects(findLiveExact({ provider: "codex", sessionId, env: env.env, appHome: env.appHome }), /hc ls/);
});

test("an unrelated terminal get failure does not block an exact active Chat match", async (t) => {
  const env = await fixture({
    terminals: [terminal("unknown", "node"), terminal("chat-host", "node")],
    details: {
      "chat-host": terminalInfo("chat-host", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-one", "--provider", "codex", "--session", sessionRef],
        labels: { "herdr-chat.chat": "chat-one", "herdr-chat.role": "host" },
      }),
    },
    getFailures: ["unknown"],
    spaces: spaceTree(["unknown", "chat-host"]),
  });
  t.after(env.close);
  await env.chat("chat-one", { provider: "codex", sessionFile: sessionRef, terminal: "chat-host" });

  const result = await findLiveExact({ provider: "codex", sessionId, sessionRef, env: env.env, appHome: env.appHome });

  assert.equal(result[0].addr, "chat-host");
});

test("a timed-out terminal read does not discard other matching live results", async (t) => {
  const env = await fixture({
    terminals: [terminal("slow"), terminal("fast")],
    details: {
      slow: terminalInfo("slow", { title: "slow candidate" }),
      fast: terminalInfo("fast", { title: "fast candidate" }),
    },
    reads: { slow: { text: "ignored", delayMs: 1800 }, fast: { text: "quick search token" } },
    spaces: spaceTree(["slow", "fast"]),
  });
  t.after(env.close);

  const result = await searchLive({ query: "quick search token", env: env.env, appHome: env.appHome, timeoutMs: 6000, readTimeoutMs: 700 });

  assert.deepEqual(result.map((row) => row.addr), ["fast"]);
});

test("live search filters noisy host and shell titles, cleans ANSI output, and skips banner snippets", async (t) => {
  const layout = { spaces: [{ id: "space-1", folder: "/repo", tabs: [{ id: "tab-chat", root: {
    id: "root", type: "block", children: [],
    content: { mod: "chat", props: { chat: "chat-clean" } },
  } }] }] };
  const env = await fixture({
    terminals: [terminal("chat-host-1", "node"), terminal("shell-1", "zsh")],
    details: {
      "chat-host-1": terminalInfo("chat-host-1", {
        argv: ["node", "/app/host.mjs", "serve", "--chat", "chat-clean", "--provider", "claude", "--session", sessionRef],
        title: "herdr-chat-host · chat c-1234 · /Users/dev/project",
        labels: { "herdr-chat.chat": "chat-clean", "herdr-chat.role": "host" },
      }),
      "shell-1": terminalInfo("shell-1", {
        argv: ["zsh"],
        title: "alice@macbook:~/code/github/herdr-quartz",
      }),
    },
    reads: {
      "chat-host-1": { text: "herdr-chat-host 0.7.0\n─────\nImplemented feature X\nWorking on tests" },
      "shell-1": { text: "\u001b[32mgood\u001b[0m\n───\nLatest shell line" },
    },
    spaces: [{
      id: "space-1",
      name: "Workspace",
      active: true,
      tabs: [
        { id: "tab-chat", name: "Design Review", active: true, terminals: [] },
        { id: "tab-shell", name: "zsh", active: false, terminals: [{ terminal: "shell-1", pane: "pane-shell", status: "idle", app: "zsh" }] },
      ],
    }],
    layout,
  });
  t.after(env.close);
  await env.chat("chat-clean", { provider: "claude", sessionFile: sessionRef, terminal: "chat-host-1" });

  const results = await searchLive({ query: "", env: env.env, appHome: env.appHome });
  const chat = results.find((row) => row.addr === "chat-host-1");
  const shell = results.find((row) => row.addr === "shell-1");

  assert.equal(chat.title, "Design Review");
  assert.equal(chat.snippet, "Working on tests");
  assert.equal(chat.cwd, "/repo");

  assert.equal(shell.title, "github/herdr-quartz");
  assert.equal(shell.snippet, "Latest shell line");
  assert.doesNotMatch(shell.output, /\u001b/);
});
