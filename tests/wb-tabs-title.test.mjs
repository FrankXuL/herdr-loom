import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  MAX_TITLE,
  cleanTitle,
  leadPane,
  leadTitle,
  paneTitle,
  spaceTitle,
  tabTitle,
  tellingTitle,
} from "../mods/wb-tabs/titles.js";

const ROOT = new URL("../", import.meta.url);
const CONSUMERS = ["wb-tabs", "wb-agents", "wb-pane", "wb-projects"];

const program = (overrides = {}) => ({ key: "agent", name: "Claude Code", shell: false, agent: true, ...overrides });
const pane = (overrides = {}) => ({ pane: "p1", terminal: "t1", tab: "tab-1", title: "", program: program(), cwd: null, focused: false, ...overrides });
const tab = (overrides = {}) => ({ id: "tab-1", name: "2", named: false, active: true, ...overrides });

test("every mod that draws a title carries the identical title module", async () => {
  const source = await readFile(new URL("mods/wb-tabs/titles.js", ROOT), "utf8");
  for (const mod of CONSUMERS) {
    assert.equal(await readFile(new URL(`mods/${mod}/titles.js`, ROOT), "utf8"), source, `${mod}/titles.js drifted`);
  }
});

test("status glyphs and spinners are stripped before a title is shown", () => {
  assert.equal(cleanTitle("✦  Working"), "Working");
  assert.equal(cleanTitle("⠋ - Thinking"), "Thinking");
  assert.equal(cleanTitle("[ ! ] Fix login redirect"), "Fix login redirect");
  assert.equal(cleanTitle("[web] login"), "[web] login", "an opening bracket that is part of the title stays");
  assert.equal(cleanTitle("🔴 login"), "🔴 login", "an emoji that is part of the title stays");
  assert.equal(cleanTitle("✳  Fix login redirect"), "Fix login redirect");
});

test("a telling title is neither a path, user@host, the terminal id nor the program's own name", () => {
  assert.equal(tellingTitle(pane({ title: "✳ Fix login redirect" })), "Fix login redirect");
  assert.equal(tellingTitle(pane({ title: "/Users/me/code/app" })), null);
  assert.equal(tellingTitle(pane({ title: "~/code/app" })), null);
  assert.equal(tellingTitle(pane({ title: "me@host: ~/code/app" })), null);
  assert.equal(tellingTitle(pane({ title: "Claude Code" })), null);
  assert.equal(tellingTitle(pane({ title: "claude", program: program({ key: "claude", name: "Claude Code" }) })), null, "program key matches case-insensitively");
  assert.equal(tellingTitle(pane({ title: "t1" })), null);
  assert.equal(tellingTitle(pane({ title: "" })), null);
  const long = "Refactor the whole Group Chat snapshot store and its many consumers";
  assert.equal(tellingTitle(pane({ title: long })).length, MAX_TITLE);
  assert.ok(tellingTitle(pane({ title: long })).endsWith("…"));
});

test("a manual tab name always wins; an automatic tab follows its lead pane", () => {
  const panes = [pane({ title: "Fix login redirect" })];
  assert.equal(tabTitle(tab({ named: true, name: "Auth work" }), panes), "Auth work");
  assert.equal(tabTitle(tab(), panes), "Fix login redirect");
  assert.equal(tabTitle(tab(), [pane({ title: "", program: program({ key: "nvim", name: "Neovim", agent: false }) })]), "Neovim");
  assert.equal(tabTitle(tab(), [pane({ title: "", program: program({ key: "shell", name: "zsh", shell: true }), cwd: "/work/dashboard" })]), "dashboard");
  assert.equal(tabTitle(tab(), [pane({ title: "", program: program({ key: "program", name: "myprog", agent: false }), cwd: "/work/scratch" })]), "scratch");
  assert.equal(tabTitle(tab(), []), "2", "no terminal pane falls back to the tab's own name");
});

test("a split tab follows its agent pane, then its focused pane, then its first pane", () => {
  const shell = pane({ pane: "p1", terminal: "t1", title: "~/app", program: program({ key: "shell", name: "zsh", shell: true, agent: false }), cwd: "/work/app" });
  const agent = pane({ pane: "p2", terminal: "t2", title: "Implement the search scope", focused: false });
  const focused = pane({ pane: "p3", terminal: "t3", title: "Focused program title", focused: true });
  const all = [shell, agent, focused];
  assert.equal(leadPane({ id: "tab-1" }, all), agent, "an agent pane leads even when another pane has focus");
  assert.equal(tabTitle(tab(), all), "Implement the search scope");
  const noAgent = [shell, pane({ ...focused, program: program({ key: "nvim", name: "Neovim", agent: false }) })];
  assert.equal(leadPane({ id: "tab-1" }, noAgent).pane, "p3");
  assert.equal(tabTitle(tab(), noAgent), "Focused program title");
  assert.equal(leadPane({ id: "tab-2" }, all), null, "another tab's panes never leak in");
});

test("a reported session title stands in when the terminal title stays generic (Antigravity)", () => {
  const agy = pane({ address: "t4", title: "Antigravity", program: program({ key: "antigravity", name: "Antigravity" }) });
  assert.equal(tellingTitle(agy), null);
  assert.equal(tellingTitle(agy, { t4: "Antigravity OAuth Client Error" }), "Antigravity OAuth Client Error");
  assert.equal(tabTitle(tab(), [agy], { t4: "Antigravity OAuth Client Error" }), "Antigravity OAuth Client Error");
  assert.equal(paneTitle(tab({ named: true, name: "Mine" }), agy, { t4: "Reported" }), "Mine", "manual names stay above reported titles");
});

test("a pane's own title follows the lead rule; an unnamed space follows its active tab", () => {
  assert.equal(leadTitle(pane({ title: "✳ Review branch" })), "Review branch");
  assert.equal(leadTitle(pane({ title: "", program: program({ key: "nvim", name: "Neovim", agent: false }) })), "Neovim");
  assert.equal(leadTitle(pane({ title: "", program: program({ key: "shell", name: "zsh", shell: true }), cwd: "/work/app" })), "app");

  const tabs = [
    { id: "tab-1", name: "2", named: false, active: true },
    { id: "tab-2", name: "3", named: false, active: false },
  ];
  const space = { id: "s1", name: "herdr-loom", named: false, tabs };
  const panes = [pane({ title: "Fix login redirect" })];
  assert.equal(spaceTitle(space, panes), "Fix login redirect", "an unnamed space takes its active tab's automatic title");
  assert.equal(spaceTitle({ ...space, named: true }, panes), "herdr-loom", "a space a person named keeps its name");
  assert.equal(spaceTitle(space, [], {}), "herdr-loom", "a bare tab number does not replace the folder name");
  assert.equal(spaceTitle(space, [pane({ title: "", program: program({ key: "shell", name: "zsh", shell: true }), cwd: "" })]), "herdr-loom");
});
