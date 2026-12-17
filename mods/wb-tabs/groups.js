// A Group Chat in the tab strip (spec #34 Phase 2D-2).
//
// wb-tabs can't read a pane's props: `panes()` lists mod panes without them (mods/chat/place.js
// says so). So a group tab is recognised from `quartz.chat.groups` — the catalog the chat runtime
// publishes — matched against the live panes. Everything here is pure, so the rules a group tab
// follows (its glyph, its title, its aggregated status, the done dot once looked at) are testable
// without a window.
//
// The status order is the spec's: blocked (a member waiting on the person, or a member's error)
// > working > done > idle. mods/wb-agents/groups.js orders the sidebar's sections its own way
// (Done above Working): the two views read differently on purpose, and mods can't share code.

export const GROUP_ICON = "mods/wb-tabs/group.svg";
export const GROUP_TITLE = "Group Chat";

// 32 characters is the budget a Chat already gives its own tab name (mods/chat/main.js renameTab).
const TITLE_MAX = 32;
const tabName = (text) => (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1).trimEnd()}…` : text);

// Higher wins. A word the runtime never publishes counts as idle.
const ORDER = { idle: 0, done: 1, working: 2, blocked: 3 };
const rank = (status) => ORDER[status] ?? 0;

/**
 * The catalog's entries whose group still has a live pane, each carrying the pane's *current* tab
 * (a moved pane left the payload's `tab` behind). A closed tab's entry is dropped here, so no
 * consumer draws a group nobody can reach.
 */
export function liveGroups(groups, panes = []) {
  const byPane = new Map((panes ?? []).filter((pane) => pane?.pane).map((pane) => [pane.pane, pane]));
  const out = [];
  for (const entry of Object.values(groups ?? {})) {
    if (!entry || typeof entry !== "object" || typeof entry.groupId !== "string") continue;
    const pane = byPane.get(entry.pane);
    if (!pane) continue;
    out.push({ ...entry, tab: pane.tab ?? entry.tab ?? null });
  }
  return out;
}

/** The live entries of one tab, in catalog order. */
export function groupTabPanes(entries = [], tabId) {
  return (entries ?? []).filter((entry) => entry?.tab === tabId);
}

/**
 * Is `tabId` a tab of Group Chats only? A group split beside an agent is *mixed*: it keeps the
 * agents' own icons (and the core's own status), which is what the person expects there.
 */
export function isGroupTab(tabId, entries = [], panes = []) {
  const mine = groupTabPanes(entries, tabId).length;
  if (!mine) return false;
  return mine === (panes ?? []).filter((pane) => pane?.tab === tabId).length;
}

/**
 * What a group tab is called. A locked rename is the person's own name and always wins; a tab the
 * person renamed by hand keeps that name over the auto-derived one; else the title the chat runtime
 * derived from the first stripped user instruction, clamped to a tab's 32 characters, else whatever
 * the tab already carries, unless that is the launcher's default or an automatic `tb<N>`.
 */
export function groupTabTitle(name, entry) {
  const title = typeof entry?.title === "string" ? entry.title.trim() : "";
  const mine = typeof name === "string" ? name.trim() : "";
  const theirs = mine && !/^tb\d+$/.test(mine) ? mine : "";
  if (entry?.titleLocked === true && title) return tabName(title);
  if (theirs && theirs !== GROUP_TITLE && theirs !== title) return tabName(theirs);
  if (title) return tabName(title);
  return theirs || GROUP_TITLE;
}

/**
 * The status a group tab shows: the most urgent of its live groups, with a `done` group counting
 * only while `unseen` holds it — a finished reply is news until its tab is looked at.
 */
export function groupTabStatus(entries = [], unseen = new Set()) {
  let top = "idle";
  for (const entry of entries ?? []) {
    const status = entry?.status === "done" && !unseen?.has?.(entry.groupId) ? "idle" : entry?.status;
    if (rank(status) > rank(top)) top = status;
  }
  return top;
}

/**
 * Keep `seen` (each group's last published status) and `unseen` (groups that finished while their
 * tab was not being looked at) up to date. A group first seen already `done` is not news: on a mod
 * reload nobody watched it finish, so every old group would otherwise raise a dot.
 */
export function noteGroups({ entries = [], activeTab = null, seen = new Map(), unseen = new Set() } = {}) {
  for (const entry of entries ?? []) {
    const was = seen.get(entry.groupId);
    if (entry.status === "done" && was !== undefined && was !== "done") unseen.add(entry.groupId);
    seen.set(entry.groupId, entry.status);
  }
  if (!activeTab) return;
  for (const entry of entries ?? []) if (entry.tab === activeTab) unseen.delete(entry.groupId);
}
