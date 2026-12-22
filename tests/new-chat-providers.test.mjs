import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { GROUP_TITLE } from "../mods/chat/group-rules.js";

const records = [
  { id: "pi", label: "Pi", icon: "pi", tint: true, shortcutLetter: "p", installed: false, resolvedCommand: null },
  { id: "claude", label: "Claude Code", icon: "claude", shortcutLetter: "c", herdrApp: "claude-code", installed: false, resolvedCommand: null },
  { id: "codex", label: "Codex", icon: "codex", shortcutLetter: "x", installed: false, resolvedCommand: "/opt/codex" },
  { id: "myflicker", label: "MyFlicker", icon: "myflicker", tint: false, shortcutLetter: "m", installed: true, resolvedCommand: "/opt/myflicker" },
  { id: "custom-acp", label: "Acme Assistant", icon: null, shortcutLetter: "q", installed: true, resolvedCommand: "/opt/acme" },
  { id: "custom-agent", label: "", icon: null, shortcutLetter: "", installed: true, resolvedCommand: "/opt/custom-agent" },
  { id: "unavailable", label: "Unavailable", icon: null, installed: false, resolvedCommand: null },
];

function loadNewChatModule(dependencies) {
  const source = readFileSync(new URL("../mods/new-chat/main.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/^export default class /gm, "class ")
    .replace(/^export\s+/gm, "");
  const names = [
    "View", "div", "image", "svg", "v_flex", "h_flex", "appHome", "closeOverlay", "exec", "focused", "hc",
    "knownAgents", "nextCommand", "notify", "openOverlay", "panes", "props", "readTextFile", "run", "setShared",
    "shared", "spaces", "terminals", "theme", "fs", "randomBytes", "randomUUID", "os", "UpdateQuestion",
    "checkHosts", "checkRelease", "checkRunning", "captureSplitOrigin", "splitNewChat", "splitNewGroup", "splitNewTerminal", "providerChoices",
    "readProviderRegistry", "GROUP_TITLE",
  ];
  const values = {
    View: class {},
    div: dependencies.div ?? (() => {}),
    image: dependencies.image ?? (() => {}),
    svg: dependencies.svg ?? (() => {}),
    v_flex: dependencies.v_flex ?? (() => {}),
    h_flex: dependencies.h_flex ?? (() => {}),
    appHome: () => "/app", closeOverlay() {}, exec: dependencies.exec,
    focused: dependencies.focused ?? (() => null),
    hc: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    knownAgents: dependencies.knownAgents ?? (async () => [{ key: "pi", installed: true }, { key: "claude-code", installed: false }, { key: "codex", installed: false, run: ["codex", "--no-daemon"] }]),
    nextCommand: dependencies.nextCommand ?? (async () => { throw new Error("end command loop"); }), notify() {}, openOverlay() {}, panes: () => [], props: dependencies.props ?? (() => ({})),
    readTextFile: dependencies.readTextFile, run: dependencies.run ?? (() => {}), setShared() {}, shared: () => null,
    spaces: dependencies.spaces ?? (() => []), terminals: () => [], theme: () => ({}),
    fs: dependencies.fs ?? fs, randomBytes, randomUUID, os, UpdateQuestion: class {}, checkHosts: async () => true, checkRelease: async () => {},
    checkRunning: async () => false, captureSplitOrigin: () => null,
    splitNewChat: dependencies.splitNewChat ?? (async () => ({})),
    splitNewGroup: dependencies.splitNewGroup ?? (async () => ({})),
    splitNewTerminal: dependencies.splitNewTerminal ?? (async () => ({})),
    providerChoices: dependencies.providerChoices, readProviderRegistry: dependencies.readProviderRegistry,
    GROUP_TITLE,
  };
  const module = new Function(...names, `${source}\nreturn { NewChat, choiceIcon };`)(...names.map((name) => values[name]));
  return { NewChat: module.NewChat, choiceIcon: module.choiceIcon };
}

function loadNewChat(dependencies) {
  return loadNewChatModule(dependencies).NewChat;
}

function loadProviderHelpers() {
  const source = readFileSync(new URL("../mods/new-chat/providers.js", import.meta.url), "utf8")
    .replace(/^export\s+/gm, "");
  return new Function(`${source}\nreturn { providerChoices, readProviderRegistry };`)();
}

async function mountLauncher({ registryRecords = records, runCalls = [], splitCalls = [], groupSplits = [], terminalSplits = [], focused = () => null, spaces = () => [], writes = [], last = null, mode = null, knownAgents = undefined, builders = {} } = {}) {
  const calls = [];
  const tasks = [];
  const readTextFile = async (path) => path.endsWith("/mods/chat/config.json")
    ? JSON.stringify({ host: "/unused/host", node: "/runtime/node" })
    : path.endsWith("/data/herdr-chat/launcher.json") && (last || mode)
      ? JSON.stringify({ ...(last ? { last } : {}), ...(mode ? { mode } : {}) })
      : null;
  const exec = async (command, args) => {
    calls.push({ command, args });
    if (args.some((arg) => arg.endsWith("/data/quartz/providers/registry.mjs"))) {
      return { code: 0, stdout: JSON.stringify(registryRecords), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const NewChat = loadNewChat({
    exec,
    readTextFile,
    run: (...args) => runCalls.push(args),
    splitNewChat: async (provider, _origin, _api, options) => { splitCalls.push({ provider, direction: options?.direction ?? "right" }); },
    splitNewGroup: async (origin, _api, options) => { groupSplits.push({ origin, direction: options?.direction ?? "right" }); },
    splitNewTerminal: async (origin, _api, options) => { terminalSplits.push({ origin, ...options }); },
    knownAgents,
    focused,
    spaces,
    fs: { mkdir: async () => {}, writeFile: async (path, text) => writes.push([path, text]) },
    ...builders,
    ...loadProviderHelpers(),
  });
  const view = new NewChat();
  const cx = {
    spawn: (task) => tasks.push(task),
    timer: { after() {}, every() {} },
    focus_handle: () => ({ focus() {} }),
    notify() {},
  };
  view.init({}, cx);
  await Promise.allSettled(tasks.map((task) => task(cx)));
  return { view, cx, tasks, calls, runCalls, splitCalls, groupSplits, terminalSplits, writes };
}

test("launcher loads Registry providers, keeps known or executable agents, and applies display fallbacks", async () => {
  const { view, calls } = await mountLauncher();

  assert.deepEqual(view.visible().map(({ id, label, icon, letter }) => ({ id, label, icon, letter })), [
    { id: "pi", label: "Pi", icon: "pi", letter: "p" },
    { id: "codex", label: "Codex", icon: "codex", letter: "x" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker", letter: "m" },
    { id: "custom-acp", label: "Acme Assistant", icon: null, letter: "q" },
    { id: "custom-agent", label: "Custom Agent", icon: null, letter: "" },
    { id: "group", label: "Group Chat", icon: null, letter: "g" },
    { id: "terminal", label: "Terminal", icon: "terminal", letter: "t" },
  ]);
  assert.ok(calls.some(({ command, args }) => command === "/runtime/node" && args[0] === "/app/data/quartz/providers/registry.mjs"
    && args.slice(1).join(" ") === "providers --app-home /app"), "the launcher reads the shared Registry through its installed loader");
});

test("Registry provider ids open the matching Chat and split actions", async () => {
  for (const provider of ["pi", "myflicker", "custom-acp"]) {
    const runCalls = [];
    const { view, cx, tasks, splitCalls } = await mountLauncher({ runCalls });
    const index = view.visible().findIndex((choice) => choice.id === provider);

    const before = tasks.length;
    view.open(index, cx);
    await tasks[before](cx);
    const tab = runCalls.find(([command]) => command === "tab.new");
    assert.equal(tab?.[1]?.props?.provider, provider, `${provider} opens a Chat with its Registry id`);

    const splitRunCalls = [];
    const splitLauncher = await mountLauncher({ runCalls: splitRunCalls, splitCalls });
    const splitIndex = splitLauncher.view.visible().findIndex((choice) => choice.id === provider);
    const splitBefore = splitLauncher.tasks.length;
    const callsBefore = splitCalls.length;
    splitLauncher.view.split(splitIndex, splitLauncher.cx);
    await splitLauncher.tasks[splitBefore](splitLauncher.cx);
    assert.deepEqual(splitCalls[callsBefore], { provider, direction: "right" }, `${provider} reaches the right-split action`);
  }
});

test("always-on provider commands route dynamic Registry ids to Chat", async () => {
  const runCalls = [];
  const tasks = [];
  const commands = ["custom-acp"];
  const NewChat = loadNewChat({
    ...loadProviderHelpers(),
    exec: async (_command, args) => args[0].endsWith("registry.mjs")
      ? { code: 0, stdout: JSON.stringify(records), stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json") ? JSON.stringify({ node: "/runtime/node" }) : null,
    run: (...args) => runCalls.push(args),
    fs: { mkdir: async () => {}, writeFile: async () => {} },
    props: () => ({ role: "commands" }),
    nextCommand: async () => {
      const command = commands.shift();
      if (command) return command;
      throw new Error("end command loop");
    },
  });
  const view = new NewChat();
  const cx = { spawn: (task) => tasks.push(task), timer: { after() {}, every() {} }, focus_handle: () => ({ focus() {} }), notify() {} };

  view.init({}, cx);
  await tasks[0](cx);
  await Promise.allSettled([tasks[1](cx)]);

  assert.equal(runCalls.find(([command]) => command === "tab.new")?.[1]?.props?.provider, "custom-acp");
});

function loadChatUtil(dependencies) {
  const source = readFileSync(new URL("../mods/chat/util.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/^export\s+/gm, "");
  const element = (kind) => (path) => ({
    kind,
    path,
    size(value) { this.sizeValue = value; return this; },
    flex_none() { return this; },
  });
  const names = ["div", "image", "svg", "h_flex", "appHome", "settings", "randomBytes", "randomUUID", "exec", "readTextFile", "shared", "setShared"];
  const values = [
    () => ({}), element("image"), element("svg"), () => ({}), () => "/app", () => ({}), randomBytes, randomUUID,
    dependencies.exec, dependencies.readTextFile, dependencies.shared, dependencies.setShared,
  ];
  return new Function(...names, `${source}\nreturn { PROVIDERS, PROVIDER_NAMES, providerIcon, providerFromAgentKey, providerRegistryReady };`)(...values);
}

test("Chat loads overridden names and provider icons from Registry with an empty launcher cache", async () => {
  const cache = new Map();
  const calls = [];
  const registry = [
    { id: "pi", label: "My Pi", icon: "pi", tint: true, shortcutLetter: "p", installed: true, resolvedCommand: "/opt/pi" },
    { id: "claude", label: "My Claude", icon: "claude", herdrApp: "claude-code", command: "claude", installed: true, resolvedCommand: "/opt/claude" },
    { id: "agy", label: "Agy", icon: "agy", herdrApp: "antigravity", command: "agy", installed: true, resolvedCommand: "/opt/agy" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker.png", tint: false, shortcutLetter: "m", herdrApp: "agentmux", installed: true, resolvedCommand: "/opt/myflicker" },
    { id: "custom-acp", label: "Acme Assistant", icon: "codex", tint: false, command: "/opt/acme/acme-agent", installed: true, resolvedCommand: "/opt/acme/acme-agent" },
    { id: "custom-png", label: "Custom PNG", icon: "custom.png", tint: true, command: "/opt/custom/png-agent", installed: true, resolvedCommand: "/opt/custom/png-agent" },
  ];
  const util = loadChatUtil({
    exec: async (command, args) => {
      calls.push({ command, args });
      return { code: 0, stdout: JSON.stringify(registry), stderr: "" };
    },
    readTextFile: async (path) => path.endsWith("/mods/chat/config.json") ? JSON.stringify({ node: "/runtime/node" }) : null,
    shared: (key) => cache.get(key),
    setShared: (key, value) => cache.set(key, value),
  });

  assert.equal(util.PROVIDER_NAMES["custom-acp"], undefined);
  assert.equal(util.providerFromAgentKey("claude-code"), null, "a cold synchronous lookup has no aliases before Registry load completes");
  assert.equal(util.providerIcon("myflicker", 18).path, "mods/chat/icons/terminal.svg");
  await util.providerRegistryReady();

  assert.equal(util.PROVIDER_NAMES.pi, "My Pi");
  assert.equal(util.PROVIDER_NAMES["custom-acp"], "Acme Assistant");
  assert.equal(util.PROVIDERS.includes("custom-acp"), true);
  assert.equal(util.providerFromAgentKey("claude"), "claude");
  assert.equal(util.providerFromAgentKey("claude-code"), "claude");
  assert.equal(util.providerFromAgentKey("antigravity"), "agy");
  assert.equal(util.providerFromAgentKey("myflicker"), "myflicker");
  assert.equal(util.providerFromAgentKey("acme-agent"), "custom-acp");
  assert.equal(util.providerFromAgentKey("/opt/acme/acme-agent"), "custom-acp");
  assert.equal(util.providerFromAgentKey("unknown-agent"), null);
  assert.equal(calls.length, 1, "the shared Registry cache prevents a second CLI read");
  assert.deepEqual(calls[0], {
    command: "/runtime/node",
    args: ["/app/data/quartz/providers/registry.mjs", "providers", "--app-home", "/app"],
  });
  const myflicker = util.providerIcon("myflicker", 18);
  assert.deepEqual({ kind: myflicker.kind, path: myflicker.path, size: myflicker.sizeValue }, {
    kind: "image", path: "mods/chat/icons/providers/myflicker.png", size: 18,
  });
  const customPng = util.providerIcon("custom-png", 16);
  assert.deepEqual({ kind: customPng.kind, path: customPng.path, size: customPng.sizeValue }, {
    kind: "image", path: "mods/chat/icons/providers/custom.png", size: 16,
  });
  assert.equal(util.providerFromAgentKey("agentmux"), "myflicker");
  assert.equal(util.providerIcon("custom-acp", 14).path, "mods/chat/icons/providers/codex.svg");
  assert.equal(util.providerIcon("unknown-agent", 14).path, "mods/chat/icons/terminal.svg");
});

// ---- Group Chat (spec #34 Phase 2D-1): a peer Chat with no Primary Agent. ----

test("Group Chat sits between the installed providers and Terminal, on its own glyph", async () => {
  const { view } = await mountLauncher();
  const { choiceIcon } = await loadNewChatModule({
    exec: async (_command, args) => args[0].endsWith("registry.mjs")
      ? { code: 0, stdout: JSON.stringify(records), stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
    readTextFile: async () => null,
    ...loadProviderHelpers(),
  });
  const ids = view.visible().map((c) => c.id);
  const group = view.visible().at(-2);

  assert.deepEqual(ids.slice(-3), view.visible().slice(-3).map((c) => c.id), "the row list is the launcher's order");
  assert.deepEqual(ids.slice(-2), ["group", "terminal"], "Group Chat comes last among the choices, just before Terminal");
  assert.equal(group.label, "Group Chat");
  assert.equal(group.letter, "g", "the launcher's free shortcut letter");
  assert.equal(group.installed, undefined, "a Group Chat needs no installed agent: any member can be added later");
  assert.equal(choiceIcon(group), "mods/chat/icons/providers/group.svg", "the group glyph, not an agent's icon");
  assert.equal(choiceIcon({ isTerminal: true }), "mods/chat/icons/terminal.svg");
  assert.equal(choiceIcon({ icon: "codex" }), "mods/chat/icons/providers/codex.svg");
  assert.equal(choiceIcon({ icon: "myflicker.png" }), "mods/chat/icons/providers/myflicker.png");
});

test("Group Chat opens a peer Chat tab in the focused folder and remembers the choice", async () => {
  const runCalls = [], writes = [];
  const { view, cx, tasks } = await mountLauncher({
    runCalls,
    writes,
    focused: () => ({ cwd: "/work/repo", space: "space-1", pane: "pane-1" }),
    spaces: () => [{ id: "space-1", folder: "/work/repo", machine: null }],
  });

  const beforeOpen = tasks.length;
  const beforeWrites = writes.length;
  view.open(view.visible().findIndex((c) => c.id === "group"), cx);
  assert.equal(tasks.length, beforeOpen + 1, "opening the Group Chat schedules one task");
  await tasks[beforeOpen](cx);

  const tab = runCalls.find(([command]) => command === "tab.new");
  assert.equal(tab?.[1]?.name, "Group Chat", "the tab starts on the default title");
  assert.equal(tab?.[1]?.mod, "chat", "a Group Chat reuses the chat mod");
  assert.match(tab?.[1]?.props?.chat ?? "", /^g-[0-9a-f]{8}$/, "a new group id, minted like the Group Chat store's");
  assert.equal(tab?.[1]?.props?.mode, "group", "and it says it is not a Primary Chat");
  assert.equal(tab?.[1]?.props?.cwd, "/work/repo");
  assert.deepEqual(JSON.parse(writes[beforeWrites]?.[1] ?? "{}"), { last: "group", mode: "chat" }, "the launcher remembers the choice and mode");
});

test("Group Chat Split right splits a peer Chat pane instead of a new tab", async () => {
  const runCalls = [], groupSplits = [], splitCalls = [];
  const { view, cx, tasks } = await mountLauncher({ runCalls, groupSplits, splitCalls });

  const beforeSplit = tasks.length;
  view.split(view.visible().findIndex((c) => c.id === "group"), cx);
  assert.equal(tasks.length, beforeSplit + 1, "splitting the Group Chat schedules one task");
  await tasks[beforeSplit](cx);

  assert.equal(groupSplits.length, 1, "the split goes through the group's own split action");
  assert.deepEqual(splitCalls, [], "no primary Chat is launched beside it");
  assert.deepEqual(runCalls.filter(([command]) => command === "tab.new"), [], "nothing opens in a new tab");
});

test("new-chat.group opens a Group Chat before the Registry answers", async () => {
  const runCalls = [], tasks = [];
  const commands = ["group"];
  const NewChat = loadNewChat({
    ...loadProviderHelpers(),
    exec: async (_command, args) => args[0].endsWith("registry.mjs")
      ? { code: 0, stdout: JSON.stringify(records), stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
    readTextFile: async () => null,
    run: (...args) => runCalls.push(args),
    splitNewGroup: async () => {},
    fs: { mkdir: async () => {}, writeFile: async () => {} },
    props: () => ({ role: "commands" }),
    focused: () => ({ cwd: "/work/repo", space: "space-1", pane: "pane-1" }),
    spaces: () => [{ id: "space-1", folder: "/work/repo", machine: null }],
    nextCommand: async () => {
      const command = commands.shift();
      if (command) return command;
      throw new Error("end command loop");
    },
  });
  const view = new NewChat();
  const cx = { spawn: (task) => tasks.push(task), timer: { after() {}, every() {} }, focus_handle: () => ({ focus() {} }), notify() {} };

  view.init({}, cx);
  await tasks[0](cx);
  await Promise.allSettled([tasks[1](cx)]);

  const tab = runCalls.find(([command]) => command === "tab.new");
  assert.equal(tab?.[1]?.props?.mode, "group");
  assert.match(tab?.[1]?.props?.chat ?? "", /^g-[0-9a-f]{8}$/);
});

test("the launcher comes back on the last choice, a Group Chat included", async () => {
  const { view } = await mountLauncher({ last: "group" });
  assert.equal(view.visible()[view.selected(view.visible())].id, "group", "⌘I opens where it was left");

  const other = await mountLauncher({ last: "codex" });
  assert.equal(other.view.visible()[other.view.selected(other.view.visible())].id, "codex");
});

test("CLI mode hides Group Chat, falls back selection from group, preserves resolved argv, and remembers mode", async () => {
  const cliRecords = [
    { id: "codex", label: "Codex", icon: "codex", shortcutLetter: "x", command: "codex", installed: true, resolvedCommand: "/opt/codex" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker.png", tint: false, shortcutLetter: "m", command: "myflicker", installed: true, resolvedCommand: "/home/u/.myflicker/bin/myflicker" },
  ];
  const runCalls = [], writes = [];
  const { view, cx, tasks } = await mountLauncher({
    registryRecords: cliRecords,
    runCalls,
    writes,
    last: "group",
    mode: "cli",
    focused: () => ({ cwd: "/work/repo", space: "space-1", pane: "pane-1" }),
    spaces: () => [{ id: "space-1", folder: "/work/repo", machine: null }],
    knownAgents: async () => [{ key: "codex", installed: true, run: ["codex", "--no-daemon"] }],
  });

  assert.equal(view.mode, "cli");
  assert.deepEqual(view.visible().map((c) => c.id), ["codex", "myflicker", "terminal"]);
  assert.equal(view.visible()[view.selected(view.visible())].id, "codex", "falls back to first choice when last was group");

  const beforeCodex = tasks.length;
  view.open(0, cx);
  await tasks[beforeCodex](cx);
  const codexTab = runCalls.find(([command]) => command === "tab.new");
  assert.deepEqual(codexTab?.[1]?.argv, ["/opt/codex", "--no-daemon"]);
  assert.deepEqual(JSON.parse(writes[0]?.[1] ?? "{}"), { last: "codex", mode: "cli" });

  // Tab toggles back to Chat mode (Group Chat visible again) and back to CLI.
  view.done = false;
  view.key({ keystroke: "tab" }, cx);
  assert.equal(view.mode, "chat");
  assert.equal(view.visible().some((c) => c.id === "group"), true);
  view.key({ keystroke: "tab" }, cx);
  assert.equal(view.mode, "cli");
  assert.equal(view.visible().some((c) => c.id === "group"), false);
});

test("keyboard split chords and terminal splits work right and down in both Chat and CLI modes", async () => {
  const cliRecords = [
    { id: "codex", label: "Codex", icon: "codex", shortcutLetter: "x", command: "codex", installed: true, resolvedCommand: "/opt/codex" },
    { id: "myflicker", label: "MyFlicker", icon: "myflicker.png", tint: false, shortcutLetter: "m", command: "myflicker", installed: true, resolvedCommand: "/home/u/.myflicker/bin/myflicker" },
  ];

  // cmd-enter splits right, cmd-shift-enter splits down (Chat mode).
  const rightChat = await mountLauncher({ registryRecords: cliRecords, last: "codex" });
  const beforeRight = rightChat.tasks.length;
  rightChat.view.key({ keystroke: "cmd-enter" }, rightChat.cx);
  await rightChat.tasks[beforeRight](rightChat.cx);
  assert.deepEqual(rightChat.splitCalls, [{ provider: "codex", direction: "right" }]);

  const downChat = await mountLauncher({ registryRecords: cliRecords, last: "myflicker" });
  const beforeDown = downChat.tasks.length;
  downChat.view.key({ keystroke: "cmd-shift-enter" }, downChat.cx);
  await downChat.tasks[beforeDown](downChat.cx);
  assert.deepEqual(downChat.splitCalls, [{ provider: "myflicker", direction: "down" }]);

  // Terminal row splits right/down in both Chat and CLI modes.
  for (const mode of ["chat", "cli"]) {
    const termLauncher = await mountLauncher({ registryRecords: cliRecords, mode, last: "terminal" });
    const idx = termLauncher.view.visible().findIndex((c) => c.id === "terminal");
    const before = termLauncher.tasks.length;
    termLauncher.view.split(idx, "down", termLauncher.cx);
    await termLauncher.tasks[before](termLauncher.cx);
    assert.equal(termLauncher.terminalSplits.length, 1);
    assert.equal(termLauncher.terminalSplits[0].direction, "down");
    assert.equal(termLauncher.terminalSplits[0].rememberId, "terminal");
    assert.equal(termLauncher.terminalSplits[0].argv, undefined);
  }

  // CLI mode ctrl-shift-enter splits CLI down with argv.
  const cliDown = await mountLauncher({
    registryRecords: cliRecords,
    mode: "cli",
    last: "codex",
    knownAgents: async () => [{ key: "codex", installed: true, run: ["codex", "--no-daemon"] }],
  });
  const beforeCliDown = cliDown.tasks.length;
  cliDown.view.key({ keystroke: "ctrl-shift-enter" }, cliDown.cx);
  await cliDown.tasks[beforeCliDown](cliDown.cx);
  assert.equal(cliDown.terminalSplits.length, 1);
  assert.equal(cliDown.terminalSplits[0].direction, "down");
  assert.deepEqual(cliDown.terminalSplits[0].argv, ["/opt/codex", "--no-daemon"]);

  // Overlay nextCommand("split-right") / nextCommand("split-down") dispatch to the selected row.
  for (const [cmd, expectedDir] of [["split-right", "right"], ["split-down", "down"]]) {
    const splitCalls = [];
    const tasks = [];
    const queue = [cmd];
    const NewChat = loadNewChat({
      ...loadProviderHelpers(),
      exec: async (_command, args) => args[0].endsWith("registry.mjs")
        ? { code: 0, stdout: JSON.stringify(cliRecords), stderr: "" }
        : { code: 0, stdout: "", stderr: "" },
      readTextFile: async (p) => p.endsWith("launcher.json") ? JSON.stringify({ last: "myflicker" }) : null,
      splitNewChat: async (provider, _origin, _api, options) => { splitCalls.push({ provider, direction: options?.direction }); },
      fs: { mkdir: async () => {}, writeFile: async () => {} },
      nextCommand: async () => {
        const next = queue.shift();
        if (next) return next;
        throw new Error("end command loop");
      },
    });
    const view = new NewChat();
    const cx = { spawn: (task) => tasks.push(task), timer: { after() {}, every() {} }, focus_handle: () => ({ focus() {} }), notify() {} };
    view.init({}, cx);
    await Promise.allSettled([tasks[0](cx), tasks[1](cx)]);
    await Promise.allSettled([tasks[2](cx)]);
    await Promise.allSettled(tasks.slice(3).map((task) => task(cx)));
    assert.deepEqual(splitCalls, [{ provider: "myflicker", direction: expectedDir }]);
  }
});

test("render includes Chat/CLI toggle and right/down split buttons on every row including Terminal", async () => {
  const ids = [];
  const makeEl = () => {
    const el = new Proxy({}, {
      get(_target, prop) {
        if (prop === "id") return (id) => { ids.push(id); return el; };
        if (prop === "when") return (cond, fn) => { if (cond) fn(el); return el; };
        if (prop === "hover") return () => el;
        return () => el;
      },
    });
    return el;
  };
  const { view } = await mountLauncher({
    builders: { div: makeEl, image: makeEl, svg: makeEl, v_flex: makeEl, h_flex: makeEl },
  });
  view.render();
  assert.equal(ids.includes("mode-chat"), true);
  assert.equal(ids.includes("mode-cli"), true);
  for (const choice of view.visible()) {
    assert.equal(ids.includes(`split-right-${choice.id}`), true, `${choice.id} has split-right button`);
    assert.equal(ids.includes(`split-down-${choice.id}`), true, `${choice.id} has split-down button`);
  }
});
