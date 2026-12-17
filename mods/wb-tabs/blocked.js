// What needs the person, for the Dock badge: every agent herdr reports blocked,
// plus the paneless sub-agents that hang under one, plus every Group Member of a
// Group Chat. A Delegated Session is a `--parent` chat host and a Group Member a
// `--no-parent` one (spec #34): neither has a pane and neither is in agents(), so
// their blocked or errored state needs the person just the same.
//
// A Group Chat's members are counted by the Group Chat itself: the chat runtime
// publishes one `blockedCount` per open group on `quartz.chat.groups` (spec #34
// 2D-2), and that aggregate is the authoritative one — it is what the group's own
// tab, the rail and the sidebar already show. A member terminal whose group is in
// that catalog is therefore never tallied here too; a member of a group the
// catalog does not know (a publish in flight, or a reaped orphan) still counts on
// its own terminal so the badge never loses a waiting person.
//
// A sub-agent or member that does have a pane is already one of agents(): it is
// counted there, never twice. The Group Chat itself is a pane and a mod, not a
// terminal: its own status is its members', so it never gets a count of its own.

const NEEDS = new Set(["blocked", "error"]);

// A member host is labelled `herdr-chat.role=group-member` and `herdr-chat.group=<groupId>`;
// Promote relabels it a host and drops the group, so it stops counting here.
const isGroupMember = (terminal) => terminal.labels?.["herdr-chat.role"] === "group-member"
  && Boolean(terminal.labels?.["herdr-chat.group"]);

/**
 * `groups`: the published Group Chat entries (the live ones), or nothing when no
 * catalog is published. One blocked member is one person waiting, whether it is
 * read from its group's aggregate or, with no catalog, from its own terminal.
 */
export function blockedCount(agents = [], terminals = [], groups = null) {
  const live = Array.isArray(groups) ? groups : null;
  const groupsWithMembers = live ? new Set(live.map((entry) => entry?.groupId).filter(Boolean)) : null;
  const agentAt = new Map((agents ?? []).filter((agent) => agent?.address).map((agent) => [agent.address, agent]));
  const terminalAt = new Map((terminals ?? []).filter((terminal) => terminal?.address).map((terminal) => [terminal.address, terminal]));
  const underAgent = (terminal) => {
    const seen = new Set([terminal.address]);
    for (let at = terminal.parent; at && !seen.has(at); at = terminalAt.get(at)?.parent ?? null) {
      if (agentAt.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  let count = 0;
  for (const agent of agentAt.values()) if (agent.status === "blocked") count++;
  for (const terminal of terminalAt.values()) {
    if (terminal.state !== "live" || agentAt.has(terminal.address)) continue;
    if (!NEEDS.has(terminal.status)) continue;
    // Its group already published the count this member is part of.
    if (isGroupMember(terminal) && groupsWithMembers?.has(terminal.labels?.["herdr-chat.group"])) continue;
    // One tally per member, whether or not it also hangs in an agent's tree.
    if (isGroupMember(terminal) || underAgent(terminal)) count++;
  }
  for (const entry of live ?? []) if (Number.isInteger(entry?.blockedCount) && entry.blockedCount > 0) count += entry.blockedCount;
  return count;
}
