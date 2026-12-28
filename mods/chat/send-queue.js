import { randomUUID } from "crypto";

export const SEND_QUEUES_SHARED_KEY = "herdr.chat.send-queues.v1";

export const primaryRecipientId = (chatId) => `primary:${String(chatId ?? "")}`;
export const delegatedRecipientId = (sessionId) => `delegated:${String(sessionId ?? "")}`;
export const groupRecipientId = (groupId, memberId) => `group:${String(groupId ?? "")}:${String(memberId ?? "")}`;

const copy = (value) => value == null ? value : JSON.parse(JSON.stringify(value));
const emptyRecipient = () => ({ items: [], active: null, paused: null });
const newId = (prefix) => `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;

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

/** Evidence-based completion for Primary Chat's snapshot/patch lifecycle. */
export function primaryRoundSettlement({ phase, busySeen = false, waiting = false, stopRequested = false, ignoreAborted = false, error = null, baseItemIds = [], baseStreamingIds = [], items = [] } = {}) {
  if (waiting) return null;
  if (phase === "error" || error) return "failed";
  if (phase !== "idle") return null;
  const base = baseItemIds instanceof Set ? baseItemIds : new Set(baseItemIds);
  const streaming = baseStreamingIds instanceof Set ? baseStreamingIds : new Set(baseStreamingIds);
  const finals = items.filter((item) => item.kind === "assistant" && !item.streaming && (!base.has(item.id) || streaming.has(item.id)));
  const final = finals[finals.length - 1];
  if (stopRequested) return "stopped";
  if (final?.stopReason === "aborted") return ignoreAborted && !busySeen ? null : "stopped";
  if (final?.stopReason === "error") return "failed";
  return busySeen || finals.length ? "completed" : null;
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
      ? state : { version: 1, recipients: {} };
  }

  #entry(state, recipientId) {
    return state.recipients[recipientId] ?? emptyRecipient();
  }

  #save(recipientId, entry, state = this.#state()) {
    const recipients = { ...state.recipients };
    if (!entry.items.length && !entry.active && !entry.paused && !entry.editing) delete recipients[recipientId];
    else recipients[recipientId] = entry;
    this.write({ version: 1, recipients });
  }

  #key(recipientId) {
    if (typeof recipientId !== "string" || !recipientId.trim()) throw new TypeError("A stable recipient ID is required");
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

  accept(recipientId, runId, { disposition = "started" } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (entry.active.accepted) return true;
    if (disposition !== "pending" && entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
    entry.active.accepted = disposition !== "pending";
    entry.active.phase = disposition === "pending" || disposition === "queued" ? "waiting" : "running";
    entry.active.waitReason = disposition === "queued" ? "host-queue" : disposition === "pending" ? "confirmation" : null;
    this.#save(key, entry, state);
    return true;
  }

  confirm(recipientId, runId, { waiting = false, reason = null } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
    entry.active.accepted = true;
    entry.active.phase = waiting ? "waiting" : "running";
    entry.active.waitReason = waiting ? (reason ?? "approval") : null;
    this.#save(key, entry, state);
    return true;
  }

  rejectPending(recipientId, runId, reason = "The recipient rejected the message") {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId || entry.active.phase !== "waiting" || entry.active.waitReason !== "confirmation") return false;
    entry.active = entry.active.superseded ?? null;
    entry.paused = entry.items.length || entry.editing ? { status: "notTaken", reason, at: this.now() } : null;
    this.#save(key, entry, state);
    return true;
  }

  wait(recipientId, runId, reason = "approval") {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    entry.active.phase = "waiting";
    entry.active.waitReason = reason;
    this.#save(key, entry, state);
    return true;
  }

  fail(recipientId, runId, { status = "failed", uncertain = false, reason = null } = {}) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (uncertain) {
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
    let key = typeof recipientId === "string" ? recipientId : null;
    if (!key || this.#entry(state, key).active?.runId !== runId) {
      key = Object.entries(state.recipients).find(([, entry]) => entry?.active?.runId === runId)?.[0] ?? null;
    }
    if (!key) return false;
    const entry = copy(this.#entry(state, key));
    if (entry.active?.runId !== runId) return false;
    if (status === "completed") {
      if (entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
      entry.active = null;
      entry.paused = null;
    } else if (status === "stopped" || status === "failed") {
      if (entry.active.accepted && entry.active.itemId) entry.items = entry.items.filter((item) => item.id !== entry.active.itemId);
      entry.active = null;
      entry.paused = entry.items.length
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

  cancelEdit(recipientId, itemId) {
    const key = this.#key(recipientId);
    const state = this.#state();
    const entry = copy(this.#entry(state, key));
    if (entry.editing?.item?.id !== itemId) return false;
    const { item, index } = entry.editing;
    entry.items = [...entry.items.slice(0, index), item, ...entry.items.slice(index)];
    entry.editing = null;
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
      const { item, index } = entry.editing;
      entry.items = [...entry.items.slice(0, index), item, ...entry.items.slice(index)];
      entry.editing = null;
      if (!entry.items.length && !entry.active && !entry.paused) delete recipients[key];
      else recipients[key] = entry;
      changed = true;
    }
    if (changed) this.write({ version: 1, recipients });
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

}
