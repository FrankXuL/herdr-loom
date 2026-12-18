import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GROUP_DEFAULT_TITLE, GroupController } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";
import { GROUP_TITLE, groupTabTitle } from "../mods/wb-tabs/groups.js";
import { MEMBER_WORD, byRecentActivity } from "../mods/chat/group-rules.js";

// The person's own name for a Group Chat (spec #34 story 45 / 2C): it is buffered
// before the first Member Turn, persisted with the lock once the file exists, and
// published so the tab strip never overwrites it with the auto title.

function realIo(dir) {
  const readText = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    readFile: readText,
    write: async (file, text, expected = null) => {
      if ((await readText(file)) !== (expected ?? null)) {
        throw Object.assign(new Error("CAS conflict"), { conflict: true });
      }
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

function fakeAdapter() {
  const started = [];
  return {
    started,
    installedProviders: async () => ["codex"],
    async startHost({ memberId, provider, label, onUpdate }) {
      const handle = {
        memberId, provider, label, updates: onUpdate, address: `t-${memberId}`,
        store: { state: { commands: [] } },
        async send() { return { disposition: "queued" }; },
        isAlive() { return true; },
        async shutdown() {},
      };
      started.push(handle);
      return handle;
    },
  };
}

async function makeGroup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "herdr-group-rename-"));
  const io = realIo(dir);
  const store = new GroupStore({ dir: `${dir}/groups`, groupId: "g-rename", io, now: () => 1000 });
  await store.load();
  const adapter = fakeAdapter();
  const controller = new GroupController({ groupId: "g-rename", cwd: "/work", store, startHost: adapter, now: () => 1000, io });
  await controller.load();
  return { controller, store, adapter, dir, io };
}

const until = async (predicate, what) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test("a rename before the first message is kept in memory and locks the title", async () => {
  const { controller, store, dir } = await makeGroup();
  await controller.rename("Design review");

  assert.equal(controller.state().title, "Design review");
  assert.equal(controller.state().titleLocked, true, "the auto title may never overwrite it now");
  assert.equal(await readFile(`${dir}/groups/g-rename.json`, "utf8").catch(() => null), null,
    "an empty Group Chat still leaves no file on disk");
});

test("a rename after the first Member Turn is durable with its lock", async () => {
  const { controller, store, dir, adapter } = await makeGroup();
  await controller.addMember("codex");
  const codex = controller.active()[0];
  await controller.dispatch({ target: { kind: "session", sessionId: codex.id, provider: "codex", label: codex.label }, text: "first instruction" });
  adapter.started.find((host) => host.memberId === codex.id).updates({ status: "completed", result: "Done." }, controller.state().turns[0].id);
  await until(() => controller.state().turns[0].status === "completed", "the turn settles");
  await store.flush();
  assert.equal(JSON.parse(await readFile(`${dir}/groups/g-rename.json`, "utf8")).titleLocked, false,
    "an untouched group is not locked");

  await controller.rename("Design review");
  await until(() => JSON.parse(controller.store.latest ?? "{}").title === "Design review", "the rename is queued");
  await store.flush();
  const saved = JSON.parse(await readFile(`${dir}/groups/g-rename.json`, "utf8"));
  assert.equal(saved.title, "Design review");
  assert.equal(saved.titleLocked, true, "a restart reads the person's name, not the first instruction");
  assert.equal(controller.state().turns.length, 1, "the earlier turns survive the rename");
});

test("the rename is published and a blank one changes nothing", async () => {
  const { controller } = await makeGroup();
  await controller.rename("  Design review  ");
  const entry = controller.entry({ pane: "pane-1", tab: "tab-1" });
  assert.equal(entry.title, "Design review", "the name is trimmed");
  assert.equal(entry.titleLocked, true, "and the catalog says it is the person's own");

  await controller.rename("   ");
  assert.equal(controller.state().title, "Design review", "an empty name is not a rename");
});

test("a long rename is clamped to the 32 characters a tab can carry", async () => {
  const { controller } = await makeGroup();
  await controller.rename("Refactor the whole Group Chat snapshot store today");
  const title = controller.entry().title;
  assert.equal(title.length, 32);
  assert.ok(title.endsWith("…"));
});

test("the group tab prefers a locked rename over the auto title and a hand rename over both", () => {
  const auto = { groupId: "g-1", title: "fix the recall menu", titleLocked: false };
  assert.equal(groupTabTitle("Group Chat", auto), "fix the recall menu", "the derived title names an untouched tab");

  const locked = { ...auto, title: "Design review", titleLocked: true };
  assert.equal(groupTabTitle("Group Chat", locked), "Design review", "a locked rename wins over the auto title");
  assert.equal(groupTabTitle("An older name", locked), "Design review", "and over a stale tab name");

  const handRenamed = { groupId: "g-1", title: "fix the recall menu", titleLocked: false };
  assert.equal(groupTabTitle("Design", handRenamed), "Design",
    "a tab the person renamed by hand keeps their name (spec #34 story 45)");
  assert.equal(groupTabTitle("tb7", auto), "fix the recall menu", "an automatic tab number never wins");
  assert.equal(groupTabTitle("Group Chat", { groupId: "g-1", title: null, titleLocked: false }), GROUP_TITLE);
  assert.equal(GROUP_DEFAULT_TITLE, GROUP_TITLE, "the runtime and the tab strip agree on the default");
});

// ---- the popover's rename row (chrome.js, loaded with stub bindings) ----------

const chromeSource = await readFile(new URL("../mods/chat/chrome.js", import.meta.url), "utf8");
const chromeBody = chromeSource.replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");

function fakeElement() {
  const node = { _children: [], _props: {} };
  const builder = new Proxy(node, {
    get(target, method) {
      if (method in target) return target[method];
      if (method === "id") return (value) => { target._id = value; return builder; };
      if (method === "child") return (value) => { target._children.push(value); return builder; };
      if (method === "children") return (values) => { target._children.push(...values); return builder; };
      if (method === "when") return (condition, render) => { if (condition) render(builder); return builder; };
      if (method === "on_click") return (callback) => { target.onClick = callback; return builder; };
      if (method === "toJSON") return undefined;
      return (...args) => { target._props[method] = args; return builder; };
    },
  });
  return builder;
}

const { membersPopover, memberAction } = new Function(
  "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money", "providerIcon",
  "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps", "GROUP_TITLE", "MEMBER_WORD", "byRecentActivity",
  `${chromeBody}\nreturn { membersPopover, memberAction };`,
)(fakeElement, fakeElement, fakeElement, fakeElement, { new: () => fakeElement() }, "chat", () => "", String,
  () => fakeElement(), String, () => fakeElement(), () => fakeElement(), () => "", () => ({}), (x) => x, () => fakeElement(), () => fakeElement(),
  GROUP_TITLE, MEMBER_WORD, byRecentActivity);

const theme = {
  border: "#ddd", popover: "#fff", surface: "#fff", hover: "#eee", muted: "#777", foreground: "#111",
  dim: "#999", accent: "#07c", ansi1: "#f00", raised: "#f4f4f4", input: "#ccc", background: "#fff",
};

const nodes = (value, out = []) => {
  if (!value || typeof value !== "object") return out;
  out.push(value);
  for (const child of value._children ?? []) nodes(child, out);
  return out;
};

test("the Members popover no longer carries an in-page rename row (renaming lives on the tab)", () => {
  const view = { groupControl: () => {}, groupProviders: [] };
  const popover = membersPopover(view, theme, [{ id: "s-1", provider: "codex", ordinal: 1, label: "codex #1", status: "open", promoted: false, state: "idle" }]);

  assert.equal(nodes(popover).some((node) => node._id === "group-rename-row"), false,
    "the Group Chat is renamed from its tab, not a popover row");
});

test("a promoted member's tab action says Open tab, not a second Promote", () => {
  assert.deepEqual(memberAction({ state: "tab" }, "tab"),
    { word: "Open tab", tip: "Focus the Chat tab that owns this Group Member" });
  assert.deepEqual(memberAction({ state: "idle" }, "tab"),
    { word: "↗ Tab", tip: "Promote this Group Member into a Primary Chat tab of its own" },
    "an active member is still promoted, not opened");
  assert.deepEqual(memberAction({ state: "closed" }, "reopen"), { word: "Reopen", tip: "Reopen this Group Member cold; its next @ wakes it" });

  const view = { groupControl: () => {}, groupProviders: [] };
  const popover = membersPopover(view, theme, [{ id: "s-4", provider: "codex", ordinal: 4, label: "codex #4", status: "open", promoted: true, state: "tab" }]);
  const tabButton = nodes(popover).find((node) => node._id === "member-tab-s-4");
  assert.ok(tabButton, "a promoted member's history row keeps its tab action");
  assert.deepEqual(tabButton._props.tooltip, ["Focus the Chat tab that owns this Group Member"]);
});
