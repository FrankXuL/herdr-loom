import { normalizeQuoteChip } from "./delegation.js";

const defaultOneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export const REWIND_SESSION_ALIASES_FILE = "rewind-session-aliases.json";
export const CODEX_REWIND_LIST_CONTROL = "\u0000herdr-loom:codex-rewind:list:v1";
export const CODEX_REWIND_CONTROL_PREFIX = "\u0000herdr-loom:codex-rewind:apply:v1:";
export const CLAUDE_REWIND_LIST_CONTROL = CODEX_REWIND_LIST_CONTROL.replace("codex-rewind", "claude-rewind");
export const CLAUDE_REWIND_CONTROL_PREFIX = CODEX_REWIND_CONTROL_PREFIX.replace("codex-rewind", "claude-rewind");
export const REWIND_IMAGE_MARKER = "\u0000herdr-loom:codex-rewind:image:v1";

export function rewindImageMarker(provider = "codex") {
  const name = typeof provider === "string" && provider ? provider : "codex";
  return REWIND_IMAGE_MARKER.replace("codex-rewind", `${name}-rewind`);
}

export function cleanRewindPointText(value, provider = "codex") {
  const raw = String(value ?? "");
  const marker = rewindImageMarker(provider);
  const requiresAttachments = raw.includes(marker);
  return {
    text: raw.split(marker).join("").trim(),
    requiresAttachments,
  };
}

/** Read the optional epoch-millisecond timestamp carried by a rewind picker ref. */
export function rewindPointTimestampMs(value) {
  if (typeof value !== "string") return null;
  const separator = value.indexOf("~");
  if (separator < 1) return null;
  const colon = value.slice(0, separator).lastIndexOf(":");
  if (colon < 1) return null;
  const raw = value.slice(colon + 1, separator);
  if (!/^\d+$/.test(raw)) return null;
  const time = Number(raw);
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}

/** Read the native Codex cutpoint from a picker ref without accepting an unbound ref. */
export function codexRewindTurnId(value) {
  if (typeof value !== "string") return null;
  const separator = value.indexOf("~");
  if (separator < 1 || separator === value.length - 1) return null;
  try {
    const id = decodeURIComponent(value.slice(separator + 1));
    return id || null;
  } catch {
    return null;
  }
}

const emptyAliases = () => ({ version: 1, aliases: {}, drafts: {}, rewindHistory: {} });
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

/** A correction draft belongs to one provider's canonical native conversation. */
export function rewindDraftScopeKey(provider, sessionFile) {
  if (typeof provider !== "string" || !provider || typeof sessionFile !== "string" || !sessionFile) return null;
  return `session:${encodeURIComponent(provider)}:${encodeURIComponent(sessionFile)}`;
}

function normalizeComposerDraft(value) {
  const draft = isObject(value) ? value : {};
  const images = (Array.isArray(draft.images) ? draft.images : []).slice(0, 32).map((image) => {
    const entry = typeof image === "string" ? { path: image } : image;
    if (!isObject(entry) || typeof entry.path !== "string" || !entry.path) return null;
    return {
      path: entry.path,
      size: Number.isFinite(entry.size) ? entry.size : null,
      label: typeof entry.label === "string" && entry.label ? entry.label : null,
      pending: entry.pending === true,
    };
  }).filter(Boolean);
  return {
    text: String(draft.text ?? "").slice(0, 256_000),
    ...(typeof draft.kind === "string" && draft.kind ? { kind: draft.kind } : {}),
    ...(typeof draft.provider === "string" && draft.provider ? { provider: draft.provider } : {}),
    ...(typeof draft.label === "string" && draft.label ? { label: draft.label } : {}),
    ...(typeof draft.sessionId === "string" && draft.sessionId ? { sessionId: draft.sessionId } : {}),
    images,
    quotes: Array.isArray(draft.quotes) ? draft.quotes.slice(0, 32).map(normalizeQuoteChip) : [],
  };
}

function normalizeRecovery(value) {
  if (!isObject(value) || typeof value.id !== "string" || !value.id) return null;
  return { id: value.id, ...normalizeComposerDraft(value), ...(value.requiresAttachments === true ? { requiresAttachments: true } : {}) };
}

function normalizeAliases(value) {
  if (!isObject(value) || value.version !== 1 || !isObject(value.aliases)) return emptyAliases();
  const aliases = {};
  for (const [provider, map] of Object.entries(value.aliases)) {
    if (!provider || !isObject(map)) continue;
    const valid = {};
    for (const [from, to] of Object.entries(map)) {
      if (typeof from === "string" && from && typeof to === "string" && to && from !== to) valid[from] = to;
    }
    if (Object.keys(valid).length) aliases[provider] = valid;
  }
  const drafts = {};
  if (isObject(value.drafts)) for (const [chatId, draft] of Object.entries(value.drafts)) {
    if (!chatId || !isObject(draft) || typeof draft.text !== "string") continue;
    const normalized = normalizeComposerDraft(draft);
    const recoveries = (Array.isArray(draft.recoveries) ? draft.recoveries : []).map(normalizeRecovery).filter(Boolean).slice(-16);
    if (!normalized.text && !normalized.images.length && !normalized.quotes.length && draft.requiresAttachments !== true && !recoveries.length) continue;
    drafts[chatId] = {
      ...normalized,
      requiresAttachments: draft.requiresAttachments === true,
      updatedAt: Number.isFinite(draft.updatedAt) ? draft.updatedAt : null,
      recoveries,
    };
  }
  const rewindHistory = {};
  if (isObject(value.rewindHistory)) for (const [provider, map] of Object.entries(value.rewindHistory)) {
    if (!provider || !isObject(map)) continue;
    const valid = {};
    for (const [targetPath, entry] of Object.entries(map)) {
      if (!targetPath || !isObject(entry) || typeof entry.sourcePath !== "string" || !entry.sourcePath
        || typeof entry.beforeTurnId !== "string" || !entry.beforeTurnId) continue;
      valid[targetPath] = {
        sourcePath: entry.sourcePath,
        beforeTurnId: entry.beforeTurnId,
        ...(typeof entry.sourceId === "string" && entry.sourceId ? { sourceId: entry.sourceId } : {}),
        ...(typeof entry.beforeAssistantId === "string" && entry.beforeAssistantId ? { beforeAssistantId: entry.beforeAssistantId } : {}),
        ...(entry.beforeAssistantId === null ? { beforeAssistantId: null } : {}),
        ...(typeof entry.replacementId === "string" && entry.replacementId ? { replacementId: entry.replacementId } : {}),
        ...(typeof entry.forkSourcePath === "string" && entry.forkSourcePath ? { forkSourcePath: entry.forkSourcePath } : {}),
        ...(typeof entry.forkSourceId === "string" && entry.forkSourceId ? { forkSourceId: entry.forkSourceId } : {}),
        ...(typeof entry.pending === "boolean" ? { pending: entry.pending } : {}),
      };
    }
    if (Object.keys(valid).length) rewindHistory[provider] = valid;
  }
  return { version: 1, aliases, drafts, rewindHistory };
}

/** Resolve a saved native session reference through the latest known replacement. */
export function resolveRewindSession(state, provider, reference) {
  if (typeof reference !== "string" || !reference) return reference;
  const map = normalizeAliases(state).aliases[String(provider ?? "")];
  if (!map) return reference;
  let current = reference;
  const seen = new Set([current]);
  for (let i = 0; i < 100; i++) {
    const next = map[current];
    if (typeof next !== "string" || !next || next === current || seen.has(next)) break;
    current = next;
    seen.add(current);
  }
  return current;
}

/** Record an old-to-new session path, compressing earlier links to the latest path. */
export function linkRewindSession(state, provider, from, to, metadata = null) {
  const prev = normalizeAliases(state);
  if (typeof provider !== "string" || !provider || typeof from !== "string" || !from
    || typeof to !== "string" || !to) return prev;
  const map = { ...(prev.aliases[provider] ?? {}) };
  const latest = resolveRewindSession(prev, provider, to);
  for (const key of Object.keys(map)) {
    if (resolveRewindSession(prev, provider, key) === from || map[key] === from) map[key] = latest;
  }
  if (from !== latest) map[from] = latest;
  else delete map[from];
  for (const [key, value] of Object.entries(map)) if (!value || key === value) delete map[key];
  const aliases = { ...prev.aliases };
  if (Object.keys(map).length) aliases[provider] = map;
  else delete aliases[provider];
  const rewindHistory = { ...prev.rewindHistory };
  if (metadata && typeof metadata.beforeTurnId === "string" && metadata.beforeTurnId && from !== latest) {
    const entry = {
      sourcePath: from,
      beforeTurnId: metadata.beforeTurnId,
      ...(typeof metadata.sourceId === "string" && metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
      ...(typeof metadata.beforeAssistantId === "string" && metadata.beforeAssistantId ? { beforeAssistantId: metadata.beforeAssistantId } : {}),
      ...(metadata.beforeAssistantId === null ? { beforeAssistantId: null } : {}),
      ...(typeof metadata.replacementId === "string" && metadata.replacementId ? { replacementId: metadata.replacementId } : {}),
      ...(typeof metadata.forkSourcePath === "string" && metadata.forkSourcePath ? { forkSourcePath: metadata.forkSourcePath } : {}),
      ...(typeof metadata.forkSourceId === "string" && metadata.forkSourceId ? { forkSourceId: metadata.forkSourceId } : {}),
      ...(typeof metadata.pending === "boolean" ? { pending: metadata.pending } : {}),
    };
    rewindHistory[provider] = { ...(rewindHistory[provider] ?? {}), [latest]: entry };
  }
  const drafts = { ...prev.drafts };
  const sourceDraftKey = rewindDraftScopeKey(provider, from);
  const targetDraftKey = rewindDraftScopeKey(provider, latest);
  if (sourceDraftKey && targetDraftKey && sourceDraftKey !== targetDraftKey && drafts[sourceDraftKey]) {
    const sourceDraft = drafts[sourceDraftKey];
    const targetDraft = drafts[targetDraftKey];
    const recoveries = new Map();
    for (const recovery of [...(sourceDraft.recoveries ?? []), ...(targetDraft?.recoveries ?? [])]) {
      recoveries.set(recovery.id, recovery);
    }
    drafts[targetDraftKey] = {
      ...sourceDraft,
      ...(targetDraft ?? {}),
      recoveries: [...recoveries.values()].slice(-16),
      updatedAt: Math.max(sourceDraft.updatedAt ?? 0, targetDraft?.updatedAt ?? 0) || null,
    };
    delete drafts[sourceDraftKey];
  }
  if (metadata && isObject(metadata.draft) && targetDraftKey) {
    const existing = drafts[targetDraftKey];
    const selected = normalizeComposerDraft(metadata.draft);
    const recoveries = new Map((existing?.recoveries ?? []).map((recovery) => [recovery.id, recovery]));
    const hasExisting = existing && (existing.text || existing.images?.length || existing.quotes?.length || existing.requiresAttachments);
    const sameAsExisting = hasExisting && existing.text === selected.text
      && JSON.stringify(existing.images ?? []) === JSON.stringify(selected.images)
      && JSON.stringify(existing.quotes ?? []) === JSON.stringify(selected.quotes)
      && existing.requiresAttachments === (metadata.draft.requiresAttachments === true);
    if (hasExisting && !sameAsExisting) {
      const id = `rewind:${sourceDraftKey ?? targetDraftKey}`;
      recoveries.set(id, normalizeRecovery({ id, ...existing }));
    }
    drafts[targetDraftKey] = {
      ...selected,
      requiresAttachments: metadata.draft.requiresAttachments === true,
      updatedAt: Number.isFinite(metadata.draft.updatedAt) ? metadata.draft.updatedAt : Date.now(),
      recoveries: [...recoveries.values()].slice(-16),
    };
  }
  return { version: 1, aliases, drafts, rewindHistory };
}

/** CAS-backed persistence shared by the Chat mod and history CLI. */
export class RewindSessionAliases {
  constructor({ path, io }) {
    this.file = path;
    this.io = io;
    this.state = emptyAliases();
    this.expected = null;
    this.loaded = false;
  }

  async load() {
    const text = await this.io.readFile(this.file);
    let state = emptyAliases();
    if (typeof text === "string" && text.trim()) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error("The rewind session map is not valid JSON"); }
      if (!isObject(parsed) || parsed.version !== 1 || !isObject(parsed.aliases)) throw new Error("The rewind session map has an unsupported format");
      state = normalizeAliases(parsed);
    }
    this.state = state;
    this.expected = typeof text === "string" ? text : null;
    this.loaded = true;
    return state;
  }

  resolve(provider, reference) {
    return resolveRewindSession(this.state, provider, reference);
  }

  /** The one-step source cutpoint attached to this exact native path. */
  history(provider, reference) {
    return this.state.rewindHistory?.[String(provider ?? "")]?.[String(reference ?? "")] ?? null;
  }

  resolvedHistory(provider, reference) {
    const key = String(provider ?? "");
    const latest = this.resolve(key, String(reference ?? ""));
    return this.state.rewindHistory?.[key]?.[latest] ?? null;
  }

  recovery(provider, reference) {
    const latest = this.resolve(provider, String(reference ?? ""));
    const entry = this.resolvedHistory(provider, latest);
    return entry?.pending === true ? { ...entry, replacementPath: latest } : null;
  }

  draft(chatId) {
    return this.state.drafts[String(chatId ?? "")] ?? null;
  }

  async saveDraft(chatId, draft) {
    const key = String(chatId ?? "");
    if (!key) return false;
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = normalizeAliases(this.state);
      const normalized = normalizeComposerDraft(draft);
      const requiresAttachments = draft?.requiresAttachments === true;
      const recoveries = next.drafts[key]?.recoveries ?? [];
      if (!normalized.text && !normalized.images.length && !normalized.quotes.length && !requiresAttachments && !recoveries.length) delete next.drafts[key];
      else next.drafts[key] = { ...normalized, requiresAttachments, updatedAt: Date.now(), recoveries };
      const serialized = JSON.stringify(next);
      try {
        await this.io.write(this.file, serialized, this.expected);
        this.state = next;
        this.expected = serialized;
        return true;
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    return false;
  }

  async saveRecoveryDraft(chatId, id, draft) {
    const key = String(chatId ?? "");
    if (!key || typeof id !== "string" || !id) return false;
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = normalizeAliases(this.state);
      const normalized = normalizeComposerDraft(draft);
      const recovery = { id, ...normalized };
      if (!recovery.text && !recovery.images.length && !recovery.quotes.length) return false;
      const current = next.drafts[key] ?? {
        text: "", images: [], quotes: [], requiresAttachments: false, updatedAt: null, recoveries: [],
      };
      const recoveries = current.recoveries.filter((entry) => entry.id !== id);
      next.drafts[key] = { ...current, recoveries: [...recoveries, recovery].slice(-16), updatedAt: Date.now() };
      const serialized = JSON.stringify(next);
      try {
        await this.io.write(this.file, serialized, this.expected);
        this.state = next;
        this.expected = serialized;
        return true;
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    return false;
  }

  async removeRecoveryDraft(chatId, id) {
    const key = String(chatId ?? "");
    if (!key || typeof id !== "string" || !id) return false;
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = normalizeAliases(this.state);
      const current = next.drafts[key];
      if (!current?.recoveries?.some((entry) => entry.id === id)) return false;
      const recoveries = current.recoveries.filter((entry) => entry.id !== id);
      if (!current.text && !current.images.length && !current.quotes.length && !current.requiresAttachments && !recoveries.length) delete next.drafts[key];
      else next.drafts[key] = { ...current, recoveries };
      const serialized = JSON.stringify(next);
      try {
        await this.io.write(this.file, serialized, this.expected);
        this.state = next;
        this.expected = serialized;
        return true;
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    return false;
  }

  async clearDraft(chatId) {
    return this.saveDraft(chatId, { text: "", requiresAttachments: false });
  }

  async link(provider, from, to, metadata = null) {
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const next = linkRewindSession(this.state, provider, from, to, metadata);
      const text = JSON.stringify(next);
      try {
        await this.io.write(this.file, text, this.expected);
        this.state = next;
        this.expected = text;
        return this.resolve(provider, from);
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    throw new Error("Could not save the rewind session map");
  }
}

/** Add position and neighboring prompts to the newest-first backend points. */
export function rewindPointRows(points, oneLine = defaultOneLine, provider = "codex") {
  if (typeof oneLine === "string") {
    provider = oneLine;
    oneLine = defaultOneLine;
  }
  const list = Array.isArray(points) ? points : [];
  const total = list.length;
  return list.map((point, index) => {
    const before = oneLine(cleanRewindPointText(list[index + 1]?.text, provider).text) || "the start of the conversation";
    const after = oneLine(cleanRewindPointText(list[index - 1]?.text, provider).text) || "the latest message";
    const clean = cleanRewindPointText(point?.text, provider);
    const turn = total - index;
    const label = oneLine(clean.text) || "(an image)";
    return {
      value: point?.id,
      label,
      meta: `Turn ${turn} of ${total}`,
      detail: `Before: ${before} · After: ${after}`,
      point,
      text: clean.text,
      requiresAttachments: clean.requiresAttachments,
      provider,
      turn,
      total,
      keep: turn - 1,
      remove: total - turn + 1,
    };
  }).filter((row) => typeof row.value === "string" && row.value);
}

/** The selected user turn is removed, along with every later turn. */
export function rewindPreview(row, provider = row?.provider ?? "codex") {
  if (!row || !Number.isInteger(row.turn) || !Number.isInteger(row.total) || row.turn < 1 || row.turn > row.total) return null;
  return {
    turn: row.turn,
    total: row.total,
    keep: row.turn - 1,
    remove: row.total - row.turn + 1,
    ...cleanRewindPointText(row.point?.text, provider),
  };
}

/** Top-level timeline anchors preceding the selected user turn, or null until that turn is loaded. */
export function rewindKeptAnchorIds(items, row) {
  if (!Array.isArray(items) || !row || !Number.isInteger(row.keep) || !Number.isInteger(row.total)
    || row.keep < 0 || row.keep >= row.total) return null;
  const users = items.filter((item) => item?.kind === "user" && !item.parent);
  const missingBeforeLoaded = row.total - users.length;
  if (missingBeforeLoaded < 0 || row.keep < missingBeforeLoaded) return null;
  const selected = users[row.keep - missingBeforeLoaded];
  const topLevel = items.filter((item) => item && !item.parent);
  const targetIndex = topLevel.indexOf(selected);
  if (targetIndex < 0) return null;
  return topLevel.slice(0, targetIndex).map((item) => item.id).filter((id) => typeof id === "string" && id);
}
