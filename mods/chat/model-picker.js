// Pure data and predicates for the two-level model picker (no GPUI or Herdr imports).
// Handles favorite persistence normalization, optional multi-provider scopes (Pi),
// family grouping (keeping full model names/prefixes intact and omitting long inline
// Orchestrator metadata so model rows never truncate), search threshold, and retained
// thinking level validation.

export const FAVORITES_TAB = "__favorites__";
export const ALL_TAB = "__all__";
export const SEARCH_THRESHOLD = 4;

const FAMILY_RULES = [
  {
    id: "orchestrator",
    label: "Orchestrator",
    order: 0,
    test: (id, name) => /^gemini-pro-orchestrator/i.test(id) || /^Orchestrator\b/i.test(name),
  },
  { id: "claude", label: "Claude", order: 1, test: (_id, _name, text) => /claude|opus|sonnet|haiku|fable/i.test(text) },
  { id: "gpt", label: "GPT", order: 2, test: (_id, _name, text) => /\bgpt\b|openai|codex|\bo[134]\b/i.test(text) },
  { id: "deepseek", label: "DeepSeek", order: 3, test: (_id, _name, text) => /deep\.?seek/i.test(text) },
  { id: "gemini", label: "Gemini", order: 4, test: (_id, _name, text) => /gemini|neon|carbon|helium|hydrogen|argon/i.test(text) },
  { id: "glm", label: "GLM", order: 5, test: (_id, _name, text) => /\bglm\b|chatglm/i.test(text) },
  { id: "kimi", label: "Kimi", order: 6, test: (_id, _name, text) => /kimi|moonshot/i.test(text) },
  { id: "qwen", label: "Qwen", order: 7, test: (_id, _name, text) => /qwen/i.test(text) },
  { id: "minimax", label: "MiniMax", order: 8, test: (_id, _name, text) => /minimax/i.test(text) },
];

const OTHER_FAMILY = { id: "other", label: "Other", order: 99 };

export function favoriteKey(agent, provider, id) {
  return `${agent}\u0000${provider}\u0000${id}`;
}

export function modelKey(provider, id) {
  return `${provider}/${id}`;
}

export function normalizeFavorites(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const agent = typeof entry.agent === "string" ? entry.agent.trim() : "";
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!agent || !provider || !id) continue;
    const key = favoriteKey(agent, provider, id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ agent, provider, id });
  }
  return out;
}

export function toggleFavorite(favorites, entry) {
  const list = normalizeFavorites(favorites);
  const agent = typeof entry?.agent === "string" ? entry.agent.trim() : "";
  const provider = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  const id = typeof entry?.id === "string" ? entry.id.trim() : "";
  if (!agent || !provider || !id) return list;
  const key = favoriteKey(agent, provider, id);
  const filtered = list.filter((item) => favoriteKey(item.agent, item.provider, item.id) !== key);
  return filtered.length === list.length ? [{ agent, provider, id }, ...filtered] : filtered;
}

export function favoriteSetFor(favorites, agent) {
  const set = new Set();
  for (const item of normalizeFavorites(favorites)) {
    if (item.agent === agent) set.add(modelKey(item.provider, item.id));
  }
  return set;
}

export function modelFamilyOf(model) {
  const id = String(model?.id ?? "");
  const name = String(model?.name ?? "");
  const text = `${model?.provider ?? ""} ${id} ${name}`;
  const matched = FAMILY_RULES.find((rule) => rule.test(id, name, text));
  if (!matched) return OTHER_FAMILY;
  return { id: matched.id, label: matched.label, order: matched.order };
}

export function providerScopesOf(models, tabLabel = (p) => p) {
  const list = Array.isArray(models) ? models : [];
  const providers = [...new Set(list.map((m) => m.provider).filter(Boolean))].sort();
  if (providers.length < 2) return [];
  return [
    { id: ALL_TAB, label: "All", provider: null },
    ...providers.map((provider) => ({ id: `provider:${provider}`, label: tabLabel(provider), provider })),
  ];
}

export function filterModels(models, { favoritesOnly = false, provider = null, favoriteSet = new Set() } = {}) {
  const list = Array.isArray(models) ? models : [];
  if (favoritesOnly) {
    return list.filter((m) => favoriteSet.has(modelKey(m.provider, m.id)));
  }
  if (provider) {
    return list.filter((m) => m.provider === provider);
  }
  return list;
}

export function groupModelRows(models, { favoritesOnly = false, provider = null, favoriteSet = new Set(), currentModel = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  const mapped = list.map((m, idx) => {
    const fam = modelFamilyOf(m);
    const rawMeta = m.meta ? String(m.meta) : null;
    // Keep long Orchestrator pair strings out of the inline row meta so
    // "Orchestrator (Neon)" and "Orchestrator (Carbon)" never truncate.
    const isOrchestrator = fam.id === "orchestrator";
    const detailBase = `${m.provider}/${m.id}${m.enabled === false ? " · not enabled" : ""}`;
    const detail = isOrchestrator && rawMeta ? `${detailBase} · ${rawMeta}` : detailBase;
    return {
      order: fam.order,
      idx,
      row: {
        value: modelKey(m.provider, m.id),
        label: m.name || m.id,
        detail,
        ...(!isOrchestrator && rawMeta ? { meta: rawMeta } : {}),
        groupId: fam.id,
        groupTitle: fam.label,
        favorite: favoriteSet.has(modelKey(m.provider, m.id)),
        current: Boolean(currentModel && currentModel.provider === m.provider && currentModel.id === m.id),
        m,
      },
    };
  });

  const distinctFamilies = new Set(mapped.map((entry) => entry.row.groupId));
  const showGroupHeaders = !provider && distinctFamilies.size >= 2 && (favoritesOnly || list.length > 6);

  if (showGroupHeaders) {
    mapped.sort((a, b) => a.order - b.order || a.row.groupTitle.localeCompare(b.row.groupTitle) || a.idx - b.idx);
  }

  return { rows: mapped.map((entry) => entry.row), showGroupHeaders };
}

export function resolveRetainedThinking(retained, availableLevels) {
  if (typeof retained !== "string" || !retained) return null;
  if (!Array.isArray(availableLevels) || !availableLevels.includes(retained)) return null;
  return retained;
}

export function shouldShowSearch(totalModelCount) {
  return Number(totalModelCount) > SEARCH_THRESHOLD;
}
