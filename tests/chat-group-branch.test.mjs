import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GroupController, gitDirFrom, parseGitHead } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";

// The footer's branch chip in a Group Chat (spec #34 story 30): a group has no
// Primary Agent to report `state.git`, so the branch comes from its folder.

const HEAD = "ref: refs/heads/feat/spec34-review-fix2\n";

// The Group snapshot's own files, so a member can be added for real.
function memoryIo() {
  const disk = new Map();
  return {
    readFile: async (file) => disk.get(file) ?? null,
    write: async (file, text) => { disk.set(file, text); },
  };
}

// The folder's git files, each read recorded: the chip must not start a host.
function gitIo(files = {}) {
  const reads = [];
  return {
    reads,
    readFile: async (file) => {
      reads.push(file);
      return Object.hasOwn(files, file) ? files[file] : null;
    },
  };
}

async function makeController({ cwd = "/work/repo", io = gitIo(), now = () => 1000 } = {}) {
  const started = [];
  const adapter = {
    installedProviders: async () => ["codex"],
    async startHost({ memberId, provider, label, sessionFile = null, onUpdate }) {
      const handle = {
        memberId, provider, label, sessionFile, updates: onUpdate, address: `t-${memberId}`,
        store: { state: { commands: [] } },
        async send() { return { disposition: "queued" }; },
        isAlive() { return true; },
        async shutdown() {},
      };
      started.push(handle);
      return handle;
    },
  };
  const store = new GroupStore({ dir: "/state/groups", groupId: "g-branch", io: memoryIo(), now });
  await store.load();
  const controller = new GroupController({ groupId: "g-branch", cwd, store, startHost: adapter, now, io });
  await controller.load();
  return { controller, started };
}

test("git's own files name the branch a folder is on, without asking any host", () => {
  assert.deepEqual(parseGitHead(HEAD), { name: "feat/spec34-review-fix2", detached: false });
  assert.deepEqual(parseGitHead("ref: refs/heads/main\n"), { name: "main", detached: false });
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(parseGitHead(`${sha}\n`), { name: "0123456", detached: true }, "a detached HEAD shows its commit");
  assert.equal(parseGitHead(""), null, "no HEAD, no branch");
  assert.equal(parseGitHead(null), null);
  assert.equal(gitDirFrom("gitdir: /elsewhere/.git/worktrees/topic\n"), "/elsewhere/.git/worktrees/topic",
    "a linked worktree's `.git` is a file naming the real git dir");
  assert.equal(gitDirFrom("ref: refs/heads/main"), null);
});

test("a Group Chat reads its folder's branch before any member is warm", async () => {
  const io = gitIo({ "/work/repo/.git/HEAD": HEAD });
  const { controller, started } = await makeController({ io });

  assert.deepEqual(await controller.branch(), { name: "feat/spec34-review-fix2", detached: false });
  assert.deepEqual(io.reads, ["/work/repo/.git/HEAD"], "one small file, no host launched");
  assert.equal(started.length, 0, "reading the branch never starts a Group Member");
});

test("a linked worktree's branch is read through its gitdir pointer", async () => {
  const io = gitIo({
    "/work/repo/.git": "gitdir: /work/main/.git/worktrees/topic\n",
    "/work/main/.git/worktrees/topic/HEAD": "ref: refs/heads/topic\n",
  });
  const { controller } = await makeController({ io });

  assert.deepEqual(await controller.branch(), { name: "topic", detached: false });
});

test("a warm member's host is the authority once it reported a branch", async () => {
  const io = gitIo({ "/work/repo/.git/HEAD": HEAD });
  const { controller, started } = await makeController({ io });
  await controller.addMember("codex");
  const [codex] = controller.active();
  started.length = 0;
  await controller.dispatch({ target: { kind: "session", sessionId: codex.id, provider: "codex", label: codex.label }, text: "look" });
  const host = started[0];
  assert.ok(host, "the dispatch starts the member's host");
  host.store.state.git = { name: "release/2.0", detached: false };
  io.reads.length = 0;

  assert.deepEqual(await controller.branch(), { name: "release/2.0", detached: false });
  assert.deepEqual(io.reads, [], "the folder's HEAD is not even read while a host answers");
});

test("no folder and no host leaves the chip empty instead of guessing", async () => {
  const { controller } = await makeController({ cwd: "", io: gitIo() });
  assert.equal(await controller.branch(), null);
  const { controller: bare } = await makeController({ io: null });
  assert.equal(await bare.branch(), null);
  const { controller: missing } = await makeController({ io: gitIo() });
  assert.equal(await missing.branch(), null, "a folder that is not a git checkout has no branch");
});

// ---- the chip itself ---------------------------------------------------------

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

const iconsDrawn = [];
const { branchChip } = new Function(
  "div", "svg", "v_flex", "h_flex", "Popover", "MOD", "alpha", "count", "icon", "money", "providerIcon",
  "spans", "spansText", "unwrapHc", "withKey", "planProgress", "planSteps",
  `${chromeBody}\nreturn { branchChip };`,
)(
  fakeElement, fakeElement, fakeElement, fakeElement, { new: () => fakeElement() }, "chat", () => "", String,
  (name) => { iconsDrawn.push(name); return fakeElement(); }, String,
  (provider) => fakeElement(), () => fakeElement(), () => "", () => ({}), (x) => x, () => fakeElement(), () => fakeElement(),
);

const theme = { dim: "#999", hover: "#eee", muted: "#777" };
const text = (value, out = "") => {
  if (typeof value === "string") return `${out}${value}`;
  if (!value || typeof value !== "object") return out;
  return value._children.reduce((acc, child) => text(child, acc), out);
};

test("the chip draws the branch the view derived from the Group Chat's folder", () => {
  const view = { store: { state: { git: null } }, branchInfo: () => ({ name: "feat/spec34-review-fix2", detached: false }), control() {} };
  const chip = branchChip(view, theme, { width: 600 });
  assert.ok(chip, "a group with a git folder shows its chip before any member is warm");
  assert.equal(chip._id, "branch");
  assert.match(text(chip), /feat\/spec34-review-fix2/);
  assert.equal(view.branchShown, "feat/spec34-review-fix2");
  assert.deepEqual(iconsDrawn, ["git-branch"], "an attached HEAD wears the branch glyph");

  let copied = 0;
  const clicking = { ...view, control: (name) => { if (name === "branch") copied++; } };
  branchChip(clicking, theme, { width: 600 }).onClick();
  assert.equal(copied, 1, "the chip is wired to the branch control");
});

test("a detached HEAD draws its commit and a Chat keeps reading its own host's state", () => {
  iconsDrawn.length = 0;
  const detached = branchChip({ store: { state: { git: { name: "0123456", detached: true } } }, control() {} }, theme, { width: 600 });
  assert.match(text(detached), /0123456/);
  assert.deepEqual(iconsDrawn, ["git-commit"], "a detached HEAD wears the commit glyph");

  const chat = branchChip({ store: { state: { git: { name: "main", detached: false } } }, branchInfo: () => null, control() {} }, theme, { width: 600 });
  assert.match(text(chat), /main/, "a view with no derived branch falls back to what its host reported");

  assert.equal(branchChip({ store: { state: { git: null } }, branchInfo: () => null, control() {} }, theme, { width: 600 }), null,
    "no branch, no chip");
});
