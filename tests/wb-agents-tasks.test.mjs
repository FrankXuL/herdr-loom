import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { readFile } from "node:fs/promises";

import {
  applyTaskLine,
  createTaskState,
  currentTask,
  drawnTaskStatus,
  earlierTasks,
  summarizeTasks,
  tasksFromClaudeFiles,
  tasksFromState,
  windowedTasks,
} from "../mods/wb-agents/tasks.js";
import { collectTuiReadings, readTranscriptWithTasks } from "../mods/wb-agents/context-tui.mjs";

const claudeLine = (content) => JSON.stringify({ type: "assistant", message: { role: "assistant", content } });
const toolUse = (name, input) => claudeLine([{ type: "tool_use", name, input }]);
const createdTask = (id, subject, status = "pending") => JSON.stringify({ toolUseResult: { task: { id, subject, status } } });

test("Claude Code TodoWrite and Task tools build one normalized task list", () => {
  let state = createTaskState("claude");
  state = applyTaskLine("claude", state, toolUse("TodoWrite", {
    todos: [
      { content: "Read the repo", status: "completed" },
      { content: "Write the parser", status: "in_progress" },
      { content: "Add tests", status: "pending" },
      { content: "Ignored", status: "cancelled" },
    ],
  }));
  assert.deepEqual(tasksFromState("claude", state), [
    { text: "Read the repo", status: "done" },
    { text: "Write the parser", status: "active" },
    { text: "Add tests", status: "pending" },
  ]);

  state = createTaskState("claude");
  state = applyTaskLine("claude", state, createdTask("1", "Write the parser"));
  state = applyTaskLine("claude", state, createdTask("2", "Add tests"));
  assert.deepEqual(tasksFromState("claude", state), [
    { text: "Write the parser", status: "pending" },
    { text: "Add tests", status: "pending" },
  ]);
  state = applyTaskLine("claude", state, toolUse("TaskUpdate", { taskId: "1", status: "in_progress", subject: "Write parser" }));
  state = applyTaskLine("claude", state, toolUse("TaskUpdate", { taskId: "2", status: "completed" }));
  assert.deepEqual(tasksFromState("claude", state), [
    { text: "Write parser", status: "active" },
    { text: "Add tests", status: "done" },
  ]);
  state = applyTaskLine("claude", state, toolUse("TaskUpdate", { taskId: "2", status: "deleted" }));
  assert.deepEqual(tasksFromState("claude", state), [{ text: "Write parser", status: "active" }]);

  // Seeing the same TaskCreate line again (a transcript repeat) changes nothing.
  const again = applyTaskLine("claude", state, createdTask("1", "Write the parser"));
  assert.equal(tasksFromState("claude", again).length, 1);
});

test("a new Claude task list starts once every task in the old one is done", () => {
  let state = createTaskState("claude");
  state = applyTaskLine("claude", state, createdTask("1", "Old work"));
  state = applyTaskLine("claude", state, toolUse("TaskUpdate", { taskId: "1", status: "completed" }));
  state = applyTaskLine("claude", state, createdTask("2", "New work"));
  assert.deepEqual(tasksFromState("claude", state), [{ text: "New work", status: "pending" }]);
});

test("Claude task files override the transcript replay and sort by id", () => {
  assert.deepEqual(tasksFromClaudeFiles([
    { id: "10", subject: "Second", status: "in_progress" },
    { id: "2", subject: "First", status: "completed" },
  ]), [
    { text: "First", status: "done" },
    { text: "Second", status: "active" },
  ]);
});

test("Codex update_plan sets the whole task list, including code-mode calls", () => {
  let state = createTaskState("codex");
  state = applyTaskLine("codex", state, JSON.stringify({
    payload: { type: "function_call", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Plan", status: "completed" }, { step: "Build", status: "in_progress" }] }) },
  }));
  assert.deepEqual(tasksFromState("codex", state), [
    { text: "Plan", status: "done" },
    { text: "Build", status: "active" },
  ]);
  state = applyTaskLine("codex", state, JSON.stringify({
    payload: { type: "custom_tool_call", name: "exec", status: "completed", input: 'await tools.update_plan({ plan: [{ step: "Ship", status: "pending" }] });' },
  }));
  assert.deepEqual(tasksFromState("codex", state), [{ text: "Ship", status: "pending" }]);
});

test("task summaries, windows, earlier counts and drawn states follow the agent's status", () => {
  const tasks = [
    { text: "1", status: "done" }, { text: "2", status: "done" }, { text: "3", status: "active" },
    { text: "4", status: "pending" }, { text: "5", status: "pending" }, { text: "6", status: "pending" },
    { text: "7", status: "pending" }, { text: "8", status: "pending" }, { text: "9", status: "pending" },
    { text: "10", status: "pending" },
  ];
  assert.deepEqual(summarizeTasks(tasks), {
    total: 10, done: 2, allDone: false,
    active: { text: "3", status: "active" }, label: "2/10",
  });
  assert.deepEqual(summarizeTasks(tasks.map((task) => ({ ...task, status: "done" }))), {
    total: 10, done: 10, allDone: true, active: null, label: "✓ 10/10",
  });
  const view = windowedTasks(tasks, false, 8);
  assert.equal(view.earlier + view.shown.length + view.more, 10);
  assert.deepEqual([view.earlier, view.shown.length, view.more], [0, 7, 3], "early on: the first lines and a 'more' line");
  const late = tasks.map((task, index) => ({ ...task, status: index === 7 ? "active" : index === 2 ? "done" : task.status }));
  const lateView = windowedTasks(late, false, 8);
  assert.ok(lateView.earlier > 0, "further in: the current task is kept in view with an earlier fold");
  assert.equal(lateView.shown.length, 7);
  assert.equal(lateView.earlier + lateView.shown.length + lateView.more, 10);
  assert.equal(windowedTasks(tasks, true, 8).shown.length, 10);
  assert.equal(earlierTasks(tasks.slice(0, 4)).text, "4 earlier, 2 not done");
  assert.equal(drawnTaskStatus("active", "working"), "active");
  assert.equal(drawnTaskStatus("active", "blocked"), "blocked");
  assert.equal(drawnTaskStatus("active", "idle"), "stopped");
  assert.equal(currentTask(tasks)?.text, "3");
});

test("incremental transcript reads keep task state across appends", async () => {
  const root = await mkdtemp(join(tmpdir(), "wg-tasks-incremental-"));
  try {
    const file = join(root, "session.jsonl");
    const cache = {};
    await writeFile(file, [
      createdTask("1", "First step"),
      toolUse("TaskUpdate", { taskId: "1", status: "in_progress" }),
    ].join("\n") + "\n");

    const first = await readTranscriptWithTasks(file, "claude", cache);
    assert.deepEqual(first.tasks, [{ text: "First step", status: "active" }]);

    const unchanged = await readTranscriptWithTasks(file, "claude", cache);
    assert.deepEqual(unchanged.tasks, first.tasks, "an unchanged transcript keeps its cached list");

    await appendFile(file, `${toolUse("TaskUpdate", { taskId: "1", status: "completed" })}\n`);
    const next = await readTranscriptWithTasks(file, "claude", cache);
    assert.deepEqual(next.tasks, [{ text: "First step", status: "done" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--tasks collects task lists for TUI and chat terminals, and Antigravity titles", async () => {
  const root = await mkdtemp(join(tmpdir(), "wg-tasks-collect-"));
  try {
    const home = root;
    const cwd = join(root, "project");
    const statePath = join(root, "cache", "state.json");
    const claudeRoot = join(home, ".claude");
    const sessionId = "task-session";
    const pid = 7777;
    const transcript = join(claudeRoot, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
    await mkdir(join(claudeRoot, "sessions"), { recursive: true });
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(join(claudeRoot, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd }));
    await writeFile(transcript, `${toolUse("TodoWrite", { todos: [{ content: "From transcript", status: "pending" }] })}\n`);

    const agyId = "11111111-2222-3333-4444-555555555555";
    const geminiRoot = join(home, ".gemini");
    const agyTranscript = join(geminiRoot, "brain", agyId, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(join(geminiRoot, "antigravity", "conversations"), { recursive: true });
    await mkdir(dirname(agyTranscript), { recursive: true });
    await writeFile(agyTranscript, `${JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 10, model: "gemini" })}\n`);
    const agyDb = join(geminiRoot, "antigravity", "conversations", `${agyId}.db`);
    await writeFile(agyDb, "");

    const terminals = [
      { address: "term-claude", state: "live", agent: "claude", cwd },
      { address: "term-agy", state: "live", agent: "agy", cwd },
      { address: "chat-claude", state: "live", cwd, labels: { "herdr-chat.provider": "claude", "herdr-chat.session": transcript } },
    ];
    const runCommand = async (command, args) => {
      if (command === "hc" && args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals }) };
      if (command === "hc" && args[0] === "get") {
        const address = args[1];
        if (address === "term-claude") return { code: 0, stdout: JSON.stringify({ pid, foreground: { pid, cwd }, cwd }) };
        if (address === "chat-claude") return { code: 0, stdout: JSON.stringify({ pid: 8888, labels: terminals[2].labels }) };
        if (address === "term-agy") return { code: 0, stdout: JSON.stringify({ pid: 9999, foreground: { pid: 9999, cwd }, cwd }) };
      }
      if (command === "lsof" && args[0] === "-Fn") return { code: 0, stdout: `n${agyDb}\n` };
      if (command === "sqlite3") {
        assert.match(args[1], /conversation_summaries/);
        assert.match(args[1], new RegExp(agyId));
        return { code: 0, stdout: "Fix the login race\n" };
      }
      return { code: 1, stdout: "", stderr: "not needed by fixture" };
    };

    const result = await collectTuiReadings({ home, statePath, env: {}, runCommand, tasks: true });
    assert.deepEqual(result.tasks["term-claude"], [{ text: "From transcript", status: "pending" }]);
    assert.deepEqual(result.tasks["chat-claude"], [{ text: "From transcript", status: "pending" }],
      "a native Chat host's session label resolves its task list too");
    assert.deepEqual(result.titles, { "term-agy": "Fix the login race" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function dirname(file) {
  return file.slice(0, file.lastIndexOf("/"));
}

test("the agents sidebar polls --tasks and publishes Antigravity titles and task lists", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  const poll = source.match(/\n  pollTasks\(cx\) \{([\s\S]*?)\n  \}/)?.[1] ?? "";
  assert.match(poll, /context-tui\.mjs`, "--tasks"/);
  assert.match(poll, /this\.taskReadings = tasks/);
  assert.match(poll, /setShared\("wb\.titles", titles\)/);
  assert.match(source, /this\.taskReadings\[a\.address\] \?\? null/);
  assert.match(source, /this\.taskChip\(t, a, tasks, cx\)/);
});
