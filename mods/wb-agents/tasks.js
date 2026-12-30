// Agent task lists from local session records: Claude Code's Task tools / TodoWrite and
// Codex's update_plan. Pure, so tests run under Node. Adapted from Herdr Power Tools'
// task-data.js (Apache-2.0, stefanoginella/herdr-powertools).

const STATUS = {
  completed: "done", done: "done", complete: "done",
  in_progress: "active", active: "active", "in-progress": "active",
  pending: "pending", todo: "pending", not_started: "pending",
  blocked: "blocked",
};

function normalizeTask(text, status) {
  const s = STATUS[String(status ?? "pending").toLowerCase()];
  return s && typeof text === "string" && text.trim() ? { text: text.trim(), status: s } : null;
}

const cleanList = (list) => (Array.isArray(list) ? list.filter(Boolean) : null);

// Claude Code's task files (`~/.claude/tasks/<session id>/<n>.json`), joined in id order.
export function tasksFromClaudeFiles(files) {
  if (!Array.isArray(files)) return null;
  return cleanList([...files].sort((a, b) => Number(a?.id) - Number(b?.id)).map((t) => normalizeTask(t?.subject, t?.status)));
}

// A Claude Code transcript's task list increments line by line: a TaskCreate result adds
// its task, a TaskUpdate call changes one (`deleted` removes it), a TodoWrite call replaces
// the list. A task created once every known one is done starts a new list, as Claude Code does.
// A line seen twice (a transcript repeats some after compacting) changes nothing.
function applyClaude(state, line) {
  if (!/TodoWrite|TaskUpdate|toolUseResult/.test(line)) return state;
  let j;
  try { j = JSON.parse(line); } catch { return state; }
  let next = state, tasks = state.tasks, seen = state.seen, last = state.last, todo = state.todo;
  const write = (patch) => { next = { ...state, ...patch }; };
  const made = j?.toolUseResult?.task;
  if (made?.id != null && typeof made.subject === "string") {
    const id = String(made.id);
    if (!seen[id]) {
      seen = { ...seen, [id]: true };
      tasks = { ...tasks };
      if (Object.values(tasks).every((t) => t.status === "completed")) tasks = {};
      tasks[id] = { subject: made.subject, status: "pending" };
      write({ tasks, seen, last: "tasks" });
    }
    return next;
  }
  const content = Array.isArray(j?.message?.content) ? j.message.content : [];
  for (const c of content) {
    if (c?.type !== "tool_use") continue;
    if (c.name === "TodoWrite" && Array.isArray(c.input?.todos)) {
      todo = c.input.todos; last = "todo";
      write({ todo, last });
    } else if (c.name === "TaskUpdate" && tasks[String(c.input?.taskId)]) {
      const id = String(c.input.taskId);
      tasks = { ...tasks };
      const t = { ...tasks[id] };
      if (c.input.status === "deleted") delete tasks[id];
      else {
        if (typeof c.input.status === "string") t.status = c.input.status;
        if (typeof c.input.subject === "string") t.subject = c.input.subject;
        tasks[id] = t;
      }
      last = "tasks";
      write({ tasks, last });
    }
  }
  return next;
}

// A JavaScript string literal's value. Only the escapes the language defines; a malformed
// one throws, and the plan is not read. Never evaluates transcript code.
const SIMPLE = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };
function jsString(literal) {
  return literal.slice(1, -1).replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|(\r\n|[\n\r\u2028\u2029])|0(?![0-9])|([^xu0-9])|([\s\S]))/g,
    (_s, hex, point, unit, newline, simple, bad) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (point) return String.fromCodePoint(parseInt(point, 16));
      if (unit) return String.fromCharCode(parseInt(unit, 16));
      if (newline) return "";
      if (simple !== undefined) return SIMPLE[simple] ?? simple;
      if (bad !== undefined) throw new SyntaxError("unsupported escape");
      return "\0";
    });
}

// Codex code mode records the plan call as JavaScript source, not arguments.
function execPlan(input) {
  if (typeof input !== "string") return null;
  const call = /^\s*(?:\/\/ @exec:[^\n]*\n\s*)?(text\s*\(\s*)?await\s+tools\.update_plan\s*\(\s*/.exec(input);
  if (!call) return null;
  const token = /\s*("(?:\\(?:\r\n|[\s\S])|[^"\\\n\r])*"|'(?:\\(?:\r\n|[\s\S])|[^'\\\n\r])*'|[a-zA-Z_]\w*(?=\s*:)|[{}\[\],:])/y;
  let at = call[0].length;
  const json = [];
  for (;;) {
    token.lastIndex = at;
    const match = token.exec(input);
    if (!match) break;
    at = token.lastIndex;
    const value = match[1];
    if ((value === "}" || value === "]") && json.at(-1) === ",") json.pop();
    if (value.startsWith("'") || value.startsWith('"')) json.push(JSON.stringify(jsString(value)));
    else if (/^[a-zA-Z_]/.test(value)) json.push(JSON.stringify(value));
    else json.push(value);
  }
  const end = call[1] ? /^\s*\)\s*\)\s*;?\s*$/ : /^\s*\)\s*;?\s*$/;
  return end.test(input.slice(at)) ? JSON.parse(json.join("")) : null;
}

function parseCodex(line) {
  const p = JSON.parse(line)?.payload;
  let args;
  if (p?.name === "update_plan") {
    args = typeof p.arguments === "string" ? JSON.parse(p.arguments) : p.arguments;
  } else if (p?.name === "exec" && p.type === "custom_tool_call" && (!p.status || p.status === "completed")) {
    args = execPlan(p.input);
  } else return null;
  return cleanList(args?.plan?.map((t) => normalizeTask(t?.text ?? t?.step, t?.status)));
}

export function createTaskState(provider) {
  if (provider === "claude") return { tasks: {}, seen: {}, last: null, todo: null };
  if (provider === "codex") return { tasks: null };
  return null;
}

export function applyTaskLine(provider, state, line) {
  if (provider === "claude") return applyClaude(state ?? createTaskState("claude"), line);
  if (provider === "codex") {
    if (!line.includes("update_plan")) return state;
    try {
      const tasks = parseCodex(line);
      if (tasks) return { tasks };
    } catch { /* malformed line: keep the last list */ }
  }
  return state;
}

export function tasksFromState(provider, state) {
  if (!state) return null;
  if (provider === "claude") {
    if (state.last === "todo") return cleanList((state.todo ?? []).map((t) => normalizeTask(t?.content, t?.status)));
    if (state.last !== "tasks") return null;
    const tasks = state.tasks ?? {};
    if (!Object.keys(tasks).length) return [];
    return cleanList(Object.entries(tasks).sort((a, b) => Number(a[0]) - Number(b[0])).map(([, t]) => normalizeTask(t.subject, t.status)));
  }
  if (provider === "codex") return cleanList(state.tasks ?? null);
  return null;
}

export function summarizeTasks(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return null;
  const total = tasks.length;
  const done = tasks.filter((t) => t.status === "done").length;
  const active = tasks.find((t) => t.status === "active") ?? tasks.find((t) => t.status === "pending" || t.status === "blocked") ?? null;
  return { total, done, allDone: done === total, active, label: done === total ? `✓ ${done}/${total}` : `${done}/${total}` };
}

// What an open list shows, in at most `max` lines, its "N earlier" and "N more" lines included.
// Every task while they fit. Past that, early on, the first lines and "N more"; further in, the
// current task and the next two, as many tasks above them as fit, and "N earlier" for the rest.
export function windowedTasks(tasks, all = false, max = 8) {
  const total = tasks.length;
  if (all || total <= max) return { earlier: 0, shown: tasks, more: 0 };
  const at = tasks.findIndex((t) => t.status === "active" || t.status === "blocked");
  const cur = at < 0 ? tasks.findIndex((t) => t.status !== "done") : at;
  const here = cur < 0 ? total : cur;
  if (here + 3 <= max - 1) return { earlier: 0, shown: tasks.slice(0, max - 1), more: total - (max - 1) };
  const to = Math.min(total, here + 3);
  const from = to - (max - 1 - (to < total ? 1 : 0));
  return { earlier: from, shown: tasks.slice(from, to), more: total - to };
}

// The "N earlier" line: its text, and its tooltip, each task with its mark.
export function earlierTasks(tasks) {
  const openCount = tasks.filter((t) => t.status !== "done").length;
  const mark = { done: "✓", active: "◐", blocked: "■", pending: "○" };
  return {
    text: openCount ? `${tasks.length} earlier, ${openCount} not done` : `${tasks.length} earlier`,
    tip: tasks.map((t) => `${mark[t.status] ?? "○"} ${t.text}`).join("\n"),
  };
}

// A log keeps a task "in progress" when the agent was stopped in the middle of it: it is drawn
// as active only while the agent works; when it needs you the task waits on you, and once
// stopped it is "stopped".
export function drawnTaskStatus(status, agentStatus) {
  if (status !== "active" || agentStatus === "working") return status;
  return agentStatus === "blocked" ? "blocked" : "stopped";
}

// The task the agent is on: the one in progress or blocked, else the next to do.
export function currentTask(tasks) {
  return tasks.find((t) => t.status === "active" || t.status === "blocked") ?? tasks.find((t) => t.status === "pending") ?? null;
}
