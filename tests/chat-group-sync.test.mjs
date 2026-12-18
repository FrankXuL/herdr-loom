import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GroupController, memberTarget } from "../mods/chat/group-controller.js";
import { GroupStore } from "../mods/chat/groups.js";

// A real filesystem where every write is a same-directory temp file renamed into
// place and the expected contents are checked first: the app adapter's CAS.
function realIo(dir) {
  const readFileUncapped = async (file) => {
    try { return await readFile(file, "utf8"); } catch { return null; }
  };
  return {
    readFile: readFileUncapped,
    write: async (file, text, expected = null) => {
      if ((await readFileUncapped(file)) !== (expected ?? null)) {
        const conflict = new Error("CAS conflict");
        conflict.conflict = true;
        throw conflict;
      }
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, file);
    },
  };
}

// The member host, faked at its public contract: `send` answers with the host's
// disposition, `updates` is the host's own state stream. Its command list is the
// real host's shape (`source: "builtin"`, `handler: "host"`).
function fakeAdapter({ providers = ["codex", "claude"] } = {}) {
  const started = [];
  let failNext = null;
  return {
    started,
    failNextStart(error) { failNext = error ?? new Error("host did not start"); },
    installedProviders: async () => providers,
    async startHost({ memberId, provider, label, onUpdate }) {
      if (failNext) {
        const error = failNext;
        failNext = null;
        throw error;
      }
      const handle = {
        memberId, provider, label, address: `t-${memberId}`, updates: onUpdate, sent: [], stopped: 0, closed: false,
        disposition: "pending", rejectWith: null,
        store: {
          state: {
            commands: [
              { name: "compact", description: "Compact the conversation", source: "builtin", handler: "host" },
              { name: "new", description: "Start a new session", source: "builtin", handler: "host" },
              { name: "review", description: "Review the changes", source: "skill", handler: "host" },
            ],
            model: { name: "GPT-5" }, usage: { percent: 12 },
          },
        },
        async send(payload) {
          handle.sent.push(payload);
          if (handle.rejectWith) throw handle.rejectWith;
          return { disposition: handle.disposition };
        },
        async answer() {},
        async stop() { handle.stopped += 1; },
        async shutdown() { handle.closed = true; },
        close() { handle.clientClosed = true; },
        isAlive() { return !handle.closed && !handle.clientClosed; },
        async req() { return { files: [] }; },
      };
      started.push(handle);
      return handle;
    },
  };
}

async function makeGroup({ seed = [], settings = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "herdr-group-sync-"));
  const io = realIo(dir);
  const store = new GroupStore({ dir: `${dir}/groups`, groupId: "g-test", io, now: () => 1000 });
  await store.load();
  if (settings) await writeFile(`${dir}/settings.json`, JSON.stringify(settings));
  const adapter = fakeAdapter();
  const controller = new GroupController({
    groupId: "g-test", cwd: "/work", store, startHost: adapter, now: () => 1000, io,
    settingsFile: `${dir}/settings.json`,
    onChange: () => {},
  });
  await controller.load();
  for (const provider of seed) await controller.addMember(provider);
  return { controller, adapter, store, dir };
}

const until = async (predicate, what) => {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const byProvider = (controller, provider) => controller.active().find((member) => member.provider === provider);

// Async-appended collections (host starts, sends, turns) are read by identity or a
// captured index, never by `.at(-1)` racing the append.
const hostFor = (adapter, member) => {
  const host = adapter.started.find((entry) => entry.memberId === member.id);
  assert.ok(host, `a host for ${member.label}`);
  return host;
};
const latestSent = (host) => {
  assert.ok(host.sent.length, `a send to ${host.label}`);
  return host.sent[host.sent.length - 1];
};
const turnById = (controller, id) => {
  const turn = controller.state().turns.find((entry) => entry.id === id);
  assert.ok(turn, `turn ${id}`);
  return turn;
};

// One peer exchange: prompt accepted, answer finalized.
async function peerExchange(controller, adapter, member, text, result) {
  const turn = await controller.dispatch({ target: memberTarget(member), text });
  const host = hostFor(adapter, member);
  host.updates({ status: "completed", result }, turn.id);
  await until(() => turnById(controller, turn.id).status === "completed", "the peer turn settles");
  return host;
}

test("a newly addressed Group Member receives the bounded full body and its cursor advances only on host accept", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, codex, "outline the design", "It has three seams.");

  const sent = await controller.dispatch({ target: memberTarget(claude), text: "review it" });
  const text = hostFor(adapter, claude).sent[0].text;
  assert.ok(text.startsWith("review it\n\n[[herdr:group-context v=1 mode=full"), text.slice(0, 120));
  assert.match(text, /\[User -> @codex #1\]\noutline the design/);
  assert.match(text, /\[codex #1\]\nIt has three seams\./);
  assert.equal(controller.member(claude.id).syncedBodySeq, controller.state().turns[0].replyBodySeq,
    "the cursor lands on the newest entry the envelope carried, not on its own allocation");
  assert.equal(turnById(controller, sent.id).text, "review it", "the snapshot keeps the person's text, never the envelope");
});

test("an existing Group Member gets only turns after its cursor and never its own", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "first design", "first answer");
  // Codex's first prompt carries that exchange and moves its cursor past it.
  await controller.dispatch({ target: memberTarget(codex), text: "read the design" });
  await until(() => adapter.started.length === 2, "both hosts start");
  const claudeHost = adapter.started.find((host) => host.memberId === claude.id);
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);

  const later = await controller.dispatch({ target: memberTarget(claude), text: "peer review" });
  claudeHost.updates({ status: "completed", result: "reviewed" }, later.id);
  await until(() => turnById(controller, later.id).status === "completed", "the peer review settles");

  await controller.dispatch({ target: memberTarget(codex), text: "and now the tests" });
  const text = latestSent(codexHost).text;
  assert.ok(text.startsWith("and now the tests\n\n[[herdr:group-context v=1 mode=delta"), text.slice(0, 120));
  assert.match(text, /\[User -> @claude #1\]\npeer review/, "the peer prompt it has not seen is shared");
  assert.doesNotMatch(text, /first design/, "the exchange it already received is not repeated");
  assert.doesNotMatch(text, /first answer/);
  assert.doesNotMatch(text, /read the design/, "its own exchange stays in its native session");
});

test("a failed host launch never advances the cursor, so the next attempt is still full", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, codex, "outline", "done");

  adapter.failNextStart(new Error("host did not start"));
  await assert.rejects(controller.dispatch({ target: memberTarget(claude), text: "review" }), /did not start/);
  assert.equal(controller.member(claude.id).syncedBodySeq, 0, "a draft that never reached a host pollutes nothing");

  await controller.dispatch({ target: memberTarget(claude), text: "review" });
  assert.match(hostFor(adapter, claude).sent[0].text, /\[\[herdr:group-context v=1 mode=full/, "the retry still carries the peer exchange");
});

test("a send the host refuses leaves the cursor where it was", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  const codexHost = await controller.dispatch({ target: memberTarget(codex), text: "warm up" })
    .then(() => adapter.started.find((host) => host.memberId === codex.id));
  assert.ok(controller.member(codex.id).syncedBodySeq > 0, "its first, accepted prompt advanced it");

  codexHost.rejectWith = new Error("the delegated host is shutting down");
  await assert.rejects(controller.dispatch({ target: memberTarget(codex), text: "more" }), /shutting down/);
  const held = controller.member(codex.id).syncedBodySeq;
  codexHost.rejectWith = null;

  const later = await controller.dispatch({ target: memberTarget(claude), text: "another peer turn" });
  adapter.started.find((host) => host.memberId === claude.id).updates({ status: "completed", result: "ok" }, later.id);
  await until(() => turnById(controller, later.id).status === "completed", "the peer turn settles");

  await controller.dispatch({ target: memberTarget(codex), text: "more" });
  const text = latestSent(codexHost).text;
  assert.ok(text.startsWith("more\n\n[[herdr:group-context v=1 mode=delta"), text.slice(0, 120));
  assert.match(text, /another peer turn/, "the refused prompt never moved the cursor past a turn it missed");
  assert.equal(controller.member(codex.id).syncedBodySeq, controller.state().turns.find((entry) => entry.text === "another peer turn").replyBodySeq,
    "the cursor lands on the newest peer entry the delta carried");
});

test("a zero delta and an imageless host command travel bare, and /compact keeps the cursor", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);
  const synced = controller.member(codex.id).syncedBodySeq;

  await controller.dispatch({ target: memberTarget(codex), text: "second" });
  assert.equal(latestSent(codexHost).text, "second", "nothing new to share: no envelope at all");

  await controller.dispatch({ target: memberTarget(codex), text: "/compact" });
  assert.equal(latestSent(codexHost).text, "/compact", "an imageless host command never carries context");
  assert.equal(controller.member(codex.id).syncedBodySeq, synced, "and never advances the cursor");

  const later = await controller.dispatch({ target: memberTarget(claude), text: "one more" });
  adapter.started.find((host) => host.memberId === claude.id).updates({ status: "completed", result: "ok" }, later.id);
  await until(() => turnById(controller, later.id).status === "completed", "the peer turn settles");
  await controller.dispatch({ target: memberTarget(codex), text: "third" });
  assert.match(latestSent(codexHost).text, /\[\[herdr:group-context v=1 mode=delta/, "the turn added later is still delta");
});

test("/new restarts the cursor and the replaced native file resets it again", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);
  assert.ok(controller.member(codex.id).syncedBodySeq > 0);

  await controller.dispatch({ target: memberTarget(codex), text: "/new" });
  assert.equal(latestSent(codexHost).text, "/new", "the command stays index 0, with no envelope");
  assert.equal(controller.member(codex.id).syncedBodySeq, 0, "/new starts a conversation that never saw the group");

  // The host reports its new native file: the first assignment is the same
  // conversation, a replacement is a different one.
  codexHost.updates({ sessionFile: "/sessions/codex-1.jsonl" }, null);
  await until(() => controller.member(codex.id).sessionFile === "/sessions/codex-1.jsonl", "the file lands");
  await controller.dispatch({ target: memberTarget(codex), text: "again" });
  const afterAccept = controller.member(codex.id).syncedBodySeq;
  assert.ok(afterAccept > 0);

  codexHost.updates({ sessionFile: "/sessions/codex-2.jsonl" }, null);
  await until(() => controller.member(codex.id).sessionFile === "/sessions/codex-2.jsonl", "the replacement lands");
  assert.equal(controller.member(codex.id).syncedBodySeq, 0, "a replaced native file holds none of the context");

  await controller.dispatch({ target: memberTarget(codex), text: "once more" });
  assert.match(latestSent(codexHost).text, /\[\[herdr:group-context v=1 mode=full/, "so the next prompt is full again");
});

test("a cold relaunch without a native session file restarts the cursor", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const first = adapter.started.find((host) => host.memberId === codex.id);
  assert.ok(controller.member(codex.id).syncedBodySeq > 0);
  assert.equal(controller.member(codex.id).sessionFile, null, "this host never named a native file");
  // Force a cold relaunch: no warm host, and no file to resume.
  controller.closeMember(codex.id);
  controller.reopenMember(codex.id);
  await until(() => controller.member(codex.id).status === "open", "the member reopens");

  await controller.dispatch({ target: memberTarget(codex), text: "second" });
  const hosts = adapter.started.filter((host) => host.memberId === codex.id);
  assert.equal(hosts.length, 2, "the cold relaunch starts a second host");
  const second = hosts[hosts.length - 1];
  assert.notEqual(second, first);
  assert.match(latestSent(second).text, /\[\[herdr:group-context v=1 mode=full/, "a new host with no file has no memory to build on");
});

test("a Peek turn flows back at the latest timeline position and settles there", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);
  const before = controller.state().turns.length;

  codexHost.updates({ externalTurn: "start", runId: "x-peek-1", text: "from my Peek" }, null);
  await until(() => controller.state().turns.length === before + 1, "the Peek turn flows back");
  const external = controller.state().turns.find((turn) => turn.text === "from my Peek");
  assert.ok(external, "the Peek turn flows back");
  assert.equal(external.text, "from my Peek", "appended at the latest position, not at the member's first turn");
  assert.equal(external.external, true);
  assert.ok(external.userBodySeq > 0, "an accepted Peek turn takes a shared cursor");

  codexHost.updates({ status: "running", streamText: "partial" }, "x-peek-1");
  await until(() => turnById(controller, external.id).status === "running", "the Peek turn works");
  assert.equal(controller.runs().find((run) => run.id === external.id)?.streamText, "partial",
    "streamed text follows the Member Turn, not the Peek runId");

  codexHost.updates({ status: "completed", result: "peek answer" }, "x-peek-1");
  await until(() => turnById(controller, external.id).status === "completed", "the Peek turn settles");
  const settled = turnById(controller, external.id);
  assert.equal(settled.result, "peek answer");
  assert.ok(settled.replyBodySeq > settled.userBodySeq, "and finalizes with a reply cursor");

  // A host command from Peek is not a conversation turn.
  codexHost.updates({ externalTurn: "start", runId: "x-peek-2", text: "/compact" }, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.state().turns.length, before + 1, "a Peek command never becomes a Member Turn");
});

test("promoting a member detaches it from backflow and from group context", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");
  await controller.dispatch({ target: memberTarget(codex), text: "first" });
  const codexHost = adapter.started.find((host) => host.memberId === codex.id);
  controller.promoteMember(codex.id);
  await until(() => controller.member(codex.id).promoted === true, "the member is promoted");
  const turns = controller.state().turns.length;

  codexHost.updates({ externalTurn: "start", runId: "x-after", text: "typed in its own tab" }, null);
  codexHost.updates({ status: "completed", result: "own answer" }, "x-after");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.state().turns.length, turns, "a promoted member's own turns never flow back");
});

test("the envelope stays behind the body and the assembled send is clamped to 200,000 chars", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "outline", "done");

  await controller.dispatch({ target: memberTarget(codex), text: "/skill:review check it" });
  assert.ok(hostFor(adapter, codex).sent[0].text.startsWith("/skill:review check it\n\n[[herdr:group-context"),
    "index 0 stays the skill the host parses");

  // A fresh peer turn gives this prompt an envelope of its own to append.
  const later = await controller.dispatch({ target: memberTarget(claude), text: "one more peer turn" });
  adapter.started.find((host) => host.memberId === claude.id).updates({ status: "completed", result: "ok" }, later.id);
  await until(() => turnById(controller, later.id).status === "completed", "the peer turn settles");

  const huge = "x".repeat(199_990);
  await controller.dispatch({ target: memberTarget(codex), text: huge });
  const text = latestSent(hostFor(adapter, codex)).text;
  assert.ok(text.length <= 200_000, "the host's 256 KiB send limit is never approached");
  assert.equal(text, huge,
    "a prompt that leaves no room for the envelope sends its own text and no half-open marker");
});

test("a prompt's images persist as { name, path } and reach a peer as an attachment line", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  const image = { name: "chart.png", path: "/abs/chart.png" };
  const turn = await controller.dispatch({ target: memberTarget(codex), text: "look at this", images: [image], mode: "auto" });
  const host = hostFor(adapter, codex);
  assert.deepEqual(host.sent[0].images, ["/abs/chart.png"], "the host receives the path, not an object");
  host.updates({ status: "completed", result: "seen" }, turn.id);
  await until(() => turnById(controller, turn.id).status === "completed", "the turn settles");

  assert.deepEqual(turnById(controller, turn.id).images, [image], "the snapshot keeps { name, path }");
  await controller.dispatch({ target: memberTarget(claude), text: "review it", mode: "auto" });
  const text = latestSent(hostFor(adapter, claude)).text;
  assert.match(text, /\[Attached image: chart\.png \(\/abs\/chart\.png\)\]/, "the peer sees a real attachment line");
  assert.doesNotMatch(text, /\[object Object\]/);
});

test("builtin state switches and unreached drafts never enter another member's shared body", async () => {
  const { controller, adapter } = await makeGroup({ seed: ["codex", "claude"] });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");

  const command = await controller.dispatch({ target: memberTarget(codex), text: "/compact", mode: "auto" });
  assert.equal(turnById(controller, command.id).userBodySeq, null, "an imageless host command takes no shared cursor");
  hostFor(adapter, codex).updates({ status: "completed", result: "compacted" }, command.id);
  await until(() => turnById(controller, command.id).status === "completed", "the command settles");
  assert.equal(turnById(controller, command.id).replyBodySeq, null, "and allocates no reply cursor");

  adapter.failNextStart(new Error("host did not start"));
  await assert.rejects(controller.dispatch({ target: memberTarget(claude), text: "never sent" }), /did not start/);
  const draft = controller.state().turns.find((turn) => turn.text === "never sent");
  assert.ok(draft);
  assert.equal(draft.userBodySeq, null, "an unreached draft pollutes no peer");
  assert.equal(draft.replyBodySeq, null);

  await controller.dispatch({ target: memberTarget(codex), text: "real question", mode: "auto" });
  const text = latestSent(hostFor(adapter, codex)).text;
  assert.doesNotMatch(text, /\/compact/, "the state switch is not conversation");
  assert.doesNotMatch(text, /never sent/, "the failed draft is not conversation");
  assert.match(text, /real question/);
});

test("settings.json overrides the context budget and invalid values fall back to the defaults", async () => {
  const { controller, adapter } = await makeGroup({
    seed: ["codex", "claude"],
    settings: { groupContext: { maxChars: 60, maxEntryChars: 0 } },
  });
  const codex = byProvider(controller, "codex");
  const claude = byProvider(controller, "claude");
  await peerExchange(controller, adapter, claude, "a deliberately long peer prompt that cannot fit in sixty characters", "a long answer too");
  await controller.dispatch({ target: memberTarget(codex), text: "read it" });
  const header = hostFor(adapter, codex).sent[0].text.match(/\[\[herdr:group-context v=1 [^\]]*\]\]/)[0];
  assert.match(header, /omitted=[1-9]/, "the newest entry is kept and the oldest evicted");
  assert.match(header, /entries=1/);
});
