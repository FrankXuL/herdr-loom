import assert from "node:assert/strict";
import test from "node:test";

import { commandChips, latestActionLabel, shellSteps, stepLabel } from "../mods/chat/tool-format.js";

test("command chips preserve ordinary shell-chain labels, filtering, and exact +N counts", () => {
  const command = "cd /repo && npm test -- --run && npm test -- --run || git status --short | tee /tmp/test.log; pwd";

  assert.deepEqual(shellSteps(command), [
    "cd /repo", "npm test -- --run", "npm test -- --run", "git status --short", "tee /tmp/test.log", "pwd",
  ]);
  assert.deepEqual(commandChips(command, 2), {
    chips: ["npm test", "git status"],
    more: 1,
    all: ["npm test", "git status", "tee /tmp/test.log"],
  });
  assert.deepEqual(commandChips("echo output && pwd && printf done", 3), {
    chips: [], more: 0, all: [],
  });
  assert.deepEqual(commandChips("build && test", 0), {
    chips: [], more: 2, all: ["build", "test"],
  });
  assert.equal(stepLabel("  git   status --short  "), "git status");
  assert.equal(latestActionLabel(null, { type: "bash", command: "echo output && npm test && git status" }), "$ npm test");
});

test("a long single-line title keeps its first label and reports a bounded tail", () => {
  const command = `grep ${"x".repeat(14_989)}`;
  assert.equal(command.length, 14_994);

  const formatted = commandChips(command, 3);
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.more, null);
  assert.equal(formatted.chips.length, 1);
  assert.equal(formatted.chips[0], `grep ${"x".repeat(75)}`);
  assert.equal(latestActionLabel(null, { type: "bash", command }), `$ ${formatted.chips[0]}…`);
});

test("a long heredoc retains the command header as its first chip", () => {
  const command = `python - <<'PY'\n${"print('payload')\n".repeat(2_000)}PY`;
  const formatted = commandChips(command, 3);

  assert.equal(formatted.truncated, true);
  assert.equal(formatted.more, null);
  assert.equal(formatted.chips[0], "python <<'PY'");
});

test("many short steps and noise are bounded without claiming an exact hidden count", () => {
  const shortSteps = Array.from({ length: 400 }, (_, index) => `task-${index}`).join(" && ");
  const formatted = commandChips(shortSteps, 3);
  assert.equal(formatted.truncated, true);
  assert.equal(formatted.more, null);
  assert.deepEqual(formatted.chips, ["task-0", "task-1", "task-2"]);
  assert.ok(formatted.all.length <= 256, "the result stops at the step budget");

  const noise = `${"echo output\n".repeat(1_000)}npm test`;
  const noiseResult = commandChips(noise, 3);
  assert.equal(noiseResult.truncated, true);
  assert.equal(noiseResult.more, null);
  assert.deepEqual(noiseResult.chips, []);
});

test("oversized input with no visible-chip allowance returns without collecting steps", () => {
  const result = commandChips(`${"build\n".repeat(4_000)}`, 0);
  assert.deepEqual(result, { chips: [], more: null, all: [], truncated: true });
});
