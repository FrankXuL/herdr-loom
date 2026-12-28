import { ASYNC_QUESTIONS, parseAsyncQuestions } from "./async-questions-data.js";

const FILE_TOOL_VERBS = { read: "Read", edit: "Edit", write: "Write" };

function toolTitle(it) {
  const detail = it.detail ?? {};
  if (detail.type === "agent") return detail.description || it.title || it.name || "";
  const verb = FILE_TOOL_VERBS[detail.type];
  if (verb && detail.path) {
    const path = String(detail.path);
    const pathName = path.replace(/\\/g, "/").split("/").at(-1) ?? "";
    const titleName = String(it.title ?? "").replace(/^\S+\s+/, "").replace(/\\/g, "/").split("/").at(-1) ?? "";
    const suffix = pathName && titleName.startsWith(pathName) ? titleName.slice(pathName.length) : "";
    return `${verb} ${path}${suffix}`;
  }
  return it.title || it.name || "";
}

function toolOutput(it, full) {
  return full?.get(it.id) ?? it.output ?? "";
}

function locationFor(item, byId, visibleItems) {
  const ancestors = [];
  let parent = item.parent ? byId.get(item.parent) : null;
  while (parent) {
    ancestors.push(parent);
    parent = parent.parent ? byId.get(parent.parent) : null;
  }
  ancestors.reverse();
  const root = ancestors[0] ?? item;
  const location = visibleItems.get(root.id);
  if (!location) return null;

  const expandKeys = location.row.kind === "group" ? [location.row.id] : [];
  for (const ancestor of ancestors) expandKeys.push(`kids:${ancestor.id}`);
  return { ...location, expandKeys };
}

function addOccurrences(matches, query, item, field, value, location) {
  if (!value || !location) return;
  const lowered = value.toLowerCase();
  let offset = 0;
  while ((offset = lowered.indexOf(query, offset)) !== -1) {
    const expandKeys = location ? [...location.expandKeys] : [];
    if ((field === "output" && item.kind === "tool") || (field === "text" && item.kind === "thinking")) {
      expandKeys.push(item.id);
    }
    matches.push({
      itemId: item.id,
      rowId: location?.row.id ?? null,
      rowIndex: location?.rowIndex ?? -1,
      expandKeys,
      field,
      offset,
    });
    offset += query.length;
  }
}

// Where a Delegation Run's two turns were drawn: the prompt bubble (`run.id`)
// and the reply block (`reply-<run.id>`). A run whose turns are not on screen
// has no location, so its text is not a hit the person can be taken to.
function runTurns(runs, rows) {
  const turns = new Map();
  if (!runs?.length) return turns;
  const wanted = new Set(runs.map((run) => run.id));
  rows.forEach((row, rowIndex) => {
    if (row.kind === "delegation-prompt" && wanted.has(row.run.id)) turns.set(row.run.id, { prompt: { row, rowIndex } });
    else if (row.kind === "delegation-reply" && wanted.has(row.run.id)) {
      const entry = turns.get(row.run.id) ?? {};
      entry.reply = { row, rowIndex };
      turns.set(row.run.id, entry);
    }
  });
  return turns;
}

function addRunOccurrences(matches, query, run, field, value, location) {
  if (!value || !location) return;
  const lowered = String(value).toLowerCase();
  let offset = 0;
  while ((offset = lowered.indexOf(query, offset)) !== -1) {
    matches.push({
      itemId: run.id,
      rowId: location.row.id,
      rowIndex: location.rowIndex,
      expandKeys: field === "reply" ? [`reply-folded:${run.id}`] : [],
      field,
      offset,
    });
    offset += query.length;
  }
}

// Search the current timeline data and locate each occurrence at its drawn row.
// `rows` is the current result from rows.js buildRows(): Primary Agent items are
// located through it, and every Delegation Run through the two turns it drew —
// its stripped prompt, its finalized reply and its error.
export function findMatches(query, items, rows, runs = [], full = null) {
  const needle = String(query ?? "").toLowerCase();
  if (!needle) return [];

  const visibleItems = new Map();
  rows.forEach((row, rowIndex) => {
    if (row.kind === "group") {
      for (const item of row.items) visibleItems.set(item.id, { row, rowIndex });
    } else if (row.kind === "item") {
      visibleItems.set(row.item.id, { row, rowIndex });
    }
  });
  const byId = new Map(items.map((item) => [item.id, item]));

  const matches = [];
  for (const item of items) {
    const location = locationFor(item, byId, visibleItems);
    if (item.kind === "user" || item.kind === "assistant" || item.kind === "thinking") {
      addOccurrences(matches, needle, item, "text", item.text ?? "", location);
    } else if (item.kind === "custom" && item.customType === ASYNC_QUESTIONS) {
      const text = item.asyncQuestion ? item.text : parseAsyncQuestions(item)?.text;
      addOccurrences(matches, needle, item, "text", text ?? "", location);
    } else if (item.kind === "tool") {
      addOccurrences(matches, needle, item, "title", toolTitle(item), location);
      addOccurrences(matches, needle, item, "output", toolOutput(item, full), location);
    }
  }
  const turns = runTurns(runs, rows);
  for (const run of runs ?? []) {
    const turn = turns.get(run.id);
    if (!turn) continue;
    addRunOccurrences(matches, needle, run, "prompt", run.text, turn.prompt);
    const reply = turn.reply ?? null;
    addRunOccurrences(matches, needle, run, "reply", run.result, reply);
    addRunOccurrences(matches, needle, run, "reply", run.partial, reply);
    addRunOccurrences(matches, needle, run, "error", run.error, reply);
  }
  return matches;
}

// Move the selected hit one step and wrap at either end. No hits clears selection.
export function stepMatch(matches, index, direction) {
  if (!matches.length) return -1;
  if (index < 0 || index >= matches.length) return direction < 0 ? matches.length - 1 : 0;
  return (index + (direction < 0 ? -1 : 1) + matches.length) % matches.length;
}
