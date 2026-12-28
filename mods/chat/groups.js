// Group Chat snapshot store (spec #34 Phase 2C, ADR-0005).
//
// Each Group Chat persists exactly one JSON snapshot under
// `<stateDir>/groups/<groupId>.json`. `runtime/herdr-chat/host/main.js` stays
// untouched upstream: a Group Chat has no Primary Agent and no native file of
// its own, so the client keeps the roster and the chronological Member Turns.
//
// Pure: no herdr imports, all file access is injected as `io`.
//   io.readFile(path)          -> string | null   (uncapped: files can exceed 1 MiB)
//   io.write(path, text, prev) -> void            (atomic replace; rejects with
//                                                  `err.conflict === true` when
//                                                  `prev` no longer matches disk)
//
// Nothing here throws into the Chat: a missing file is an empty Group Chat, and a
// corrupt or future-versioned file becomes a read-only error state that is never
// rewritten (the person's history is more valuable than our guess at it).

import { randomUUID } from "crypto";
import { groupFileName } from "./group-file.js";

export const GROUP_VERSION = 1;
// One serialized write plus this many CAS retries before a write is abandoned.
export const GROUP_WRITE_RETRIES = 3;

const TURN_STATUS = new Set(["starting", "running", "completed", "failed", "stopped"]);
// A turn the host was still serving when its snapshot was last written did not
// survive the restart: show it as interrupted, never stuck on "running".
const INTERRUPTED = new Set(["starting", "running"]);
const TERMINAL = new Set(["completed", "failed", "stopped"]);
const MEMBER_STATUS = new Set(["open", "closed"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;

// Ids are opaque: `g-<8hex>` for a Group Chat, `s-<8hex>` for a Group Member,
// `t-<8hex>` for a Member Turn. `randomUUID` where the runtime has it, else
// Math.random (ids, not secrets).
function hexId(n) {
  let text = "";
  try { text = randomUUID().replace(/-/g, ""); } catch {}
  while (text.length < n) text += Math.random().toString(16).slice(2);
  return text.slice(0, n);
}

export const newGroupId = () => `g-${hexId(8)}`;
export const newMemberId = () => `s-${hexId(8)}`;
export const newTurnId = () => `t-${hexId(8)}`;

export { groupFileName } from "./group-file.js";

function optionalText(value) {
  return typeof value === "string" && value ? value : null;
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function seq(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function stamp(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function errorText(value) {
  if (typeof value === "string") return value;
  if (value == null) return null;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function images(value) {
  const list = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const file = typeof entry === "string" ? optionalText(entry) : optionalText(entry?.path);
    if (!file) continue;
    const name = typeof entry === "object" && entry ? optionalText(entry.name) : null;
    list.push({ name: name ?? String(file).split(/[\\/]/).pop(), path: file });
  }
  return list;
}

export function createGroupSnapshot({ id, cwd, now }) {
  const at = stamp(now) ?? 0;
  return {
    version: GROUP_VERSION,
    id,
    cwd: String(cwd ?? ""),
    title: null,
    titleLocked: false,
    createdAt: at,
    updatedAt: at,
    nextBodySeq: 1,
    nextByProvider: {},
    members: [],
    turns: [],
  };
}

function normalizeMember(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const id = typeof entry.id === "string" && ID.test(entry.id) ? entry.id : null;
  const provider = optionalText(entry.provider);
  const ordinal = seq(entry.ordinal);
  if (!id || !provider || ordinal == null) return null;
  return {
    id,
    provider,
    ordinal,
    label: optionalText(entry.label) ?? `${provider} #${ordinal}`,
    sessionFile: optionalText(entry.sessionFile),
    status: MEMBER_STATUS.has(entry.status) ? entry.status : "closed",
    promoted: entry.promoted === true,
    syncedBodySeq: count(entry.syncedBodySeq) ?? 0,
    lastActiveAt: stamp(entry.lastActiveAt) ?? 0,
  };
}

function normalizeTurn(entry, memberById) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const id = typeof entry.id === "string" && ID.test(entry.id) ? entry.id : null;
  const memberId = typeof entry.memberId === "string" && ID.test(entry.memberId) ? entry.memberId : null;
  const member = memberId ? memberById.get(memberId) : null;
  const provider = optionalText(entry.provider) ?? member?.provider ?? null;
  const ts = stamp(entry.ts);
  if (!id || !memberId || !provider || ts == null) return null;
  const turn = {
    id,
    memberId,
    provider,
    label: optionalText(entry.label) ?? member?.label ?? provider,
    ts,
    // Stripped user text: internal envelopes never reach the snapshot.
    text: typeof entry.text === "string" ? entry.text : "",
    images: images(entry.images),
    status: TURN_STATUS.has(entry.status) ? entry.status : "stopped",
    result: typeof entry.result === "string" ? entry.result : null,
    error: errorText(entry.error),
    ...(entry.noFinalReply === true ? { noFinalReply: true } : {}),
    ...(typeof entry.partial === "string" ? { partial: entry.partial } : {}),
    userBodySeq: seq(entry.userBodySeq),
    replyBodySeq: seq(entry.replyBodySeq),
  };
  if (entry.external === true) turn.external = true;
  if (entry.steered === true) turn.steered = true;
  const model = optionalText(entry.model);
  if (model) turn.model = model;
  const durationMs = stamp(entry.durationMs);
  if (durationMs != null) turn.durationMs = durationMs;
  return turn;
}

// A snapshot this Group Chat may use, or null when it belongs to something else
// or to a format this build does not understand.
export function normalizeGroupSnapshot(raw, { id } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== GROUP_VERSION) return null;
  if (typeof raw.id !== "string" || (id != null && raw.id !== id)) return null;

  const members = [];
  const memberById = new Map();
  const seenMembers = new Set();
  for (const entry of Array.isArray(raw.members) ? raw.members : []) {
    const member = normalizeMember(entry);
    if (!member || seenMembers.has(member.id)) continue;
    seenMembers.add(member.id);
    members.push(member);
    memberById.set(member.id, member);
  }

  const turns = [];
  const seenTurns = new Set();
  for (const entry of Array.isArray(raw.turns) ? raw.turns : []) {
    const turn = normalizeTurn(entry, memberById);
    if (!turn || seenTurns.has(turn.id)) continue;
    seenTurns.add(turn.id);
    turns.push(turn);
  }

  // Ordinals are never reused, so the next value must clear every member the
  // file still knows about even if the counter was hand-edited downwards.
  const nextByProvider = {};
  for (const member of members) {
    nextByProvider[member.provider] = Math.max(nextByProvider[member.provider] ?? 1, member.ordinal + 1);
  }
  const saved = raw.nextByProvider;
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    for (const [provider, value] of Object.entries(saved)) {
      const next = seq(value);
      if (!provider || next == null) continue;
      nextByProvider[provider] = Math.max(nextByProvider[provider] ?? 1, next);
    }
  }

  const snapshot = {
    version: GROUP_VERSION,
    id: raw.id,
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    title: optionalText(raw.title),
    titleLocked: raw.titleLocked === true,
    createdAt: stamp(raw.createdAt) ?? 0,
    updatedAt: stamp(raw.updatedAt) ?? 0,
    nextBodySeq: seq(raw.nextBodySeq) ?? 1,
    nextByProvider,
    members,
    turns,
  };

  // Crash recovery: an accepted turn that never finalized is a `stopped` turn, and
  // it still owes the shared body a terminal stub so peers can see it ended. The
  // counter is first raised above every surviving cursor so the backfill can never
  // collide with an entry that was already shared.
  let next = snapshot.nextBodySeq;
  for (const turn of turns) {
    if (turn.userBodySeq != null) next = Math.max(next, turn.userBodySeq + 1);
    if (turn.replyBodySeq != null) next = Math.max(next, turn.replyBodySeq + 1);
  }
  for (const turn of turns) {
    if (INTERRUPTED.has(turn.status)) {
      turn.status = "stopped";
      // Partial streaming text never survives: it is not a real reply.
      turn.result = null;
    }
    // A steered turn merged into the execution turn that superseded it and owns no
    // reply cursor of its own.
    if (turn.userBodySeq != null && turn.replyBodySeq == null && turn.steered !== true) {
      turn.replyBodySeq = next;
      next += 1;
    }
  }
  snapshot.nextBodySeq = next;
  return snapshot;
}

export function serializeGroupSnapshot(snapshot) {
  const out = {
    version: GROUP_VERSION,
    id: snapshot.id,
    cwd: snapshot.cwd,
    title: snapshot.title,
    titleLocked: snapshot.titleLocked === true,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    nextBodySeq: snapshot.nextBodySeq,
    nextByProvider: snapshot.nextByProvider,
    members: snapshot.members,
    turns: snapshot.turns,
  };
  return JSON.stringify(out);
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const isConflict = (err) => err?.conflict === true || err?.code === "ESTALE";

// The store behind a Group Chat. One instance owns one `groupId`; writes are
// coalesced onto a single serial chain so a burst of durable transitions never
// interleaves two snapshots, and the file is only created once the Group Chat
// holds a real Member Turn (an empty draft leaves zero disk clutter).
export class GroupStore {
  constructor({ dir, groupId, cwd = "", io, now = Date.now }) {
    this.dir = dir;
    this.groupId = groupId;
    this.cwd = String(cwd ?? "");
    this.io = io;
    this.now = now;
    this.current = createGroupSnapshot({ id: groupId, cwd: this.cwd, now: this.now() });
    this.problem = null;
    // The exact contents this store believes are on disk (null: no file yet).
    this.expected = null;
    this.latest = null;
    this.wanted = false;
    this.running = false;
    this.chain = Promise.resolve();
    this.closed = false;
  }

  path() {
    return `${this.dir}/${groupFileName(this.groupId)}`;
  }

  // `{ path, reason }` for a file this build can read but never rewrite, else null.
  error() {
    return this.problem;
  }

  get writable() {
    return this.problem === null;
  }

  state() {
    return this.current;
  }

  // Read the snapshot, recovering interrupted turns in memory. The recovery is
  // deterministic and is persisted by the next durable transition, never here:
  // opening a Group Chat must not rewrite its file.
  async load() {
    this.problem = null;
    let text = null;
    try { text = await this.io.readFile(this.path()); } catch { text = null; }
    this.expected = typeof text === "string" ? text : null;

    if (typeof text !== "string" || !text.trim()) {
      this.current = createGroupSnapshot({ id: this.groupId, cwd: this.cwd, now: this.now() });
      return this.current;
    }

    let raw = null;
    try { raw = JSON.parse(text); } catch { raw = null; }
    const snapshot = normalizeGroupSnapshot(raw, { id: this.groupId });
    if (!snapshot) {
      const object = raw && typeof raw === "object" && !Array.isArray(raw);
      this.#fail(!object ? "corrupt" : raw.version !== GROUP_VERSION ? "version" : "id");
      return this.current;
    }

    // A snapshot written before the cwd was passed in adopts the tab's folder.
    if (!snapshot.cwd && this.cwd) snapshot.cwd = this.cwd;
    this.current = snapshot;
    return this.current;
  }

  #fail(reason) {
    this.problem = { path: this.path(), reason };
    this.current = createGroupSnapshot({ id: this.groupId, cwd: this.cwd, now: this.now() });
  }

  // The person's own name for this Group Chat (spec #34 story 45), with the lock
  // that keeps the auto title from overwriting it. Buffered in memory: an empty
  // Group Chat keeps no file, so the rename becomes durable with its first turn.
  async rename(title) {
    const name = optionalText(String(title ?? "").trim());
    if (!name) return this.current;
    return await this.update((draft) => {
      draft.title = name;
      draft.titleLocked = true;
    });
  }

  // Apply one durable state transition and schedule a write. Call this only for
  // state a restart must remember (roster changes, turn lifecycle, cursors,
  // promotion) — never for streaming tokens, activity pulses or block spans.
  // The returned snapshot is what the view renders; treat it as read-only.
  async update(mutate) {
    if (!this.writable || this.closed) return this.current;
    const draft = clone(this.current);
    mutate(draft, this.#api(draft));
    draft.updatedAt = this.now();
    this.current = draft;
    // Lazily created on the first sent message: an empty Group Chat keeps its
    // roster and title in memory until a Member Turn exists.
    if (draft.turns.length > 0) {
      this.latest = serializeGroupSnapshot(draft);
      this.wanted = true;
      this.#kick();
    }
    return draft;
  }

  #api(draft) {
    const now = () => this.now();
    const api = {
      now,
      nextBodySeq() {
        const value = draft.nextBodySeq;
        draft.nextBodySeq = value + 1;
        return value;
      },
      addMember({ provider, label } = {}) {
        const name = optionalText(provider);
        if (!name) return null;
        const ordinal = draft.nextByProvider[name] ?? 1;
        draft.nextByProvider[name] = ordinal + 1;
        const member = {
          id: newMemberId(),
          provider: name,
          ordinal,
          label: optionalText(label) ?? `${name} #${ordinal}`,
          sessionFile: null,
          status: "open",
          promoted: false,
          syncedBodySeq: 0,
          lastActiveAt: now(),
        };
        draft.members.push(member);
        return member;
      },
      updateMember(memberId, patch = {}) {
        const member = draft.members.find((candidate) => candidate.id === memberId);
        if (!member) return null;
        if (MEMBER_STATUS.has(patch.status)) member.status = patch.status;
        if (typeof patch.promoted === "boolean") member.promoted = patch.promoted;
        if ("sessionFile" in patch) member.sessionFile = optionalText(patch.sessionFile);
        if (patch.syncedBodySeq != null) member.syncedBodySeq = count(patch.syncedBodySeq) ?? member.syncedBodySeq;
        if (patch.label != null) member.label = optionalText(patch.label) ?? member.label;
        member.lastActiveAt = stamp(patch.lastActiveAt) ?? now();
        return member;
      },
      addTurn({ memberId, text, images: attached } = {}) {
        const member = draft.members.find((candidate) => candidate.id === memberId);
        if (!member) return null;
        const turn = {
          id: newTurnId(),
          memberId: member.id,
          provider: member.provider,
          label: member.label,
          ts: now(),
          text: typeof text === "string" ? text : "",
          images: images(attached),
          status: "starting",
          result: null,
          error: null,
          // Cursors are allocated on host accept / finalization, never on dispatch:
          // a draft that never reaches a host must not pollute shared context.
          userBodySeq: null,
          replyBodySeq: null,
        };
        draft.turns.push(turn);
        member.lastActiveAt = turn.ts;
        return turn;
      },
      // The host-accept gate: a Member Turn enters the shared body only once
      // `host.send()` was accepted/enqueued, so a draft that never reached a host
      // can never pollute peer context. Idempotent.
      acceptTurn(turnId) {
        const turn = draft.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return null;
        if (turn.userBodySeq == null) turn.userBodySeq = api.nextBodySeq();
        return turn;
      },
      settleTurn(turnId, patch = {}) {
        const turn = draft.turns.find((candidate) => candidate.id === turnId);
        if (!turn) return null;
        // A settled turn is final: a late terminal frame for a steered/stopped
        // run must never rewrite it (spec #34 P0-4).
        if (TERMINAL.has(turn.status)) return turn;
        if (TURN_STATUS.has(patch.status)) turn.status = patch.status;
        if ("result" in patch) turn.result = typeof patch.result === "string" ? patch.result : null;
        if ("error" in patch) turn.error = errorText(patch.error);
        if ("noFinalReply" in patch) {
          if (patch.noFinalReply === true) turn.noFinalReply = true;
          else delete turn.noFinalReply;
        }
        if ("partial" in patch) {
          if (typeof patch.partial === "string") turn.partial = patch.partial;
          else delete turn.partial;
        }
        if (patch.steered === true) turn.steered = true;
        if (patch.external === true) turn.external = true;
        if ("model" in patch) {
          const model = optionalText(patch.model);
          if (model) turn.model = model;
          else delete turn.model;
        }
        if ("durationMs" in patch) {
          const durationMs = stamp(patch.durationMs);
          if (durationMs != null) turn.durationMs = durationMs;
          else delete turn.durationMs;
        }
        // An aborted turn discards whatever streaming text it had produced.
        if (turn.status === "stopped") turn.result = null;
        // Out-of-order completions take a higher cursor upon finalization, which is
        // how peers can tell a late reply from the prompt it belongs to.
        if (TERMINAL.has(turn.status) && turn.userBodySeq != null && turn.replyBodySeq == null && turn.steered !== true) {
          turn.replyBodySeq = api.nextBodySeq();
        }
        const member = draft.members.find((candidate) => candidate.id === turn.memberId);
        if (member) member.lastActiveAt = now();
        return turn;
      },
    };
    return api;
  }

  #kick() {
    if (this.running || this.closed || !this.writable || !this.latest) return;
    this.running = true;
    this.chain = (async () => {
      try {
        while (this.wanted && !this.closed && this.writable) {
          this.wanted = false;
          const text = this.latest;
          let expected = this.expected;
          for (let attempt = 0; attempt <= GROUP_WRITE_RETRIES; attempt++) {
            try {
              await this.io.write(this.path(), text, expected);
              this.expected = text;
              break;
            } catch (err) {
              if (attempt === GROUP_WRITE_RETRIES || !isConflict(err)) break;
              // Someone else touched the file: re-read the exact target and retry.
              try { expected = await this.io.readFile(this.path()); } catch { expected = null; }
            }
          }
        }
      } finally {
        this.running = false;
      }
    })();
  }

  // Wait for the queued writes. Bounded: a continuous transition stream cannot
  // trap a close here.
  async flush() {
    for (let i = 0; i < 100 && !this.closed; i++) {
      if (!this.running && !this.wanted) return;
      if (!this.running) this.#kick();
      await this.chain.catch(() => {});
    }
  }

  async close() {
    if (!this.closed) await this.flush();
    this.closed = true;
  }
}
