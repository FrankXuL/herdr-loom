import assert from "node:assert/strict";
import test from "node:test";
import { createSnapshot, detectRecoveryPlan, normalizeSnapshot, restoreCommand } from "../mods/wb-session-restore/state.js";

const providerCases = [
  {
    agent: "claude",
    sessionFile: "/sessions/claude-ref.jsonl",
    refId: "claude-ref",
    explicitId: "claude-explicit-id",
    expectedArgs: (id) => ["claude", "--resume", id],
  },
  {
    agent: "codex",
    sessionFile: "/codex/rollout-01234567-89ab-cdef-0123-456789abcdef.jsonl",
    refId: "01234567-89ab-cdef-0123-456789abcdef",
    explicitId: "codex-explicit-id",
    expectedArgs: (id) => ["codex", "resume", id],
  },
  {
    agent: "agy",
    sessionFile: "/agy/conversation-ref.db",
    refId: "conversation-ref",
    explicitId: "agy-explicit-id",
    expectedArgs: (id) => ["agy", "--conversation", id],
  },
];

function paneFor(fields) {
  const snapshot = normalizeSnapshot({
    v: 1,
    savedAt: 1,
    activeSpaceId: "space",
    spaces: [{
      id: "space",
      folder: "/repo",
      tabs: [{ id: "tab", panes: [{ key: "agent-pane", kind: "agent", cwd: "/repo", ...fields }] }],
    }],
  });
  return snapshot.spaces[0].tabs[0].panes[0];
}

test("agent panes retain a session reference, derive missing IDs, and resume from ref-only input", () => {
  for (const { agent, sessionFile, refId, expectedArgs } of providerCases) {
    const pane = paneFor({ agent, sessionFile });
    assert.equal(pane.sessionFile, sessionFile);
    assert.equal(pane.sessionId, refId);
    assert.deepEqual(restoreCommand(pane).args.argv, expectedArgs(refId));
  }
});

test("an explicit agent session ID takes precedence when a session reference is also present", () => {
  for (const { agent, sessionFile, explicitId, expectedArgs } of providerCases) {
    const pane = paneFor({ agent, sessionFile, sessionId: explicitId });
    assert.equal(pane.sessionFile, sessionFile);
    assert.equal(pane.sessionId, explicitId);
    assert.deepEqual(restoreCommand(pane).args.argv, expectedArgs(explicitId));
  }
});

test("Pi agents and legacy provider terminals keep using the session file when both values exist", () => {
  const sessionFile = "/pi/sessions/current-session.jsonl";
  const explicitId = "metadata-id";
  const piAgent = paneFor({ agent: "pi", sessionFile, sessionId: explicitId });
  assert.deepEqual(restoreCommand(piAgent).args.argv, ["pi", "--session", sessionFile]);

  const terminal = {
    kind: "terminal",
    key: "legacy-terminal",
    provider: "pi",
    cwd: "/repo",
    sessionFile,
    sessionId: explicitId,
  };
  assert.deepEqual(restoreCommand(terminal).args.argv, ["pi", "--session", sessionFile]);
});

test("workspace snapshots capture wb-file-preview panes with local or remote file identity", () => {
  const snapshot = createSnapshot({
    spaces: [{
      id: "space", name: "Repo", folder: "/repo", machine: "remote-host", active: true,
      tabs: [{ id: "tab", name: "README" }],
    }],
    paneTrees: {
      tab: {
        type: "block",
        id: "preview-pane",
        content: {
          mod: "wb-file-preview",
          props: { uid: "preview-uid", space: "space", kind: "file", path: "/repo/README.md", on: "remote-host" },
        },
      },
    },
  });

  assert.equal(snapshot.spaces[0].tabs[0].panes.length, 1);
  assert.deepEqual(snapshot.spaces[0].tabs[0].panes[0], {
    key: "space/tab:0",
    kind: "file",
    paneId: "preview-pane",
    layoutPath: [],
    path: "/repo/README.md",
    on: "remote-host",
  });
});

test("file restore commands choose inline previews for legacy and current snapshots", () => {
  for (const path of ["/repo/README.md", "/repo/guide.markdown", "/repo/page.html", "/repo/page.htm"]) {
    const command = restoreCommand({ key: path, kind: "file", path, on: "remote-host" }, { spaceId: "new-space" });
    assert.equal(command.kind, "tab.new");
    assert.equal(command.args.mod, "wb-file-preview");
    assert.deepEqual(command.args.props, {
      uid: command.args.props.uid,
      space: "new-space",
      kind: "file",
      path,
      on: "remote-host",
      restoreKey: path,
    });
    assert.match(command.args.props.uid, /^restore-/);
    assert.equal(restoreCommand({ key: path, kind: "file", path, on: "remote-host" }, { spaceId: "new-space" }).args.props.uid, command.args.props.uid);
  }

  const ordinary = restoreCommand({ key: "plain", kind: "file", path: "/repo/plain.txt" });
  assert.equal(ordinary.args.mod, "ide-editor");
  assert.equal(ordinary.args.props.restoreKey, "plain");
});

test("an open preview with the same path and remote identity is treated as already present", () => {
  const saved = normalizeSnapshot({
    v: 1,
    savedAt: 1,
    activeSpaceId: "space",
    spaces: [{
      id: "space", folder: "/repo", machine: "remote-host", active: true, activeTabId: "tab",
      tabs: [{ id: "tab", panes: [{ key: "file", kind: "file", path: "/repo/README.md", on: "remote-host" }] }],
    }],
  });
  const current = [{
    id: "space", folder: "/repo", machine: "remote-host",
    tabs: [{ id: "tab", panes: [{
      pane: "preview-pane", mod: "wb-file-preview",
      props: { uid: "preview-uid", kind: "file", path: "/repo/README.md", on: "remote-host" },
    }] }],
  }];

  const plan = detectRecoveryPlan(saved, current, []);
  assert.equal(plan.eligible, false);
  assert.deepEqual(plan.skipped, [{ key: "file", reason: "already-present" }]);
});
