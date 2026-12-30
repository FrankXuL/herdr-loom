// Idle agents marked unread, kept in shared "wb.agents.unread": { address: { left } }.
// Pure state logic, so tests run under Node. A marked idle agent reads as done in the
// sidebar (its priority and group counts), while Herdr's own status stays idle.
export const UNREAD_SHARED = "wb.agents.unread";

export function unreadMarks(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function isUnread(marks, address) {
  return Boolean(unreadMarks(marks)[address]);
}

// Only an idle agent can be marked; a working or newly finished one says so itself.
export function effectiveStatus(agent, marks) {
  return agent?.status === "idle" && isUnread(marks, agent.address) ? "done" : agent?.status;
}

export function markUnread(marks, address, { focused = false } = {}) {
  return { ...unreadMarks(marks), [address]: { left: !focused } };
}

export function unmark(marks, address) {
  const current = unreadMarks(marks);
  if (!current[address]) return current;
  const next = { ...current };
  delete next[address];
  return next;
}

// Drop a mark when the agent is no longer idle (it started working or finished anew), when the
// terminal is gone, or when you come back to it after being away. A mark made while the agent is
// already focused stays until you leave and return.
export function settleUnread(state, { marks, agents, terminals, focus }) {
  const current = unreadMarks(marks);
  const entries = Object.entries(current);
  if (!entries.length) return current;
  const byAddress = new Map((agents ?? []).map((a) => [a.address, a]));
  const present = new Set((terminals ?? []).filter((t) => t && (t.state === "live" || t.state === "lost")).map((t) => t.address));
  const focusedPane = focus?.pane ?? null;
  const visited = Boolean(focusedPane && state.focus && state.focus !== focusedPane);
  if (focusedPane) state.focus = focusedPane;
  let changed = false;
  const next = { ...current };
  for (const [address, mark] of entries) {
    const agent = byAddress.get(address);
    const focused = Boolean(focusedPane && (focus?.agent === address || focus?.terminal === address || (agent?.pane && agent.pane === focusedPane)));
    if (!agent && !present.has(address)) { delete next[address]; changed = true; continue; }
    if (agent && agent.status !== "idle") { delete next[address]; changed = true; continue; }
    const left = Boolean(mark?.left) || Boolean(focusedPane && !focused);
    if (visited && focused && mark?.left) { delete next[address]; changed = true; continue; }
    if (left !== Boolean(mark?.left)) { next[address] = { ...(mark && typeof mark === "object" ? mark : {}), left }; changed = true; }
  }
  return changed ? next : current;
}

const ATTENTION = { blocked: 0, done: 1 };

// Blocked agents first (longest wait first), then finished/unread replies (newest first).
export function attentionList(agents, marks) {
  const list = (agents ?? [])
    .map((a) => ({ ...a, status: effectiveStatus(a, marks) }))
    .filter((a) => a.status === "blocked" || a.status === "done");
  return list.sort((a, b) => {
    if (a.status !== b.status) return ATTENTION[a.status] - ATTENTION[b.status];
    if (a.since == null || b.since == null) return Number(a.since == null) - Number(b.since == null);
    return a.status === "blocked" ? a.since - b.since : b.since - a.since;
  });
}

// Step through the list; remember which addresses followed a reply whose unread mark clears on open.
export function nextAttention(list, current, cycle = {}) {
  const waiting = (list ?? []).filter((a) => a.status === "blocked" || a.status === "done");
  if (!waiting.length) { cycle.reply = null; cycle.following = null; return null; }
  const at = waiting.findIndex((a) => a.address === current);
  let next = at + 1;
  if (at < 0 && current && current === cycle.reply
      && (list ?? []).some((a) => a.address === current && a.status === "idle")) {
    next = waiting.findIndex((a) => cycle.following?.has(a.address));
  }
  if (next < 0 || next >= waiting.length) next = 0;
  const target = waiting[next];
  cycle.reply = target?.status === "done" ? target.address : null;
  cycle.following = cycle.reply ? new Set(waiting.slice(next + 1).map((a) => a.address)) : null;
  return target ?? null;
}

export function otherSpaceAttention(agents, marks, activeSpaceId) {
  let need = 0, done = 0;
  for (const a of agents ?? []) {
    if (a.space === activeSpaceId) continue;
    const status = effectiveStatus(a, marks);
    if (status === "blocked") need += 1;
    else if (status === "done") done += 1;
  }
  return { need, done };
}
