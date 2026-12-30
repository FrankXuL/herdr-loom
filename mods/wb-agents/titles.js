// Shared display-title rules for Herdr Loom's tabs, agents, pane headers and spaces.
// Every mod that draws one of them carries an identical copy of this file
// (tests/wb-tabs-title.test.mjs checks the copies match).

export const MAX_TITLE = 48;

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
export const cleanTitle = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[\u270B\u23F3]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").replace(/\s+/g, " ").trim();

const basename = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "~";
const pathLike = (raw) => /^[~/]|^[A-Za-z]:\\/.test((raw ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
const clamp = (text) => (text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text);

// A title that says something: not the program's own name, not a path, not user@host.
export function tellingTitle(pane, known = null) {
  const raw = (pane?.title ?? "").trim();
  const live = raw && !pathLike(raw) && !raw.includes("@") ? cleanTitle(raw) : "";
  const prog = pane?.program;
  const telling = live && live !== prog?.name && live.toLowerCase() !== prog?.key
    && live !== pane?.terminal && live !== pane?.address;
  if (telling) return clamp(live);
  // Antigravity (agy) does not emit a terminal title; its session record names the conversation.
  const reported = known?.[pane?.terminal] ?? known?.[pane?.address] ?? known?.[pane?.pane] ?? null;
  if (typeof reported === "string" && reported.trim()) return clamp(cleanTitle(reported));
  return null;
}

// The lead pane of a tab: its agent pane, else the focused one, else its first terminal pane.
export function leadPane(tab, panes = []) {
  const mine = (panes ?? []).filter((p) => p?.tab === tab?.id && p?.terminal);
  return mine.find((p) => p.program?.agent) ?? mine.find((p) => p.focused) ?? mine[0] ?? null;
}

// A pane's own title: its live agent title, else a program by its name, else a shell's folder.
export function leadTitle(pane, known = null) {
  const live = tellingTitle(pane, known);
  if (live) return live;
  const prog = pane?.program;
  if (prog && !prog.shell && prog.key !== "program") return prog.name || null;
  if (pane?.cwd) return basename(pane.cwd);
  return null;
}

// `tab` keeps a name a person gave it; otherwise a telling live title wins, then the
// program name (never for a shell), then the shell's folder, then the tab's own name.
export function tabTitle(tab, panes = [], known = null) {
  if (!tab) return "";
  if (tab.named) return tab.name;
  const lead = leadPane(tab, panes);
  if (!lead) return tab.name;
  return paneTitle(tab, lead, known);
}

// The same rule where the caller already holds the lead pane (an agent row or a pane header).
export function paneTitle(tab, lead, known = null) {
  if (!tab) return tellingTitle(lead, known) ?? lead?.program?.name ?? "";
  if (tab.named) return tab.name;
  const live = tellingTitle(lead, known);
  if (live) return live;
  const prog = lead?.program;
  if (prog && !prog.shell && prog.key !== "program") return prog.name || tab.name;
  if (lead?.cwd) return basename(lead.cwd);
  return tab.name;
}

// A space nobody renamed follows its active tab's automatic title; a number alone says nothing.
export function spaceTitle(space, panes = [], known = null) {
  if (!space) return "";
  if (space.named) return space.name;
  const active = (space.tabs ?? []).find((tab) => tab.active);
  if (!active) return space.name;
  const title = tabTitle(active, panes, known);
  return !title || /^(?:\d+|tb\d+)$/.test(title) ? space.name : title;
}
