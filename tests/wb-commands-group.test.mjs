import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// wb-commands is a GPUI mod: load its source with stub bindings and exercise the
// real `commands()` list, the same way the launcher's source-eval tests work.
function loadCommands({ run = () => {}, exec = async () => ({ code: 0, stdout: "", stderr: "" }), shared = () => null } = {}) {
  const source = readFileSync(new URL("../mods/wb-commands/main.js", import.meta.url), "utf8")
    .replace(/^import .*;\s*$/gm, "")
    .replace(/^export default class /gm, "class ")
    .replace(/^export\s+/gm, "");
  const names = [
    "View", "div", "svg", "v_flex", "h_flex", "InputState", "Input", "ScrollHandle", "props", "closeOverlay",
    "openOverlay", "theme", "run", "exec", "shared", "setShared", "notify", "pickFolder", "focused", "panes",
    "activeSpace", "project", "setRoot", "openInEditor", "editorCommand", "ACTIVE", "REVEAL",
  ];
  const values = {
    View: class {}, div() {}, svg() {}, v_flex() {}, h_flex() {},
    InputState: { new: () => ({ on() {}, focus() {}, value: () => "" }) }, Input: { new() {} }, ScrollHandle: { new: () => ({}) },
    props: () => ({}), closeOverlay() {}, openOverlay() {}, theme: () => ({}),
    run, exec, shared, setShared() {}, notify() {}, pickFolder: async () => null, focused: () => null, panes: () => [],
    activeSpace: () => null, project: () => null, setRoot() {}, openInEditor() {}, editorCommand() {},
    ACTIVE: "common.active", REVEAL: "common.reveal",
  };
  return new Function(...names, `${source}\nreturn { commands };`)(...names.map((name) => values[name])).commands;
}

test("the command palette offers New Chat and New Group Chat together", () => {
  const labels = loadCommands()().map((c) => c[0]);

  assert.ok(labels.includes("New Chat…"), "the launcher is reachable from ⌘⇧P");
  assert.ok(labels.includes("New Group Chat"), "and so is a peer Group Chat, which has no launcher row of its own");
  assert.equal(labels.indexOf("New Group Chat"), labels.indexOf("New Chat…") + 1,
    "the two sit together, so they read as one choice");
  assert.equal(loadCommands()().find((c) => c[0] === "New Chat…")[1], "⌘I", "the palette names the launcher's own key");
});

test("New Chat… opens the launcher and New Group Chat opens a peer Chat", () => {
  const calls = [];
  const commands = loadCommands({ run: (...args) => calls.push(args) })();

  commands.find((c) => c[0] === "New Chat…")[2]();
  commands.find((c) => c[0] === "New Group Chat")[2]();

  assert.deepEqual(calls, [
    ["mod.open", { name: "new-chat" }],
    ["new-chat.group"],
  ], "the launcher opens as an overlay; a Group Chat goes through new-chat's own command");
});
