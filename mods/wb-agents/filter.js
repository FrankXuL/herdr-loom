// Search and scope helpers for the Agents sidebar. Pure, so tests run under Node.
export const AGENT_SCOPES = ["all", "space"];

export function normalizeScope(value) {
  return value === "space" ? "space" : "all";
}

export function queryTerms(query) {
  return String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(text, terms) {
  if (!terms?.length) return true;
  const haystack = String(text ?? "").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function scopeAgents(list, scope, activeSpaceId) {
  if (normalizeScope(scope) !== "space") return list ?? [];
  return (list ?? []).filter((a) => a?.space === activeSpaceId);
}

export function agentSearchText({ agent, label = "", machine = null, status = null }) {
  return [label, agent?.space_name, machine, status ?? agent?.status, agent?.program?.name, agent?.app, agent?.address].filter(Boolean).join(" ");
}
