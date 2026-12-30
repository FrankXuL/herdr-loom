import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { AGENT_SCOPES, agentSearchText, matchesTerms, normalizeScope, queryTerms, scopeAgents } from "../mods/wb-agents/filter.js";

const agent = (address, overrides = {}) => ({
  address, space: "s1", space_name: "loom", status: "working", program: { name: "Claude Code" }, app: "claude-code", ...overrides,
});

test("scope defaults to all spaces and filters to the active space when asked", () => {
  assert.deepEqual(AGENT_SCOPES, ["all", "space"]);
  assert.equal(normalizeScope(undefined), "all");
  assert.equal(normalizeScope("bogus"), "all");
  assert.equal(normalizeScope("space"), "space");
  const list = [agent("a", { space: "s1" }), agent("b", { space: "s2" }), agent("c", { space: "s1" })];
  assert.equal(scopeAgents(list, "all", "s1").length, 3);
  assert.deepEqual(scopeAgents(list, "space", "s1").map((a) => a.address), ["a", "c"]);
  assert.deepEqual(scopeAgents(list, "space", "missing"), []);
});

test("search terms match words in any order across title, space, machine and status", () => {
  assert.deepEqual(queryTerms("  Auth   work "), ["auth", "work"]);
  assert.equal(matchesTerms("Fix auth work", []), true);
  assert.equal(matchesTerms("Fix auth work", ["auth", "work"]), true);
  assert.equal(matchesTerms("Fix auth work", ["auth", "missing"]), false);
  const text = agentSearchText({
    agent: agent("vps/t7", { space_name: "billing", status: "blocked" }),
    label: "Fix auth work",
    machine: "vps",
    status: "blocked",
  });
  assert.equal(matchesTerms(text, ["vps", "auth"]), true);
  assert.equal(matchesTerms(text, ["billing", "blocked"]), true);
  assert.equal(matchesTerms(text, ["claude"]), true);
});

test("the sidebar header carries search, scope buttons and the other-spaces bar", async () => {
  const source = await readFile(new URL("../mods/wb-agents/main.js", import.meta.url), "utf8");
  assert.match(source, /this\.scope = normalizeScope\(localStorage\.getItem\("agents\.scope"\)\)/, "scope defaults to all spaces");
  assert.match(source, /this\.search = InputState\.new\(\{ placeholder: "Filter agents…" \}\)/);
  assert.match(source, /scopeAgents\(list, this\.scope, activeSpace\?\.id \?\? null\)/);
  assert.match(source, /agents-search/);
  assert.match(source, /ag-scope-\$\{scope\}/);
  assert.match(source, /agents-other-spaces/);
  assert.match(source, /otherSpaceAttention\(rawAgents, unread, activeSpace\?\.id \?\? null\)/);
  assert.match(source, /matchesTerms\(agentSearchText\(/, "search uses the shared matcher");
  assert.match(source, /taskName = more \?\?/, "rows lead with the task name");
});
