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
  if (r.executionGroup) return false;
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

// Execution history stays entirely folded except for its active approval or
// terminal output. Ordinary work groups retain their live-card behavior.
export function groupCards(r, open, children, limit = Infinity) {
  if (open) return r.items;
  if (r.delegatedProcess) return [];
  if (r.executionGroup) {
    if (r.hasApproval) {
      let approval = null;
      for (let i = r.items.length - 1; i >= 0; i--) {
        if (r.items[i].kind !== "assistant" && liveSteps(r.items[i], children).length) {
          approval = r.items[i];
          break;
        }
      }
      return approval ? [approval] : [];
    }
    if (r.executionState === "In progress" || r.executionState === "Completed") return [];
    let error = null;
    for (let i = r.items.length - 1; i >= 0; i--) {
      const item = r.items[i];
      if (item.error || (item.kind === "tool" && (item.status === "error" || item.status === "declined"))) {
        error = item;
        break;
      }
    }
    const wanted = new Set([error, r.progressItem].filter(Boolean));
    return r.items.filter((item) => wanted.has(item));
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

const PROGRESS_PHASES = new Set(["commentary"]);
const COMPLETE_REASONS = new Set(["stop", "end_turn", "settled"]);

function isProgress(item) {
  return item?.kind === "assistant" && (PROGRESS_PHASES.has(item.phase) || item.stopReason === "toolUse");
}

function isFinalAnswerItem(item) {
  return item?.kind === "assistant" && !item.streaming && !item.error && !isProgress(item)
    && !["error", "aborted", "length"].includes(item.stopReason);
}

function isProcess(item) {
  return item.kind === "tool" || item.kind === "thinking";
}

function executionProjection(items, state) {
  const byItem = new Map();
  const turns = [];
  let current = [];
  for (const item of items) {
    if (item.parent) continue;
    if (item.kind === "user") {
      if (current.length) turns.push({ items: current, latest: false });
      current = [];
    } else current.push(item);
  }
  if (current.length) turns.push({ items: current, latest: true });

  const working = state.phase === "working" || state.phase === "compacting";
  for (const turn of turns) {
    const source = turn.items.filter((item) => !(item.kind === "thinking" && !item.streaming && !item.text?.trim() && item.durationMs == null));
    const active = turn.latest && working;
    const lastToolAt = source.reduce((last, item, i) => item.kind === "tool" ? i : last, -1);
    const lastThinkingAt = source.reduce((last, item, i) => item.kind === "thinking" ? i : last, -1);
    const hasProcess = lastToolAt >= 0 || lastThinkingAt >= 0;
    const assistantItems = source.filter((item) => item.kind === "assistant" && visible(item));
    const lastAssistant = assistantItems.at(-1) ?? null;
    const stopped = turn.latest && state.phase === "stopped";
    const failed = turn.latest && state.phase === "error";
    const tailFailed = Boolean(lastAssistant
      && (lastAssistant.error || ["error", "aborted", "length"].includes(lastAssistant.stopReason)));
    const finalPhaseAt = source.findIndex((item) => item.kind === "assistant" && item.phase === "final_answer");
    const markedFinal = finalPhaseAt >= 0;
    // Thinking stays in process detail but does not split a final answer. A
    // trailing thought alone cannot complete unmarked assistant text.
    const afterTool = source.slice(lastToolAt + 1).filter((item) => item.kind === "assistant" && visible(item));
    const tailLast = afterTool.at(-1) ?? null;
    let progressAt = -1;
    for (let i = 0; i < afterTool.length; i++) if (isProgress(afterTool[i])) progressAt = i;
    const hasProgress = progressAt >= 0;
    const messageComplete = tailLast && COMPLETE_REASONS.has(tailLast.stopReason);
    const terminal = !turn.latest || !working;
    const tailAssistantAt = tailLast ? source.lastIndexOf(tailLast) : -1;
    const tailAfterThinking = tailAssistantAt > lastThinkingAt;
    const streamingThinkingAfterTail = tailAssistantAt >= 0
      && source.slice(tailAssistantAt + 1).some((item) => item.kind === "thinking" && item.streaming);
    const explicitTail = markedFinal ? source.slice(finalPhaseAt).filter((item) => item.kind === "assistant" && visible(item)) : [];
    const explicitTailLast = explicitTail.at(-1) ?? null;
    const explicitTailHasProgress = explicitTail.some(isProgress);
    const explicitFinalReady = isFinalAnswerItem(explicitTailLast) && !explicitTailHasProgress;
    const inferredFinalReady = isFinalAnswerItem(tailLast)
      && ((messageComplete && (tailAfterThinking || (terminal && !streamingThinkingAfterTail)))
        || (terminal && (hasProcess || hasProgress) && tailAfterThinking));
    const hasFinalAnswer = Boolean(!failed && !stopped && (markedFinal ? explicitFinalReady : inferredFinalReady));
    const finalTail = markedFinal ? explicitTail : afterTool.slice(progressAt + 1);
    const finalSet = new Set(hasFinalAnswer ? finalTail.filter(isFinalAnswerItem) : []);
    const groupItems = source.filter((item) => {
      if (finalSet.has(item) || !visible(item)) return false;
      return isProcess(item) || item.kind === "assistant";
    });
    const explicitProgress = groupItems.some(isProgress);
    const precedingFinalProgress = markedFinal && finalPhaseAt > 0;
    const activeAssistantProgress = active && groupItems.some((item) => item.kind === "assistant");
    const terminalInterruptedOutput = terminal && (stopped || failed || tailFailed);
    if (!groupItems.length || (!hasProcess && !explicitProgress && !precedingFinalProgress
      && !activeAssistantProgress && !(terminalInterruptedOutput && groupItems.some((item) => item.kind === "assistant")))) continue;

    let recentAssistant = null, errorItem = null;
    for (const item of groupItems) {
      if (item.kind === "assistant" && item.text?.trim()) recentAssistant = item;
      if (item.error || (item.kind === "tool" && (item.status === "error" || item.status === "declined"))) errorItem = item;
    }
    const stoppedOutput = lastAssistant && ["aborted", "length"].includes(lastAssistant.stopReason);
    const progressItem = hasFinalAnswer ? null : recentAssistant ?? errorItem ?? null;
    const workFailed = groupItems.some((item) => item.kind === "tool" && (item.status === "error" || item.status === "declined"));
    const workStopped = groupItems.some((item) => item.kind === "tool" && item.status === "stopped");
    const executionState = hasFinalAnswer ? "Completed"
      : stopped || stoppedOutput ? "Stopped"
        : failed || tailFailed ? "Failed"
          : active ? "In progress"
            : workStopped ? "Stopped"
              : workFailed ? "Failed" : "No final reply";
    const row = {
      id: `g-${groupItems[0].id}`, kind: "group", items: groupItems, executionGroup: true,
      executionState, progressItem,
      hasApproval: Boolean(turn.latest && state.dialog)
        && groupItems.some((item) => item.kind === "tool" && (item.status === "running" || item.status === "pending")),
    };
    for (let i = 0; i < groupItems.length; i++) byItem.set(groupItems[i], { row, start: i === 0 });
  }
  return byItem;
}

// Process items belong to another host, whose item IDs can collide with this
// Chat or with another Delegated Session. Namespace both IDs and parent links.
function delegationProcess(run) {
  if (!Array.isArray(run.processItems) || !run.processItems.length) return null;
  const prefix = `delegated:${encodeURIComponent(run.id)}:`;
  const active = run.status === "starting" || run.status === "running";
  const items = run.processItems.filter((item) => ["assistant", "thinking", "tool"].includes(item.kind)).map((item) => ({ ...item, id: prefix + item.id,
    ...(item.parent ? { parent: prefix + item.parent } : {}),
    ...(!active && item.streaming ? { streaming: false } : {}),
    ...(!active && item.kind === "tool" && ["running", "pending"].includes(item.status) ? { status: "stopped" } : {}),
  }));
  const phase = active ? "working" : run.status === "failed" ? "error" : run.status === "stopped" ? "stopped" : "idle";
  const projection = executionProjection(items, { phase, dialog: null });
  const first = items.find((item) => projection.get(item)?.start);
  const projected = first && projection.get(first)?.row;
  if (!projected) return null;
  const displayed = active ? run.streamText : run.noFinalReply ? run.partial : run.result;
  const displayedIds = new Set();
  if (typeof displayed === "string" && displayed.trim()) {
    const tail = [];
    let remaining = displayed;
    for (let i = projected.items.length - 1; i >= 0; i--) {
      const item = projected.items[i];
      if (item.kind === "tool") break;
      if (item.kind !== "assistant" || !item.text?.trim()) continue;
      if (!remaining.endsWith(item.text)) break;
      tail.push(item);
      remaining = remaining.slice(0, -item.text.length);
      if (!remaining) {
        for (const entry of tail) displayedIds.add(entry.id);
        break;
      }
      if (!remaining.endsWith("\n\n")) break;
      remaining = remaining.slice(0, -2);
    }
  }
  const processItems = projected.items.filter((item) => !displayedIds.has(item.id));
  if (!processItems.length) return null;
  return { ...projected, id: `g-delegated:${encodeURIComponent(run.id)}`, items: processItems,
    children: childrenOf(items), delegatedProcess: true, hasApproval: false, progressItem: null };
}

// state: ChatState. Returns rows: {id, kind: "item"|"group"|"delegation-prompt"|"delegation-reply"|"footer"|"activity", ...},
// with `rows.children` (childrenOf) for the agent cards and `rows.hasDelegations`
// for the Primary Agent's speaker header. Delegation Runs are inserted by
// timestamp without reordering the host's primary item stream.
export function buildRows(items, state, runs = []) {
  const rows = [];
  rows.children = childrenOf(items);
  const hasDelegations = runs.length > 0;
  const projectedItems = executionProjection(items, state);
  rows.hasDelegations = hasDelegations;
  const latest = latestRuns(runs);
  const notified = new Set();
  let run = null;
  const events = runs.length ? orderedEvents(items, runs) : items;
  const pushPrimary = (row) => {
    rows.push(row);
    if (run) {
      run.lastRow = row;
      run.lastRowIndex = rows.length - 1;
    }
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
  const working = state.phase === "working" || state.phase === "compacting";
  for (const event of events) {
    if (hasDelegations && event.kind === "run") {
      // Two turns per run: the prompt that dispatched it and the reply it
      // streamed back, anchored side by side at the dispatch position. The
      // approval belongs to the run the host is serving (`run.dialog`).
      const run = event.run;
      const isLatest = latest.has(run.id);
      rows.push({ id: run.id, kind: "delegation-prompt", run, latest: isLatest });
      rows.push({
        id: `reply-${run.id}`, kind: "delegation-reply", run, latest: isLatest,
        dialog: run.dialog ?? null, waiting: run.waiting ?? null,
        processGroup: delegationProcess(run),
      });
      continue;
    }
    const it = runs.length ? event.item : event;
    if (it.parent) continue; // nested under its agent card
    if (it.kind === "user") {
      endRun(true);
      run = { assistants: [], lastRow: null, lastRowIndex: -1 };
    }
    if (it.kind === "assistant") (run ??= { assistants: [], lastRow: null, lastRowIndex: -1 }).assistants.push(it);
    const projected = projectedItems.get(it);
    if (projected) {
      if (projected.start) pushPrimary(projected.row);
      continue;
    }
    // An extension's notify that repeats an earlier one word for word (a startup
    // warning again after a resume): the first one says it.
    if (it.kind === "notice" && it.source === "notify") {
      const key = `${it.level}:${it.text ?? (it.spans ?? []).map((x) => x.text).join("")}`;
      if (notified.has(key)) continue;
      notified.add(key);
    }
    if (it.kind === "assistant") {
      if (visible(it)) pushPrimary({ id: it.id, kind: "item", item: it });
      continue;
    }
    // An empty thinking placeholder never breaks the work group or leaves a blank line.
    if (it.kind === "thinking" && !it.streaming && !it.text?.trim() && it.durationMs == null) continue;
    if (!visible(it)) continue;
    // Once a Delegation Run exists the Primary Agent names itself: `markTurnHeads`
    // marks each turn's opening row with `speaker`; cards.js draws its header.
    pushPrimary({ id: it.id, kind: "item", item: it });
  }
  endRun(!working);
  const hasLiveProgress = rows.some((row) => row.executionGroup && row.executionState === "In progress" && row.progressItem);
  if ((working || state.dialog) && (state.phase === "compacting" || state.dialog || !hasLiveProgress)) {
    rows.push({ id: "activity", kind: "activity" });
  }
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
