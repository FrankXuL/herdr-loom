import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_TAB,
  favoriteSetFor,
  filterModels,
  groupModelRows,
  modelFamilyOf,
  normalizeFavorites,
  providerScopesOf,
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
  { provider: "antigravity", id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", meta: "Neon (High) → Helium (High)" },
  { provider: "antigravity", id: "gemini-pro-orchestrator-carbon", name: "Orchestrator (Carbon)", meta: "Carbon (High) → Hydrogen (High)" },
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

test("providerScopesOf returns scopes only for multi-provider catalogs", () => {
  assert.deepEqual(providerScopesOf(MF_MODELS), []);
  assert.deepEqual(providerScopesOf(AGY_MODELS), []);
  const piModels = [
    { provider: "openai", id: "gpt-5", name: "GPT-5" },
    { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet 4" },
  ];
  assert.deepEqual(
    providerScopesOf(piModels, (p) => p.toUpperCase()),
    [
      { id: ALL_TAB, label: "All", provider: null },
      { id: "provider:anthropic", label: "ANTHROPIC", provider: "anthropic" },
      { id: "provider:openai", label: "OPENAI", provider: "openai" },
    ],
  );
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
  const visible = filterModels(MF_MODELS, { favoritesOnly: true, favoriteSet: favSet });
  assert.deepEqual(visible.map((m) => m.id), ["glm-5.4"], "unavailable favorite stays hidden");
  assert.equal(favs.some((f) => f.id === "retired-model"), true, "saved favorite entry is preserved");

  favs = toggleFavorite(favs, { agent: "myflicker", provider: "myflicker", id: "glm-5.4" });
  assert.deepEqual(favs.map((f) => f.id), ["retired-model"]);
});

test("groupModelRows omits long inline Orchestrator meta, preserves full prefixes, and orders Orchestrator first", () => {
  const agy = groupModelRows(AGY_MODELS);
  assert.equal(agy.showGroupHeaders, true);
  assert.equal(agy.rows[0].groupId, "orchestrator");
  assert.equal(agy.rows[0].label, "Orchestrator (Neon)");
  assert.equal(agy.rows[0].meta, undefined, "long pair string stays out of inline meta so model name never truncates");
  assert.match(agy.rows[0].detail, /Neon \(High\) → Helium \(High\)/, "pair string stays available in tooltip detail");
  assert.equal(agy.rows[1].label, "Orchestrator (Carbon)");
  assert.equal(agy.rows[1].meta, undefined);

  const mf = groupModelRows(MF_MODELS);
  assert.equal(mf.showGroupHeaders, true);
  const deepseekRow = mf.rows.find((row) => row.groupId === "deepseek");
  assert.equal(deepseekRow.label, "wanqing/deepseek-v4-1-flash-public", "preserves full model prefix");
  assert.equal(deepseekRow.meta, "0.5x", "concise ratio meta remains visible");

  const filtered = filterModels(AGY_MODELS, { provider: "antigravity" });
  assert.equal(groupModelRows(filtered, { provider: "antigravity" }).showGroupHeaders, false);
});

test("resolveRetainedThinking and shouldShowSearch obey catalog bounds", () => {
  assert.equal(resolveRetainedThinking("high", ["low", "medium", "high"]), "high");
  assert.equal(resolveRetainedThinking("xhigh", ["low", "high"]), null);
  assert.equal(resolveRetainedThinking("high", []), null);
  assert.equal(shouldShowSearch(4), false);
  assert.equal(shouldShowSearch(5), true);
});
