import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { findMatches } from "../mods/chat/find.js";
import { buildRows, cardLive, defaultOpen, groupCards, groupSummary, latestAgentTool } from "../mods/chat/rows.js";
import { commandChips, fileTarget, latestActionLabel, searchChips, stepLabel } from "../mods/chat/tool-format.js";
import { allNodes, allText, fakeElement, loadCards } from "./helpers/chat-cards-fixture.mjs";

const state = (phase = "idle") => ({ phase, dialog: null });
const tool = (id, ts, status = "done", extra = {}) => ({
  id, kind: "tool", ts, name: "agent", title: id, status,
  detail: { type: "agent", description: `Task ${id}`, agentType: "spawnAgent" },
  ...extra,
});

test("running, failed, and completed agent records share the folded execution row and remain reviewable", () => {
  const items = [
    { id: "user", kind: "user", ts: 1, text: "Review" },
    { id: "before", kind: "tool", ts: 2, status: "done", title: "Read" },
    tool("active", 3, "running"),
    tool("cancelled", 4, "declined"),
    { id: "step", kind: "tool", parent: "active", ts: 5, status: "running", title: "Search parser callers" },
    { id: "after", kind: "tool", ts: 7, status: "done", title: "Edit" },
    tool("completed", 8, "done"),
    { id: "answer", kind: "assistant", ts: 9, text: "Done" },
  ];
  const rows = buildRows([
    ...items,
  ], state("working"), [
    { id: "dispatch", ts: 6, provider: "codex", status: "running" },
  ]);

  assert.deepEqual(rows.map(({ id, kind }) => [id, kind]), [
    ["user", "item"], ["g-before", "group"], ["dispatch", "delegation-prompt"], ["reply-dispatch", "delegation-reply"],
  ]);
  const execution = rows.find((row) => row.executionGroup);
  assert.deepEqual(execution.items.map(({ id }) => id), ["before", "active", "cancelled", "after", "completed", "answer"],
    "tool and agent records share one execution row in chronological order");
  assert.equal(execution.executionState, "In progress");
  assert.equal(defaultOpen(execution), false, "active and failed agents do not expand the complete run by default");
  assert.deepEqual(groupCards(execution, false, rows.children), [], "folded running work has one progress summary, not full cards");
  assert.equal(rows.children.get("active")[0].id, "step", "nested host events stay attached to the agent card");
  assert.deepEqual(groupCards(execution, true, rows.children).map(({ id }) => id),
    ["before", "active", "cancelled", "after", "completed", "answer"], "opening the group restores every process and progress item");
  let toggled = null;
  const folded = cards.row(execution, agentRenderContext({ children: rows.children, toggle: (id) => { toggled = id; } }));
  const foldHead = allNodes(folded).find((node) => node.idValue === `grp-${execution.id}`);
  foldHead.click({}, { stop_propagation() {} });
  assert.equal(toggled, execution.id, "clicking the folded execution header opens the historical process row");
  const expanded = cards.row(execution, agentRenderContext({
    open: true, children: rows.children, expanded: new Set(["kids:active"]),
  }));
  assert.match(allText(expanded), /Search parser callers/, "opened execution preserves the active agent's child detail");
  assert.equal(rows.flatMap((row) => row.kind === "group" ? row.items : row.kind === "item" ? [row.item] : [])
    .filter((item) => item.id === "answer").length, 1, "the answer is rendered once inside its execution group");
  const match = findMatches("search parser", items, rows).find((hit) => hit.itemId === "step");
  assert.equal(match.rowId, "g-before", "chat.find keeps the nested match anchored to the visible execution row");
  assert.deepEqual(match.expandKeys, ["g-before", "kids:active"], "finding an agent child opens its execution and agent cards");
});

test("twenty-five active agents share one folded execution row alongside timestamped delegations", () => {
  const agents = Array.from({ length: 25 }, (_, i) => tool(`agent-${i + 1}`, 10 + i, "running"));
  const rows = buildRows([
    { id: "user", kind: "user", ts: 1, text: "Parallel review" },
    ...agents,
    { id: "answer", kind: "assistant", ts: 50, text: "Done" },
  ], state("working"), [
    { id: "delegate-1", ts: 40, provider: "codex", status: "running" },
  ]);

  assert.deepEqual(rows.map(({ id, kind }) => [id, kind]), [
    ["user", "item"], ["g-agent-1", "group"], ["delegate-1", "delegation-prompt"], ["reply-delegate-1", "delegation-reply"],
  ]);
  const execution = rows[1];
  assert.equal(execution.executionGroup, true);
  assert.equal(execution.executionState, "In progress");
  assert.deepEqual(execution.items.map(({ id }) => id), [...agents.map(({ id }) => id), "answer"]);
  assert.deepEqual(groupCards(execution, false, rows.children), [], "25 live agents do not expand or duplicate progress cards");
  assert.ok(rows.indexOf(execution) < rows.findIndex((row) => row.kind === "delegation-prompt"),
    "the primary process row stays at its first dispatch position before the Delegation Run");
});

test("interleaved child user messages do not split the parent agent execution row or settle its turn", () => {
  const agents = Array.from({ length: 25 }, (_, i) => tool(`agent-${i + 1}`, 10 + i, "running"));
  const rows = buildRows([
    { id: "user", kind: "user", ts: 1, text: "Parallel review" },
    { id: "assistant-progress", kind: "assistant", ts: 2, text: "I will ask the agents.", model: "Codex", durationMs: 125 },
    ...agents.slice(0, 12),
    { id: "agent-message", kind: "user", parent: "agent-1", ts: 30, text: "Please inspect the parser callers." },
    ...agents.slice(12),
  ], state("working"));

  const executions = rows.filter((row) => row.executionGroup);
  assert.equal(executions.length, 1, "the child thread's user message does not split the 25-agent execution row");
  assert.deepEqual(executions[0].items.map(({ id }) => id), ["assistant-progress", ...agents.map(({ id }) => id)]);
  assert.equal(rows.children.get("agent-1")[0].id, "agent-message", "child user records remain nested on their agent parent");
  assert.equal(rows.some((row) => row.kind === "footer"), false, "a child message does not settle the parent turn early");
  assert.deepEqual(rows.map(({ id, kind }) => [id, kind]), [
    ["user", "item"], ["g-assistant-progress", "group"],
  ]);
});

const richBlocks = [];
const cards = loadCards({
  alpha: () => "#000000",
  duration: (ms) => `${ms}ms`,
  typedText: String,
  unwrapHc: (value) => value,
  blocks: (it) => { richBlocks.push(it); return fakeElement().child(`rich-blocks:${it.id}`); },
  markdown: (id, text) => fakeElement().child(`markdown:${text}`),
  outputBox: () => fakeElement(),
  textDiff: () => fakeElement(),
  SPACE: { slot: 20, slotGap: 4, card: 6, lineH: 22 },
}, ["row", "delegationReply"]);

function agentRenderContext({ open = false, children = new Map(), expanded = new Set(), toggle = () => {} } = {}) {
  const t = {
    border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee",
    working: "#0a0", ansi1: "#f00", ansi2: "#0a0", blocked: "#aa0", accent: "#00f", background: "#fff",
    solid: "#111", solid_foreground: "#fff", input: "#ccc",
  };
  return {
    t, mono: "mono", expanded, full: new Map(), children, now: 20_000, colW: 620,
    provider: "codex", providerLabel: "Codex", groupOpen: () => open, groupAnim: () => null,
    groupMeasured() {}, groupWell: () => null, groupWellMeasured() {}, groupWheel() {}, toggle,
    agentStepsWell: () => null, agentStepsMeasured() {}, agentStepsWheel() {},
    toolBodyWell: () => null, toolBodyMeasured() {}, toolBodyWheel() {}, modelName: String,
  };
}

test("the live agent phase and an expanded active agent keep long lists scrollable", () => {
  const phaseWellState = { top: 120, contentH: 600, follow: true, active: true };
  const stepWellState = { top: 40, contentH: 600, follow: true, active: true };
  const agent = tool("research", 1000, "running", {
    detail: { type: "agent", description: "Inspect the parser", agentType: "explorer" },
  });
  agent.args = '{"tool":"spawnAgent"}';
  agent.durationMs = 1200;
  const children = new Map([[agent.id, [
    { id: "read-step", kind: "tool", status: "done", title: "Read src/parser.js" },
    { id: "search-step", kind: "tool", status: "running", title: "Search parser callers" },
    tool("nested-agent", 1500, "done", { title: "Review helpers", detail: { type: "agent", description: "Review helpers" } }),
  ]], ["nested-agent", [
    { id: "last-step", kind: "tool", status: "done", title: "Read the newest file" },
  ]]]);
  const context = (expanded) => ({
    t: { border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", working: "#0a0", ansi1: "#f00", ansi2: "#0a0", blocked: "#aa0", accent: "#00f" },
    mono: "mono", expanded, full: new Map(), children, line: "#ddd", now: 2200, colW: 500,
    groupOpen: () => true, groupAnim: () => null, groupMeasured() {}, toggle() {},
    groupWell() { return phaseWellState; }, groupWellMeasured() {}, groupWheel() {},
    agentStepsWell() { return stepWellState; }, agentStepsMeasured() {}, agentStepsWheel() {},
    toolBodyWell() { return null; }, toolBodyMeasured() {}, toolBodyWheel() {},
  });

  const phase = cards.row({ id: "ap-research", kind: "group", items: [agent], agentPhase: true }, context(new Set()));
  const phaseNodes = allNodes(phase);
  const phaseWell = phaseNodes.find((node) => node._id === "agent-phase-ap-research-well");
  const phaseBody = phaseNodes.find((node) => node._id === "agent-phase-body-ap-research");
  assert.ok(phaseWell && phaseBody, "running agents render inside their own bounded phase well");
  assert.equal(phaseWell._props.h?.[0], 260);
  assert.ok("overflow_hidden" in phaseWell._props);
  assert.ok("on_scroll_wheel" in phaseWell._props);
  assert.deepEqual(phaseBody._props.top, [-120]);
  assert.ok(phaseNodes.some((node) => node._id === "agent-phase-ap-research-thumb"));
  assert.ok(!allNodes(phase).find((node) => node._id === "agent-phase-ap-research").onClick,
    "the pinned phase has no fold control that can hide all failed or active agents");
  assert.match(allText(phase), /Inspect the parser/);
  assert.match(allText(phase), /3 steps/);
  assert.match(allText(phase), /Read the newest file/);
  assert.match(allText(phase), /1200ms/);

  const expanded = cards.row({ id: "ap-research", kind: "group", items: [agent], agentPhase: true }, context(new Set(["kids:research"])));
  const expandedNodes = allNodes(expanded);
  const stepWell = expandedNodes.find((node) => node._id === "agent-steps-research-well");
  const stepBody = expandedNodes.find((node) => node._id === "agent-steps-research");
  assert.ok(stepWell && stepBody, "expanded active agents render all child steps inside a bounded well");
  assert.equal(stepWell._props.h?.[0], 260);
  assert.ok("overflow_hidden" in stepWell._props);
  assert.deepEqual(stepBody._props.top, [-40]);
  assert.match(allText(expanded), /Read src\/parser\.js/);
  assert.match(allText(expanded), /Search parser callers/);
  assert.match(allText(expanded), /Read the newest file/, "the latest activity remains in the header while steps are expanded");
});

test("an expanded running ordinary work group is also bounded and follows its tail", () => {
  const workWell = { top: 340, contentH: 600, follow: true, active: true };
  const context = {
    t: { border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", working: "#0a0", ansi1: "#f00", ansi2: "#0a0", blocked: "#aa0", accent: "#00f" },
    mono: "mono", expanded: new Set(), full: new Map(), children: new Map(), line: "#ddd", now: 2200, colW: 500,
    groupOpen: () => true, groupAnim: () => null, groupMeasured() {}, toggle() {},
    groupWell() { return workWell; }, groupWellMeasured() {}, groupWheel() {},
    agentStepsWell() { return null; }, agentStepsMeasured() {}, agentStepsWheel() {},
    toolBodyWell() { return null; }, toolBodyMeasured() {}, toolBodyWheel() {},
  };
  const items = ["tool-a", "tool-b"].map((id) => ({ id, kind: "tool", name: "bash", title: id, status: "running", detail: { type: "generic" } }));
  const rendered = cards.row({ id: "g-long", kind: "group", items }, context);
  const nodes = allNodes(rendered);
  const well = nodes.find((node) => node._id === "grp-g-long-well");
  const body = nodes.find((node) => node._id === "grp-cards-g-long");

  assert.equal(well._props.h?.[0], 260);
  assert.ok("overflow_hidden" in well._props);
  assert.deepEqual(body._props.top, [-340]);
  assert.ok(nodes.some((node) => node._id === "grp-g-long-thumb"));
});

test("latest activity follows the newest nested agent tool after it settles", () => {
  const root = tool("root-agent", 1, "done");
  const nested = tool("nested-agent", 2, "done");
  const latest = { id: "latest", kind: "tool", status: "done", title: "Latest result" };
  const children = new Map([[root.id, [nested]], [nested.id, [latest]]]);

  assert.equal(latestAgentTool(root, children), latest);
});

const mainSource = await readFile(new URL("../mods/chat/main.js", import.meta.url), "utf8");

function extractMethod(source, name) {
  const start = source.indexOf(`  ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`${name} must be a complete method`);
}

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in mods/chat/main.js`);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`${name} must be a complete function`);
}

const activity = new Function(`return ({${extractMethod(mainSource, "activity")}}).activity;`)();

test("the activity line names a Codex wait action from its public agent args", () => {
  const wait = {
    id: "wait", kind: "tool", name: "collabAgentToolCall", status: "running", ts: 1000,
    detail: { type: "agent", agentType: "wait" },
    args: JSON.stringify({ tool: "wait", receiverThreadIds: ["thread-a", "thread-b", "thread-c"] }),
  };
  const chat = { store: { state: { phase: "working", dialog: null }, items: [wait] } };

  assert.deepEqual(activity.call(chat), { text: "Waiting on 3 agents", since: 1000 });
});

test("the independent Running activity line flattens a multiline tool name for display", () => {
  const name = "Run Python\nprint('first line')\nprint('second line')";
  const running = { id: "tool", kind: "tool", name, status: "running", ts: 1000, detail: { type: "generic" } };
  const chat = { store: { state: { phase: "working", dialog: null }, items: [running] } };

  assert.deepEqual(activity.call(chat), { text: "Running Run Python print('first line') print('second line')", since: 1000 });
  assert.equal(running.name, name, "the stored tool name remains unchanged");
});

test("the live host collab status wins over wait-tool args for a multi-receiver wait", () => {
  const wait = {
    id: "wait", kind: "tool", name: "collabAgentToolCall", status: "running", ts: 1000,
    detail: { type: "agent", agentType: "wait" },
    args: JSON.stringify({ tool: "wait", receiverThreadIds: Array.from({ length: 25 }, (_, i) => `thread-${i + 1}`) }),
  };
  const chat = { store: { state: {
    phase: "working", dialog: null,
    statuses: [
      { key: "other-extension", spans: [{ text: "Indexing" }] },
      { key: "codex-collab:wait-1", spans: [{ text: "Waiting for 25 agents" }] },
    ],
  }, items: [wait] } };

  assert.deepEqual(activity.call(chat), { text: "Waiting for 25 agents", since: null });
});

test("agent phase and step lists follow new tail items until the person scrolls up", () => {
  const ScrollHarness = new Function("uiScale", "defaultOpen", `return class {\n${[
    "syncAgentScrolls", "wellState", "wellMeasured", "wellWheel", "pruneScrolls",
  ].map((name) => extractMethod(mainSource, name)).join("\n")}\n};`)(() => 1, defaultOpen);
  const chat = new ScrollHarness();
  chat.groupScrolls = new Map();
  chat.groupPages = new Map([["phase", 2], ["stale-group", 1]]);
  chat.agentStepsScrolls = new Map();
  chat.groups = new Map();
  chat.groupMeasured = () => {};
  chat.expanded = new Set(["kids:agent"]);
  chat.store = { items: [{ id: "agent", kind: "tool", status: "running", detail: { type: "agent" } }] };
  chat.chatRows = () => [{
    id: "phase",
    kind: "group",
    agentPhase: true,
    items: [{ id: "a1", kind: "tool", status: "running", detail: { type: "agent" } }],
  }];
  chat.syncAgentScrolls();
  assert.deepEqual([...chat.groupPages], [["phase", 2]], "page state stays with a current group and is pruned when its group disappears");

  let stopped = 0, notified = 0;
  const cx = { stop_propagation() { stopped++; }, notify() { notified++; } };

  // Measured at 600px with active tail follow: jumps to bottom (340px).
  chat.wellMeasured(chat.groupScrolls, "phase", 600, 260, cx, { onGroup: "phase" });
  assert.equal(chat.wellState(chat.groupScrolls, "phase").top, 340);

  // At the bottom edge scrolling further down passes through to the outer timeline.
  assert.equal(chat.wellWheel(chat.groupScrolls, "phase", { delta: { y: -20 } }, 260, cx), false,
    "a wheel at the bottom edge passes through");
  assert.equal(stopped, 0, "the bottom edge does not stop propagation");

  // Scrolling up moves offset upward, pauses tail following, and stops propagation.
  assert.equal(chat.wellWheel(chat.groupScrolls, "phase", { delta: { y: 40 } }, 260, cx), true,
    "with room above the live window takes the wheel");
  assert.equal(stopped, 1, "a consuming wheel stops reaching the outer timeline");
  assert.equal(chat.groupScrolls.get("phase").top, 300);
  assert.equal(chat.groupScrolls.get("phase").follow, false);

  // New content grows while scrolled up: stays near 300 instead of jumping to tail.
  chat.wellMeasured(chat.groupScrolls, "phase", 700, 260, cx);
  assert.equal(chat.groupScrolls.get("phase").top, 300);

  // Scrolling back down to the new bottom (440) resumes tail following.
  chat.wellWheel(chat.groupScrolls, "phase", { delta: { y: -140 } }, 260, cx);
  assert.equal(chat.groupScrolls.get("phase").top, 440);
  assert.equal(chat.groupScrolls.get("phase").follow, true);

  // Top edge passes upward wheels through.
  chat.groupScrolls.get("phase").top = 0;
  assert.equal(chat.wellWheel(chat.groupScrolls, "phase", { delta: { y: 20 } }, 260, cx), false,
    "a wheel at the top edge is not consumed by the live window");

  // Expanded agent steps pause follow on upward wheel too.
  chat.wellMeasured(chat.agentStepsScrolls, "agent", 500, 260, cx);
  assert.equal(chat.agentStepsScrolls.get("agent").top, 240);
  chat.wellWheel(chat.agentStepsScrolls, "agent", { delta: { y: 50 } }, 260, cx);
  assert.equal(chat.agentStepsScrolls.get("agent").follow, false);
  chat.wellMeasured(chat.agentStepsScrolls, "agent", 620, 260, cx);
  assert.equal(chat.agentStepsScrolls.get("agent").top, 190);

  chat.pruneScrolls(chat.groupScrolls, new Set());
  chat.pruneScrolls(chat.agentStepsScrolls, new Set());
  assert.ok(notified > 0, "scroll movement asks the view to redraw");
  assert.equal(chat.groupScrolls.size + chat.agentStepsScrolls.size, 0);
});

test("a finished Member Turn with rich blocks renders those blocks, not flat Markdown", () => {
  richBlocks.length = 0;
  const run = {
    id: "t-rich", provider: "codex", label: "codex #1", status: "completed", ts: 1, result: "Done.",
    blocks: [{ type: "markdown", text: "Done." }, { type: "code", lang: "js", code: "x()" }],
  };
  const c = {
    t: { border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", accent: "#00f", working: "#0a0", blocked: "#aa0", ansi1: "#f00" },
    expanded: new Set(), now: 10, colW: 600,
    delegationSession: () => null, copied: () => false, copy() {},
  };
  const rendered = cards.delegationReply({ run, latest: true }, c);

  assert.deepEqual(richBlocks, [run], "the warm turn's own blocks are what the card draws");
  assert.match(allText(rendered), /rich-blocks:t-rich/);
  assert.doesNotMatch(allText(rendered), /markdown:/, "the flat Markdown path is not taken when blocks exist");
});

test("a saved reply with no blocks still renders as Markdown", () => {
  richBlocks.length = 0;
  const run = { id: "t-plain", provider: "codex", label: "codex #1", status: "completed", ts: 1, result: "Saved answer" };
  const c = {
    t: { border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee", accent: "#00f", working: "#0a0", blocked: "#aa0", ansi1: "#f00" },
    expanded: new Set(), now: 10, colW: 600,
    delegationSession: () => null, copied: () => false, copy() {},
  };
  const rendered = cards.delegationReply({ run, latest: true }, c);

  assert.deepEqual(richBlocks, [], "no blocks means no rich render");
  assert.match(allText(rendered), /markdown:Saved answer/);
});
