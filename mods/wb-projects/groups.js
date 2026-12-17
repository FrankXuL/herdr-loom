// The project rail's space dot, with Group Chats in it (spec #34 Phase 2D-2).
//
// A space's own status comes from the core (its agents). A Group Chat is not an agent and has no
// program, so its status is published separately on `quartz.chat.groups`; the rail shows the more
// urgent of the two. The order is the spec's (blocked > working > done > idle), the same one
// mods/wb-tabs/groups.js aggregates tab statuses with — mods can't share code, so it is repeated.

const ORDER = { idle: 0, done: 1, working: 2, blocked: 3 };
const rank = (status) => ORDER[status] ?? 0;
const moreUrgent = (a, b) => (rank(b) > rank(a) ? b : a);

/**
 * The most urgent Group Chat whose pane is in `space` (its tab belongs to the space), or null.
 * Entries whose pane is gone are ignored: the payload outlives a closed tab.
 */
export function spaceGroupStatus(space, groups, panes = []) {
  if (!space) return null;
  const byPane = new Map((panes ?? []).filter((pane) => pane?.pane).map((pane) => [pane.pane, pane]));
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  let top = null;
  for (const entry of Object.values(groups ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    const pane = byPane.get(entry.pane);
    if (!pane || !tabs.has(pane.tab)) continue;
    top = top == null ? entry.status : moreUrgent(top, entry.status);
  }
  return top;
}

/** What the rail's dot shows for `space`: its own status, or its Group Chats' if more urgent. */
export function spaceDotStatus(space, groups, panes = []) {
  if (!space) return null;
  const group = spaceGroupStatus(space, groups, panes);
  if (group == null) return space.status ?? null;
  return moreUrgent(space.status ?? "idle", group);
}
