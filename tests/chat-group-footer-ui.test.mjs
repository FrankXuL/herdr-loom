import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GROUP_TITLE, MEMBER_WORD, byRecentActivity } from "../mods/chat/group-rules.js";

// chrome.js is a GPUI module: exercise its real footer tree with small native-node stubs.
const chromeSource = await readFile(new URL("../mods/chat/chrome.js", import.meta.url), "utf8");
const body = chromeSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

class FakeElement {
  constructor(kind = "element") { this.kind = kind; this.nodes = []; }
  id(value) { this.idValue = value; return this; }
  size(value) { this.iconSize = value; return this; }
  h(value) { this.height = value; return this; }
  line_height(value) { this.lineHeight = value; return this; }
  min_h(value) { this.minHeight = value; return this; }
  max_h(value) { this.maxHeight = value; return this; }
  w(value) { this.width = value; return this; }
  p(value) { this.padding = value; return this; }
  px(value) { this.paddingX = value; return this; }
  py(value) { this.paddingY = value; return this; }
  pt(value) { this.paddingTop = value; return this; }
  pb(value) { this.paddingBottom = value; return this; }
  gap(value) { this.gapValue = value; return this; }
  items_center() { return this; }
  flex_wrap() { return this; }
  border_1() { return this; }
  border_color(value) { this.borderColor = value; return this; }
  font_medium() { return this; }
  rounded(value) { this.radius = value; return this; }
  text_size(value) { this.textSize = value; return this; }
  text_color(value) { this.color = value; return this; }
  justify_between() { return this; }
  flex_none() { return this; }
  flex_1() { return this; }
  min_w(value) { this.minWidth = value; return this; }
  max_w(value) { this.maxWidth = value; return this; }
  truncate() { return this; }
  overflow_hidden() { return this; }
  overflow_y_scroll() { this.scrollable = true; return this; }
  cursor_pointer() { return this; }
  hover(handler) { this.hoverHandler = handler; return this; }
  on_click(handler) { this.clickHandler = handler; return this; }
  tooltip(value) { this.tooltipText = value; return this; }
  bg(value) { this.background = value; return this; }
  my(value) { this.marginY = value; return this; }
  shadow_md() { return this; }
  h_full() { return this; }
  w_full() { return this; }
  child(value) { this.nodes.push(value); return this; }
  children(values) { this.nodes.push(...values); return this; }
  when(condition, render) { return condition ? render(this) : this; }
}

const makeElement = (kind) => () => new FakeElement(kind);
const fakePopover = { new: (name) => Object.assign(new FakeElement("popover"), {
  name, anchor() { return this; }, open(value) { this.openValue = value; return this; },
  on_open_change(handler) { this.openHandler = handler; return this; },
  trigger(value) { this.triggerNode = value; return this; }, content(value) { this.contentNode = value; return this; },
}) };
const icon = (name, size) => Object.assign(new FakeElement("icon"), { iconName: name, iconSize: size });
const { footerMembers, memberSections, groupEmptyStateText, groupFooter } = new Function(
  "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money", "providerIcon", "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps",
  "GROUP_TITLE", "MEMBER_WORD", "byRecentActivity",
  `${body}\nreturn { footerMembers, memberSections, groupEmptyStateText, groupFooter };`,
)(
  makeElement("div"), makeElement("svg"), makeElement("v_flex"), makeElement("h_flex"), fakePopover, "chat", () => "", String,
  icon, String, () => new FakeElement("provider"), (value) => value, (parts) => parts.map((part) => part.text ?? "").join(""),
  (value) => value, (value) => value, () => ({}), () => [],
  GROUP_TITLE, MEMBER_WORD, byRecentActivity,
);

const textIn = (node) => typeof node === "string" ? node : node?.nodes?.map(textIn).join("") ?? "";
const walkNodes = (node) => [node, ...(node?.nodes ?? []), ...(node?.triggerNode ? [node.triggerNode] : []), ...(node?.contentNode ? [node.contentNode] : [])].flatMap((value) => value === node ? [node] : walkNodes(value));
const theme = { foreground: "fg", muted: "muted", hover: "hover", dim: "dim", ansi1: "ansi1", border: "border", raised: "raised", popover: "popover", accent: "accent", blocked: "blocked", working: "working", ansi2: "ansi2" };

const member = (over = {}) => ({
  id: "s-1", provider: "codex", ordinal: 1, label: "codex #1", status: "open", promoted: false,
  lastActiveAt: 10, state: "idle", warm: true, model: null, usage: null, ...over,
});

test("the Group Chat footer is an MRU bar of members and folds the rest into +N", () => {
  const members = [
    member({ id: "s-1", label: "codex #1", lastActiveAt: 30 }),
    member({ id: "s-2", label: "claude #1", provider: "claude", lastActiveAt: 20 }),
    member({ id: "s-3", label: "myflicker #1", provider: "myflicker", lastActiveAt: 10 }),
  ];
  const wide = footerMembers(members, { width: 900 });
  assert.deepEqual(wide.chips.map((chip) => chip.label), ["codex #1", "claude #1", "myflicker #1"]);
  assert.equal(wide.overflow, 0);

  const narrow = footerMembers(members, { width: 260 });
  assert.ok(narrow.chips.length >= 1 && narrow.chips.length < 3, "a narrow column keeps what fits");
  assert.equal(narrow.chips.length + narrow.overflow, 3);
  assert.deepEqual(narrow.chips.map((chip) => chip.id), members.slice(0, narrow.chips.length).map((m) => m.id));
});

test("a footer chip says which member and what it is doing, and never offers Auto", () => {
  const [chip] = footerMembers([member({ state: "working", model: "GPT-5", usage: { percent: 42 } })], { width: 600 }).chips;
  assert.equal(chip.id, "s-1");
  assert.equal(chip.state, "working");
  assert.equal(chip.model, "GPT-5");
  assert.equal(chip.usage.percent, 42);
  assert.equal(chip.auto, undefined);
});

test("the Members popover holds active members, new members, and history", () => {
  const sections = memberSections({
    providers: ["codex", "claude"],
    members: [
      member({ id: "s-1", state: "working" }),
      member({ id: "s-2", provider: "claude", label: "claude #1", state: "blocked" }),
      member({ id: "s-3", label: "codex #3", status: "closed", state: "closed", sessionFile: "/s/3.jsonl" }),
      member({ id: "s-4", label: "codex #4", promoted: true, state: "closed" }),
    ],
  });
  assert.deepEqual(sections.map((section) => section.kind), ["active", "new", "history"]);

  const [active, fresh, history] = sections;
  assert.deepEqual(active.rows.map((row) => row.label), ["codex #1", "claude #1"]);
  assert.deepEqual(active.rows[0].actions, ["peek", "tab", "stop", "close"], "a working member can be stopped");
  assert.deepEqual(active.rows[1].actions, ["peek", "tab", "stop", "close"], "a blocked member's turn can be stopped from its host");
  assert.deepEqual(fresh.rows.map((row) => row.label), ["Codex", "Claude"]);
  assert.deepEqual(fresh.rows[0].actions, [], "adding a member never spawns a host");
  assert.deepEqual(history.rows.map((row) => [row.label, row.actions]), [
    // A closed member has no host, so Open tab could never work for it: Reopen only.
    ["codex #3", ["reopen"]],
    ["codex #4", ["tab"]],
  ]);
});

test("the empty Group Chat says what it is and where it runs", () => {
  assert.equal(groupEmptyStateText({ cwd: "/work/tree", members: [] }), "Group Chat · /work/tree");
  assert.equal(groupEmptyStateText({ cwd: "/work/tree", members: [member(), member({ id: "s-2", ordinal: 2, label: "codex #2" })] }),
    "Group Chat · @codex #1, @codex #2 · /work/tree");
  assert.equal(groupEmptyStateText({ cwd: "", members: [] }), "Group Chat");
});



test("the Group Chat context popover follows the addressed member, reports only that member, and exposes sources/cache", () => {
  const members = [
    member({ id: "s-1", label: "codex #1", lastActiveAt: 30, model: "Codex Model", usage: { percent: 20, contextTokens: 20_000, contextWindow: 100_000 }, telemetry: { cacheHitPct: 22 } }),
    member({ id: "s-2", provider: "claude", label: "claude #1", lastActiveAt: 10, model: { name: "Claude Model", contextWindow: 200_000 }, usage: { percent: 40, contextTokens: 80_000, contextWindow: 200_000 }, telemetry: { cacheHitPct: 65, cacheReadTokens: 30_000, effectiveInputTokens: 40_000, cacheScope: "this execution", cacheSource: "member telemetry" } }),
  ];
  const snapshots = {
    "s-1": { status: "sent", itemId: "turn-codex", text: "Codex input", images: [], tools: [], pendingToolCount: 0 },
    "s-2": { status: "sent", itemId: "turn-claude", text: "Claude input", images: [{ path: "/repo/diagram.png" }], tools: [
      { id: "tool-claude-first", title: "Read member context" },
      { id: "tool-claude-second", title: "Inspect diagram" },
    ], pendingToolCount: 0 },
  };
  const requested = [];
  const view = {
    groupMode: true,
    membersOpen: false,
    contextDetailsOpen: false,
    store: { state: { model: { name: "PRIMARY MUST NOT LEAK" }, usage: { contextTokens: 999_999 }, telemetry: { cacheHitPct: 99 } } },
    group: { roster: () => members },
    composer: { delegationTarget: () => ({ sessionId: "s-2" }) },
    contextSourceSnapshot(id) { requested.push(id); return snapshots[id] ?? null; },
    contextSourceExpanded: (key) => key === "context-source-prompt",
    openContextSource(source) { view.openedSource = source; },
    toggleContextSource() {},
    groupControl() {},
    groupProviders: [],
    setContextDetailsOpen(open) { this.contextDetailsOpen = open; },
  };

  const closed = groupFooter(view, theme, { width: 500 });
  const groupContextTrigger = walkNodes(closed).find((node) => node.idValue === "group-context");
  assert.match(textIn(groupContextTrigger), /40%/, "the trigger floors the displayed percent like the detail row");
  const popover = walkNodes(closed).find((node) => node.kind === "popover" && node.name === "group-context-details");
  assert.ok(popover);
  assert.equal(popover.openValue, false);
  popover.openHandler(true, {});
  assert.equal(view.contextDetailsOpen, true, "the real footer popover opens through the context detail setter");

  const opened = groupFooter(view, theme, { width: 500 });
  const panel = walkNodes(opened).find((node) => node.idValue === "context-details");
  assert.ok(panel);
  assert.equal(panel.scrollable, true, "the long context detail remains scrollable");
  const detailText = textIn(panel);
  assert.match(detailText, /claude #1 · context details/);
  assert.match(detailText, /Claude Model/);
  assert.match(detailText, /80,000 tokens \/ 200,000 tokens · 40% used/);
  assert.match(detailText, /Cache hit rate/);
  assert.match(detailText, /65%/);
  assert.match(detailText, /30,000 \/ 40,000 tokens/);
  assert.match(detailText, /Claude input/);
  assert.match(detailText, /diagram\.png/);
  assert.match(detailText, /Read member context/);
  assert.match(detailText, /Inspect diagram/);
  const firstTool = walkNodes(panel).find((node) => node.idValue === "context-source-tool-1");
  const secondTool = walkNodes(panel).find((node) => node.idValue === "context-source-tool-2");
  assert.ok(firstTool?.clickHandler && secondTool?.clickHandler, "each member tool source has its own visible action");
  firstTool.clickHandler(null, {});
  assert.deepEqual(view.openedSource, { kind: "row", rowId: "reply-turn-claude" }, "host child tool ids route to the parent Member Turn reply");
  assert.doesNotMatch(detailText, /Codex Model|PRIMARY MUST NOT LEAK/);
  assert.deepEqual(requested, ["s-2"], "input sources are read only while the detail popover is open");

  view.composer.delegationTarget = () => null;
  const recent = groupFooter(view, theme, { width: 500 });
  const recentPanel = walkNodes(recent).find((node) => node.idValue === "context-details");
  assert.match(textIn(recentPanel), /codex #1 · context details/);
  assert.match(textIn(recentPanel), /Codex Model/);
  assert.deepEqual(requested, ["s-2", "s-1"], "without an @ target the most recently active member is selected");

  view.composer.delegationTarget = () => ({ sessionId: "s-2" });
  snapshots["s-2"] = { ...snapshots["s-2"], itemId: null };
  const unknownToolTarget = groupFooter(view, theme, { width: 500 });
  const readOnlyTool = walkNodes(unknownToolTarget).find((node) => node.idValue === "context-source-tool-1");
  assert.ok(readOnlyTool);
  assert.equal(readOnlyTool.clickHandler, undefined, "member tools stay read-only without a known parent reply row");
});

test("the Group Chat context trigger stays compact and disappears without a member", () => {
  const view = {
    groupMode: true,
    membersOpen: false,
    contextDetailsOpen: false,
    group: { roster: () => [member({ usage: { percent: 50 } })] },
    composer: { delegationTarget: () => null },
    contextSourceSnapshot: () => ({ status: "sent", itemId: "turn", text: "input", images: [], tools: [], pendingToolCount: 0 }),
    contextSourceExpanded: () => false,
    groupControl() {},
    groupProviders: [],
    setContextDetailsOpen() {},
  };
  const narrow = groupFooter(view, theme, { width: 230 });
  const trigger = walkNodes(narrow).find((node) => node.idValue === "group-context");
  assert.ok(trigger);
  assert.equal(textIn(trigger), "", "a very narrow footer keeps only the context ring");

  view.group.roster = () => [member({ usage: null, telemetry: null })];
  const unknown = groupFooter(view, theme, { width: 230 });
  const unknownTrigger = walkNodes(unknown).find((node) => node.idValue === "group-context");
  assert.ok(unknownTrigger);
  assert.equal(textIn(unknownTrigger), "", "unknown context remains a glyph at the narrowest width");
  assert.equal(unknownTrigger.nodes.find((node) => node.kind === "icon")?.iconName, "circle-half", "the narrow unknown state uses an installed Chat icon");

  view.group.roster = () => [];
  const empty = groupFooter(view, theme, { width: 230 });
  assert.equal(walkNodes(empty).some((node) => node.idValue === "group-context"), false);
});

test("a closed member and a cold one are told apart with the shared words", () => {
  const sections = memberSections({
    providers: [],
    members: [
      member({ id: "s-1", status: "closed", state: "closed", sessionFile: "/s/1.jsonl" }),
      member({ id: "s-2", label: "codex #2", ordinal: 2, warm: false, state: "cold" }),
    ],
  });
  const active = sections.find((section) => section.kind === "active");
  const history = sections.find((section) => section.kind === "history");
  assert.deepEqual(active.rows.map((row) => row.state), ["cold"], "a cold member has no host but still belongs to the Group Chat");
  assert.deepEqual(history.rows.map((row) => row.state), ["closed"]);
  assert.equal(MEMBER_WORD.closed, "Closed");
  assert.equal(MEMBER_WORD.cold, "Cold");
});
