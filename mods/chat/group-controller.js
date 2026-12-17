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
import { stripGroupContext } from "./group-context.js";

const WORKING = new Set(["starting", "running"]);
const TERMINAL = new Set(["completed", "failed", "stopped"]);
const MEMBER_STATUS = new Set(["open", "closed"]);

// The @ targets: open, unpromoted Group Members, most recently addressed first.
export function activeMembers(members = []) {
  return (members ?? [])
    .filter((m) => m && m.status === "open" && !m.promoted)
    .slice()
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.ordinal - b.ordinal);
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

// What a host update settles on the Member Turn it belongs to, or null when the
// update is about the session (its native file, the dialog it blocks on).
export function memberTurnPatch(update = {}) {
  const status = update.status;
  if (!TERMINAL.has(status) && status !== "running") return null;
  if (status === "running") return { status };
  return {
    status,
    ...(Object.hasOwn(update, "result") ? { result: update.result } : {}),
    ...(Object.hasOwn(update, "error") ? { error: update.error } : {}),
    ...(Object.hasOwn(update, "model") ? { model: update.model } : {}),
    ...(Object.hasOwn(update, "durationMs") ? { durationMs: update.durationMs } : {}),
  };
}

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

// The `@query` tail of a prompt that starts with one, as the mention menu
// pre-filters it (the same shape `Composer.wanted()` returns at position 0).
export function leadingQuery(text) {
  const m = /^@([^\s@]*(?: +#\d*)?\s?)$/.exec(String(text ?? ""));
  return m ? m[1].replace(/\s+$/, "") : "";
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

// The Group Chat's runtime: the roster's warm hosts, the Member Turns they
// serve, and the composer-facing view of both. One instance owns one `groupId`;
// the snapshot (`GroupStore`) is the durable half, this is the live half.
export class GroupController {
  constructor({ groupId, cwd = "", store, startHost, now = Date.now, onChange = () => {}, io = null, files = null }) {
    this.groupId = groupId;
    this.cwd = cwd;
    this.store = store;
    this.adapter = startHost;
    this.now = now;
    this.onChange = onChange;
    this.io = io;
    this.filesProvider = files;
    this.onPromote = null;
    this.runtime = new Map(); // memberId → {host, starting, dialog, waiting}
    this.closed = false;
    this.shutdownPromise = null;
  }

  async load() {
    await this.store.load?.();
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
    return this.runtime.get(id) ?? { host: null, starting: null, dialog: null, waiting: null };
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
  // file, or the dialog it blocks on.
  #update(memberId, update = {}, runId = null) {
    const live = this.runtimeFor(memberId);
    this.runtime.set(memberId, live);
    if (Object.hasOwn(update, "dialog")) live.dialog = update.dialog ?? null;
    if (Object.hasOwn(update, "waiting")) live.waiting = update.waiting ?? null;
    if (update.hostExited) live.host = null;
    if (Object.hasOwn(update, "sessionFile")) {
      const file = typeof update.sessionFile === "string" && update.sessionFile ? update.sessionFile : null;
      const member = this.member(memberId);
      if (file && member && member.sessionFile !== file) {
        this.store.update((draft, api) => api.updateMember(memberId, { sessionFile: file }));
      }
    }
    const patch = memberTurnPatch(update);
    if (runId && patch) this.#settle(runId, patch);
    this.onChange();
  }

  #settle(turnId, patch) {
    return this.store.update((draft, api) => api.settleTurn(turnId, patch)).then(() => {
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
  async dispatch({ target = null, memberId = null, provider = null, text = "", images = [], mode = "auto" } = {}) {
    if (this.closed) throw new Error("This Group Chat is closing");
    const body = String(text ?? "");
    const files = Array.isArray(images) ? images.map(String) : [];
    if (!body.trim() && !files.length) throw new Error("Nothing to send");
    let member = memberId ? this.member(memberId) : target?.sessionId ? this.member(target.sessionId) : null;
    if (!member) {
      const name = target?.provider ?? provider;
      if (!name) throw new Error("Address a Group Member first");
      member = await this.addMember(name);
      if (!member) throw new Error("This Group Chat cannot take new members");
    }
    if (member.status !== "open") throw new Error(`${member.label} is closed`);
    if (member.promoted) throw new Error(`${member.label} is in its own tab`);
    const live = this.runtimeFor(member.id);
    if (live.dialog || live.waiting) throw new Error(`${member.label} needs you — approve it or answer in Peek`);

    let turn = null;
    await this.store.update((draft, api) => { turn = api.addTurn({ memberId: member.id, text: body, images: files }); });
    this.onChange();
    if (!turn) throw new Error(`${member.label} cannot take this prompt`);

    try {
      const host = await this.#hostFor(member);
      if (this.closed) throw new Error("This Group Chat is closing");
      const data = await host.send({ runId: turn.id, text: body, images: files, mode });
      let accepted = null;
      await this.store.update((draft, api) => {
        accepted = api.acceptTurn(turn.id);
        if (accepted && accepted.status === "starting" && data?.disposition !== "queued") accepted.status = "running";
      });
      this.onChange();
      return accepted ?? turn;
    } catch (error) {
      await this.#settle(turn.id, { status: error?.name === "AbortError" ? "stopped" : "failed", error });
      throw error;
    }
  }

  // The members the footer bar and the Members popover draw, with live state.
  roster() {
    return this.members().map((entry) => ({
      ...entry,
      state: this.status(entry.id),
      warm: this.warm(entry.id),
      model: this.#liveState(entry.id)?.model?.name ?? null,
      usage: this.#liveState(entry.id)?.usage ?? null,
    }));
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
  // reuses the Phase 1 row kinds, so the shapes must match.
  runs() {
    return (this.state()?.turns ?? []).map((turn) => ({
      id: turn.id,
      ts: turn.ts,
      provider: turn.provider,
      label: turn.label,
      status: turn.status,
      text: readableMemberText(turn.text),
      images: turn.images ?? [],
      imageCount: (turn.images ?? []).length,
      result: turn.result ?? null,
      error: turn.error ?? null,
      sessionId: turn.memberId,
      steered: turn.steered === true,
      external: turn.external === true,
      model: turn.model ?? null,
      durationMs: turn.durationMs ?? null,
      progress: null,
    }));
  }

  // The prompts the person sent here, newest first (↑ in the composer).
  sentPrompts() {
    const out = [];
    const turns = this.state()?.turns ?? [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const text = readableMemberText(turns[i].text).trim();
      if (text && out[out.length - 1] !== text) out.push(text);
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

  // Stop this member's in-flight turn (its own host decides what that means).
  stopMember(id) {
    const host = this.#alive(id);
    host?.stop?.().catch?.(() => {});
  }

  // The person's Close: settle its unfinished turns, shut the host down, and
  // keep every Member Turn it already produced.
  closeMember(id) {
    const member = this.member(id);
    if (!member || member.status !== "open") return;
    const live = this.runtimeFor(id);
    const host = live.host;
    live.host = null;
    live.dialog = null;
    live.waiting = null;
    const turns = (this.state()?.turns ?? []).filter((turn) => turn.memberId === id && WORKING.has(turn.status));
    this.store.update((draft, api) => {
      for (const turn of turns) api.settleTurn(turn.id, { status: "stopped" });
      api.updateMember(id, { status: "closed" });
    });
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
  // warm host is handed over (never killed with the group); a cold member opens
  // its tab and starts its own host there.
  promoteMember(id) {
    const member = this.member(id);
    if (!member || member.promoted) return member;
    const live = this.runtimeFor(id);
    const terminal = live.host?.address ?? null;
    live.host = null;
    this.store.update((draft, api) => api.updateMember(id, { promoted: true }));
    const promoted = { ...member, promoted: true, sessionFile: member.sessionFile ?? null, terminal };
    this.onPromote?.(promoted);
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
