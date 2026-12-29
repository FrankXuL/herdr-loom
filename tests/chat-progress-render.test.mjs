import assert from "node:assert/strict";
import test from "node:test";

import { buildRows, defaultOpen } from "../mods/chat/rows.js";
import { space } from "../mods/chat/space.js";
import { allNodes, allText, fakeElement, loadCards } from "./helpers/chat-cards-fixture.mjs";

const cards = loadCards({ duration: (ms) => `${ms / 1000}s` }, ["row"]);
const theme = {
  border: "#ddd", surface: "#fff", foreground: "#111", muted: "#777", dim: "#999", hover: "#eee",
  working: "#0a0", ansi1: "#f00", ansi2: "#0a0", blocked: "#aa0", accent: "#00f", background: "#fafafa",
  raised: "#f4f4f4", solid: "#111", solid_foreground: "#fff", input: "#ccc",
};

const context = (overrides = {}) => ({
  t: theme, mono: "mono", expanded: new Set(), full: new Map(), children: new Map(), colW: 620, now: 5_000,
  hover: null, groupOpen: () => false, groupAnim: () => null, groupMeasured() {}, toggle() {},
  groupWell: () => null, groupWellMeasured() {}, groupWheel() {}, modelName: String, ...overrides,
});

const tool = (id, status = "done") => ({
  id, kind: "tool", ts: 1000, name: id, title: `tool ${id}`, status, detail: { type: "bash", command: `command ${id}` },
});

function executionRow({ id = "g-progress", items, state = "In progress", progressItems = [], progressItem = null } = {}) {
  return { id, kind: "group", items, executionGroup: true, executionState: state, progressItems, progressItem };
}

test("43 live process events fold to one current plain-text preview and expand in event order", () => {
  const events = Array.from({ length: 43 }, (_, i) => tool(`step-${i + 1}`, "running"));
  const latest = { id: "progress-43", kind: "assistant", text: "Progress 43: still indexing", streaming: true };
  const row = executionRow({ items: [...events, latest], progressItems: [latest], progressItem: latest });

  const folded = cards.row(row, context());
  const foldedText = allText(folded);
  assert.match(foldedText, /In progress/);
  assert.match(foldedText, /Progress 43: still indexing/);
  assert.match(foldedText, /4s/, "the folded execution reports elapsed time from its timestamps");
  assert.doesNotMatch(foldedText, /command step-1|Progress 1:/);
  assert.equal(allNodes(folded).filter((node) => /^tool-step-/.test(node.idValue ?? "")).length, 0,
    "folded execution does not mount process cards");
  const preview = allNodes(folded).find((node) => node.idValue === "grp-progress-g-progress");
  assert.equal(preview._props.max_h?.[0], 36, "preview is capped at two 18 px lines");
  assert.ok("overflow_hidden" in preview._props);

  let toggled = null;
  const clickable = cards.row(row, context({ toggle: (id) => { toggled = id; } }));
  const head = allNodes(clickable).find((node) => node.idValue === "grp-g-progress");
  head.click({}, { stop_propagation() {} });
  assert.equal(toggled, "g-progress", "the real folded group header invokes its expand action");
  const pageTexts = Array.from({ length: 4 }, (_, page) => allText(cards.row(row, context({
    groupOpen: () => true, groupPage: () => page,
  }))));
  assert.match(pageTexts[0], /command step-1/);
  assert.match(pageTexts[3], /Progress 43: still indexing/);
  assert.ok(pageTexts.every((text) => /of 44/.test(text)), "pagination exposes all 43 process events and latest progress");
  assert.ok(pageTexts.join(" ").indexOf("command step-1") < pageTexts.join(" ").indexOf("command step-43"),
    "pages retain the underlying chronological event order");
});

test("progress-only runs have a clear folded title, and a failure keeps the last readable output and status", () => {
  const progress = { id: "live-text", kind: "assistant", text: "Working through the request", streaming: true };
  const pureProgress = executionRow({ id: "g-pure", items: [progress], progressItems: [progress], progressItem: progress });
  const foldedProgress = allText(cards.row(pureProgress, context()));
  assert.match(foldedProgress, /Execution details · 1 update/);
  assert.match(foldedProgress, /In progress/);
  assert.match(foldedProgress, /Working through the request/);

  const failedTool = { ...tool("failed-step", "error"), title: "permission denied", error: "permission denied", detail: { type: "generic" } };
  const previous = { id: "previous", kind: "assistant", text: "Last usable output", streaming: true };
  const failure = executionRow({
    id: "g-failed", items: [failedTool, previous], state: "Failed", progressItems: [previous, failedTool], progressItem: previous,
  });
  const failedFolded = allText(cards.row(failure, context()));
  assert.match(failedFolded, /Failed/);
  assert.match(failedFolded, /Last usable output/);
  assert.match(failedFolded, /permission denied/, "terminal error detail stays reachable even when the last assistant text is retained");
  const failedExpanded = allText(cards.row(failure, context({ groupOpen: () => true })));
  assert.match(failedExpanded, /permission denied/, "opening the process detail keeps the failure reachable");
});

test("the folded preview treats Markdown syntax as inert text", () => {
  const progress = { id: "raw-progress", kind: "assistant", text: "[open](https://example.test)\n# raw heading", streaming: true };
  const rendered = cards.row(executionRow({
    id: "g-raw", items: [progress], state: "In progress", progressItem: progress,
  }), context());
  const preview = allNodes(rendered).find((node) => node.idValue === "grp-progress-g-raw");
  assert.equal(preview.childNodes[0], "[open](https://example.test) # raw heading");
  assert.ok(preview.childNodes.every((child) => typeof child === "string"),
    "the live preview has only inert text children and no link/action element");
});

test("completed execution hides process output while the final answer stays separately renderable", () => {
  const process = tool("completed-step", "done");
  const complete = executionRow({ id: "g-complete", items: [process], state: "Completed" });
  const final = { id: "final-answer", kind: "item", item: { id: "final-answer", kind: "assistant", text: "The final answer stays whole." } };
  const foldedGroup = allText(cards.row(complete, context()));
  assert.match(foldedGroup, /Completed/);
  assert.doesNotMatch(foldedGroup, /command completed-step/);
  assert.match(allText(cards.row(final, context())), /The final answer stays whole\./);
});

test("a completed unmarked answer keeps every prose item across thinking in the rendered timeline", () => {
  const items = [
    { id: "user-review", kind: "user", text: "Review this." },
    { id: "early-progress", kind: "assistant", text: "Sanitized ordinary progress before reading." },
    tool("read-review", "done"),
    { id: "report", kind: "assistant", text: "Sanitized review report: findings and recommended changes." },
    { id: "reasoning", kind: "thinking", text: "Sanitized private reasoning detail.", streaming: false, durationMs: 2400 },
    { id: "timing-only", kind: "thinking", text: "", streaming: false, durationMs: 700 },
    { id: "supplement", kind: "assistant", text: "Sanitized follow-up: one additional finding.", stopReason: "stop" },
  ];
  const rows = buildRows(items, { phase: "idle", dialog: null });
  const [group] = rows.filter((row) => row.executionGroup);
  const answers = rows.filter((row) => row.kind === "item" && row.item.kind === "assistant");
  assert.equal(group.executionState, "Completed");
  assert.deepEqual(group.items.map((item) => item.id), ["early-progress", "read-review", "reasoning", "timing-only"]);
  assert.deepEqual(answers.map((row) => row.item.id), ["report", "supplement"]);

  const render = (overrides = {}) => allText(space(rows).map((row) => cards.row(row, context({
    children: rows.children,
    ...overrides,
  }))));
  const collapsed = render();
  assert.match(collapsed, /Sanitized review report: findings and recommended changes\./);
  assert.match(collapsed, /Sanitized follow-up: one additional finding\./);
  assert.doesNotMatch(collapsed, /Sanitized private reasoning detail/);
  assert.doesNotMatch(collapsed, /Sanitized ordinary progress before reading/);
  assert.ok(collapsed.indexOf("Sanitized review report") < collapsed.indexOf("Sanitized follow-up"));

  const expanded = render({
    expanded: new Set(["reasoning"]),
    groupOpen: (id) => id === group.id,
    groupPage: () => 0,
  });
  assert.equal(expanded.split("Sanitized review report: findings and recommended changes.").length - 1, 1);
  assert.equal(expanded.split("Sanitized follow-up: one additional finding.").length - 1, 1);
  assert.ok(expanded.indexOf("Sanitized review report") < expanded.indexOf("Sanitized follow-up"));
  assert.match(expanded, /Sanitized ordinary progress before reading/);
  assert.match(expanded, /Sanitized private reasoning detail/);
  assert.match(expanded, /Thought for 1s/);
});

test("real 43-update projection renders one folded row, keeps the final answer, and pages every event in order", () => {
  const updates = Array.from({ length: 43 }, (_, i) => ({
    id: `progress-${i + 1}`, kind: "assistant", phase: "commentary", text: `Progress marker ${i + 1}`,
  }));
  const process = (id, type = "bash") => ({
    id, kind: "tool", name: id, title: id, status: "completed", detail: { type, command: `command ${id}` },
  });
  const items = [
    { id: "user", kind: "user", text: "run" },
    updates[0], process("tool-before"), updates[1],
    { id: "notice", kind: "notice", source: "runtime", level: "warning", text: "Background notice" },
    ...updates.slice(2, 18), process("agent", "agent"),
    { ...process("agent-child"), parent: "agent" },
    { id: "question", kind: "custom", customType: "async-question", text: "Choose an option" },
    ...updates.slice(18), process("tool-after"),
  ];
  const final = { id: "final-answer", kind: "assistant", phase: "final_answer", text: "Final answer, kept complete.", stopReason: "stop" };
  const renderRows = (rows, overrides = {}) => space(rows).map((r) => cards.row(r, context({
    children: rows.children, groupOpen: () => false, groupPage: () => 0,
    ...overrides,
  })));

  const runningRows = buildRows(items, { phase: "working", dialog: null });
  const [runningGroup] = runningRows.filter((r) => r.executionGroup);
  assert.ok(runningGroup, "the live stream creates one execution row from the actual projection");
  assert.equal(runningGroup.progressItem.id, "progress-43");
  const runningText = allText(renderRows(runningRows));
  assert.match(runningText, /Progress marker 43/);
  assert.doesNotMatch(runningText, /Progress marker 1\b/);
  assert.doesNotMatch(runningText, /command tool-before|command tool-after/);
  assert.match(runningText, /Background notice/);
  assert.match(runningText, /Choose an option/);

  const settledRows = buildRows([...items, final], { phase: "idle", dialog: null });
  const [settledGroup] = settledRows.filter((r) => r.executionGroup);
  assert.equal(settledGroup.executionState, "Completed");
  const settledText = allText(renderRows(settledRows));
  assert.match(settledText, /Execution details · 2 tools · 1 agent · 43 updates/);
  assert.doesNotMatch(settledText, /command tool-before|command tool-after|Progress marker/);
  assert.equal(settledText.split("Final answer, kept complete.").length - 1, 1,
    "the full terminal reply remains visible exactly once after the folded process row");

  const pageTexts = Array.from({ length: Math.ceil(settledGroup.items.length / 12) }, (_, page) => allText(renderRows(settledRows, {
    groupOpen: (id) => id === settledGroup.id,
    groupPage: (id) => id === settledGroup.id ? page : 0,
  })));
  const expanded = pageTexts.join(" ");
  assert.match(pageTexts[0], /Progress marker 1/);
  assert.ok(pageTexts.some((text) => /Progress marker 43/.test(text)));
  assert.ok(pageTexts.some((text) => /command agent-child/.test(text)), "expanded agent tools remain nested under the agent card");
  assert.ok(expanded.indexOf("Progress marker 1") < expanded.indexOf("Progress marker 43"),
    "expanded pages recover the complete event sequence in timestamp order");
  assert.equal(expanded.split("Final answer, kept complete.").length - 1, pageTexts.length,
    "the independent final answer is rendered once per page, while it remains a single timeline row");
});

test("unmarked 43-update toolUse streams fold in flight and split the successful stop-reason tail", () => {
  const progress = Array.from({ length: 43 }, (_, i) => ({
    id: `raw-progress-${i + 1}`, kind: "assistant", text: `Raw progress ${i + 1}`, stopReason: "toolUse",
  }));
  const ordinaryTool = (id) => ({ id, kind: "tool", title: id, status: "done", detail: { type: "generic" } });
  const agent = {
    id: "running-agent", kind: "tool", title: "Inspect files", status: "running", detail: { type: "agent", description: "Inspect files" },
  };
  const items = [
    { id: "raw-user", kind: "user", text: "Inspect and answer" }, ordinaryTool("read-before"),
    ...progress.slice(0, 15), agent, ...progress.slice(15, 30), ordinaryTool("read-after"), ...progress.slice(30),
  ];
  const inFlight = buildRows(items, { phase: "working", dialog: null });
  const [liveGroup] = inFlight.filter((r) => r.executionGroup);
  assert.ok(liveGroup);
  assert.equal(liveGroup.executionState, "In progress");
  assert.equal(liveGroup.progressItem.id, "raw-progress-43");
  const liveText = allText(space(inFlight).map((r) => cards.row(r, context({ children: inFlight.children }))));
  const visibleMarkers = [...liveText.matchAll(/Raw progress (\d+)/g)].map((match) => Number(match[1]));
  assert.deepEqual(visibleMarkers, [43], "unmarked live output contributes only its latest visible progress");

  const final = { id: "raw-final", kind: "assistant", text: "Unmarked final answer remains complete.", stopReason: "stop" };
  const completed = buildRows([...items, final], { phase: "idle", dialog: null });
  const [completedGroup] = completed.filter((r) => r.executionGroup);
  assert.equal(completedGroup.executionState, "Completed", "a tool-backed stop reason identifies the successful final tail");
  assert.equal(completedGroup.progressItem, null, "successful completion does not retain the old progress as process output");
  const completedText = allText(space(completed).map((r) => cards.row(r, context({ children: completed.children }))));
  assert.doesNotMatch(completedText, /Raw progress \d+/);
  assert.equal(completedText.split("Unmarked final answer remains complete.").length - 1, 1);

  const pageTexts = Array.from({ length: Math.ceil(completedGroup.items.length / 12) }, (_, page) => {
    const spaced = space(completed);
    return allText(spaced.map((r) => cards.row(r, context({
      children: completed.children,
      groupOpen: (id) => id === completedGroup.id,
      groupPage: (id) => id === completedGroup.id ? page : 0,
    }))));
  });
  const restored = pageTexts.join(" ");
  assert.match(pageTexts[0], /Raw progress 1/);
  assert.ok(pageTexts.some((text) => /Raw progress 43/.test(text)));
  assert.ok(restored.indexOf("Raw progress 1") < restored.indexOf("Raw progress 43"),
    "manual expansion restores unmarked progress in source order");
  assert.ok(pageTexts.some((text) => /Inspect files/.test(text)), "agent card is available in the expanded process history");
  assert.equal(restored.split("Unmarked final answer remains complete.").length - 1, pageTexts.length);
});

test("an unmarked stopped turn keeps its last readable answer and stopped state", () => {
  const rows = buildRows([
    { id: "user-stop", kind: "user", text: "stop safely" },
    { id: "tool-stop", kind: "tool", status: "completed", detail: { type: "bash", command: "inspect" } },
    { id: "partial-stop", kind: "assistant", text: "Last usable text before stopping." },
    { id: "aborted", kind: "assistant", text: "", stopReason: "aborted" },
  ], { phase: "stopped", dialog: null });
  const [group] = rows.filter((r) => r.executionGroup);
  assert.ok(group, "tool use supplies a real process group when phase metadata is absent");
  assert.equal(group.executionState, "Stopped");
  const rendered = allText(space(rows).map((r) => cards.row(r, context({ children: rows.children }))));
  assert.match(rendered, /Stopped/);
  assert.match(rendered, /Last usable text before stopping\./);
  assert.doesNotMatch(rendered, /inspect/);
});

test("terminal execution progress renders as quiet unbounded process text while answers and errors keep their styles", () => {
  const longText = Array.from({ length: 18 }, (_, i) => `Progress detail line ${i + 1}: ${"reviewing the execution result ".repeat(3)}`).join("\n");
  for (const state of ["Stopped", "Failed", "No final reply"]) {
    const progress = {
      id: `terminal-progress-${state}`, kind: "assistant", text: longText,
      ...(state === "Stopped" ? { stopReason: "aborted" } : {}),
      ...(state === "No final reply" ? { autonomous: true } : {}),
    };
    const error = state === "Failed"
      ? { id: "terminal-error", kind: "assistant", text: "The step failed.", error: "permission denied" }
      : null;
    const row = executionRow({
      id: `terminal-${state}`, state,
      items: [progress, ...(error ? [error] : [])],
      progressItems: [progress, ...(error ? [error] : [])], progressItem: progress,
    });
    const rendered = cards.row(row, context());
    const nodes = allNodes(rendered);
    const progressBubble = nodes.find((node) => node.idValue === `assistant-bubble-${progress.id}`);
    assert.ok(progressBubble, `${state} keeps the last readable assistant segment in the collapsed group`);
    assert.equal(progressBubble._props.bg, undefined, `${state} progress has no answer surface`);
    assert.equal(progressBubble._props.rounded, undefined, `${state} progress has no answer corners`);
    assert.equal(progressBubble._props.border_1, undefined, `${state} progress has no answer border`);
    assert.equal(progressBubble._props.px, undefined, `${state} progress has no answer-sized inset`);
    assert.equal(progressBubble._props.py, undefined, `${state} progress has no answer-sized inset`);
    assert.equal(progressBubble._props.text_color?.[0], theme.muted);
    const progressText = allNodes(progressBubble).find((node) => node._props.text_size?.[0] === 12.5);
    assert.ok(progressText, `${state} progress uses the preview text size`);
    assert.equal(progressText._props.line_height?.[0], "18px");
    assert.equal(progressBubble._props.max_h, undefined, "terminal text is not clipped to the live preview height");
    assert.equal(progressBubble._props.overflow_hidden, undefined, "terminal text can show its complete content");
    assert.ok(allText(progressBubble).includes(longText), "the full terminal progress remains in the rendered tree");
    if (state === "Stopped") {
      assert.match(allText(progressBubble), /Stopped/, "the stop prompt remains alongside the readable text");
      assert.ok(allNodes(progressBubble).some((node) => node._props.text_color?.[0] === theme.dim), "the stop prompt keeps its status emphasis");
    }
    if (state === "No final reply") assert.match(allText(progressBubble), /on its own/, "the autonomous progress label remains visible");

    if (error) {
      const errorBubble = nodes.find((node) => node.idValue === "assistant-bubble-terminal-error");
      assert.ok(errorBubble?._props.bg, "a real assistant error retains its emphasized surface");
      assert.match(allText(rendered), /permission denied/);
    }
  }

  const final = cards.row({ kind: "item", item: { id: "real-final", kind: "assistant", text: "The final answer stays a reply." } }, context());
  const finalBubble = allNodes(final).find((node) => node.idValue === "assistant-bubble-real-final");
  assert.ok(finalBubble?._props.bg, "a real answer keeps its answer surface");
  assert.ok(finalBubble?._props.rounded, "a real answer keeps its rounded shape");
});

test("paged and animated execution progress keeps the same complete quiet rendering", () => {
  const before = Array.from({ length: 12 }, (_, i) => tool(`page-tool-${i + 1}`));
  const renderedBlocks = [];
  const pagedCards = loadCards({
    blocks: (it) => {
      renderedBlocks.push(it.blocks);
      const node = fakeElement();
      node.child(it.text ?? "");
      return node;
    },
  }, ["row"]);
  const richBlocks = [{ type: "markdown", text: "Paged progress with [a link](https://example.test) and complete details." }];
  const progress = { id: "paged-progress", kind: "assistant", text: richBlocks[0].text, blocks: richBlocks };
  const row = executionRow({ id: "paged-terminal", state: "Stopped", items: [...before, progress], progressItems: [progress], progressItem: progress });
  const rendered = pagedCards.row(row, context({
    groupOpen: () => true,
    groupPage: () => 1,
    groupAnim: () => ({ target: "open", step: 0, h: 120 }),
  }));
  const nodes = allNodes(rendered);
  const progressBubble = nodes.find((node) => node.idValue === "assistant-bubble-paged-progress");
  assert.ok(progressBubble, "the last page mounts the progress row during its opening animation");
  assert.equal(progressBubble._props.text_color?.[0], theme.muted);
  assert.equal(progressBubble._props.max_h, undefined);
  assert.match(allText(progressBubble), /Paged progress with/);
  assert.ok(renderedBlocks.some((blocks) => blocks === richBlocks), "the complete rich block array still reaches the existing renderer");

  const closing = pagedCards.row(row, context({
    groupAnim: () => ({ target: "close", step: 0, h: 120 }),
    groupPage: () => 1,
  }));
  const closingBubble = allNodes(closing).find((node) => node.idValue === "assistant-bubble-paged-progress");
  assert.ok(closingBubble, "the collapsing group retains its progress row during the transition");
  assert.equal(closingBubble._props.text_color?.[0], theme.muted);
  assert.match(allText(closingBubble), /complete details\./);
});

test("a failed turn keeps its last readable answer and the error row", () => {
  const rows = buildRows([
    { id: "user-fail", kind: "user", text: "inspect" },
    { id: "tool-fail", kind: "tool", title: "permission denied", status: "error", detail: { type: "generic" } },
    { id: "partial-fail", kind: "assistant", phase: "commentary", text: "Last usable text before failure." },
  ], { phase: "error", dialog: null });
  const [group] = rows.filter((r) => r.executionGroup);
  assert.equal(group.executionState, "Failed");
  const rendered = allText(space(rows).map((r) => cards.row(r, context({ children: rows.children }))));
  assert.match(rendered, /Failed/);
  assert.match(rendered, /Last usable text before failure\./);
  assert.match(rendered, /permission denied/);
});

test("an inline approval stays visible inside a folded running execution row", () => {
  const approvalTool = {
    id: "approval-tool", kind: "tool", title: "Approval target", status: "pending", detail: { type: "generic" },
  };
  const rows = buildRows([
    { id: "user-approval", kind: "user", text: "do the work" },
    { id: "progress-approval", kind: "assistant", phase: "commentary", text: "Waiting for approval" },
    approvalTool,
  ], { phase: "working", dialog: { id: "approval" } });
  const [group] = rows.filter((r) => r.executionGroup);
  assert.equal(group.hasApproval, true);
  assert.equal(defaultOpen(group), false, "approval does not auto-expand the complete process history");
  const rendered = allText(space(rows).map((r) => cards.row(r, context({ children: rows.children, groupOpen: () => undefined }))));
  assert.match(rendered, /Waiting for approval/);
  assert.match(rendered, /Approval target/, "the current approval tool remains reachable while history stays folded");
});
