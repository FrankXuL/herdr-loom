import { randomUUID } from "crypto";

export const SEND_QUEUES_SHARED_KEY = "herdr.chat.send-queues.v1";

export const primaryRecipientId = (chatId) => `primary:${String(chatId ?? "")}`;
export const delegatedRecipientId = (sessionId) => `delegated:${String(sessionId ?? "")}`;
export const groupRecipientId = (groupId, memberId) => `group:${String(groupId ?? "")}:${String(memberId ?? "")}`;

const primarySessionRecipientId = (chatId, sessionFile) => `primary:${String(chatId ?? "")}:session:${encodeURIComponent(sessionFile)}`;
const primaryUnboundRecipientId = (chatId, generation) => `primary:${String(chatId ?? "")}:unbound:${generation}`;

const copy = (value) => value == null ? value : JSON.parse(JSON.stringify(value));
const emptyRecipient = () => ({ items: [], active: null, paused: null });
const newId = (prefix) => `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const restoreEditingItem = (entry) => {
  const { item, index } = entry.editing;
  const at = Math.max(0, Math.min(Number(index) || 0, entry.items.length));
  entry.items = [...entry.items.slice(0, at), item, ...entry.items.slice(at)];
  entry.editing = null;
  return item;
};

/**
 * Decide whether a composer action starts a turn, waits in the FIFO, or is an
 * explicit attempt to add one prompt to the round that's already running.
 * `canSteer` is deliberately true only when runtime capabilities say so.
 */
export function planSendAdmission({ busy = false, waiting = false, hasPending = false, active = false, sendNow = false, canSteer = false } = {}) {
  if (!sendNow) return busy || waiting || hasPending || active ? "enqueue" : "send";
  if (busy && !waiting && canSteer) return "steer";
  return "moveToFront";
}

/**
 * Shared, storage-agnostic per-recipient FIFO. Runtime controllers own turn
 * lifecycle; they only call `settle` once when the current recipient round is
 * over. `read` and `write` can be backed by Herdr's cross-view `shared` store.
 */
export class SendQueueCoordinator {
  constructor({ read = () => ({}), write = () => {}, now = Date.now, createId = newId } = {}) {
    this.read = read;
    this.write = write;
    this.now = now;
    this.createId = createId;
  }

  #state() {
    const state = this.read?.();
    return state && state.version === 1 && state.recipients && typeof state.recipients === "object"
      ? state : { version: 1, recipients: {}, primaryScopes: {} };
  }

  #ackKey(state, recipientId, runId) {
    if (state.recipients[recipientId]?.active?.runId === runId) return recipientId;
    const chat = /^(primary:[^:]+)(?::|$)/.exec(recipientId)?.[1];
    if (!chat) return recipientId;
    return Object.entries(state.recipients)
      .find(([key, entry]) => (key === chat || key.startsWith(`${chat}:`)) && entry?.active?.runId === runId)?.[0] ?? recipientId;
  }

  #entry(state, recipientId) {
    return state.recipients[recipientId] ?? emptyRecipient();
  }

  #save(recipientId, entry, state = this.#state()) {
    if (!entry.items.length && !entry.editing) {
      if (entry.paused?.status === "stopped") entry.paused = null;
      if (entry.active?.pausedBefore?.status === "stopped") entry.active.pausedBefore = null;
    }
    const recipients = { ...state.recipients };
    if (!entry.items.length && !entry.active && !entry.paused && !entry.editing) delete recipients[recipientId];
    else recipients[recipientId] = entry;
    const primaryScopes = { ...(state.primaryScopes ?? {}) };
    const unbound = /^primary:(.*):unbound:/.exec(recipientId);
    if (unbound) {
      const chat = unbound[1];
      const scope = { ...(primaryScopes[chat] ?? {}) };
      if (recipients[recipientId]) scope.unboundKey = recipientId;
      else if (scope.unboundKey === recipientId) delete scope.unboundKey;
      if (Object.keys(scope).length) primaryScopes[chat] = scope;
      else delete primaryScopes[chat];
    }
    this.write({ version: 1, recipients, ...(Object.keys(primaryScopes).length ? { primaryScopes } : {}) });
  }

  #key(recipientId) {
    if (typeof recipientId !== "string" || !recipientId.trim()) throw new TypeError("A stable recipient ID is required");
    return recipientId;
  }

  #moveEntry(state, from, to) {
    if (from === to || !state.recipients[from]) return false;
    if (state.recipients[to]) return false;
    const source = copy(state.recipients[from]);
    source.items = source.items.map((item) => ({ ...item, recipientId: to }));
    if (source.editing?.item) source.editing.item.recipientId = to;
    const recipients = { ...state.recipients, [to]: source };
    delete recipients[from];
    state.recipients = recipients;
    return true;
  }

  #mergeEntry(state, from, to) {
    const source = state.recipients[from];
    if (!source) return false;
    if (!state.recipients[to]) return this.#moveEntry(state, from, to);
    const target = copy(state.recipients[to]);
    const incoming = copy(source);
    if (target.active && incoming.active) return false;
    const ids = new Set();
    const items = [...target.items, ...incoming.items].map((item) => ({ ...item, recipientId: to }))
      .filter((item) => !ids.has(item.id) && ids.add(item.id));
    let editing = target.editing ?? incoming.editing ?? null;
    if (target.editing && incoming.editing) {
      const { item, index } = incoming.editing;
      const copyItem = { ...item, recipientId: to };
      const at = Math.max(0, Math.min(Number(index) || 0, items.length));
      items.splice(at, 0, copyItem);
      editing = target.editing;
    } else if (editing?.item) editing.item.recipientId = to;
    const paused = target.paused ?? incoming.paused ?? null;
    const active = target.active ?? incoming.active;
    state.recipients = { ...state.recipients, [to]: { items, active, paused, ...(editing ? { editing } : {}) } };
    delete state.recipients[from];
    return true;
  }

  /**
   * Bind one Primary Chat view to its native session file. File scopes are
   * derived from the file itself. A legacy/null queue moves only when it has
   * state to preserve; `newSession` creates a temporary scope for `/new`.
   */
  bindPrimarySession(chatId, sessionFile, { newSession = false } = {}) {
    const chat = String(chatId ?? "");
    const legacy = primaryRecipientId(chat);
    const state = this.#state();
    const scopes = { ...(state.primaryScopes ?? {}) };
    const previous = scopes[chat] ?? {};
    let recipientId;
    if (typeof sessionFile === "string" && sessionFile) {
      recipientId = primarySessionRecipientId(chat, sessionFile);
      const unboundForOtherSession = previous.unboundKey && previous.unboundSessionFile && previous.unboundSessionFile !== sessionFile;
      const source = unboundForOtherSession ? null : previous.unboundKey ?? legacy;
      const merged = source ? this.#mergeEntry(state, source, recipientId) : false;
      if (previous.unboundKey && (merged || !state.recipients[previous.unboundKey])) {
        delete previous.unboundKey;
        delete previous.unboundSessionFile;
      } else if (!unboundForOtherSession && previous.unboundKey && state.recipients[previous.unboundKey]) {
        previous.unboundSessionFile = sessionFile;
      }
    } else if (newSession) {
      recipientId = primaryUnboundRecipientId(chat, this.createId("scope"));
      previous.unboundKey = recipientId;
      delete previous.unboundSessionFile;
    } else {
      recipientId = previous.unboundKey ?? legacy;
    }
    if (previous.unboundKey && state.recipients[previous.unboundKey]) scopes[chat] = previous;
    else delete scopes[chat];
    if (Object.keys(scopes).length) state.primaryScopes = scopes;
    else delete state.primaryScopes;
    if (state.recipients[legacy] || state.recipients[recipientId] || Object.keys(state.primaryScopes ?? {}).length) {
      this.write({ version: 1, recipients: state.recipients,
        ...(state.primaryScopes ? { primaryScopes: state.primaryScopes } : {}) });
    }
    return recipientId;
  }

  #item(recipientId, payload, id = this.createId("qmsg")) {
    const text = String(payload?.text ?? "");
    const images = Array.isArray(payload?.images) ? payload.images.map((image) => {
      if (typeof image === "string") return { path: image };
      return image && typeof image.path === "string" ? { ...image } : null;
    }).filter(Boolean) : [];
    if (!text.trim() && !images.length) throw new Error("Nothing to queue");
    return {
      id,
      recipientId,
      text,
      ...(typeof payload?.rawText === "string" ? { rawText: payload.rawText } : {}),
      images,
      ...(Array.isArray(payload?.quotes) && payload.quotes.length ? { quotes: copy(payload.quotes) } : {}),
      ...(payload?.target ? { target: copy(payload.target) } : {}),
      ...(typeof payload?.label === "string" ? { label: payload.label } : {}),
      ...(typeof payload?.route === "string" ? { route: payload.route } : {}),
      ...(typeof payload?.ownerChatId === "string" ? { ownerChatId: payload.ownerChatId } : {}),
      ...(typeof payload?.groupId === "string" ? { groupId: payload.groupId } : {}),
      createdAt: this.now(),
    };
  }

  list(recipientId) {
    const key = this.#key(recipientId);
    return copy(this.#entry(this.#state(), key).items);
  }

  all() {
    const state = this.#state();
    return Object.entries(state.recipients).flatMap(([recipientId, raw]) => {
      const entry = raw ?? emptyRecipient();
      return entry.items.map((item) => ({ recipientId, item: copy(item), active: copy(entry.active), paused: copy(entry.paused) }));
    });
  }

  active(recipientId) {
    const key = this.#key(recipientId);
    return copy(this.#entry(this.#state(), key).active);
  }

  stateFor(recipientId) {
    const key = this.#key(recipientId);
    const entry = this.#entry(this.#state(), key);
    return { items: copy(entry.items), active: copy(entry.active), paused: copy(entry.paused), editing: copy(entry.editing ?? null) };
  }

  hasPending(recipientId) {
    const key = this.#key(recipientId);
    return this.#entry(this.#state(), key).items.length > 0;
  }

  enqueue(recipientId, payload, { front = false } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    const item = this.#item(key, payload);
    entry.items = front ? [item, ...entry.items] : [...entry.items, item];
    this.#save(key, entry, state);
    return copy(item);
  }

  edit(recipientId, itemId, changes = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.editing?.item?.id === itemId) {
      const old = entry.editing.item;
      const next = this.#item(key, { ...old, ...changes }, old.id);
      const index = Math.max(0, Math.min(entry.editing.index, entry.items.length));
      entry.items = [...entry.items.slice(0, index), next, ...entry.items.slice(index)];
      entry.editing = null;
      this.#save(key, entry, state);
      return copy(next);
    }
    if (entry.active?.itemId === itemId) return null;
    const index = entry.items.findIndex((item) => item.id === itemId);
    if (index < 0) return null;
    const old = entry.items[index];
    const nextPayload = { ...old, ...changes };
    const next = this.#item(key, nextPayload, old.id);
    entry.items = entry.items.map((item, i) => i === index ? next : item);
    this.#save(key, entry, state);
    return copy(next);
  }

  remove(recipientId, itemId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.editing?.item?.id === itemId) {
      entry.editing = null;
      if (!entry.items.length && !entry.active) entry.paused = null;
      this.#save(key, entry, state);
      return true;
    }
    if (entry.active?.itemId === itemId) return false;
    const items = entry.items.filter((item) => item.id !== itemId);
    if (items.length === entry.items.length) return false;
    entry.items = items;
    if (!entry.items.length && !entry.active && !entry.editing) entry.paused = null;
    this.#save(key, entry, state);
    return true;
  }

  moveToFront(recipientId, itemId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.itemId === itemId) return false;
    const index = entry.items.findIndex((item) => item.id === itemId);
    if (index < 0) return false;
    entry.items = index === 0 ? entry.items : [entry.items[index], ...entry.items.slice(0, index), ...entry.items.slice(index + 1)];
    this.#save(key, entry, state);
    return true;
  }

  beginNext(recipientId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active || entry.paused || entry.editing || !entry.items.length) return null;
    const item = entry.items[0];
    const runId = this.createId("qrun");
    entry.active = { runId, itemId: item.id, accepted: false, phase: "dispatching" };
    this.#save(key, entry, state);
    return { runId, item: copy(item) };
  }

  beginSteer(recipientId, itemId, { allowUntracked = false } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.paused || entry.editing || (entry.active ? entry.active.phase !== "running" : !allowUntracked)) return null;
    const item = entry.items.find((candidate) => candidate.id === itemId);
    if (!item) return null;
    const runId = this.createId("qrun");
    entry.active = { runId, itemId: item.id, accepted: false, phase: "dispatching", ...(entry.active ? { superseded: copy(entry.active) } : {}) };
    this.#save(key, entry, state);
    return { runId, item: copy(item) };
  }

  accept(recipientId, runId, { disposition = "started", boundaryItemId = null, baseStreamingIds = [], prompt = null } = {}) {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (entry.active.accepted) return true;
    const wasUncertain = entry.active.phase === "uncertain";
    if (disposition === "queued") {
      const item = entry.active.itemId ? entry.items.find((queued) => queued.id === entry.active.itemId) : null;
      entry.active.boundaryItemId = typeof boundaryItemId === "string" && boundaryItemId ? boundaryItemId : null;
      entry.active.baseStreamingIds = (Array.isArray(baseStreamingIds) ? baseStreamingIds : []).filter((id) => typeof id === "string" && id);
      const text = typeof prompt?.text === "string" ? prompt.text : item?.text;
      const rawText = typeof prompt?.rawText === "string" ? prompt.rawText : item?.rawText ?? text;
      const images = Math.max(0, Number(prompt?.images ?? item?.images?.length) || 0);
      if (typeof text === "string") entry.active.prompt = { text, rawText, images };
    }
    if (disposition !== "pending" && entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
    entry.active.accepted = disposition !== "pending";
    entry.active.phase = disposition === "pending" && wasUncertain ? "uncertain"
      : disposition === "pending" || disposition === "queued" ? "waiting" : "running";
    entry.active.waitReason = disposition === "queued" ? "host-queue" : disposition === "pending" ? "confirmation" : null;
    if (wasUncertain && disposition !== "pending") {
      entry.paused = copy(entry.active.pausedBefore ?? null);
    }
    this.#save(key, entry, state);
    return true;
  }

  confirm(recipientId, runId, { waiting = false, reason = null, boundaryItemId = null, baseStreamingIds = [] } = {}) {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
    entry.active.accepted = true;
    entry.active.phase = waiting ? "waiting" : "running";
    entry.active.waitReason = waiting ? (reason ?? "approval") : null;
    if (boundaryItemId) {
      entry.active.boundaryItemId = boundaryItemId;
      entry.active.baseStreamingIds = baseStreamingIds;
    }
    delete entry.active.prompt;
    if (entry.paused?.status === "uncertain") {
      entry.paused = copy(entry.active.pausedBefore ?? null);
    }
    this.#save(key, entry, state);
    return true;
  }

  rejectPending(recipientId, runId, reason = "The recipient rejected the message") {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId || entry.active.phase !== "waiting" || entry.active.waitReason !== "confirmation") return false;
    entry.active = entry.active.superseded ?? null;
    entry.paused = entry.items.length || entry.editing ? { status: "notTaken", reason, at: this.now() } : null;
    this.#save(key, entry, state);
    return true;
  }

  wait(recipientId, runId, reason = "approval") {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    entry.active.phase = "waiting";
    entry.active.waitReason = reason;
    this.#save(key, entry, state);
    return true;
  }

  fail(recipientId, runId, { status = "failed", uncertain = false, reason = null, item = null, allowAccepted = false } = {}) {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (entry.active.accepted && uncertain && !allowAccepted) return false;
    const canRestoreItem = (uncertain || status === "notTaken") && entry.active.itemId && item?.id === entry.active.itemId;
    if (canRestoreItem && !entry.items.some((queued) => queued.id === entry.active.itemId)) {
      entry.items.unshift(copy({ ...item, recipientId: key }));
    }
    if (uncertain) {
      if (allowAccepted) entry.active.accepted = false;
      entry.active.phase = "uncertain";
      entry.active.waitReason = "confirmation";
      entry.paused = { status: "uncertain", reason: reason ?? "Waiting for delivery confirmation", at: this.now() };
    } else {
      const previous = entry.active.superseded ?? null;
      entry.active = previous;
      entry.paused = entry.items.length || entry.editing
        ? { status: status === "notTaken" ? "notTaken" : status, reason: reason ?? (status === "notTaken" ? "The message was not accepted" : status), at: this.now() }
        : null;
    }
    this.#save(key, entry, state);
    return true;
  }

  settle({ recipientId, runId, status }) {
    const state = this.#state();
    const key = typeof recipientId === "string" ? this.#ackKey(state, recipientId, runId) : null;
    if (!key) return false;
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    const detached = entry.active.detached === true;
    const pausedBefore = entry.active.pausedBefore;
    if (status === "completed") {
      if (entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
      entry.active = null;
      if (!detached && pausedBefore?.status !== "stopped") entry.paused = null;
    } else if (status === "stopped" || status === "failed") {
      if (entry.active.accepted && entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
      entry.active = null;
      entry.paused = (detached || pausedBefore?.status === "stopped") && entry.paused?.status === "stopped" ? entry.paused : entry.items.length
        || entry.editing
        ? { status, reason: status === "stopped" ? "Stopped" : "The recipient failed", at: this.now() }
        : null;
    } else return false;
    this.#save(key, entry, state);
    return true;
  }

  resume(recipientId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (!entry.paused || entry.active?.phase === "uncertain") return false;
    entry.paused = null;
    if (entry.active?.pausedBefore?.status === "stopped") entry.active.pausedBefore = null;
    this.#save(key, entry, state);
    return true;
  }

  observeRound(recipientId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active || entry.paused || entry.editing || !entry.items.length) return null;
    const runId = this.createId("qrun");
    entry.active = { runId, itemId: null, accepted: true, phase: "running", observed: true };
    this.#save(key, entry, state);
    return runId;
  }

  requestStop(recipientId, runId) {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    entry.active.stopRequested = true;
    this.#save(key, entry, state);
    return true;
  }

  clearStopRequest(recipientId, runId) {
    const state = this.#state();
    const key = this.#ackKey(state, this.#key(recipientId), runId);
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId || !entry.active.stopRequested) return false;
    entry.active.stopRequested = false;
    this.#save(key, entry, state);
    return true;
  }

  /** Reconcile persisted work only against a trustworthy host snapshot. */
  reconcile(recipientId, { busy = false, waiting = false, status = null, stopRequested = false } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    const active = entry.active;
    if (!active) return { active: null, status: null, action: "none" };
    const terminal = ["completed", "stopped", "failed"].includes(status) ? status : null;
    if (terminal) {
      this.settle({ recipientId: key, runId: active.runId, status: terminal });
      return { active: null, status: terminal, action: "settled" };
    }
    if (waiting) {
      if (active.accepted && active.waitReason !== "host-queue") this.wait(key, active.runId, "approval");
      return { active: this.active(key), status: null, action: "running" };
    }
    if (busy) {
      if (active.accepted || active.observed) {
        if (active.phase !== "running" && active.waitReason !== "host-queue") {
          active.phase = "running";
          active.waitReason = null;
          this.#save(key, entry, state);
        }
        return { active: copy(active), status: null, action: "running" };
      }
      return { active: copy(active), status: null, action: "running" };
    }
    if (active.stopRequested || stopRequested) {
      if (active.accepted || active.observed) {
        this.settle({ recipientId: key, runId: active.runId, status: "stopped" });
        return { active: null, status: "stopped", action: "settled" };
      }
      if (active.phase === "uncertain" && entry.paused?.status === "uncertain") {
        return { active: copy(active), status: "stopped", action: "uncertain" };
      }
      active.pausedBefore = entry.paused?.status === "stopped"
        ? copy(entry.paused)
        : { status: "stopped", reason: "Stopped", at: this.now() };
      active.phase = "uncertain";
      active.waitReason = "confirmation";
      entry.paused = { status: "uncertain", reason: "Stop requested before delivery was confirmed", at: this.now() };
      this.#save(key, entry, state);
      return { active: copy(active), status: "stopped", action: "uncertain" };
    }
    if (active.accepted || active.observed) {
      if (active.waitReason === "host-queue") {
        return { active: copy(active), status: null, action: "running" };
      }
      this.settle({ recipientId: key, runId: active.runId, status: "completed" });
      return { active: null, status: "completed", action: "settled" };
    }
    if (active.phase === "uncertain" && entry.paused?.status === "uncertain") {
      return { active: copy(active), status: null, action: "uncertain" };
    }
    active.phase = "uncertain";
    active.waitReason = "confirmation";
    entry.paused = { status: "uncertain", reason: "Delivery needs confirmation", at: this.now() };
    this.#save(key, entry, state);
    return { active: copy(active), status: null, action: "uncertain" };
  }

  /** Retry an uncertain item after the caller has verified the recipient is idle. */
  retryUncertain(recipientId, itemId, runId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.phase !== "uncertain" || entry.active.itemId !== itemId || entry.active.runId !== runId) return null;
    const item = entry.items.find((candidate) => candidate.id === itemId);
    if (!item) return null;
    const nextRunId = this.createId("qrun");
    const detached = entry.active.detached === true;
    const pausedBefore = copy(entry.active.pausedBefore ?? null);
    entry.active = { runId: nextRunId, itemId, accepted: false, phase: "dispatching",
      ...(detached ? { detached: true } : {}), ...(pausedBefore ? { pausedBefore } : {}) };
    entry.paused = pausedBefore;
    this.#save(key, entry, state);
    return { runId: nextRunId, item: copy(item) };
  }

  /** Confirm one uncertain item was delivered; never resolves a stale row/run. */
  markSent(recipientId, itemId, runId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.phase !== "uncertain" || entry.active.itemId !== itemId || entry.active.runId !== runId) return false;
    const previousPause = entry.active.pausedBefore ?? null;
    entry.items = entry.items.filter((item) => item.id !== itemId);
    entry.active = null;
    entry.paused = previousPause;
    this.#save(key, entry, state);
    return true;
  }

  /** Start a fresh prompt immediately while a Stop-paused FIFO stays parked. */
  beginPausedFollowup(recipientId, payload, { status = "stopped" } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active || entry.paused?.status !== status || entry.editing) return null;
    const item = this.#item(key, payload);
    entry.items.unshift(item);
    const runId = this.createId("qrun");
    entry.active = { runId, itemId: item.id, accepted: false, phase: "dispatching", detached: true, pausedBefore: copy(entry.paused) };
    this.#save(key, entry, state);
    return { runId, item: copy(item) };
  }

  /** Start one explicit correction while rewind has parked the old FIFO. */
  beginRewindFollowup(recipientId, payload) {
    return this.beginPausedFollowup(recipientId, payload, { status: "rewind" });
  }

  beginEdit(recipientId, itemId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.itemId === itemId || entry.editing) return null;
    const index = entry.items.findIndex((item) => item.id === itemId);
    if (index < 0) return null;
    const [item] = entry.items.splice(index, 1);
    entry.editing = { item, index };
    this.#save(key, entry, state);
    return copy(item);
  }

  restoreInterruptedEdit(recipientId, ownerChatId) {
    const key = this.#key(recipientId);
    const owner = String(ownerChatId ?? "");
    const primaryChatId = /^primary:([^:]+)/.exec(key)?.[1];
    if (!primaryChatId || primaryChatId !== owner) return false;
    const state = this.#state();
    const current = this.#entry(state, key);
    const editing = current.editing;
    if (!editing?.item || editing.item.ownerChatId !== owner || editing.item.recipientId !== key) return false;
    const entry = copy(current);
    restoreEditingItem(entry);
    const restoredPause = { status: "stopped", reason: "Unfinished edit restored", at: this.now() };
    entry.paused ??= restoredPause;
    if (entry.active && ["uncertain", "stopped"].includes(entry.paused.status)) entry.active.pausedBefore ??= copy(entry.paused.status === "uncertain" ? restoredPause : entry.paused);
    this.#save(key, entry, state);
    return true;
  }

  cancelEdit(recipientId, itemId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.editing?.item?.id !== itemId) return false;
    restoreEditingItem(entry);
    this.#save(key, entry, state);
    return true;
  }

  cancelEditsForOwner(ownerChatId) {
    const state = this.#state();
    let changed = false;
    const recipients = { ...state.recipients };
    for (const [key, raw] of Object.entries(state.recipients)) {
      const entry = copy(raw ?? emptyRecipient());
      if (!entry.editing || entry.editing.item.ownerChatId !== ownerChatId) continue;
      restoreEditingItem(entry);
      if (!entry.items.length && !entry.active && !entry.paused) delete recipients[key];
      else recipients[key] = entry;
      changed = true;
    }
    if (changed) this.write({ version: 1, recipients,
      ...(state.primaryScopes ? { primaryScopes: state.primaryScopes } : {}) });
    return changed;
  }

  pause(recipientId, status = "stopped", reason = null) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (!entry.items.length && !entry.editing) return false;
    entry.paused = { status, reason: reason ?? status, at: this.now() };
    this.#save(key, entry, state);
    return true;
  }

  /** Restore the exact pause that existed before an unconfirmed rewind picker. */
  restorePause(recipientId, previous) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active || entry.paused?.status !== "rewind") return false;
    entry.paused = previous ? copy(previous) : null;
    this.#save(key, entry, state);
    return true;
  }

  /** Keep one Chat queue bound to the native session after an in-place Codex rewind. */
  rebindPrimarySession(chatId, fromFile, toFile) {
    const chat = String(chatId ?? "");
    if (!chat || typeof fromFile !== "string" || !fromFile || typeof toFile !== "string" || !toFile) return null;
    const from = primarySessionRecipientId(chat, fromFile);
    const to = primarySessionRecipientId(chat, toFile);
    if (from === to) return to;
    const state = this.#state();
    const moved = this.#mergeEntry(state, from, to);
    if (state.recipients[from] && !moved) return null;
    if (moved) this.write({ version: 1, recipients: state.recipients,
      ...(state.primaryScopes ? { primaryScopes: state.primaryScopes } : {}) });
    return to;
  }

}
