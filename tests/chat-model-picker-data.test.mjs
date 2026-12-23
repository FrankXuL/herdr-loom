import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_TAB,
  FAVORITES_TAB,
  buildModelRail,
  favoriteSetFor,
  groupModelRows,
  modelFamilyOf,
  modelsForRailTab,
  normalizeFavorites,
  resolveRetainedThinking,
  shouldShowSearch,
  toggleFavorite,
} from "../mods/chat/model-picker.js";

const MF_MODELS = [
  { provider: "myflicker", id: "wanqing/deepseek-v4-1-flash-public", name: "wanqing/deepseek-v4-1-flash-public", meta: "0.5x" },
  { provider: "myflicker", id: "claude-opus-5.5", name: "Claude Opus 5.5", meta: "7.5x" },
  { provider: "myflicker", id: "gpt-6.2-sol", name: "GPT-6.2-Sol", meta: "3.5x" },
  { provider: "myflicker", id: "gemini-4-argon", name: "Gemini 4 Argon", meta: "1x" },
  { provider: "myflicker", id: "glm-5.4", name: "GLM-5.4", meta: "2.55x" },
  { provider: "myflicker", id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", meta: "3.5x" },
  { provider: "myflicker", id: "qwen-3.8-max", name: "Qwen 3.8-Max", meta: "2.25x" },
  { provider: "myflicker", id: "minimax-m4", name: "MiniMax M4", meta: "1.5x" },
];

const AGY_MODELS = [
  { provider: "antigravity", id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", meta: "Neon High → Helium High" },
  { provider: "antigravity", id: "gemini-pro-orchestrator-carbon", name: "Orchestrator (Carbon)", meta: "Carbon High → Hydrogen High" },
  { provider: "antigravity", id: "gemini-neon-high", name: "Gemini Neon High" },
  { provider: "antigravity", id: "gemini-helium-high", name: "Gemini Helium High" },
  { provider: "antigravity", id: "claude-opus-4", name: "Claude Opus 4" },
  { provider: "antigravity", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
  { provider: "antigravity", id: "gpt-5", name: "GPT-5" },
];

test("modelFamilyOf classifies MyFlicker and Antigravity model families accurately", () => {
  assert.equal(modelFamilyOf(MF_MODELS[0]).id, "deepseek");
  assert.equal(modelFamilyOf(MF_MODELS[1]).id, "claude");
  assert.equal(modelFamilyOf(MF_MODELS[2]).id, "gpt");
  assert.equal(modelFamilyOf(MF_MODELS[3]).id, "gemini");
  assert.equal(modelFamilyOf(MF_MODELS[4]).id, "glm");
  assert.equal(modelFamilyOf(MF_MODELS[5]).id, "kimi");
  assert.equal(modelFamilyOf(MF_MODELS[6]).id, "qwen");
  assert.equal(modelFamilyOf(MF_MODELS[7]).id, "minimax");

  assert.equal(modelFamilyOf(AGY_MODELS[0]).id, "orchestrator");
  assert.equal(modelFamilyOf(AGY_MODELS[2]).id, "gemini");
  assert.equal(modelFamilyOf(AGY_MODELS[4]).id, "claude");
  assert.equal(modelFamilyOf(AGY_MODELS[6]).id, "gpt");
  assert.equal(modelFamilyOf({ provider: "custom", id: "acme-1", name: "Acme 1" }).id, "other");
});

test("buildModelRail switches between family mode, provider mode, and hidden rail", () => {
  const mfRail = buildModelRail(MF_MODELS, { agentProvider: "myflicker", agentLabel: "MyFlicker" });
  assert.equal(mfRail.mode, "family");
  assert.deepEqual(
    mfRail.tabs.map((tab) => tab.id),
    [FAVORITES_TAB, ALL_TAB, "claude", "gpt", "deepseek", "gemini", "glm", "kimi", "qwen", "minimax"],
  );
  assert.equal(mfRail.tabs[1].dividerBefore, true);
  assert.equal(mfRail.tabs[2].dividerBefore, true);

  const agyRail = buildModelRail(AGY_MODELS, { agentProvider: "antigravity", agentLabel: "Antigravity" });
  assert.equal(agyRail.mode, "family");
  assert.deepEqual(
    agyRail.tabs.map((tab) => tab.id),
    [FAVORITES_TAB, ALL_TAB, "orchestrator", "claude", "gpt", "gemini"],
  );

  const piModels = [
    { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4" },
    { provider: "openai", id: "gpt-5", name: "GPT-5" },
  ];
  const piRail = buildModelRail(piModels, { agentProvider: "pi", agentLabel: "Pi", tabLabel: (p) => p.toUpperCase() });
  assert.equal(piRail.mode, "provider");
  assert.deepEqual(piRail.tabs.map((tab) => tab.id), [FAVORITES_TAB, ALL_TAB, "provider:anthropic", "provider:openai"]);

  const smallRail = buildModelRail(MF_MODELS.slice(0, 3), { agentProvider: "codex", agentLabel: "Codex" });
  assert.deepEqual(smallRail.tabs, [], "tiny single-provider catalogs hide the rail");

  const smallWithFavs = buildModelRail(MF_MODELS.slice(0, 5).map((m) => ({ ...m, id: `claude-${m.id}`, name: `Claude ${m.name}` })), {
    agentProvider: "claude",
    agentLabel: "Claude Code",
    favoriteCount: 1,
  });
  assert.deepEqual(smallWithFavs.tabs.map((t) => t.id), [FAVORITES_TAB, ALL_TAB]);
});

test("favorites normalize, toggle immutably, and filter unavailable entries without deletion", () => {
  const dirty = normalizeFavorites([
    null,
    { agent: "myflicker", provider: "myflicker", id: "glm-5.4" },
    { agent: "myflicker", provider: "myflicker", id: "glm-5.4" },
    { agent: "myflicker", provider: "", id: "bad" },
  ]);
  assert.deepEqual(dirty, [{ agent: "myflicker", provider: "myflicker", id: "glm-5.4" }]);

  let favs = toggleFavorite(dirty, { agent: "myflicker", provider: "myflicker", id: "retired-model" });
  assert.equal(favs.length, 2);
  const favSet = favoriteSetFor(favs, "myflicker");
  const visible = modelsForRailTab(MF_MODELS, FAVORITES_TAB, { mode: "family", favoriteSet: favSet });
  assert.deepEqual(visible.map((m) => m.id), ["glm-5.4"], "unavailable favorite stays hidden");
  assert.equal(favs.some((f) => f.id === "retired-model"), true, "saved favorite entry is preserved");

  favs = toggleFavorite(favs, { agent: "myflicker", provider: "myflicker", id: "glm-5.4" });
  assert.deepEqual(favs.map((f) => f.id), ["retired-model"]);
});

test("groupModelRows keeps full prefixes, orders Orchestrator first, and hides headers on single family tabs", () => {
  const all = groupModelRows(AGY_MODELS, { tabId: ALL_TAB, mode: "family" });
  assert.equal(all.showGroupHeaders, true);
  assert.equal(all.rows[0].groupId, "orchestrator");
  assert.equal(all.rows[0].label, "Orchestrator (Neon)");

  const mfAll = groupModelRows(MF_MODELS, { tabId: ALL_TAB, mode: "family" });
  const deepseekRow = mfAll.rows.find((row) => row.groupId === "deepseek");
  assert.equal(deepseekRow.label, "wanqing/deepseek-v4-1-flash-public", "preserves full model prefix");
  assert.equal(deepseekRow.meta, "0.5x");

  const filtered = modelsForRailTab(MF_MODELS, "deepseek", { mode: "family" });
  const single = groupModelRows(filtered, { tabId: "deepseek", mode: "family" });
  assert.equal(single.showGroupHeaders, false);
});

test("resolveRetainedThinking and shouldShowSearch obey catalog bounds", () => {
  assert.equal(resolveRetainedThinking("high", ["low", "medium", "high"]), "high");
  assert.equal(resolveRetainedThinking("xhigh", ["low", "high"]), null);
  assert.equal(resolveRetainedThinking("high", []), null);
  assert.equal(shouldShowSearch(4), false);
  assert.equal(shouldShowSearch(5), true);
});
