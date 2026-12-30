import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isolateProviderEnv } from "./helpers/provider-env.mjs";

isolateProviderEnv();

import {
  listSessions,
  previewSession,
  stripInjectedContext,
} from "../mods/wb-history/history-cli.mjs";
import { readFile } from "node:fs/promises";

const panelSource = await readFile(new URL("../mods/wb-history/main.js", import.meta.url), "utf8");
const stateCliPath = fileURLToPath(new URL("../mods/wb-session-restore/state-cli.mjs", import.meta.url));

const jsonl = (...rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const claudeProject = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");
const failAgy = async () => ({ code: 1, stdout: "", stderr: "agy unavailable in fixture" });

const groupId = "g-aaaa1111";
const claudeMemberId = "s-aaaa0001";
const codexMemberId = "s-bbbb0002";
const claudeSessionId = "11111111-2222-3333-4444-555555555555";
const codexSessionId = "66666666-2222-3333-4444-555555555555";

function envelope(label, body) {
  return [
    `[[herdr:group-context v=1 mode=full member="${label}" entries=1 omitted=0]]`,
    `You are participating in a Herdr Loom Group Chat as \`${label}\`.`,
    "The block below is read-only background context from other turns in this Group Chat.",
    "",
    body,
    "[[/herdr:group-context]]",
  ].join("\n");
}

async function historyFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "wb-history-group-home-"));
  const appHome = await mkdtemp(join(tmpdir(), "wb-history-group-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));

  const cwd = join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);

  const claudeRef = join(home, ".claude", "projects", claudeProject(normalizedCwd), `${claudeSessionId}.jsonl`);
  await mkdir(dirname(claudeRef), { recursive: true });
  await writeFile(claudeRef, jsonl(
    { type: "user", cwd: normalizedCwd, message: { content: "Native claude prompt" } },
    { type: "assistant", cwd: normalizedCwd, message: { id: "native-answer", content: [{ type: "text", text: "Native claude reply" }] } },
    { type: "custom-title", customTitle: "Native claude session" },
  ));
  await utimes(claudeRef, 1_700_000_000, 1_700_000_000);

  // A Group Member's native transcript is often reached through a symlink.
  const claudeLink = join(home, "workspace-link", `${claudeSessionId}.jsonl`);
  await mkdir(dirname(claudeLink), { recursive: true });
  await symlink(claudeRef, claudeLink);

  const codexRef = join(home, ".codex", "sessions", "2026", "12", "17", `rollout-2026-12-17T10-00-00-${codexSessionId}.jsonl`);
  await mkdir(dirname(codexRef), { recursive: true });
  await writeFile(codexRef, jsonl(
    { type: "session_meta", payload: { id: codexSessionId, cwd: normalizedCwd } },
    { type: "event_msg", payload: { type: "user_message", text: "Promoted codex prompt" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Promoted codex reply" }] } },
  ));
  await utimes(codexRef, 1_700_000_100, 1_700_000_100);

  const groupsDir = join(appHome, "data", "herdr-chat", "groups");
  await mkdir(groupsDir, { recursive: true });
  await writeFile(join(groupsDir, `${groupId}.json`), JSON.stringify({
    version: 1,
    id: groupId,
    cwd: normalizedCwd,
    title: "Design sync",
    titleLocked: false,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_900_000_000_000,
    nextBodySeq: 9,
    nextByProvider: { claude: 2, codex: 2 },
    members: [
      {
        id: claudeMemberId, provider: "claude", ordinal: 1, label: "claude #1",
        sessionFile: claudeLink, status: "open", promoted: false, syncedBodySeq: 0, lastActiveAt: 1_800_000_000_000,
      },
      {
        id: codexMemberId, provider: "codex", ordinal: 1, label: "codex #1",
        sessionFile: codexRef, status: "open", promoted: true, syncedBodySeq: 2, lastActiveAt: 1_800_000_100_000,
      },
    ],
    turns: [
      {
        id: "t-aaaa0001", memberId: claudeMemberId, provider: "claude", label: "claude #1",
        ts: 1_800_000_000_000, images: [], status: "completed", error: null,
        text: "Needle alpha body", result: "Needle alpha reply",
        userBodySeq: 1, replyBodySeq: 2,
      },
      {
        id: "t-bbbb0002", memberId: codexMemberId, provider: "codex", label: "codex #1",
        ts: 1_800_000_100_000, images: [], status: "completed", error: null,
        text: `Wrapped prompt\n\n${envelope("claude #1", "shared alpha body")}`,
        result: `Wrapped reply\n\n${envelope("claude #1", "shared reply body")}`,
        userBodySeq: 3, replyBodySeq: 4,
      },
    ],
  }));

  return { home, appHome, cwd, normalizedCwd, groupsDir, claudeRef, codexRef };
}

test("history interleaves group chats, hides unpromoted member sessions through symlinks, and strips envelopes", async (t) => {
  const fixture = await historyFixture(t);

  const all = await listSessions({ cwd: fixture.cwd, provider: "all", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(all.map((session) => session.id), [groupId, codexSessionId], "updatedAt DESC interleaves the group before native sessions");

  const group = all.find((session) => session.id === groupId);
  assert.equal(group.kind, "group");
  assert.equal(group.groupId, groupId);
  assert.equal(group.provider, "groups");
  assert.equal(group.cwd, fixture.normalizedCwd);
  assert.equal(group.title, "Design sync");
  assert.equal(group.firstMessage, "Needle alpha body");
  assert.equal(group.messageCount, 2);
  assert.equal(group.updatedAt, 1_900_000_000_000);
  assert.deepEqual(group.members.map((member) => member.label), ["claude #1", "codex #1"]);
  assert.ok(group.body.includes("Needle alpha body"));
  assert.ok(group.body.includes("Needle alpha reply"));
  assert.doesNotMatch(group.body, /herdr:group-context/);
  assert.doesNotMatch(group.firstMessage, /herdr:group-context/);

  // The unpromoted member stays hidden behind every filter; the promoted member stays visible.
  assert.equal(all.some((session) => session.id === claudeSessionId), false);
  assert.ok(all.some((session) => session.id === codexSessionId));
  const claudeOnly = await listSessions({ cwd: fixture.cwd, provider: "claude", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(claudeOnly, []);
  const groupsOnly = await listSessions({ cwd: fixture.cwd, provider: "groups", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(groupsOnly.map((session) => session.id), [groupId]);

  const byTitle = await listSessions({ cwd: fixture.cwd, provider: "all", query: "design", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(byTitle.map((session) => session.id), [groupId]);
  const byBody = await listSessions({ cwd: fixture.cwd, provider: "all", query: "alpha reply", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(byBody.map((session) => session.id), [groupId]);
  const byMember = await listSessions({ cwd: fixture.cwd, provider: "all", query: "codex #1", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(byMember.map((session) => session.id), [groupId]);

  const preview = await previewSession({ provider: "groups", ref: groupId, turns: 8, home: fixture.home, appHome: fixture.appHome });
  assert.deepEqual(preview, {
    provider: "groups",
    ref: groupId,
    turns: [
      { role: "user", text: "Needle alpha body" },
      { role: "assistant", text: "Needle alpha reply" },
      { role: "user", text: "Wrapped prompt" },
      { role: "assistant", text: "Wrapped reply" },
    ],
  });

  const last = await previewSession({ provider: "groups", ref: groupId, turns: 1, home: fixture.home, appHome: fixture.appHome });
  assert.deepEqual(last.turns, [
    { role: "user", text: "Wrapped prompt" },
    { role: "assistant", text: "Wrapped reply" },
  ]);

  const stripped = stripInjectedContext(`Answer first.\n\n${envelope("claude #1", "hidden body")}`);
  assert.equal(stripped, "Answer first.");
});

test("the search indexer strips group envelopes from native transcripts", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "wb-history-group-index-home-"));
  const appHome = await mkdtemp(join(tmpdir(), "wb-history-group-index-app-"));
  t.after(async () => Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(appHome, { recursive: true, force: true }),
  ]));
  const cwd = join(home, "project");
  await mkdir(cwd);
  const normalizedCwd = await realpath(cwd);
  const sessionRef = join(home, ".claude", "projects", claudeProject(normalizedCwd), "session-group.jsonl");
  await mkdir(dirname(sessionRef), { recursive: true });
  await writeFile(sessionRef, jsonl(
    { type: "user", cwd: normalizedCwd, message: { content: `Visible envelope question\n\n${envelope("claude #1", "envelopeOnlyNeedle")}` } },
    { type: "assistant", cwd: normalizedCwd, message: { id: "index-answer", content: [{ type: "text", text: "Visible envelope answer" }] } },
    { type: "custom-title", customTitle: "Envelope title" },
  ));
  const cliPath = fileURLToPath(new URL("../mods/wb-search/omnisearch-cli.mjs", import.meta.url));
  const run = (query) => spawnSync(process.execPath, [
    cliPath, "sessions", "--cwd", cwd, "--provider", "claude", "--query", query,
  ], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    encoding: "utf8",
    env: { ...process.env, HOME: home, HERDR_APP_HOME: appHome },
    maxBuffer: 1024 * 1024,
  });

  const hidden = run("envelopeOnlyNeedle");
  assert.equal(hidden.status, 0, hidden.stderr);
  assert.deepEqual(JSON.parse(hidden.stdout), [], "context envelope bodies are never indexed");
  const visible = run("Visible envelope question");
  assert.equal(visible.status, 0, visible.stderr);
  assert.equal(JSON.parse(visible.stdout).length, 1);
});

test("history skips corrupt and future-versioned group snapshots instead of failing the list", async (t) => {
  const fixture = await historyFixture(t);
  await writeFile(join(fixture.groupsDir, "g-bad00000.json"), "not json at all");
  await writeFile(join(fixture.groupsDir, "g-future00.json"), JSON.stringify({ version: 2, id: "g-future00", cwd: fixture.normalizedCwd, turns: [] }));

  const sessions = await listSessions({ cwd: fixture.cwd, provider: "groups", home: fixture.home, appHome: fixture.appHome, runCommand: failAgy });
  assert.deepEqual(sessions.map((session) => session.id), [groupId]);
});

/* ---------- Panel view fixture (mods/wb-history/main.js is GPUI-only) ---------- */

function makeBuilder(events) {
  let id = null;
  let builder;
  builder = new Proxy({}, {
    get(_target, method) {
      if (method === "id") return (value) => { id = value; return builder; };
      if (method === "on_click") return (callback) => { if (id) events.set(id, callback); return builder; };
      if (method === "on_hover") return (callback) => { if (id) events.set(`${id}:hover`, callback); return builder; };
      if (method === "truncate" || method === "whitespace_normal") return () => { if (id) events.set(`${id}:${method}`, true); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "child" || method === "children") return () => builder;
      return () => builder;
    },
  });
  return builder;
}

function loadPanel(api) {
  const source = panelSource
    .replace(/^import [^\n]+\n/gm, "")
    .replace("export default class History extends View", "class History extends View");
  const names = ["View", "div", "image", "svg", "h_flex", "v_flex", "InputState", "Input", "ScrollHandle",
    "appHome", "exec", "nextCommand", "notify", "readTextFile", "run", "shared", "spaces", "panes", "theme", "checking"];
  return new Function(...names, `${source}\nreturn { History, relativeTime, previewText, providerIcon, sessionIcon };`)(...names.map((name) => api[name]));
}

function inputState() {
  return {
    current: "",
    handlers: {},
    on(name, callback) { this.handlers[name] = callback; },
    value() { return this.current; },
    set_value(value) { this.current = value; },
    focusCalls: 0,
    focus() { this.focusCalls++; },
  };
}

function groupRow(overrides = {}) {
  return {
    kind: "group",
    id: groupId,
    groupId,
    chat: groupId,
    provider: "groups",
    cwd: "/repo-root",
    title: "Design sync",
    firstMessage: "Needle alpha body",
    body: "Needle alpha body\nNeedle alpha reply",
    members: [
      { label: "claude #1", provider: "claude", status: "open", promoted: false },
      { label: "codex #1", provider: "codex", status: "open", promoted: true },
    ],
    updatedAt: 1_900_000_000_000,
    messageCount: 2,
    turnCount: 2,
    ...overrides,
  };
}

function nativeRow() {
  return {
    id: claudeSessionId,
    provider: "claude",
    cwd: "/repo-root",
    title: "Native claude session",
    firstMessage: "Native claude prompt",
    updatedAt: 1_700_000_000_000,
    messageCount: 2,
    sessionRef: "/sessions/native.jsonl",
  };
}

function historyPanel({ liveGroup = null } = {}) {
  const tasks = [], execCalls = [], runCalls = [], events = new Map(), notifications = [];
  let openGroups = liveGroup ? { [groupId]: liveGroup } : {};
  let panesValue = liveGroup ? [{ pane: liveGroup.pane, tab: liveGroup.tab, mod: "chat", props: { chat: groupId, mode: "group" } }] : [];
  const search = inputState();
  const cx = {
    spawn(task) { tasks.push(task); },
    timer: { every() {} },
    notify() {},
    stopPropagationCalls: 0,
    stop_propagation() { this.stopPropagationCalls++; },
  };
  const ui = () => makeBuilder(events);
  const api = {
    View: class View {},
    div: ui, image: ui, svg: ui, h_flex: ui, v_flex: ui,
    InputState: { new: () => search },
    Input: { new: () => ui() },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    appHome: () => "/isolated-herdr-home",
    nextCommand: () => new Promise(() => {}),
    notify: (value) => notifications.push(value),
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json")
      ? JSON.stringify({ node: "node-stub", claude: "/usr/bin/claude" })
      : null,
    run: (name, args) => runCalls.push({ name, args }),
    shared: (key) => key === "ide.roots" ? { "space-1": { path: "/repo-root" } } : key === "quartz.chat.groups" ? openGroups : null,
    spaces: () => [{ id: "space-1", active: true, folder: "/space-folder" }],
    panes: () => panesValue,
    theme: () => ({ background: "#fff", foreground: "#111", border: "#ddd", muted: "#777", accent: "#55f", selected: "#eee", hover: "#ddd", raised: "#fafafa", dim: "#888", ansi1: "#f00" }),
    checking: () => false,
    exec: async (command, args) => {
      execCalls.push({ command, args });
      return { code: 1, stdout: "", stderr: `unexpected command ${command} ${args.join(" ")}` };
    },
  };
  // The real state CLI answers chat restore validation; history only shells out for it.
  api.exec = async (command, args) => {
    execCalls.push({ command, args });
    if (args[0].endsWith("/state-cli.mjs") && args[1] === "command") {
      const stdout = execFileSync(process.execPath, [stateCliPath, ...args.slice(1)], { encoding: "utf8" });
      return { code: 0, stdout, stderr: "" };
    }
    if (args[0].endsWith("/history-cli.mjs")) return { code: 0, stdout: "[]", stderr: "" };
    return { code: 1, stdout: "", stderr: `unexpected command ${command} ${args.join(" ")}` };
  };
  const { History, sessionIcon } = loadPanel(api);
  const view = new History();
  view.query = "";
  view.providers = [];
  return {
    view, cx, tasks, execCalls, runCalls, notifications, events, sessionIcon, search,
    setOpenGroups(value) { openGroups = value; },
    setPanes(value) { panesValue = value; },
    async runNextTask() { const task = tasks.shift(); assert.ok(task, "an async task was queued"); await task(cx); },
  };
}

async function waitFor(predicate, detail = "") {
  for (let i = 0; i < 20 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(predicate(), `the async restore action completed${detail ? `; ${detail}` : ""}`);
}

test("the history filter row adds a group chip after all and searches member labels and bodies", () => {
  const h = historyPanel();
  h.view.providers = [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }];
  h.view.sessions = [groupRow(), nativeRow()];
  h.view.query = "";
  h.events.clear();
  h.view.render();
  assert.ok(h.events.has("history-provider-select"), "the harness filter is a select box");
  assert.ok(!h.events.has("history-provider-all"), "the harness options stay closed until the box is opened");
  h.events.get("history-provider-select")(null, h.cx);
  h.view.render();
  for (const id of ["all", "groups", "claude", "codex"]) {
    assert.ok(h.events.has(`history-provider-${id}`), `filter option history-provider-${id} exists`);
  }

  h.view.query = "codex #1";
  assert.deepEqual(h.view.filteredSessions().map((session) => session.id), [groupId]);
  h.view.query = "alpha reply";
  assert.deepEqual(h.view.filteredSessions().map((session) => session.id), [groupId]);
  h.view.query = "";
  assert.equal(h.view.filteredSessions().length, 2);
});

test("a group row offers only continue-in-chat and focuses an already open group pane", async () => {
  const live = { groupId, tab: "tab-group", pane: "pane-group", cwd: "/repo-root" };
  const h = historyPanel({ liveGroup: live });
  h.view.sessions = [groupRow(), nativeRow()];
  h.events.clear();
  h.view.render();

  h.events.get(`history-${groupId}:hover`)(true, h.cx);
  h.view.render();
  assert.ok(h.events.has(`history-row-chat-groups:${groupId}`), "group rows keep the chat action");
  assert.ok(!h.events.has(`history-row-terminal-groups:${groupId}`), "group rows have no terminal resume");

  h.events.get(`history-row-chat-groups:${groupId}`)(null, h.cx);
  await waitFor(() => h.runCalls.length === 2);
  assert.deepEqual(h.runCalls, [
    { name: "tab.select", args: { id: live.tab } },
    { name: "pane.focus", args: { pane: live.pane } },
  ]);
  assert.equal(h.execCalls.some((call) => call.args[0].endsWith("state-cli.mjs")), false, "an open group is focused, not reopened");
});

test("a cold group opens its original groupId through the group-mode chat props", async () => {
  const h = historyPanel();
  h.view.sessions = [groupRow()];
  h.view.render();
  h.events.clear();
  h.view.render();
  // Group detail keeps a single read-only continue action.
  h.view.select(groupRow(), h.cx);
  h.tasks.length = 0;
  h.view.render();
  assert.ok(h.events.has("history-open-chat"));
  assert.ok(!h.events.has("history-open-terminal"));
  h.events.get("history-open-chat")(null, h.cx);
  await waitFor(() => h.runCalls.length === 1, JSON.stringify({ notifications: h.notifications }));

  assert.equal(h.runCalls[0].name, "tab.new");
  assert.equal(h.runCalls[0].args.space, "space-1");
  assert.equal(h.runCalls[0].args.mod, "chat");
  assert.equal(h.runCalls[0].args.props.chat, groupId);
  assert.equal(h.runCalls[0].args.props.mode, "group");
  assert.equal(h.runCalls[0].args.props.cwd, "/repo-root");
  assert.equal(h.runCalls[0].args.props.provider, undefined);
  assert.equal(h.runCalls[0].args.props.session, undefined);
});

test("group rows render a dedicated group icon rather than a provider glyph", () => {
  const calls = [];
  const track = (kind) => (path) => {
    calls.push({ kind, path });
    return makeBuilder(new Map());
  };
  const { sessionIcon } = loadPanel({
    View: class View {},
    div: () => makeBuilder(new Map()),
    image: track("image"),
    svg: track("svg"),
    h_flex: () => makeBuilder(new Map()),
    v_flex: () => makeBuilder(new Map()),
    InputState: { new: () => inputState() },
    Input: { new: () => makeBuilder(new Map()) },
    ScrollHandle: { new: () => ({}) },
    appHome: () => "/isolated",
    exec: async () => ({ code: 0, stdout: "" }),
    nextCommand: () => new Promise(() => {}),
    notify: () => {},
    readTextFile: async () => null,
    run: () => {},
    shared: () => null,
    spaces: () => [],
    panes: () => [],
    theme: () => ({}),
    checking: () => true,
  });

  sessionIcon(groupRow(), 15, { muted: "#888", accent: "#55f" }, [{ id: "claude" }]);
  sessionIcon(nativeRow(), 15, { muted: "#888", accent: "#55f" }, [{ id: "claude" }]);
  assert.deepEqual(calls, [
    { kind: "svg", path: "mods/chat/icons/providers/group.svg" },
    { kind: "image", path: "mods/chat/icons/providers/claude.svg" },
  ]);
});
