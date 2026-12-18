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
// (Done above Working): the two views read differently on purpose. The status order itself,
// the tab's 32-character name budget and the default title come from group-rules.js, an
// identical copy of mods/chat/group-rules.js (a mod may only import its own folder).

import { GROUP_TITLE, groupTitleText, statusRank } from "./group-rules.js";

// The dedicated group glyph lives in the always-installed chat mod, so the launcher,
// tab strip, sidebar and history all draw the same file.
export const GROUP_ICON = "mods/chat/icons/providers/group.svg";
export { GROUP_TITLE };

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
  if (entry?.titleLocked === true && title) return groupTitleText(title);
  if (theirs && theirs !== GROUP_TITLE && theirs !== title) return groupTitleText(theirs);
  if (title) return groupTitleText(title);
  return theirs || GROUP_TITLE;
}

/**
 * The status a group tab shows: the most urgent of its live groups, with a `done` group counting
 * only while `unseen` holds it — a finished reply is news until its tab is looked at.
 */
export function groupTabStatus(entries = [], unseen = new Set()) {
  let top = "idle";
  for (const entry of entries ?? []) {
    // Only a Group Chat's own finished status is gated by "unseen"; a native
    // agent tab in the same split keeps its done.
    const gated = entry?.groupId != null && entry.status === "done" && !unseen?.has?.(entry.groupId);
    const status = gated ? "idle" : entry?.status;
    if (statusRank(status) > statusRank(top)) top = status;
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
