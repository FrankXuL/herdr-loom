import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { allText, fakeElement } from "./helpers/chat-cards-fixture.mjs";

const source = readFileSync(new URL("../mods/chat/dialogs.js", import.meta.url), "utf8");

function loadDialogs() {
  const markdownCalls = [];
  const bindings = {
    div: fakeElement,
    h_flex: fakeElement,
    v_flex: fakeElement,
    InputState: { new: () => ({ release() {}, on() {}, focus() {}, value: () => "" }) },
    Input: fakeElement,
    TextareaState: { new: () => ({ release() {}, set_auto_grow() {}, on() {}, focus() {}, value: () => "" }) },
    Textarea: fakeElement,
    TextView: { markdown: (id, text) => { const el = fakeElement(); el.child(text ?? ""); return el; } },
    alpha: (color, amount) => `${color}@${amount}`,
    icon: (name) => { const el = fakeElement(); el.child(`icon:${name}`); return el; },
    SPACE: { block: 6 },
    commandLine: (command) => { const el = fakeElement(); el.child(command ?? ""); return el; },
    toolIcon: () => "wrench",
    toolTitle: (it, d) => { const el = fakeElement(); el.child(it?.title ?? d?.type ?? ""); return el; },
    diffView: () => fakeElement(),
    markdown: (id, text, c) => {
      const el = fakeElement();
      el._markdownCall = { id, text, context: c };
      markdownCalls.push(el._markdownCall);
      el.child(text ?? "");
      return el;
    },
    QuestionsForm: class QuestionsForm {},
  };
  const keys = Object.keys(bindings);
  const body = source.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
  const { DialogCard } = new Function(
    ...keys,
    `${body}\nreturn { DialogCard };`,
  )(...keys.map((key) => bindings[key]));
  return { DialogCard, markdownCalls };
}

const theme = {
  blocked: "#aa0", popover: "#fff", foreground: "#111", border: "#ddd", dim: "#999",
  solid: "#111", solid_foreground: "#fff", input: "#ccc", raised: "#f4f4f4",
  background: "#fafafa", surface: "#fff", hover: "#eee", working: "#0a0",
  ansi1: "#f00", ansi2: "#0a0", accent: "#00f", muted: "#777",
};

test("a plan_handoff permission request renders the plan body through markdown", () => {
  const { DialogCard, markdownCalls } = loadDialogs();
  const card = new DialogCard(() => {}, () => {});
  const c = { t: theme, mono: "mono", expanded: new Set(), toggle() {} };
  const dialog = {
    id: "perm-plan",
    method: "permission",
    title: "Allow exit plan mode?",
    tool: {
      name: "exit_plan_mode",
      title: "Plan handoff",
      detail: { type: "plan_handoff", plan: "## Rollout\n\n- Ship it" },
    },
    choices: [
      { id: "allow", label: "Allow", kind: "allow" },
      { id: "deny", label: "Deny", kind: "deny" },
    ],
  };
  const el = card.permissionView(dialog, 0, theme, () => {}, c);
  const text = allText(el);
  assert.match(text, /Plan handoff/);
  assert.match(text, /Rollout/);
  assert.match(text, /Ship it/);
  assert.doesNotMatch(text, /\{"Plan"/);
  const call = markdownCalls.find((entry) => entry.id === "dlg-plan-md-perm-plan");
  assert.ok(call, "the permission card renders the plan through markdown");
  assert.equal(call.context, c, "the plan markdown keeps the render context for links");
});
