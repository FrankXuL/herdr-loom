import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  detectRecoveryPlan,
  normalizeSnapshot,
  restoreCommand,
} from "../mods/wb-session-restore/state.js";
import { captureInventory } from "../mods/wb-session-restore/inventory.js";
import { createSessionRestoreDriver } from "../mods/wb-session-restore/runtime.mjs";
import { consumeRecoveryPlan } from "../mods/wb-session-restore/state.js";

const block = (id, content, extra = {}) => ({ id, type: "block", content, ...extra });
const groupId = "g-1";

function groupSnapshot({ processes = null, cwd = "/repo", paneId = "pane-group", key = "group-chat" } = {}) {
  return normalizeSnapshot({
    v: 1,
    savedAt: 100,
    activeSpaceId: "saved-space",
    spaces: [{
      id: "saved-space",
      name: "Repo",
      folder: "/repo",
      active: true,
      activeTabId: "tab-1",
      machine: null,
      tabs: [{
        id: "tab-1",
        name: "Group Chat",
        layout: { type: "block", id: paneId, paneKey: key },
        panes: [{
          key,
          kind: "chat",
          chat: groupId,
          mode: "group",
          cwd,
          paneId,
          ...(processes ? { processes } : {}),
        }],
      }],
    }],
  });
}

test("a group chat pane normalizes and restores without a provider or session file", () => {
  const snapshot = groupSnapshot();
  const pane = snapshot.spaces[0].tabs[0].panes[0];
  assert.equal(pane.mode, "group");
  assert.equal(pane.cwd, "/repo");
  assert.equal(pane.provider, undefined);
  assert.equal(pane.sessionFile, undefined);

  const command = restoreCommand(pane, { spaceId: "space-1", name: "Group Chat" });
  assert.deepEqual(command, {
    kind: "tab.new",
    key: "group-chat",
    args: {
      name: "Group Chat",
      space: "space-1",
      mod: "chat",
      props: { chat: groupId, mode: "group", cwd: "/repo", restoreKey: "group-chat" },
    },
  });
});

test("group recovery waits for live member processes and restores an empty group with a cwd", () => {
  const withMembers = groupSnapshot({
    processes: [{ terminal: "member-term", pid: 501, createdAt: 20 }],
  });
  const live = detectRecoveryPlan(withMembers, [], [
    { address: "member-term", state: "live", pid: 501, created_ms: 20, foreground: { pid: 502 } },
  ]);
  assert.equal(live.eligible, false);
  assert.equal(live.reason, "process-live");

  const dead = detectRecoveryPlan(withMembers, [], [
    { address: "member-term", state: "exited", pid: 501, created_ms: 20 },
  ]);
  assert.equal(dead.eligible, true);
  assert.equal(dead.actions.length, 1);
  assert.deepEqual(dead.actions[0].command.args.props, { chat: groupId, mode: "group", cwd: "/repo", restoreKey: "group-chat" });

  const unknown = detectRecoveryPlan(withMembers, [], null);
  assert.equal(unknown.reason, "terminal-state-unknown");

  const emptyGroup = detectRecoveryPlan(groupSnapshot(), [], []);
  assert.equal(emptyGroup.eligible, true, "a group with no turns still restores when its cwd exists");

  const withoutCwd = normalizeSnapshot({
    v: 1,
    savedAt: 100,
    activeSpaceId: "saved-space",
    spaces: [{
      id: "saved-space", name: "", folder: "", active: true, activeTabId: "tab-1",
      tabs: [{ id: "tab-1", name: "Group", panes: [{ key: "group-chat", kind: "chat", chat: groupId, mode: "group" }] }],
    }],
  });
  const skipped = detectRecoveryPlan(withoutCwd, [], []);
  assert.equal(skipped.eligible, false);
  assert.deepEqual(skipped.skipped.map((item) => item.reason), ["unrecoverable"]);
});

function fixture({ doc, groupFiles = {}, memberTerminals = [], spaces = [], panes = [], terminals = [], gets = {}, listed = [], registries = {} } = {}) {
  const calls = { hc: [], exec: [], reads: [] };
  const api = {
    appHome: () => "/app",
    node: "node",
    machines: () => [{ name: null, layout: "ready" }],
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    readTextFile: async (file) => {
      calls.reads.push(file);
      return groupFiles[file] ?? registries[file] ?? null;
    },
    hc: async (args) => {
      calls.hc.push(args);
      if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: listed, machines: [] }) };
      if (args[0] === "machine" && args[1] === "ls") return { code: 0, stdout: JSON.stringify({ machines: [] }) };
      const value = gets[args[1]];
      return value ? { code: 0, stdout: JSON.stringify(value) } : { code: 1, stderr: "not found" };
    },
    exec: async (command, args) => {
      calls.exec.push({ command, args });
      if (args[1] === "layout") return { code: 0, stdout: JSON.stringify(doc) };
      if (args[1] === "tui-session") return { code: 0, stdout: JSON.stringify({ sessionId: "unused" }) };
      return { code: 1, stderr: "unexpected state-cli operation" };
    },
  };
  return { api, calls, memberTerminals };
}

test("inventory reads the group snapshot for title and cwd and tracks its member terminals", async () => {
  const doc = { spaces: [{ id: "s", folder: "/repo", tabs: [{ id: "t", root: { id: "root", type: "row", children: [
    block("group-pane", { mod: "chat", props: { chat: groupId, mode: "group", cwd: "/stale" } }),
    block("empty-pane", { mod: "chat", props: { chat: "g-2", mode: "group", cwd: "/repo" } }),
  ] } }] }] };
  const spaces = [{ id: "s", name: "Repo", folder: "/repo", machine: null, active: true, tabs: [{ id: "t", name: "Group", active: true }] }];
  const member = {
    address: "member-term", state: "live", pid: 501, created_ms: 20,
    foreground: { pid: 502, cwd: "/repo", argv: ["claude"] },
    labels: { "herdr-chat.chat": "s-1", "herdr-chat.role": "group-member", "herdr-chat.group": groupId, "herdr-chat.provider": "claude" },
  };
  const { api, calls } = fixture({
    doc,
    spaces,
    panes: [
      { pane: "group-pane", tab: "t", mod: "chat" },
      { pane: "empty-pane", tab: "t", mod: "chat" },
    ],
    terminals: [member],
    listed: [{ address: "member-term", state: "live", cwd: "/repo" }],
    gets: { "member-term": member },
    groupFiles: {
      "/app/data/herdr-chat/groups/g-1.json": JSON.stringify({
        version: 1,
        id: groupId,
        cwd: "/repo/from-snapshot",
        title: "Snapshot title",
        members: [{ id: "s-1", provider: "claude", ordinal: 1, label: "claude #1", sessionFile: null, status: "open", promoted: false, syncedBodySeq: 0, lastActiveAt: 0 }],
        turns: [],
      }),
    },
  });

  const result = await captureInventory(api);
  assert.equal(result.ready, true);
  assert.ok(calls.reads.includes("/app/data/herdr-chat/groups/g-1.json"));
  assert.ok(calls.hc.some((args) => args[0] === "get" && args[1] === "member-term"), "member terminals are fetched for liveness");

  const group = result.snapshot.spaces[0].tabs[0].panes.find((pane) => pane.chat === groupId);
  assert.equal(group.mode, "group");
  assert.equal(group.cwd, "/repo/from-snapshot");
  assert.equal(group.title, "Snapshot title");
  assert.deepEqual(group.processes, [{ terminal: "member-term", pid: 501, foregroundPid: 502, createdAt: 20 }]);
  assert.equal(group.process, undefined, "a group has no primary host process");

  const empty = result.snapshot.spaces[0].tabs[0].panes.find((pane) => pane.chat === "g-2");
  assert.equal(empty.mode, "group");
  assert.equal(empty.cwd, "/repo", "an empty group keeps its pane cwd until a snapshot exists");
});

/* ---------- Runtime driver with Herdr boundaries faked ---------- */

const filePane = (key, path = `/repo/${key}.txt`, paneId = `saved-${key}`) => ({ key, kind: "file", path, on: null, paneId });

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function restoreFixture(initialState, { terminals: initialTerminals = [], spaces: initialSpaces = [], panes: initialPanes = [] } = {}) {
  let durable = structuredClone(initialState);
  let spaces = structuredClone(initialSpaces);
  let panes = structuredClone(initialPanes);
  let terminals = structuredClone(initialTerminals);
  let activeSpaceId = spaces.find((space) => space.active)?.id ?? spaces[0]?.id ?? null;
  let clock = 1_000;
  let nextSpace = 1, nextTab = 1, nextPane = 1;
  const runCalls = [], prompts = [], errors = [];

  const spacesWithPanes = () => spaces.map((space) => ({
    ...space,
    tabs: (space.tabs ?? []).map((tab) => ({
      ...tab,
      panes: panes.filter((pane) => pane.tab === tab.id).map((pane) => ({
        ...pane,
        content: pane.content ?? {
          ...(pane.mod ? { mod: pane.mod } : {}),
          ...(pane.props ? { props: pane.props } : {}),
          ...(pane.terminal ? { terminal: pane.terminal } : {}),
        },
      })),
    })),
  }));

  const currentSnapshot = () => ({
    v: 1,
    savedAt: clock,
    activeSpaceId,
    spaces: spacesWithPanes().map((space) => ({
      id: space.id,
      name: space.name ?? "",
      folder: space.folder ?? "",
      machine: space.machine ?? null,
      active: Boolean(space.active),
      activeTabId: space.activeTabId ?? space.tabs?.[0]?.id ?? null,
      tabs: (space.tabs ?? []).map((tab) => ({
        id: tab.id,
        name: tab.name ?? "",
        panes: (tab.panes ?? []).map((pane) => ({
          key: pane.props?.restoreKey ?? `current:${pane.pane}`,
          kind: pane.mod === "ide-editor" ? "file" : pane.mod === "chat" ? "chat" : "terminal",
          paneId: pane.pane,
          ...(pane.mod === "ide-editor" ? { path: pane.props?.path, on: pane.props?.on ?? null } : {}),
          ...(pane.mod === "chat" ? { chat: pane.props?.chat, ...(pane.props?.mode ? { mode: pane.props.mode } : {}), cwd: pane.props?.cwd } : {}),
          ...(pane.terminal ? { terminal: pane.terminal } : {}),
        })),
      })),
    })),
  });

  const createPane = (tab, args = {}) => {
    const id = `pane-${nextPane++}`;
    panes.push({
      pane: id,
      tab,
      ...(args.mod ? { mod: args.mod } : {}),
      ...(args.props ? { props: structuredClone(args.props) } : {}),
      content: {
        ...(args.mod ? { mod: args.mod } : {}),
        ...(args.props ? { props: structuredClone(args.props) } : {}),
      },
    });
  };

  const api = {
    readState: async () => structuredClone(durable),
    writeState: async (snapshot) => { durable = structuredClone(snapshot); return { changed: true, snapshot: durable }; },
    consumeState: async (keys) => { durable = consumeRecoveryPlan(durable, keys); return { snapshot: structuredClone(durable) }; },
    captureInventory: async () => ({ ready: true, snapshot: currentSnapshot(), currentSpaces: spacesWithPanes(), liveTerminals: structuredClone(terminals) }),
    spaces: () => structuredClone(spaces),
    panes: () => structuredClone(panes),
    terminals: () => structuredClone(terminals),
    launchArgv: async (cwd, argv) => ["node", "--no-warnings", "launch-cwd.mjs", cwd, "--", ...argv],
    run: async (command, args) => {
      runCalls.push({ command, args: structuredClone(args ?? {}) });
      if (command === "space.new") {
        const spaceId = `actual-space-${nextSpace++}`;
        const tabId = `default-tab-${nextTab++}`;
        spaces.push({ id: spaceId, name: args.name ?? "Repo", folder: args.folder ?? "/repo", machine: args.machine || null, active: true, activeTabId: tabId, tabs: [{ id: tabId, name: args.name ?? "Repo", active: true }] });
        activeSpaceId ??= spaceId;
        panes.push({ pane: `placeholder-${nextPane++}`, tab: tabId, terminal: `placeholder-term-${nextPane}`, content: { terminal: `placeholder-term-${nextPane}` } });
      } else if (command === "tab.new") {
        const space = spaces.find((entry) => entry.id === args.space);
        if (!space) throw new Error("tab.new missing target space");
        const tabId = `actual-tab-${nextTab++}`;
        space.tabs ??= [];
        space.tabs.push({ id: tabId, name: args.name ?? "Untitled" });
        createPane(tabId, args);
      } else if (command === "pane.split") {
        const anchor = panes.find((pane) => pane.pane === args.pane);
        if (!anchor) throw new Error("pane.split missing anchor");
        createPane(anchor.tab, args);
      } else if (command === "pane.close") {
        panes = panes.filter((pane) => pane.pane !== args.pane);
      } else if (command === "pane.focus" || command === "space.select" || command === "tab.select") {
        // no-op for assertions
      }
    },
    sleep: async () => {},
    now: () => clock,
    localStorage: memoryStorage(),
    onPrompt: (plan) => prompts.push(plan),
    onError: (error) => errors.push(error),
    onClosePrompt: () => {},
  };

  return {
    driver: createSessionRestoreDriver(api),
    runCalls,
    prompts,
    errors,
    get spaces() { return structuredClone(spaces); },
    get panes() { return structuredClone(panes); },
    advance(ms) { clock += ms; },
  };
}

test("runtime restores a cold group tab with its group props and keeps a live member quiet", async () => {
  const dead = restoreFixture(
    groupSnapshot({ processes: [{ terminal: "member-term", pid: 501, createdAt: 20 }] }),
    { terminals: [{ address: "member-term", state: "exited", pid: 501, created_ms: 20 }] },
  );
  const started = await dead.driver.start();
  assert.equal(started.prompt, true);
  const restored = await dead.driver.restore();
  assert.equal(restored.ok, true, JSON.stringify(restored.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? restored));
  const opened = dead.runCalls.find(({ args }) => args?.mod === "chat");
  assert.ok(opened, JSON.stringify(dead.runCalls));
  assert.equal(opened.args.props.chat, groupId);
  assert.equal(opened.args.props.mode, "group");
  assert.equal(opened.args.props.cwd, "/repo");
  assert.equal(opened.args.props.provider, undefined);
  assert.equal(opened.args.props.session, undefined);
  const live = dead.panes.find((pane) => pane.props?.chat === groupId);
  assert.equal(live.props.mode, "group");
  assert.equal(live.props.restoreKey, "group-chat");

  const alive = restoreFixture(
    groupSnapshot({ processes: [{ terminal: "member-term", pid: 501, createdAt: 20 }] }),
    { terminals: [{ address: "member-term", state: "live", pid: 501, created_ms: 20, foreground: { pid: 502 } }] },
  );
  const quiet = await alive.driver.start();
  assert.equal(quiet.ready, true);
  assert.equal(alive.prompts.length, 0, "a live member host suppresses the restore banner");
  assert.deepEqual(alive.runCalls, []);
});

test("a missing group pane in an existing space opens a new chat tab with group props", async () => {
  const h = restoreFixture(groupSnapshot(), {
    spaces: [{
      id: "saved-space", name: "Repo", folder: "/repo", machine: null, active: true, activeTabId: "other-tab",
      tabs: [{ id: "other-tab", name: "Shell", active: true }],
    }],
  });
  const started = await h.driver.start();
  assert.equal(started.prompt, true);
  const restored = await h.driver.restore();
  assert.equal(restored.ok, true, JSON.stringify(restored.failed?.map(({ key, error }) => ({ key, message: error?.message })) ?? restored));
  const tabNew = h.runCalls.find(({ command }) => command === "tab.new");
  assert.ok(tabNew, JSON.stringify(h.runCalls));
  assert.equal(tabNew.args.mod, "chat");
  assert.equal(tabNew.args.props.chat, groupId);
  assert.equal(tabNew.args.props.mode, "group");
  assert.equal(tabNew.args.props.cwd, "/repo");
  const pane = h.panes.find((entry) => entry.props?.chat === groupId);
  assert.equal(pane.props.mode, "group");
});
