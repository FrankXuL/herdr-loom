// Shared by every mod that reads a Group Chat's published rules. Each mod folder
// carries an identical copy of this file: Herdr resolves a mod's imports inside
// its own folder only (`herdr-app check` rejects "../"), so the copied module is
// how mods share code here — as mods/ide-* do with their common.js.
// tests/chat-group-rules.test.mjs keeps every copy byte-identical.
// The rules every Group Chat surface shares (spec #34 2D-2/2D-3).
//
// The chat runtime names a Group Chat, ranks its status and orders its roster by
// recency; the tab strip, the project rail, the Agents sidebar and the Chat's own
// footer must read those rules the same way. Mods can import across mod folds
// (`wb-history/history-cli.mjs` reads `chat/groups.js`), so they come from here
// rather than being repeated per surface.
//
// Pure: no herdr imports, no Node builtins.

export const GROUP_TITLE = "Group Chat";
// 32 characters is the budget a Chat already gives its own tab name (renameTab).
export const GROUP_TITLE_MAX = 32;

/** A derived title as one clamped line: whitespace collapsed, 32 characters at most. */
export function groupTitleText(text) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!line) return "";
  return line.length > GROUP_TITLE_MAX ? `${line.slice(0, GROUP_TITLE_MAX - 1).trimEnd()}…` : line;
}

/** What a Group Chat is called when nothing named it: the clamped text, else the default. */
export function groupDisplayTitle(text) {
  return groupTitleText(text) || GROUP_TITLE;
}

// Higher wins. A word the runtime never publishes counts as idle.
export const STATUS_ORDER = { idle: 0, done: 1, working: 2, blocked: 3 };
export const statusRank = (status) => STATUS_ORDER[status] ?? 0;

/** The more urgent of two statuses, `a` when they tie. */
export const moreUrgent = (a, b) => (statusRank(b) > statusRank(a) ? b : a);

// The roster's MRU order: the member addressed most recently first, the roster's
// own ordinals breaking a tie (two members never acted at the same instant).
export const byRecentActivity = (a, b) => (b?.lastActiveAt ?? 0) - (a?.lastActiveAt ?? 0) || (a?.ordinal ?? 0) - (b?.ordinal ?? 0);

// One word per member state, for every surface that names it: the footer chips,
// the Members popover, the @ menu. `cold` has no warm host yet; `closed` left the
// Group Chat.
export const MEMBER_WORD = { working: "Working", blocked: "Needs you", idle: "Idle", cold: "Cold", closed: "Closed" };
