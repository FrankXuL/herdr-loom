// Group Chat runtime (spec #34 Phase 2A, ADR-0005).
//
// A Group Chat has no Primary Agent. Every outgoing message names one Group
// Member with a leading `@pill`, and that member is its own single-provider
// `herdr-chat-host` process with its own native session file. This module keeps
// the roster's live state (warm host, dialog, running Member Turn) and turns a
// dispatch into a Member Turn on the Group snapshot (`groups.js`).
//
// Pure: no herdr imports. Hosts come in through `startHost`, file access through
// the injected `GroupStore` io and `files`, time through `now`.

import { stripClientEnvelopes } from "./autonomous-delegation.js";
import { GROUP_TITLE, byRecentActivity, groupTitleText } from "./group-rules.js";
import { composeGroupMessage, encodeGroupContext, loadGroupContextLimits, stripGroupContext } from "./group-context.js";
import { permissionDialog, waitingDialog } from "./delegation.js";
import * as turnEvents from "./turn-events.js";

const WORKING = new Set(["starting", "running"]);
const TERMINAL = new Set(["completed", "failed", "stopped"]);

// The @ targets: open, unpromoted Group Members, most recently addressed first.
export function activeMembers(members = []) {
  return (members ?? [])
    .filter((m) => m && m.status === "open" && !m.promoted)
    .slice()
    .sort(byRecentActivity);
}

// A `--no-parent` member host whose Group Chat has no open pane any more
// (spec #34 2C): the reason to reap it, or null while it belongs somewhere. A
// live terminal only; a promoted host is a normal Chat's and labels no group.
export function memberOrphanReason(terminal, openGroups = new Set()) {
  if (!terminal || terminal.state !== "live") return null;
  if (terminal.labels?.["herdr-chat.role"] !== "group-member") return null;
  const group = terminal.labels?.["herdr-chat.group"];
  if (!group) return `orphan Group Member ${terminal.address} (it names no Group Chat)`;
  if (openGroups?.has?.(group)) return null;
  return `orphan Group Member ${terminal.address} (group ${group} has no open Group Chat)`;
}

// What the roster shows for one member right now: an approval outranks a turn
// in flight, a warm host that is doing nothing is idle, no host is cold.
export function memberStatus(member, { turn = null, dialog = null, waiting = null, warm = false } = {}) {
  if (!member) return "cold";
  if (member.status !== "open") return "closed";
  if (dialog || waiting) return "blocked";
  if (turn && WORKING.has(turn.status)) return "working";
  return warm ? "idle" : "cold";
}

// The composer's leading pill for a member, or null when it can no longer take
// a prompt (closed, or promoted into a Primary Chat of its own).
export function memberTarget(member) {
  if (!member || member.status !== "open" || member.promoted) return null;
  return { kind: "session", sessionId: member.id, provider: member.provider, label: member.label };
}

// A Group Member's Peek is a separate view: it carries no `groupMode`, so its
// `Open as tab` click arrives by terminal address (`this.sub`), never by member
// id. Each Group Chat view registers the members it owns here; the Peek routes
// the promote back to that view, which relabels the host and opens the
// top-level Primary Chat (spec #34 2C).
const memberOwners = new Map(); // memberId → { terminal, promote }

export function registerGroupMember(memberId, { terminal = null, promote } = {}) {
  if (!memberId || typeof promote !== "function") return false;
  memberOwners.set(memberId, { terminal: terminal ?? null, promote });
  return true;
}

export function unregisterGroupMember(memberId) {
  return memberOwners.delete(memberId);
}

// The Group Chat that owns the member whose warm host is `terminal`, or null.
export function groupMemberOwner(terminal) {
  if (!terminal || typeof terminal !== "string") return null;
  for (const [memberId, entry] of memberOwners) {
    if (entry.terminal === terminal) return { memberId, promote: entry.promote };
  }
  return null;
}

// The tab a Promoted Group Member opens as (spec #34 2C): a standard top-level
// Primary Chat on its own host and native session, with no `subagent` prop (so it
// hides and runs like any other Chat) and no group `mode`.
export function promotedTabProps(member, cwd = null) {
  if (!member?.id) return null;
  return {
    chat: member.id,
    provider: member.provider,
    ...(cwd ? { cwd } : {}),
    ...(member.sessionFile ? { session: member.sessionFile } : {}),
  };
}

// What a host update settles on the Member Turn it belongs to, or null when the
// update is about the session (its native file, the dialog it blocks on).
// `streamText` and `progress` ride along as the live half of a turn: they change
// on every host frame, so they never reach the snapshot (see `#keepLive`).
export function memberTurnPatch(update = {}) {
  const status = update.status;
  const live = {};
  if (Object.hasOwn(update, "progress")) live.progress = update.progress ?? null;
  if (Object.hasOwn(update, "streamText")) live.streamText = typeof update.streamText === "string" ? update.streamText : null;
  if (Object.hasOwn(update, "blocks")) live.blocks = Array.isArray(update.blocks) && update.blocks.length ? update.blocks : null;
  if (!TERMINAL.has(status) && status !== "running") return Object.keys(live).length ? live : null;
  if (status === "running") return { status, ...live };
  return {
    status,
    ...(Object.hasOwn(update, "result") ? { result: update.result } : {}),
    ...(Object.hasOwn(update, "error") ? { error: update.error } : {}),
    ...(Object.hasOwn(update, "noFinalReply") ? { noFinalReply: update.noFinalReply === true } : {}),
    ...(Object.hasOwn(update, "partial") ? { partial: typeof update.partial === "string" ? update.partial : null } : {}),
    ...(Object.hasOwn(update, "model") ? { model: update.model } : {}),
    ...(Object.hasOwn(update, "durationMs") ? { durationMs: update.durationMs } : {}),
    ...live,
  };
}

// The durable part of a patch: everything the snapshot keeps. The live half
// (streamText / progress) stays in the controller for the turn being read.
const durablePatch = ({ streamText, progress, ...rest }) => rest;

// Strict addressing: a Group Chat message goes nowhere without a leading pill.
// With text or images and no pill the draft stays and the `@` menu opens
// (pre-filtered by a raw `@query` the person already typed); a pill alone is a
// silent no-op, so an empty host or a blank Member Turn is never created.
export function planMemberSend({ target = null, body = "", images = [] } = {}) {
  const text = String(body ?? "");
  const content = Boolean(text.trim() || (images ?? []).length);
  if (!target) return content ? { kind: "menu", query: leadingQuery(text) } : { kind: "noop" };
  return content ? { kind: "send" } : { kind: "noop" };
}

// The `@query` at the very start of a prompt, as the mention menu pre-filters
// it. The rest of the prompt follows it (`"@cod review auth.js"` → `"cod"`).
export function leadingQuery(text) {
  const m = /^@([^\s@]*)/.exec(String(text ?? ""));
  return m ? m[1] : "";
}

// Folders that never answer "which file did I mean" and can dwarf a workspace.
const SKIP = new Set([".git", "node_modules", ".venv", "dist", "build", "target", ".next", ".cache", "coverage"]);
const FILES_DEPTH = 4;
const FILES_DEFAULT_LIMIT = 50;

// The workspace's files, relative to `cwd`, for the `@file` menu of a Group Chat
// that has no warm member host to ask. Bounded (depth, entries, limit) and
// quiet: a folder that cannot be read contributes nothing.
export async function workspaceFiles({ cwd, query = "", limit = FILES_DEFAULT_LIMIT, io, depth = FILES_DEPTH } = {}) {
  const root = String(cwd ?? "");
  if (!root || !io?.readdir) return [];
  const needle = String(query ?? "").toLowerCase();
  const out = [];
  const walk = async (dir, prefix, level) => {
    if (level > depth || out.length >= limit * 4) return;
    const entries = await io.readdir(dir).catch(() => []);
    for (const entry of entries ?? []) {
      const name = entry?.name;
      if (!name) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.dir) {
        if (SKIP.has(name) || name.startsWith(".")) continue;
        await walk(`${dir}/${name}`, rel, level + 1);
      } else {
        if (!needle || rel.toLowerCase().includes(needle)) out.push(rel);
        if (out.length >= limit * 4) return;
      }
    }
  };
  await walk(root, "", 1);
  return out.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, limit);
}

// A Member Turn's prompt as the person wrote it: the Group Chat's own context
// envelope and the Primary Chat's directive envelopes are plumbing.
export function readableMemberText(text) {
  return stripGroupContext(stripClientEnvelopes(text));
}

// The host's own `/command` a prompt starts with, or null. Same lead the bundled
// host parses (`parseBuiltin`), so a command stays at index 0 of the send.
export function commandName(text) {
  const m = /^\/([A-Za-z][\w:-]*)(?:\s|$)/.exec(String(text ?? "").trim());
  return m ? m[1] : null;
}

// Host builtins that switch or trim session state rather than converse. Their
// commands carry no conversation to share, so an imageless one travels bare.
const HOST_BUILTINS = new Set([
  "new", "clear", "compact", "reload", "name", "resume", "fork",
  "model", "thinking", "fast", "copy", "transcript", "tui", "login", "settings", "scoped-models",
]);

// Whether a prompt is a host `/builtin`. A warm member's own command list is
// authoritative; a cold one still names the builtins every host ships.
export function hostBuiltin(text, commands = []) {
  const name = commandName(text);
  if (!name) return false;
  const known = (Array.isArray(commands) ? commands : []).find((command) => command?.name === name);
  return known ? known.source === "builtin" : HOST_BUILTINS.has(name);
}

// `/new` (or its `/clear` alias) starts a native conversation the Group Chat's
// context block never entered, so the member's cursor restarts from zero.
const isSessionReset = (name) => name === "new" || name === "clear";

// ---- the folder's branch, without a Primary Agent -------------------------------
//
// A Group Chat has no host of its own to ask for `state.git` (spec #34 story 30):
// the footer's branch chip reads the folder's own git files instead, so it shows
// before any member is warm. `.git/HEAD` is `ref: refs/heads/<name>`; a detached
// HEAD holds the commit. A worktree's `.git` is a file naming its real git dir.

export function parseGitHead(text) {
  const line = String(text ?? "").trim();
  const ref = /^ref:\s*refs\/heads\/(\S+)$/.exec(line);
  if (ref) return { name: ref[1], detached: false };
  if (/^[0-9a-f]{7,40}$/i.test(line)) return { name: line.slice(0, 7).toLowerCase(), detached: true };
  return null;
}

export function gitDirFrom(text) {
  const m = /^gitdir:\s*(.+)$/m.exec(String(text ?? ""));
  return m ? m[1].trim() || null : null;
}

// ---- the shared catalog (`quartz.chat.groups`) ----------------------------------
//
// The chat runtime derives what a Group Chat is called and what it is doing, so
// no workbench consumer has to (spec #34 2D-2/2D-3). Pure: the view adds its own
// place in the layout and publishes the entry.

export const GROUP_DEFAULT_TITLE = GROUP_TITLE;

// A Group Chat's name: a locked rename, else the first thing the person asked,
// else the default. A host `/builtin` is not an instruction.
export function groupTitle(snapshot) {
  const locked = snapshot?.titleLocked === true ? groupTitleText(snapshot.title) : "";
  if (locked) return locked;
  for (const turn of Array.isArray(snapshot?.turns) ? snapshot.turns : []) {
    const text = readableMemberText(turn?.text).trim();
    if (!text || hostBuiltin(text)) continue;
    return groupTitleText(text);
  }
  return groupTitleText(snapshot?.title) || GROUP_DEFAULT_TITLE;
}

// A Group Chat's status: blocked > working > done > idle, `done` only while the
// finished reply is unseen (focus clears it). `blockedCount` counts each live
// unpromoted member waiting on the person, or whose newest turn failed, once.
export function groupAggregate(rows = [], { unseenDone = false } = {}) {
  let blockedCount = 0;
  let working = false;
  for (const row of rows ?? []) {
    if (!row || row.promoted || row.status !== "open") continue;
    const cold = row.state === "cold" || row.state === "closed";
    if (row.state === "blocked" || (!cold && row.failed)) blockedCount += 1;
    if (row.state === "working") working = true;
  }
  return { status: blockedCount ? "blocked" : working ? "working" : unseenDone ? "done" : "idle", blockedCount };
}

// One Group Chat in the published catalog: exactly what wb-tabs, wb-projects and
// wb-agents read (they filter stale panes themselves).
export function groupEntry({
  groupId, snapshot = null, tab = null, pane = null, space = null, cwd = null, rows = [], unseenDone = false, now = 0,
} = {}) {
  const { status, blockedCount } = groupAggregate(rows, { unseenDone });
  return {
    groupId,
    title: groupTitle(snapshot),
    // A locked rename is the person's own name: the tab strip prefers it over
    // anything it derived itself (spec #34 story 45).
    titleLocked: snapshot?.titleLocked === true,
    tab,
    pane,
    space,
    cwd: String(cwd ?? snapshot?.cwd ?? ""),
    status,
    blockedCount,
    members: (rows ?? [])
      .filter((row) => row && !row.promoted && row.status === "open")
      .map(({ id, provider, label, state, warm }) => ({ id, provider, label, status: state, warm })),
    updatedAt: typeof snapshot?.updatedAt === "number" ? snapshot.updatedAt : Number(now) || 0,
  };
}

// The Group Chat's runtime: the roster's warm hosts, the Member Turns they
// serve, and the composer-facing view of both. One instance owns one `groupId`;
// the snapshot (`GroupStore`) is the durable half, this is the live half.
export class GroupController {
  constructor({ groupId, cwd = "", store, startHost, now = Date.now, onChange = () => {}, onRecipientSettled = () => {}, log = () => {}, io = null, files = null, settingsFile = null, limits = null }) {
    this.groupId = groupId;
    this.cwd = cwd;
    this.store = store;
    this.adapter = startHost;
    this.now = now;
    this.onChange = onChange;
    this.onRecipientSettled = onRecipientSettled;
    this.log = log;
    this.io = io;
    this.filesProvider = files;
    this.settingsFile = settingsFile;
    this.limits = limits;
    this.runtime = new Map(); // memberId → {host, starting, dialog, waiting}
    // A finished Member Turn is news until the Group Chat's tab was looked at
    // (spec #34 2D-2: `unseenDone` clears on focus). The view owns focus.
    this.unseenDone = false;
    // A Peek dialog sends into the member's own host, not the Group Chat: its
    // turns flow back under the run id the host gives them (`x-…`).
    this.externalPending = new Map(); // runId → {memberId, text}: a Peek turn awaiting its prompt echo
    this.externalRuns = new Map(); // runId → {memberId, turnId}: the Member Turn it became
    // A turn's live half (streamText / progress), keyed by run id: never durable.
    this.turnLive = new Map();
    // The mode each open turn was sent with, so a steer supersedes a working
    // Enter turn but never a queued Alt+Enter follow-up.
    this.turnModes = new Map();
    this.settledTurnIds = new Set();
    this.pendingNewMembers = new Set();
    this.closed = false;
    this.shutdownPromise = null;
  }

  async load() {
    // The store keys history by its cwd; seed it from the pane's folder when the
    // caller built the store without one.
    if (this.store && !this.store.cwd && this.cwd) this.store.cwd = this.cwd;
    await this.store.load?.();
    this.limits ??= await loadGroupContextLimits(
      async (file) => (file && this.io?.readFile ? this.io.readFile(file) : null),
      this.settingsFile,
    );
    return this.state();
  }

  state() {
    return this.store.state?.() ?? this.store.current ?? null;
  }

  members() {
    return this.state()?.members ?? [];
  }

  member(id) {
    return this.members().find((entry) => entry.id === id) ?? null;
  }

  // The @ targets: open, unpromoted members, most recently addressed first.
  active() {
    return activeMembers(this.members());
  }

  // Closed and promoted members, for the roster's History section.
  history() {
    return this.members()
      .filter((entry) => entry.status !== "open" || entry.promoted)
      .slice()
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0));
  }

  runtimeFor(id) {
    return this.runtime.get(id) ?? { host: null, starting: null, dialog: null, waiting: null, stopping: null };
  }

  #alive(id) {
    const host = this.runtimeFor(id).host;
    return host && host.isAlive?.() !== false ? host : null;
  }

  // Whether this member's host is warm right now.
  warm(id) {
    return Boolean(this.#alive(id));
  }

  // The member's newest Member Turn, or null.
  turnFor(id) {
    const turns = this.state()?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i].memberId === id) return turns[i];
    return null;
  }

  status(id) {
    const live = this.runtimeFor(id);
    return memberStatus(this.member(id), {
      turn: this.turnFor(id), dialog: live.dialog, waiting: live.waiting, warm: this.warm(id),
    });
  }

  // Resolve a queue recipient before reserving a send. Creating a provider
  // target is explicit so editing a queued item never creates a Group Member.
  async resolveRecipient(input = {}, { create = false } = {}) {
    const target = input.target ?? (input.kind ? input : null);
    const memberId = input.memberId ?? null;
    const provider = input.provider ?? null;
    const id = memberId ?? target?.sessionId ?? (target?.kind === "member" ? target.id : target?.kind === "session" ? target.id : null);
    let member = id ? this.member(id) : null;
    let created = false;
    const providerName = target?.kind === "provider" ? target.provider : provider ?? target?.provider;
    if (!member && !id && create && providerName) {
      member = await this.addMember(providerName);
      created = Boolean(member);
      if (member) this.pendingNewMembers.add(member.id);
    }
    return member && member.status === "open" && !member.promoted
      ? {
        recipientId: `group:${this.groupId}:${member.id}`,
        target: memberTarget(member),
        memberId: member.id,
        provider: member.provider,
        label: member.label,
        created,
      }
      : null;
  }

  recipientState(recipientId) {
    const prefix = `group:${this.groupId}:`;
    const memberId = typeof recipientId === "string" && recipientId.startsWith(prefix) ? recipientId.slice(prefix.length) : null;
    const member = memberId ? this.member(memberId) : null;
    const live = member ? this.runtimeFor(member.id) : null;
    const host = member ? this.#alive(member.id) : null;
    const hostState = host?.store?.state;
    // Connection.#emitDialog mirrors HostStore dialog changes through onUpdate;
    // this live copy is also what Stop can invalidate without mutating HostStore.
    const activity = turnEvents.activity({
      phase: hostState?.phase,
      dialog: live?.dialog ?? live?.waiting,
    });
    const waiting = activity.waiting;
    const busy = Boolean(live?.starting || activity.busy
      || (this.state()?.turns ?? []).some((turn) => turn.memberId === memberId && WORKING.has(turn.status) && !waiting));
    return { busy, waiting, capabilities: { steer: hostState?.capabilities?.steer === true } };
  }

  #notifyRecipientSettled(runId, memberId, status, steered = false, external = false) {
    if (!runId || !memberId || !TERMINAL.has(status) || steered || this.settledTurnIds.has(runId)) return;
    this.settledTurnIds.add(runId);
    this.onRecipientSettled({ recipientId: `group:${this.groupId}:${memberId}`, runId, status, ...(external ? { external: true } : {}) });
  }

  // The composer pill a member can take, or null once it is closed or promoted.
  pill(id) {
    return memberTarget(this.member(id));
  }

  async providers() {
    try {
      return (await this.adapter.installedProviders?.()) ?? [];
    } catch {
      return [];
    }
  }

  // The leading @ menu's members: the same MRU order the composer pill used.
  mentions() {
    return this.active().map((entry) => ({
      kind: "member", id: entry.id, provider: entry.provider, label: entry.label,
      status: this.status(entry.id), lastActiveAt: entry.lastActiveAt,
    }));
  }

  // Add a member without spawning anything: the pill it produces only starts a
  // host when a prompt is actually sent.
  async addMember(provider) {
    if (this.closed) return null;
    let member = null;
    await this.store.update((draft, api) => { member = api.addMember({ provider }); });
    this.onChange();
    return member;
  }

  // Warm the member's own host, once, however many prompts arrive at once.
  #hostFor(member) {
    const live = this.runtimeFor(member.id);
    this.runtime.set(member.id, live);
    const host = this.#alive(member.id);
    if (host) return Promise.resolve(host);
    if (live.starting) return live.starting;
    live.starting = (async () => {
      // A cold member with no native session file starts a conversation no
      // Group Chat context ever reached: its first prompt is a full one again.
      const current = this.member(member.id) ?? member;
      if (!current.sessionFile && (current.syncedBodySeq ?? 0) > 0) {
        this.store.update((draft, api) => api.updateMember(member.id, { syncedBodySeq: 0 }));
      }
      const started = await this.adapter.startHost({
        groupId: this.groupId,
        memberId: member.id,
        provider: member.provider,
        label: member.label,
        sessionFile: member.sessionFile ?? null,
        onUpdate: (update, runId) => this.#update(member.id, update, runId),
      });
      live.host = started;
      return started;
    })().finally(() => { live.starting = null; });
    return live.starting;
  }

  // One host update: a Member Turn's lifecycle, the member's native session
  // file, a dialog it blocks on, or a turn the person sent from its Peek dialog.
  #update(memberId, update = {}, runId = null) {
    const member = this.member(memberId);
    // Promote detaches the member: its own tab's turns never flow back, and no
    // Group Chat delta reaches it again.
    if (member?.promoted) return;
    const live = this.runtimeFor(memberId);
    this.runtime.set(memberId, live);
    if (Object.hasOwn(update, "dialog")) live.dialog = update.dialog ?? null;
    if (Object.hasOwn(update, "waiting")) live.waiting = update.waiting ?? null;
    if (update.hostExited) {
      // The host went away: no card may keep pointing at an approval nobody can
      // answer, and the member is cold until the next prompt wakes it.
      live.host = null;
      live.dialog = null;
      live.waiting = null;
    }
    if (Object.hasOwn(update, "sessionFile")) {
      const file = typeof update.sessionFile === "string" && update.sessionFile ? update.sessionFile : null;
      if (file && member && member.sessionFile !== file) {
        // A replaced native file (/new, or a cold relaunch that lost the old
        // one) holds none of the context the member was sent: read it all again.
        const reset = Boolean(member.sessionFile);
        this.store.update((draft, api) => api.updateMember(memberId, reset ? { sessionFile: file, syncedBodySeq: 0 } : { sessionFile: file }));
      }
    }
    if (update.externalTurn === "start") this.#externalStart(memberId, update);
    if (runId && this.externalPending.has(runId) && typeof update.text === "string") {
      const pending = this.externalPending.get(runId);
      pending.text = readableMemberText(update.text);
      if (pending.text.trim()) this.#recordExternal(runId);
    }
    // A Peek run names its own runId; its live half belongs to the Member Turn it
    // became, so read and keep it under that turn id.
    const targetId = (runId && this.externalRuns.get(runId)?.turnId) ?? runId;
    let patch = memberTurnPatch(update);
    if (patch && targetId) patch = this.#keepLive(targetId, patch);
    if (runId && this.externalRuns.has(runId)) {
      const entry = this.externalRuns.get(runId);
      if (patch?.status) {
        // A non-terminal frame keeps the mapping: only the final frame detaches.
        if (TERMINAL.has(patch.status)) this.externalRuns.delete(runId);
        this.#settle(entry.turnId, durablePatch(patch), { runId, memberId: entry.memberId, accepted: true, external: true });
      }
    } else {
      if (runId && TERMINAL.has(update.status)) this.externalPending.delete(runId);
      if (runId && patch?.status) this.#settle(runId, durablePatch(patch), { accepted: true });
    }
    this.onChange();
  }

  // A turn's live half: the answer still streaming and the one-line progress
  // pulse. They change on every host frame, so they are held here, never in the
  // snapshot (a restart reads the settled reply instead). Returns only the
  // durable fields of `patch`, so a frame that carries nothing else settles
  // nothing on disk.
  #keepLive(runId, patch) {
    const live = this.turnLive.get(runId) ?? {};
    if ("streamText" in patch) live.streamText = patch.streamText;
    if ("progress" in patch) live.progress = patch.progress;
    if ("blocks" in patch) live.blocks = patch.blocks;
    this.turnLive.set(runId, live);
    return durablePatch(patch);
  }

  // A Peek dialog's own turn reached the member's host: it is a Member Turn of
  // the Group Chat too, appended where the shared timeline stands now.
  #externalStart(memberId, update) {
    const runId = update?.runId;
    if (!runId) return;
    const member = this.member(memberId);
    if (!member || member.status !== "open") return;
    this.externalPending.set(runId, { memberId, text: readableMemberText(update.text) });
    if (this.externalPending.get(runId).text.trim()) this.#recordExternal(runId);
  }

  #recordExternal(runId) {
    const pending = this.externalPending.get(runId);
    if (!pending) return;
    const member = this.member(pending.memberId);
    // A host builtin is not a conversation turn (a `/skill:` still is), and a
    // closed or promoted member has left the Group Chat's shared body.
    if (!member || member.status !== "open" || member.promoted || !pending.text.trim()
      || hostBuiltin(pending.text, this.commands(pending.memberId))) {
      this.externalPending.delete(runId);
      return;
    }
    let turn = null;
    this.store.update((draft, api) => {
      turn = api.addTurn({ memberId: pending.memberId, text: pending.text });
      if (!turn) return;
      api.settleTurn(turn.id, { external: true });
      // The host already echoed this prompt: it was accepted, so it enters the
      // shared body at this point in the timeline.
      api.acceptTurn(turn.id);
    });
    if (!turn) return;
    this.externalPending.delete(runId);
    this.externalRuns.set(runId, { memberId: pending.memberId, turnId: turn.id });
    this.onChange();
  }

  #settle(turnId, patch, { runId = turnId, memberId = null, accepted = false, external = false } = {}) {
    let shouldNotify = false;
    let resolvedMemberId = memberId;
    return this.store.update((draft, api) => {
      const before = draft.turns.find((entry) => entry.id === turnId);
      if (before) {
        resolvedMemberId ??= before.memberId;
        shouldNotify = !TERMINAL.has(before.status) && TERMINAL.has(patch?.status) && patch?.steered !== true;
        if (accepted && before.userBodySeq == null) {
          const stateOnly = hostBuiltin(before.text, this.commands(before.memberId)) && !(before.images?.length);
          if (!stateOnly) api.acceptTurn(turnId);
        }
      }
      const liveText = this.turnLive.get(turnId)?.streamText;
      const nextPatch = { ...patch };
      if (patch?.status === "stopped" || patch?.status === "failed") {
        nextPatch.result = turnEvents.terminalResult(patch.status, {
          steered: patch.steered === true,
          result: nextPatch.result,
          streamText: liveText,
        });
      }
      const settled = api.settleTurn(turnId, nextPatch);
      // GroupStore's legacy stop contract clears partial results. Keep the
      // final readable tail on a stopped queue turn while its status still
      // prevents it from being treated as a completed answer.
      if (settled && patch?.status === "stopped" && typeof nextPatch.result === "string" && nextPatch.result.trim()) {
        settled.result = nextPatch.result;
      }
      if (settled && patch?.noFinalReply === true) {
        settled.noFinalReply = true;
        settled.partial = typeof patch.partial === "string" ? patch.partial : null;
      }
      return settled;
    }).then(() => {
      // The settled reply replaces the streamed body: a card never shows the
      // half-streamed text of a finished turn. A completed turn keeps its rich
      // blocks while its host is warm, so the reply renders as it arrived.
      if (TERMINAL.has(patch?.status)) {
        const blocks = this.turnLive.get(turnId)?.blocks;
        if (patch.status === "completed" && Array.isArray(blocks) && blocks.length) this.turnLive.set(turnId, { blocks });
        else this.turnLive.delete(turnId);
        this.turnModes.delete(turnId);
      }
      if (patch?.status === "completed") this.unseenDone = true;
      if (shouldNotify) this.#notifyRecipientSettled(runId, resolvedMemberId, patch.status, patch.steered === true, external);
      this.onChange();
      return this.memberOfTurn(turnId);
    });
  }

  memberOfTurn(turnId) {
    const turn = (this.state()?.turns ?? []).find((entry) => entry.id === turnId);
    return turn ? this.member(turn.memberId) : null;
  }

  // Dispatch one addressed prompt as a Member Turn. The turn is recorded first,
  // so a host that refuses it (closed, blocked, gone) leaves a settled turn
  // rather than a promise nobody can see; a prompt that never reaches a host is
  // settled as `stopped` and the person's draft is theirs to restore.
  async dispatch({ target = null, memberId = null, provider = null, text = "", images = [], mode = "auto", runId = null } = {}) {
    if (this.closed) throw new Error("This Group Chat is closing");
    const body = String(text ?? "");
    // A caller may hand over plain paths or `{ name, path }` metadata; the host
    // takes paths, the snapshot keeps `{ name, path }` (normalized by the store).
    const files = (Array.isArray(images) ? images : [])
      .map((image) => (typeof image === "string" ? image : typeof image?.path === "string" ? image.path : null))
      .filter((image) => typeof image === "string" && image);
    if (!body.trim() && !files.length) throw new Error("Nothing to send");
    const resolved = await this.resolveRecipient({ target, memberId, provider }, { create: true });
    const member = resolved ? this.member(resolved.memberId) : null;
    const brandNew = resolved ? this.pendingNewMembers.delete(resolved.memberId) : false;
    if (!member) throw new Error("Address a Group Member first");
    if (member.status !== "open") throw new Error(`${member.label} is closed`);
    if (member.promoted) throw new Error(`${member.label} is in its own tab`);
    const live = this.runtimeFor(member.id);
    if (live.stopping) await live.stopping;
    if (live.dialog || live.waiting) throw new Error(`${member.label} needs you — approve it or answer in Peek`);
    const priorTurnIds = (this.state()?.turns ?? [])
      .filter((entry) => entry.memberId === member.id)
      .map((entry) => entry.id);

    let turn = null;
    const requestedRunId = typeof runId === "string" && runId.trim() ? runId.trim() : null;
    if (requestedRunId && (this.state()?.turns ?? []).some((entry) => entry.id === requestedRunId)) {
      throw new Error(`Member Turn already exists: ${requestedRunId}`);
    }
    await this.store.update((draft, api) => {
      turn = api.addTurn({ memberId: member.id, text: body, images: files });
      if (turn && requestedRunId) turn.id = requestedRunId;
    });
    if (turn) this.turnModes.set(turn.id, mode);
    this.onChange();
    if (!turn) throw new Error(`${member.label} cannot take this prompt`);

    // A cold member with no native session file starts a conversation no Group
    // Chat context ever reached: its first prompt is a full one again. A warm
    // host whose provider never reports a file keeps its cursor.
    if (!this.warm(member.id) && !member.sessionFile && (member.syncedBodySeq ?? 0) > 0) {
      this.store.update((draft, api) => api.updateMember(member.id, { syncedBodySeq: 0 }));
    }
    // The shared body behind this prompt: everything the member has not seen,
    // appended after the person's text so index 0 stays the `/builtin` or
    // `/skill` the host parses. A zero delta and an imageless host command
    // travel bare. It is read before any await, so two parallel sends see one
    // state and neither can swallow the other's turn.
    const current = this.member(member.id) ?? member;
    const builtin = hostBuiltin(body, this.commands(member.id));
    // An imageless host `/builtin` is a state switch, not a conversation turn: it
    // carries no envelope and never takes a shared cursor (spec #34 P1-4).
    const stateOnly = builtin && !files.length;
    const envelope = stateOnly ? null : encodeGroupContext({
      snapshot: this.state(), member: current, limits: this.limits ?? {}, builtin, images: files,
    });
    const outbound = composeGroupMessage(body, envelope?.text ?? null);

    try {
      const host = await this.#hostFor(member);
      if (this.closed) throw new Error("This Group Chat is closing");
      // A Stop during the cold start wins: the turn is already settled, so the
      // prompt that started the host is never sent to it (spec #34 P1).
      const started = (this.state()?.turns ?? []).find((candidate) => candidate.id === turn.id);
      if (started && TERMINAL.has(started.status)) return started;
      const data = await host.send({ runId: turn.id, text: outbound, images: files, mode });
      const acknowledgement = turnEvents.acknowledgement(data?.disposition, mode, { accepted: true });
      // Only a prompt the host accepted can supersede an earlier run. A
      // rejected or host-queued send must not make the active turn look stopped.
      if (acknowledgement.supersedes) {
        await this.#settleSuperseded(member.id, priorTurnIds);
      }
      if (acknowledgement.status === "stopped") {
        // A stopped ACK is sent before the Host accepted this prompt. Keep the
        // dispatch placeholder out of shared context and leave its cursor alone.
        const currentTurn = (this.state()?.turns ?? []).find((candidate) => candidate.id === turn.id);
        if (currentTurn && !TERMINAL.has(currentTurn.status)) {
          await this.#settle(turn.id, { status: "stopped" });
        }
        return this.state()?.turns.find((candidate) => candidate.id === turn.id) ?? turn;
      }
      let accepted = null;
      await this.store.update((draft, api) => {
        // A Stop that landed while the host was accepting wins: never revive it.
        const currentTurn = draft.turns.find((candidate) => candidate.id === turn.id);
        if (currentTurn && TERMINAL.has(currentTurn.status)) return;
        accepted = stateOnly
          ? (currentTurn ?? null)
          : api.acceptTurn(turn.id);
        if (accepted && accepted.status === "starting" && !TERMINAL.has(acknowledgement.status)) {
          accepted.status = acknowledgement.status;
        }
        // A session switch resets the cursor even as a bare state command; an
        // envelope only advances it when the host took real conversation.
        const command = commandName(body);
        if (isSessionReset(command)) api.updateMember(member.id, { syncedBodySeq: 0 });
        else if (!stateOnly && envelope) api.updateMember(member.id, { syncedBodySeq: Math.max(current.syncedBodySeq ?? 0, envelope.snapshotBodySeq) });
      });
      if (accepted && TERMINAL.has(acknowledgement.status)) {
        await this.#settle(turn.id, { status: acknowledgement.status });
      }
      this.onChange();
      return this.state()?.turns.find((candidate) => candidate.id === turn.id) ?? accepted ?? turn;
    } catch (error) {
      // A member this prompt just created, whose host never took it, leaves no
      // history behind: the roster row and its placeholder turn are reaped and the
      // person gets their draft back (spec #34 2A).
      if (brandNew && !requestedRunId && !(this.member(member.id)?.sessionFile)) await this.#reap(member.id);
      else await this.#settle(turn.id, { status: error?.name === "AbortError" ? "stopped" : "failed", error });
      throw error;
    }
  }

  // Every turn of this member still in flight is superseded by the prompt just
  // sent: its partial stream and answer are dropped so the stop reads like any
  // other Stop, and `steered` tells the timeline to label it instead of hinting
  // at a reply that never came. A queued follow-up is its own turn and stays.
  #settleSuperseded(memberId, turnIds = null) {
    const allowed = turnIds ? new Set(turnIds) : null;
    const superseded = (this.state()?.turns ?? []).filter((turn) => turn.memberId === memberId
      && (!allowed || allowed.has(turn.id))
      && !TERMINAL.has(turn.status)
      && !(turn.status === "starting" && this.turnModes.get(turn.id) !== "auto"));
    if (!superseded.length) return;
    return this.store.update((draft, api) => {
      for (const turn of superseded) {
        api.settleTurn(turn.id, { status: "stopped", steered: true });
        // The steered prompt merged into the turn that superseded it, and takes
        // a reply cursor all the same: the merged answer then reads as an answer
        // to the new prompt (a later cursor), never to the one it merged into.
        api.nextBodySeq();
        this.turnLive.delete(turn.id);
        this.turnModes.delete(turn.id);
      }
    });
  }

  // Reap a member that never earned a place: no roster row, no placeholder turn,
  // and no snapshot on disk still naming it after a cold load. The ordinal stays
  // burned (`nextByProvider` belongs to the store) so `provider #N` is never reused.
  async #reap(id) {
    const member = this.member(id);
    if (!member) return false;
    const live = this.runtimeFor(id);
    const host = live.host;
    live.host = null;
    live.dialog = null;
    live.waiting = null;
    this.runtime.delete(id);
    if (host) Promise.resolve(host.shutdown?.()).catch(() => host.close?.());
    this.store.update((draft) => {
      draft.members = draft.members.filter((entry) => entry.id !== id);
      draft.turns = draft.turns.filter((entry) => entry.memberId !== id);
    });
    // The snapshot exists for its Member Turns: an empty Group Chat leaves no file,
    // so the emptied one goes too rather than resurrecting the row it named.
    if (!this.members().length && !(this.state()?.turns ?? []).length) {
      await this.store.flush?.();
      if (typeof this.io?.unlink === "function") await this.io.unlink(this.store.path());
    }
    this.onChange();
    return true;
  }

  // The members the footer bar and the Members popover draw, with live state.
  roster() {
    return this.members().map((entry) => {
      const metrics = this.metrics(entry.id);
      const modelInfo = metrics?.model ?? this.#liveState(entry.id)?.model ?? null;
      return {
        ...entry,
        state: this.status(entry.id),
        warm: this.warm(entry.id),
        model: modelInfo?.name ?? null,
        modelInfo,
        usage: metrics?.usage ?? null,
        telemetry: metrics?.telemetry ?? null,
      };
    });
  }

  // The roster as the shared catalog aggregates it: one row per member with its
  // live state and whether its newest turn failed.
  rows() {
    const newest = new Map(); // memberId → its newest Member Turn
    for (const turn of this.state()?.turns ?? []) newest.set(turn.memberId, turn);
    return this.members().map((member) => ({
      id: member.id,
      provider: member.provider,
      label: member.label,
      status: member.status,
      promoted: member.promoted === true,
      state: this.status(member.id),
      failed: newest.get(member.id)?.status === "failed",
      warm: this.warm(member.id),
    }));
  }

  // The tab was looked at: a finished reply stops being news.
  seen() {
    if (!this.unseenDone) return false;
    this.unseenDone = false;
    this.onChange();
    return true;
  }

  // This Group Chat's entry on `quartz.chat.groups`; the view adds its place in
  // the layout document.
  entry({ tab = null, pane = null, space = null, unseenDone = this.unseenDone } = {}) {
    return groupEntry({
      groupId: this.groupId, snapshot: this.state(), tab, pane, space,
      cwd: this.cwd, rows: this.rows(), unseenDone, now: this.now(),
    });
  }

  // What a warm member reports for the sidebar's context bar, or null when it has
  // no host or nothing to report yet.
  metrics(id) {
    const host = this.#alive(id);
    if (!host) return null;
    const state = host.store?.state ?? null;
    const usage = state?.usage ?? null;
    const model = state?.model ?? null;
    const telemetry = state?.telemetry ?? null;
    if (!usage && !model && !telemetry) return null;
    return { terminal: host.address ?? null, usage, model, telemetry };
  }

  // The latest confirmed prompt for one Group Member, read from that member's
  // native host timeline. Local queue entries never enter host.store.items.
  contextSourceSnapshot(id) {
    const host = this.#alive(id);
    const items = host?.store?.items ?? host?.store?.state?.items ?? [];
    let index = -1;
    for (let at = items.length - 1; at >= 0; at--) {
      const item = items[at];
      if (item?.kind === "user" && (item.source === "composer" || item.source === "queued")) {
        index = at;
        break;
      }
    }
    if (index < 0) return null;
    const item = items[index];
    const text = readableMemberText(item.text);
    const turns = this.state()?.turns ?? [];
    const turn = [...turns].reverse().find((entry) => entry.memberId === id && entry.userBodySeq != null
      && readableMemberText(entry.text) === text) ?? null;
    let end = items.length;
    for (let at = index + 1; at < items.length; at++) {
      if (items[at]?.kind === "user") { end = at; break; }
    }
    const runItems = items.slice(index + 1, end);
    const tools = runItems.filter((entry) => entry?.kind === "tool");
    const completedTools = tools.filter((entry) => entry.status === "done" || entry.status === "completed");
    const pendingTools = tools.filter((entry) => entry.status === "running" || entry.status === "pending");
    return {
      status: "sent",
      itemId: turn?.id ?? null,
      text,
      images: turn?.images ?? item.images ?? [],
      tools: completedTools,
      pendingToolCount: pendingTools.length,
    };
  }

  #liveState(id) {
    return this.runtimeFor(id).host?.store?.state ?? null;
  }

  commands(id) {
    const commands = this.#liveState(id)?.commands;
    return Array.isArray(commands) ? commands : [];
  }

  // What a card knows about one member: the same shape a Delegated Session
  // hands its Delegation Run cards.
  sessionState(id) {
    const member = this.member(id);
    if (!member) return null;
    const live = this.runtimeFor(id);
    const host = this.#alive(id);
    return {
      id: member.id,
      provider: member.provider,
      label: member.label,
      status: member.status,
      promoted: member.promoted,
      sessionFile: member.sessionFile ?? null,
      resumable: member.status === "open" && !member.promoted && Boolean(member.sessionFile),
      reopenable: member.status === "closed" && !member.promoted && Boolean(member.sessionFile),
      autonomous: false,
      terminal: host?.address ?? null,
      dialog: host ? live.dialog : null,
      waiting: host ? live.waiting : null,
    };
  }

  // Member Turns as the timeline rows read Delegation Runs: the Group Chat
  // reuses the Phase 1 row kinds, so the shapes must match. The approval a
  // member's host blocks on belongs to the turn it is serving, exactly as a
  // Delegated Session's does.
  runs() {
    const turns = this.state()?.turns ?? [];
    const dialogTurn = this.#dialogTurns();
    return turns.map((turn) => {
      const carries = dialogTurn.get(turn.memberId) === turn.id;
      const { dialog, waiting } = carries ? this.#dialogFor(turn.memberId) : { dialog: null, waiting: null };
      return {
        id: turn.id,
        ts: turn.ts,
        provider: turn.provider,
        label: turn.label,
        status: turn.status,
        text: readableMemberText(turn.text),
        images: turn.images ?? [],
        imageCount: (turn.images ?? []).length,
        result: turn.result ?? null,
        noFinalReply: turn.noFinalReply === true,
        partial: turn.partial ?? null,
        error: turn.error ?? null,
        sessionId: turn.memberId,
        steered: turn.steered === true,
        external: turn.external === true,
        model: turn.model ?? null,
        durationMs: turn.durationMs ?? null,
        dialog,
        waiting,
        streamText: this.turnLive.get(turn.id)?.streamText ?? null,
        progress: this.turnLive.get(turn.id)?.progress ?? null,
        blocks: this.turnLive.get(turn.id)?.blocks ?? null,
      };
    });
  }

  // Which turn of each member the host's dialog belongs to: the one actually
  // running, else the newest accepted-and-waiting one (a queued follow-up must
  // never take the approval away from the turn executing).
  #dialogTurns() {
    const turns = this.state()?.turns ?? [];
    const out = new Map();
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i].status === "running") out.set(turns[i].memberId, turns[i].id);
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (!out.has(turn.memberId) && WORKING.has(turn.status)) out.set(turn.memberId, turn.id);
    }
    return out;
  }

  // The approval (or any other dialog) a member's host blocks on, as its turn's
  // card needs it: an inline permission, else a pointer at Peek.
  #dialogFor(id) {
    if (!this.warm(id)) return { dialog: null, waiting: null };
    const dialog = this.runtimeFor(id).dialog;
    const permission = permissionDialog(dialog);
    if (permission) return { dialog: permission, waiting: { id: permission.id, method: "permission", title: permission.title } };
    return { dialog: null, waiting: waitingDialog(dialog) };
  }

  // Inline Allow / Deny on a Member Turn card: the choice travels over that
  // member's own host dialog-answer protocol.
  async answer(id, { choice, message } = {}) {
    const member = this.member(id);
    if (!member || member.status !== "open") throw new Error("The Group Member is closed");
    const { dialog } = this.#dialogFor(id);
    if (!dialog) throw new Error("The Group Member is not waiting for approval");
    const picked = dialog.choices.find((candidate) => candidate.id === choice);
    if (!picked) throw new Error(`Unknown approval choice: ${choice}`);
    const host = this.#alive(id);
    if (!host) throw new Error("The Group Member has no running host");
    const reason = typeof message === "string" ? message.trim() : "";
    await host.answer({ dialog: dialog.id, choice: picked.id, ...(reason ? { message: reason } : {}) });
    return true;
  }

  // The prompts the person sent here, newest first (↑ in the composer), each
  // naming the member it was addressed to: a recall restores that member's pill
  // while it can still take a prompt (spec #34 story 35).
  sentPrompts() {
    const out = [];
    const turns = this.state()?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const text = readableMemberText(turn.text).trim();
      if (!text || out[out.length - 1]?.text === text) continue;
      out.push({ text, memberId: turn.memberId, label: turn.label ?? this.member(turn.memberId)?.label ?? turn.provider });
    }
    return out;
  }

  // A warm member's own workspace answers `@file`; before the first send the
  // Group Chat's cwd does, so the first message is never a second-class one.
  async files(query = "", limit = 50) {
    for (const entry of this.active()) {
      const host = this.#alive(entry.id);
      if (typeof host?.req !== "function") continue;
      try {
        const data = await host.req("files", { query, limit }, { timeout: 5000 });
        if (Array.isArray(data?.files)) return data.files;
      } catch {}
    }
    if (this.filesProvider) return await this.filesProvider({ query, limit });
    return workspaceFiles({ cwd: this.cwd, query, limit, io: this.io });
  }

  // The branch the Group Chat's folder is on: a warm member's host is the
  // authority when it has reported one, else the folder's own `.git`. Read on
  // demand (never while rendering): the footer chip asks between frames.
  async branch() {
    for (const entry of this.active()) {
      const state = this.#liveState(entry.id);
      const name = state?.git?.name;
      if (typeof name === "string" && name) return { name, detached: state.git.detached === true };
    }
    const cwd = String(this.cwd ?? "").replace(/[\\/]+$/, "");
    if (!cwd || typeof this.io?.readFile !== "function") return null;
    const read = async (file) => {
      try { return await this.io.readFile(file); } catch { return null; }
    };
    let head = await read(`${cwd}/.git/HEAD`);
    if (!head) {
      // A linked worktree (or a submodule) keeps its real git dir elsewhere.
      const dir = gitDirFrom(await read(`${cwd}/.git`));
      if (!dir) return null;
      const abs = /^[\\/]/.test(dir) ? dir : `${cwd}/${dir}`;
      head = await read(`${abs}/HEAD`);
    }
    return parseGitHead(head);
  }

  // The person's own name for this Group Chat (spec #34 story 45): buffered in
  // memory until the first Member Turn creates the file, durable and locked after.
  async rename(title) {
    if (this.closed) return null;
    const name = groupTitleText(title);
    if (!name) return null;
    const snapshot = await this.store.rename?.(name);
    this.onChange();
    return snapshot ?? null;
  }

  // An image on the clipboard comes through a warm member's host (it is the
  // process beside the app); with none warm there is nothing to ask.
  async clipboardImage() {
    for (const entry of this.active()) {
      const host = this.#alive(entry.id);
      if (typeof host?.req !== "function") continue;
      try {
        const data = await host.req("clipboard_image", {}, { timeout: 5000 });
        if (data?.path) return { path: data.path, size: data.size ?? null };
      } catch {}
    }
    return null;
  }

  // Stop this member's in-flight turn, whether it is running, still starting, or
  // a queued follow-up: all of them settle as stopped (spec #34 P1-8).
  async stopMember(id) {
    const live = this.runtimeFor(id);
    if (live.stopping) return live.stopping;
    const host = this.#alive(id);
    const dialogAtStart = live.dialog;
    const waitingAtStart = live.waiting;
    // Let the host publish its terminal result first. `#settle` below is a
    // fallback for queued turns and hosts that stop without a terminal frame;
    // it copies each turn's latest stream text while keeping Stopped status.
    const stopping = (async () => {
      if (host) {
        try {
          await host.stop?.();
        } catch (error) {
          // An active Host still owns its approval when abort fails. Do not settle
          // locally or release queued prompts into work that may still be running.
          if (host.isAlive?.() !== false) throw error;
        }
      }
      // Stop succeeded or the Host is confirmed gone. This also covers Hosts
      // that stop without a terminal frame, whose turns settle through fallback.
      if (live.dialog === dialogAtStart) live.dialog = null;
      if (live.waiting === waitingAtStart) live.waiting = null;
      const turns = (this.state()?.turns ?? []).filter((turn) => turn.memberId === id && !TERMINAL.has(turn.status));
      for (const turn of turns) await this.#settle(turn.id, { status: "stopped" });
      if (turns.length) this.onChange();
      return turns.length > 0;
    })();
    live.stopping = stopping;
    try {
      return await stopping;
    } finally {
      if (live.stopping === stopping) live.stopping = null;
    }
  }

  // The person's Close: settle its unfinished turns, shut the host down, and
  // keep every Member Turn it already produced. A member that never produced one
  // (and has no native session to come back to) is reaped instead.
  closeMember(id) {
    const member = this.member(id);
    if (!member || member.status !== "open") return;
    if (!member.sessionFile && !(this.state()?.turns ?? []).some((turn) => turn.memberId === id)) {
      void this.#reap(id);
      return;
    }
    const live = this.runtimeFor(id);
    const host = live.host;
    live.host = null;
    live.dialog = null;
    live.waiting = null;
    const turns = (this.state()?.turns ?? []).filter((turn) => turn.memberId === id && WORKING.has(turn.status));
    for (const turn of turns) {
      void this.#settle(turn.id, { status: "stopped" });
    }
    this.store.update((draft, api) => api.updateMember(id, { status: "closed" }));
    if (host) {
      const carry = member.sessionFile ? { sessionFile: member.sessionFile } : {};
      Promise.resolve(host.shutdown?.({ ...carry })).catch(() => host.close?.());
    }
    this.onChange();
  }

  // Reopen a closed member cold: it stays offline until the next prompt wakes
  // it on its saved native session file.
  reopenMember(id) {
    const member = this.member(id);
    if (!member || member.status === "open" || member.promoted) return;
    this.store.update((draft, api) => api.updateMember(id, { status: "open" }));
    this.onChange();
  }

  // Warm a member for Peek: the host it attaches to, or null when it cannot start.
  async warmMember(id) {
    const member = this.member(id);
    if (!member || member.status !== "open" || member.promoted) return null;
    return await this.#hostFor(member);
  }

  // ↗ Tab: the member leaves the Group Chat as a Primary Chat of its own. Its
  // warm host is handed over — relabeled a normal Chat host, never killed with
  // the group; a cold member opens its tab and starts its own host there, with no
  // intermediate Group Member launch.
  // Which Group Member a terminal addresses (a Peek `Open as tab` arrives by
  // terminal address, not by member id).
  memberByTerminal(address) {
    if (!address || typeof address !== "string") return null;
    for (const [id, live] of this.runtime) {
      if (live.host?.address === address) return this.member(id);
    }
    return null;
  }

  promoteMember(id) {
    const member = this.member(id);
    if (!member) return null;
    const live = this.runtimeFor(id);
    // A member carries no terminal of its own: only its warm host does.
    const host = live.host;
    const terminal = host?.address ?? null;
    if (member.promoted) return { ...member, warm: Boolean(terminal), terminal };
    // A closed member has left the Group Chat's live roster: it reopens cold
    // first, so a promote can never claim a host it does not have.
    if (member.status !== "open") return { ...member, promoted: false, error: "closed" };
    // A cold member with no native conversation has nothing a top-level Chat
    // could resume: keep it unpromoted and say why.
    if (!terminal && !member.sessionFile) return { ...member, promoted: false, error: "unresumable" };
    live.host = null;
    // The group's client and timers end here; the process stays alive for the tab.
    if (host) Promise.resolve(host.close?.()).catch(() => {});
    // The member leaves the shared body: its Peek turns stop flowing back and no
    // later delta reaches its own tab.
    for (const [runId, entry] of this.externalRuns) if (entry.memberId === id) this.externalRuns.delete(runId);
    for (const [runId, pending] of this.externalPending) if (pending.memberId === id) this.externalPending.delete(runId);
    this.store.update((draft, api) => api.updateMember(id, { promoted: true }));
    // A warm host stops labelling a group and starts labelling a Chat, so the
    // workbench hides it like any top-level host (spec #34 2C). A label that
    // cannot be written leaves the sweep one hc label's worth of risk: say so.
    if (terminal) {
      Promise.resolve(this.adapter.relabelHost?.(terminal))
        .catch((error) => this.log(`promote ${member.label}: ${error?.message ?? error}`));
    }
    const promoted = { ...member, promoted: true, sessionFile: member.sessionFile ?? null, terminal, warm: Boolean(terminal) };
    this.onChange();
    return promoted;
  }

  // Closing the Group Chat hibernates every unpromoted member: its host ends,
  // its conversation stays on disk for a cold relaunch.
  async shutdown() {
    this.closed = true;
    const hosts = [];
    for (const [id, live] of this.runtime) {
      if (live.host && !this.member(id)?.promoted) hosts.push(live.host);
      live.host = null;
    }
    await Promise.all(hosts.map((host) => Promise.resolve(host.shutdown?.()).catch(() => host.close?.())));
    await this.store.close?.();
  }
}
