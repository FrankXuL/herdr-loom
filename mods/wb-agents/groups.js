// Group Chats in the Agents sidebar (spec #34 Phase 2D-3).
//
// A Group Chat is not an agent: it has no program, no terminal and no pane of its own kind — it is
// the chat mod's pane, and the chat runtime publishes what it is doing on `quartz.chat.groups`.
// The sidebar shows it as a virtual parent row (always, while it is open) with the live warm
// unpromoted Group Members nested under it, so live resources stay observable and leak-free.
//
// Pure: the two panels read as one list, but only native agents are handed to the core's
// setAgentOrder() (its numbering is terminals), so `agentOrder` filters here rather than at the
// call site. The section order below is this sidebar's own (Done above Working, as for agents) —
// mods/wb-tabs/groups.js orders tab statuses the spec's way (Working above Done): the two views
// answer different questions. The default title and its 32-character clamp are shared
// (group-rules.js, an identical copy of mods/chat/group-rules.js).

import { GROUP_TITLE, groupDisplayTitle } from "./group-rules.js";

export const GROUP_ICON = "mods/chat/icons/providers/group.svg";
export { GROUP_TITLE };

const titled = (title) => groupDisplayTitle(title);

/**
 * One row per open Group Chat: the catalog's live entries (a closed pane's entry is stale), in the
 * shape an agent row reads — `address`, `pane`, `tab`, `space`, `space_name`, `status`, `seq` —
 * plus `group: true`, its `title`, and no `pinned` (v1 has no Pin on a Group Chat).
 * `seq` is the snapshot's `updatedAt`, so equally urgent groups sort newest first.
 */
export function groupParents(groups, panes = [], spaces = []) {
  const byPane = new Map((panes ?? []).filter((pane) => pane?.pane).map((pane) => [pane.pane, pane]));
  const spaceOfTab = new Map();
  for (const space of spaces ?? []) for (const tab of space?.tabs ?? []) spaceOfTab.set(tab.id, space);
  const out = [];
  for (const entry of Object.values(groups ?? {})) {
    if (!entry || typeof entry !== "object" || typeof entry.groupId !== "string") continue;
    const pane = byPane.get(entry.pane);
    if (!pane) continue;
    const tab = pane.tab ?? entry.tab ?? null;
    const space = spaceOfTab.get(tab) ?? null;
    out.push({
      address: entry.groupId,
      group: true,
      title: titled(entry.title),
      pane: pane.pane,
      tab,
      space: space?.id ?? entry.space ?? null,
      space_name: space?.name ?? "",
      status: entry.status,
      seq: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
      pinned: false,
      program: null,
    });
  }
  return out;
}

/**
 * A Group Chat's live, warm, unpromoted members: `herdr-chat.role=group-member` with this group's
 * `herdr-chat.group` label. Promote relabels the host a normal Chat (`role=host`, no group), and a
 * host that quit is not live — neither is a member any more.
 */
export function groupMembers(groupId, terminals = []) {
  return (terminals ?? []).filter((terminal) => terminal
    && terminal.state === "live"
    && terminal.labels?.["herdr-chat.role"] === "group-member"
    && terminal.labels?.["herdr-chat.group"] === groupId);
}

/** The terminal addresses the core may number: native agents only, never a group id. */
export function agentOrder(list = []) {
  return (list ?? []).filter((entry) => entry && !entry.group).map((entry) => entry.address);
}

/**
 * The sidebar's grouped view follows the person's own space order, not the space ids' alphabetical
 * order: agents of the first space come first. A space the caller did not hand over (a stale pane)
 * sorts last; ties keep the caller's order, so agents() order survives inside one space.
 */
export function orderBySpace(list = [], spaces = []) {
  const index = new Map((spaces ?? []).map((space, at) => [space?.id, at]));
  const rank = (entry) => index.get(entry?.space) ?? Number.MAX_SAFE_INTEGER;
  return [...(list ?? [])].sort((x, y) => rank(x) - rank(y));
}

/**
 * A Group Member's provider glyph, by the same rule wb-history's rows use: a registered provider's
 * own `icon` (a path, or a name under `mods/chat/icons/providers/`), an unregistered one's name,
 * and the terminal glyph for a provider that registered no glyph at all.
 */
const RASTER_ICON_RE = /\.(?:png|webp)$/i;
const ICON_EXT_RE = /\.(?:svg|png|webp)$/i;
const defaultProviderIconPath = (provider) => (
  provider === "myflicker"
    ? "mods/chat/icons/providers/myflicker.png"
    : `mods/chat/icons/providers/${provider}.svg`
);

export function providerIconPath(provider, registry = null) {
  const details = Array.isArray(registry) ? registry.find((item) => item?.id === provider) : null;
  if (!details || !Object.hasOwn(details, "icon")) return defaultProviderIconPath(provider);
  if (!details.icon) return "mods/chat/icons/terminal.svg";
  if (details.icon.startsWith("mods/")) return details.icon;
  return `mods/chat/icons/providers/${ICON_EXT_RE.test(details.icon) ? details.icon : `${details.icon}.svg`}`;
}

/**
 * A Group Member row's icon descriptor: the provider's glyph, tinted only when the provider record
 * opts in (`tint: true`). A record without the flag keeps its glyph's own colors.
 */
export function memberProviderIcon(provider, registry = null) {
  if (!provider) return null;
  const record = Array.isArray(registry) ? registry.find((item) => item?.id === provider) : null;
  const icon = providerIconPath(provider, registry);
  return { icon, tint: record?.tint === true && !RASTER_ICON_RE.test(icon) };
}
