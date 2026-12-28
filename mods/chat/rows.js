// Timeline items → the rows the timeline draws (visual-v2.md §5, §6):
// - consecutive tool and thinking items of one response fold into a work
//   group (`g-<first id>`); a lone one stays a row of its own;
// - assistant messages that only carried tool calls (no text) are hidden,
//   and so are info notifies (the toast says it);
// - the last assistant row of a finished run carries the run's footer
//   (model · time · tokens · cost), or a footer row follows the run;
// - Delegation Runs appear by dispatch time without reordering host items; each
//   run is its own pair of turns (the prompt that dispatched it, the reply it
//   streamed back), and every Delegated Session's newest run is marked latest;
// - while Pi works (or waits on a dialog), an activity row comes last;
// - an extension's notify repeated word for word (after a resume) shows once.
// Pure: the view calls it on every render (O(items + runs), or O(items) without runs).

import { foldClientEnvelopes } from "./autonomous-delegation.js";
import { foldGroupContext } from "./group-context.js";
import { ASYNC_QUESTIONS, parseAsyncQuestions } from "./async-questions-data.js";

const GROUP_MARKER = "[[herdr:group-context";

// A timeline item with its client directive envelopes folded away. A Group Chat
// context envelope becomes a collapsed chip (`groupContext`) instead: the raw
// block stays inside it for the chip's one click, never in the bubble's text.
export function visibleItem(item) {
  if (item.kind === "custom" && item.customType === ASYNC_QUESTIONS) {
    if (item.asyncQuestion) return item;
    return { ...item, text: parseAsyncQuestions(item)?.text ?? "", asyncQuestion: true };
  }
  let text = foldClientEnvelopes(item.text);
  let groupContext = null;
  if (typeof text === "string" && text.includes(GROUP_MARKER)) {
    const folded = foldGroupContext(text);
    text = folded.text;
    if (folded.context) groupContext = { count: folded.count, context: folded.context };
  }
  if (text === item.text && !groupContext) return item;
  return { ...item, text, ...(groupContext ? { groupContext } : {}) };
}

// The chip's label: how many entries the envelope carried.
export function groupContextLabel(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 0;
  if (!n) return "Group context";
  return `Group context · ${n} message${n === 1 ? "" : "s"}`;
}

export function visible(it) {
  if (it.kind === "assistant") {
    if (it.text?.trim() || it.error) return true; // streaming with no text yet: the activity row says so
    return it.stopReason === "aborted" || it.stopReason === "length" || it.stopReason === "error";
  }
  if (it.kind === "notice" && it.source === "notify" && it.level === "info") return false;
  return true;
}

const WORK = new Set(["tool", "thinking"]);

// Items a subagent's run produced (`parent`, protocol v3), by parent id, in
// order. They're drawn inside the parent's agent card, never as rows.
export function childrenOf(items) {
  const kids = new Map();
  for (const it of items) if (it.parent) (kids.get(it.parent) ?? kids.set(it.parent, []).get(it.parent)).push(it);
  return kids;
}

// A work group's open state when the person hasn't chosen. Execution history
// stays folded except for its active approval; the header and latest progress
// still surface its state. Ordinary work groups open when a step failed.
export function defaultOpen(r) {
  if (r.agentPhase) return true;
  if (r.executionGroup) return Boolean(r.hasApproval);
  return r.items.some((x) => x.status === "error" || x.status === "declined");
}

const atWork = (it) => (it.kind === "thinking" ? Boolean(it.streaming) : it.kind === "tool" && (it.status === "running" || it.status === "pending"));

// The steps at work in `it`: the deepest among the steps its run produced,
// else `it` itself while it works. A closed group shows each card that has one
// and a folded agent card shows them on its live rows, so a streaming thinking
// always has its seconds on screen, however deep it nests.
export function liveSteps(it, children) {
  const below = (children.get(it.id) ?? []).flatMap((k) => liveSteps(k, children));
  return below.length ? below : atWork(it) ? [it] : [];
}

// The cards a work group shows: all of them while open; closed, the ones at work.
// A closed group can cap those live rows at the newest `limit` without hiding
// history: opening it pages through the complete group.
export function groupCards(r, open, children, limit = Infinity) {
  if (open) return r.items;
  if (r.executionGroup) {
    const wanted = new Set(r.items.filter((x) => x.kind !== "assistant" && liveSteps(x, children).length).map((x) => x.id));
    for (const item of r.progressItems ?? (r.progressItem ? [r.progressItem] : [])) wanted.add(item.id);
    const shown = r.items.filter((x) => wanted.has(x.id));
    return Number.isFinite(limit) ? shown.slice(-limit) : shown;
  }
  if (!Number.isFinite(limit) || r.items.length <= limit) return r.items.filter((x) => liveSteps(x, children).length);
  const shown = [];
  for (let i = r.items.length - 1; i >= 0 && shown.length < limit; i--) {
    if (liveSteps(r.items[i], children).length) shown.push(r.items[i]);
  }
  return shown.reverse();
}

// What a folded agent card shows under its head: the steps at work inside it;
// while it runs and none is, its newest tool.
export function cardLive(card, children) {
  const kids = children.get(card.id) ?? [];
  const live = kids.flatMap((k) => liveSteps(k, children));
  if (live.length || (card.status !== "running" && card.status !== "pending")) return live;
  return kids.filter((k) => k.kind === "tool").slice(-1);
}

const finiteTs = (ts) => typeof ts === "number" && Number.isFinite(ts) ? ts : null;

// The newest tool activity in an agent subtree, even after that tool settled.
export function latestAgentTool(card, children) {
  let latest = null;
  for (const kid of children?.get(card.id) ?? []) {
    if (kid.kind !== "tool") continue;
    latest = kid.detail?.type === "agent" ? latestAgentTool(kid, children) ?? kid : kid;
  }
  return latest;
}

// Each Delegated Session's newest Delegation Run carries the lifecycle controls
// (Peek, ↗ Tab, Close, Stop, Reopen): older turns are history only. A run that
// names no session (a bare dispatch) is a session of its own, so it is latest.
function latestRuns(allRuns) {
  const newest = new Map();
  for (const run of allRuns) {
    if (run.sessionId) newest.set(run.sessionId, run.id);
  }
  return new Set(allRuns.filter((run) => !run.sessionId || newest.get(run.sessionId) === run.id).map((run) => run.id));
}

// Merge the host's primary stream and the controller's dispatch-ordered runs.
// A restored run carries the Primary Agent item it was dispatched after
// (`anchorItemId`): it goes right behind that item, in dispatch order, whatever
// the clocks said across a restart. A run whose anchor is gone (or that never
// had one) still merges by time, as live runs always have.
// Same-time primary items stay ahead, even when their timestamps recur later
// in the host stream.
function orderedEvents(items, allRuns) {
  const primary = items.filter((it) => !it.parent);
  const ids = new Set(primary.map((it) => it.id));
  const anchored = new Map();
  const runs = [];
  for (const run of allRuns) {
    const anchor = run.anchorItemId;
    if (!anchor || !ids.has(anchor)) {
      runs.push(run);
      continue;
    }
    const list = anchored.get(anchor);
    if (list) list.push(run);
    else anchored.set(anchor, [run]);
  }
  const lastAt = new Map();
  for (let i = 0; i < primary.length; i++) {
    const ts = finiteTs(primary[i].ts);
    if (ts != null) lastAt.set(ts, i);
  }
  const events = [];
  let i = 0, j = 0;
  while (i < primary.length && j < runs.length) {
    const item = primary[i];
    const itemTime = finiteTs(item.ts);
    const run = runs[j];
    const runTime = finiteTs(run.ts);
    if (itemTime == null || runTime == null) {
      events.push({ kind: "item", item });
      i++;
    } else if (runTime < itemTime) {
      // If a matching primary timestamp appears later, defer this run until
      // that item is emitted so primary wins all same-millisecond ties.
      if ((lastAt.get(runTime) ?? -1) >= i) {
        events.push({ kind: "item", item });
        i++;
      } else {
        events.push({ kind: "run", run });
        j++;
      }
    } else {
      events.push({ kind: "item", item });
      i++;
    }
    // Equal-time primary records can be non-adjacent in the host stream. Keep
    // consuming primary items until its last occurrence before emitting Delegation Runs.
    while (j < runs.length && itemTime != null && finiteTs(runs[j].ts) === itemTime
      && i > (lastAt.get(itemTime) ?? -1)) {
      events.push({ kind: "run", run: runs[j++] });
    }
  }
  while (i < primary.length) events.push({ kind: "item", item: primary[i++] });
  while (j < runs.length) events.push({ kind: "run", run: runs[j++] });
  if (!anchored.size) return events;
  const merged = [];
  for (const event of events) {
    merged.push(event);
    if (event.kind !== "item") continue;
    for (const run of anchored.get(event.item.id) ?? []) merged.push({ kind: "run", run });
  }
  return merged;
}

// state: ChatState. Returns rows: {id, kind: "item"|"group"|"delegation-prompt"|"delegation-reply"|"footer"|"activity", ...},
// with `rows.children` (childrenOf) for the agent cards and `rows.hasDelegations`
// for the Primary Agent's speaker header. Delegation Runs are inserted by
// timestamp without reordering the host's primary item stream.
export function buildRows(items, state, runs = []) {
  const rows = [];
  rows.children = childrenOf(items);
  const hasDelegations = runs.length > 0;
  rows.hasDelegations = hasDelegations;
  const latest = latestRuns(runs);
  let pending = [];
  let agentPhase = null;
  const notified = new Set();
  let run = null;
  const events = runs.length ? orderedEvents(items, runs) : items;
  let lastUserItemId = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const item = event.kind === "item" ? event.item : event.kind === "run" ? null : event;
    if (item?.kind === "user" && !item.parent) {
      lastUserItemId = item.id;
      break;
    }
  }
  let currentTurnIsLatest = !lastUserItemId;
  const pushPrimary = (row) => {
    rows.push(row);
    if (run) {
      run.lastRow = row;
      run.lastRowIndex = rows.length - 1;
    }
  };
  const flushPending = () => {
    let thoughts = [];
    const flushThoughts = () => {
      if (!thoughts.length) return;
      if (thoughts.length === 1) pushPrimary({ id: thoughts[0].id, kind: "item", item: thoughts[0] });
      else pushPrimary({ id: `g-${thoughts[0].id}`, kind: "group", items: thoughts });
      thoughts = [];
    };
    for (const item of pending) {
      if (item.kind === "thinking") thoughts.push(item);
      else {
        flushThoughts();
        pushPrimary({ id: item.id, kind: "item", item });
      }
    }
    flushThoughts();
    pending = [];
  };
  const flushAgentPhase = () => {
    if (!agentPhase?.length) return;
    pushPrimary({ id: `ap-${agentPhase[0].id}`, kind: "group", items: agentPhase, agentPhase: true });
    agentPhase = null;
  };
  // Runs: from one user message to the next. The footer stays with the last
  // primary row even when a delegation card follows it in timestamp order.
  const endRun = (done) => {
    if (!run) return;
    const r = run;
    run = null;
    if (!done || !r.assistants.length) return;
    const foot = footerOf(r.assistants);
    if (!foot) return;
    const last = r.lastRow;
    if (last?.kind === "item" && last.item.kind === "assistant") last.footer = foot;
    else {
      const index = r.lastRowIndex;
      rows.splice(index < 0 || rows[index] !== last ? rows.length : index + 1, 0, {
        id: `f-${r.assistants[r.assistants.length - 1].id}`, kind: "footer", footer: foot,
      });
    }
  };
  let execution = null;
  const flushExecution = (terminal = false) => {
    if (!execution) {
      flushPending();
      return;
    }
    const tail = execution.tail;
    const last = tail.at(-1);
    const tailFailed = Boolean(last && (last.error || ["error", "aborted", "length"].includes(last.stopReason)));
    const failedTurn = currentTurnIsLatest && (state.phase === "error" || state.phase === "stopped");
    const hasFinalAnswer = terminal && last && !tailFailed && !last.streaming && !failedTurn;
    const workFailed = execution.items.some((item) => item.kind === "tool" && (item.status === "error" || item.status === "declined"));
    const workStopped = execution.items.some((item) => item.kind === "tool" && item.status === "stopped");
    const stateLabel = hasFinalAnswer ? "Completed" : tailFailed
      ? last.stopReason === "aborted" ? "Stopped" : last.stopReason === "length" ? "Stopped at the length limit" : "Failed"
      : (currentTurnIsLatest && state.phase === "error") || workFailed ? "Failed"
        : (currentTurnIsLatest && state.phase === "stopped") || workStopped || last?.stopReason === "aborted" ? "Stopped"
          : terminal ? "No final reply" : "In progress";
    const groupItems = hasFinalAnswer ? execution.items.slice(0, -tail.length) : execution.items;
    if (groupItems.length === 1 && groupItems[0].kind === "tool" && hasFinalAnswer && !workFailed) {
      pushPrimary({ id: groupItems[0].id, kind: "item", item: groupItems[0] });
      for (const assistant of tail) pushPrimary({ id: assistant.id, kind: "item", item: assistant });
      execution = null;
      return;
    }
    pushPrimary({
      id: `g-${groupItems[0].id}`, kind: "group", items: groupItems, executionGroup: true,
      executionState: stateLabel,
      progressItems: hasFinalAnswer ? [] : tailFailed
        ? [...new Set([
          [...groupItems].reverse().find((x) => x.kind === "assistant" && x.text?.trim()) ?? null,
          last,
        ].filter(Boolean))]
        : [tail.at(-1) ?? [...groupItems].reverse().find((x) => x.kind === "assistant")].filter(Boolean),
      progressItem: hasFinalAnswer ? null : tailFailed ? last : tail.at(-1) ?? [...groupItems].reverse().find((x) => x.kind === "assistant") ?? null,
      hasApproval: Boolean(state.dialog) && execution.items.some((item) => item.kind === "tool" && (item.status === "running" || item.status === "pending")),
    });
    if (hasFinalAnswer) for (const assistant of tail) pushPrimary({ id: assistant.id, kind: "item", item: assistant });
    execution = null;
  };
  const working = state.phase === "working" || state.phase === "compacting";
  for (const event of events) {
    if (hasDelegations && event.kind === "run") {
      flushPending();
      flushAgentPhase();
      flushExecution(true);
      // Two turns per run: the prompt that dispatched it and the reply it
      // streamed back, anchored side by side at the dispatch position. The
      // approval belongs to the run the host is serving (`run.dialog`).
      const run = event.run;
      const isLatest = latest.has(run.id);
      rows.push({ id: run.id, kind: "delegation-prompt", run, latest: isLatest });
      rows.push({
        id: `reply-${run.id}`, kind: "delegation-reply", run, latest: isLatest,
        dialog: run.dialog ?? null, waiting: run.waiting ?? null,
      });
      continue;
    }
    const it = runs.length ? event.item : event;
    if (it.parent) continue; // nested under its agent card
    if (it.kind === "user") {
      flushPending();
      flushAgentPhase();
      flushExecution(true);
      endRun(true);
      run = { assistants: [], lastRow: null, lastRowIndex: -1 };
      currentTurnIsLatest = !lastUserItemId || it.id === lastUserItemId;
    }
    const agent = it.kind === "tool" && it.detail?.type === "agent";
    const liveAgent = agent && working && (it.status === "running" || it.status === "pending");
    const settledAgent = agent && (it.status === "error" || it.status === "declined");
    if (liveAgent || settledAgent) {
      flushExecution(true);
      flushPending();
      (agentPhase ??= []).push(it);
      continue;
    }
    flushAgentPhase();
    // An extension's notify that repeats an earlier one word for word (a startup
    // warning again after a resume): the first one says it.
    if (it.kind === "notice" && it.source === "notify") {
      const key = `${it.level}:${it.text ?? (it.spans ?? []).map((x) => x.text).join("")}`;
      if (notified.has(key)) continue;
      notified.add(key);
    }
    if (it.kind === "assistant") {
      (run ??= { assistants: [], lastRow: null, lastRowIndex: -1 }).assistants.push(it);
      if (visible(it)) {
        if (execution) {
          execution.items.push(it);
          execution.tail.push(it);
        } else pending.push(it);
      }
      continue;
    }
    // An empty thinking placeholder never breaks the work group or leaves a blank line.
    if (it.kind === "thinking" && !it.streaming && !it.text?.trim() && it.durationMs == null) continue;
    if (!visible(it)) continue;
    if (WORK.has(it.kind)) {
      if (execution) {
        execution.items.push(it);
        execution.tail = [];
        continue;
      }
      if (it.kind === "tool") {
        execution = { items: [...pending, it], tail: [] };
        pending = [];
        continue;
      }
      pending.push(it);
      continue;
    }
    flushExecution(true);
    flushPending();
    // Once a Delegation Run exists the Primary Agent names itself: `markTurnHeads`
    // marks each turn's opening row with `speaker`; cards.js draws its header.
    pushPrimary({ id: it.id, kind: "item", item: it });
  }
  flushExecution(!working);
  flushPending();
  flushAgentPhase();
  endRun(!working);
  if (working || state.dialog) rows.push({ id: "activity", kind: "activity" });
  return markTurnHeads(rows, hasDelegations);
}

// A turn's output is headed once: the first Primary Agent row after the person's
// turn, a Delegation Run / Member Turn pair or a system notice draws the avatar
// and identity line, and every row after it in the same turn only indents to
// that content column (cards.js reads `turnHead`). A second avatar per tool
// group would read as a second speaker. The `speaker` marker (the chat has
// Delegation Runs) rides that same head, whatever kind the turn opens with.
const TURN_BOUNDARY = new Set(["delegation-prompt", "delegation-reply"]);

function markTurnHeads(rows, hasDelegations) {
  let open = false;
  for (const row of rows) {
    const kind = row.kind === "item" ? row.item.kind : row.kind;
    if (kind === "user" || kind === "notice" || TURN_BOUNDARY.has(kind)) {
      open = false;
      continue;
    }
    if (row.kind === "activity") continue;
    if (row.kind === "footer") {
      row.turnHead = false;
      continue;
    }
    row.turnHead = !open;
    if (row.turnHead && hasDelegations) row.speaker = true;
    open = true;
  }
  return rows;
}

// The run's footer: its assistant messages' model, time, tokens and cost.
function footerOf(list) {
  let ms = 0, out = 0, inp = 0, cache = 0, cost = null, model = null, any = false;
  for (const a of list) {
    if (a.streaming) return null;
    if (a.model) model = a.model;
    if (a.durationMs != null) { ms += a.durationMs; any = true; }
    if (a.usage) {
      any = true;
      out += a.usage.output ?? 0;
      inp += a.usage.input ?? 0;
      cache += (a.usage.cacheRead ?? 0) + (a.usage.cacheWrite ?? 0);
      if (a.usage.cost != null) cost = (cost ?? 0) + a.usage.cost;
    }
  }
  if (!any && !model) return null;
  return { model, ms: any ? ms : null, output: out, input: inp, cache, cost };
}

const VERB = {
  bash: ["Ran", "command"], read: ["read", "file"], edit: ["edited", "file"], write: ["wrote", "file"],
  search: ["searched", "time"], web: ["made", "web lookup"], agent: ["ran", "agent"], generic: ["called", "tool"],
};

// Which soft semantic tile a phase head wears, from what the phase did most.
const DOMINANT_ORDER = ["agent", "edit", "bash", "search", "read", "thinking", "generic"];
const DOMINANT_OF = {
  agent: "agent", edit: "edit", write: "edit", bash: "bash", search: "search", read: "read", web: "search", generic: "generic",
};

function dominantOf(counts) {
  let best = "generic";
  for (const k of DOMINANT_ORDER) {
    if ((counts[k] ?? 0) > (counts[best] ?? 0)) best = k;
  }
  return (counts[best] ?? 0) > 0 ? best : "generic";
}

// A work group's summary: "Ran 3 commands · read 2 files · edited 1 file", the
// phase's dominant kind (its PhaseTile), its span of time, and its worst status.
export function groupSummary(items) {
  const n = {};
  const counts = { agent: 0, edit: 0, bash: 0, search: 0, read: 0, thinking: 0, generic: 0 };
  const paths = { edit: new Set(), write: new Set(), read: new Set() };
  let thinking = 0, failed = false, declined = false, running = false, start = Infinity, end = 0;
  for (const it of items) {
    if (it.kind === "assistant") continue;
    start = Math.min(start, it.ts ?? Infinity);
    end = Math.max(end, (it.ts ?? 0) + (it.durationMs ?? 0));
    if (it.kind === "thinking") {
      thinking++;
      if (it.streaming || it.text?.trim()) counts.thinking++;
      if (it.streaming) running = true;
      continue;
    }
    const type = it.detail?.type ?? "generic";
    const k = VERB[type] ? type : "generic";
    if (paths[k] && it.detail?.path) paths[k].add(it.detail.path);
    n[k] = (n[k] ?? 0) + 1;
    counts[DOMINANT_OF[type] ?? "generic"]++;
    if (it.status === "error") failed = true;
    if (it.status === "declined") declined = true;
    if (it.status === "running" || it.status === "pending") running = true;
  }
  const parts = [];
  for (const k of Object.keys(VERB)) {
    if (!n[k]) continue;
    const c = paths[k]?.size || n[k];
    const [verb, noun] = VERB[k];
    parts.push(`${verb} ${c} ${noun}${c === 1 ? "" : "s"}`);
  }
  if (!parts.length && thinking) parts.push("Thought");
  let text = parts.join(" · ");
  text = text.charAt(0).toUpperCase() + text.slice(1);
  return { text, dominant: dominantOf(counts), failed, declined, running, ms: end > start && start !== Infinity ? end - start : null };
}
