// Pure data and predicates for the workbench model picker (no GPUI or Herdr imports).
// Handles source/family rail classification, favorite persistence normalization,
// grouped model rows (keeping full model names/prefixes intact), search threshold,
// and retained thinking level validation.

export const FAVORITES_TAB = "__favorites__";
export const ALL_TAB = "__all__";
export const SEARCH_THRESHOLD = 4;

const FAMILY_RULES = [
  {
    id: "orchestrator",
    label: "Orchestrator",
    glyph: "orchestrator",
    order: 0,
    test: (id, name) => /^gemini-pro-orchestrator/i.test(id) || /^Orchestrator\b/i.test(name),
  },
  { id: "claude", label: "Claude", glyph: "claude", order: 1, test: (_id, _name, text) => /claude|opus|sonnet|haiku|fable/i.test(text) },
  { id: "gpt", label: "GPT", glyph: "gpt", order: 2, test: (_id, _name, text) => /\bgpt\b|openai|codex|\bo[134]\b/i.test(text) },
  { id: "deepseek", label: "DeepSeek", glyph: "DS", order: 3, test: (_id, _name, text) => /deep\.?seek/i.test(text) },
  { id: "gemini", label: "Gemini", glyph: "gemini", order: 4, test: (_id, _name, text) => /gemini|neon|carbon|helium|hydrogen|argon/i.test(text) },
  { id: "glm", label: "GLM", glyph: "GL", order: 5, test: (_id, _name, text) => /\bglm\b|chatglm/i.test(text) },
  { id: "kimi", label: "Kimi", glyph: "K", order: 6, test: (_id, _name, text) => /kimi|moonshot/i.test(text) },
  { id: "qwen", label: "Qwen", glyph: "Q", order: 7, test: (_id, _name, text) => /qwen/i.test(text) },
  { id: "minimax", label: "MiniMax", glyph: "M", order: 8, test: (_id, _name, text) => /minimax/i.test(text) },
];

const OTHER_FAMILY = { id: "other", label: "Other", glyph: "O", order: 99 };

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
  return { id: matched.id, label: matched.label, glyph: matched.glyph, order: matched.order };
}

function providerGlyphOf(provider) {
  const value = String(provider ?? "").toLowerCase();
  if (/anthropic|claude/.test(value)) return "claude";
  if (/openai|codex/.test(value)) return "gpt";
  if (/google|gemini/.test(value)) return "gemini";
  if (value === "pi") return "pi";
  const initial = value.replace(/[^a-z0-9]/g, "").slice(0, 1).toUpperCase();
  return initial || "O";
}

export function buildModelRail(models, { agentProvider = "", agentLabel = "All", favoriteCount = 0, tabLabel = (p) => p } = {}) {
  const list = Array.isArray(models) ? models : [];
  const providers = [...new Set(list.map((m) => m.provider).filter(Boolean))].sort();
  const favTab = { id: FAVORITES_TAB, label: "Favorites", glyph: "favorites", isFavorite: true };
  const allTab = { id: ALL_TAB, label: agentLabel || "All", glyph: "agent", agentProvider, isAll: true, dividerBefore: true };

  if (providers.length >= 2) {
    const providerTabs = providers.map((provider, index) => ({
      id: `provider:${provider}`,
      label: tabLabel(provider),
      glyph: providerGlyphOf(provider),
      provider,
      ...(index === 0 ? { dividerBefore: true } : {}),
    }));
    return { mode: "provider", tabs: [favTab, allTab, ...providerTabs] };
  }

  const byFamily = new Map();
  for (const model of list) {
    const fam = modelFamilyOf(model);
    if (!byFamily.has(fam.id)) byFamily.set(fam.id, fam);
  }
  const families = [...byFamily.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));

  if (list.length > 6 && families.length >= 2) {
    const familyTabs = families.map((fam, index) => ({
      id: fam.id,
      label: fam.label,
      glyph: fam.glyph,
      ...(index === 0 ? { dividerBefore: true } : {}),
    }));
    return { mode: "family", tabs: [favTab, allTab, ...familyTabs] };
  }

  if (favoriteCount > 0 && list.length > SEARCH_THRESHOLD) {
    return { mode: "family", tabs: [favTab, allTab] };
  }

  return { mode: "family", tabs: [] };
}

export function modelsForRailTab(models, tabId, { mode = "family", favoriteSet = new Set() } = {}) {
  const list = Array.isArray(models) ? models : [];
  if (tabId === FAVORITES_TAB) {
    return list.filter((m) => favoriteSet.has(modelKey(m.provider, m.id)));
  }
  if (!tabId || tabId === ALL_TAB) return list;
  if (mode === "provider") {
    const provider = tabId.startsWith("provider:") ? tabId.slice("provider:".length) : tabId;
    return list.filter((m) => m.provider === provider);
  }
  return list.filter((m) => modelFamilyOf(m).id === tabId);
}

export function groupModelRows(models, { tabId = ALL_TAB, mode = "family", tabLabel = (p) => p, favoriteSet = new Set(), currentModel = null } = {}) {
  const list = Array.isArray(models) ? models : [];
  const mapped = list.map((m, idx) => {
    const fam = modelFamilyOf(m);
    const groupId = mode === "provider" ? (m.provider ?? "other") : fam.id;
    const groupTitle = mode === "provider" ? tabLabel(m.provider ?? "Other") : fam.label;
    return {
      order: mode === "provider" ? 0 : fam.order,
      idx,
      row: {
        value: modelKey(m.provider, m.id),
        label: m.name || m.id,
        detail: `${m.provider}/${m.id}${m.enabled === false ? " · not enabled" : ""}`,
        ...(m.meta ? { meta: String(m.meta) } : {}),
        groupId,
        groupTitle,
        favorite: favoriteSet.has(modelKey(m.provider, m.id)),
        current: Boolean(currentModel && currentModel.provider === m.provider && currentModel.id === m.id),
        m,
      },
    };
  });

  const isCombinedTab = tabId === ALL_TAB || tabId === FAVORITES_TAB;
  const distinctGroups = new Set(mapped.map((entry) => entry.row.groupId));
  const showGroupHeaders = isCombinedTab && distinctGroups.size >= 2;

  if (isCombinedTab) {
    if (mode === "family") {
      mapped.sort((a, b) => a.order - b.order || a.row.groupTitle.localeCompare(b.row.groupTitle) || a.idx - b.idx);
    } else {
      const groupFirstIndex = new Map();
      for (const entry of mapped) {
        if (!groupFirstIndex.has(entry.row.groupId)) groupFirstIndex.set(entry.row.groupId, entry.idx);
      }
      mapped.sort((a, b) => groupFirstIndex.get(a.row.groupId) - groupFirstIndex.get(b.row.groupId) || a.idx - b.idx);
    }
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
