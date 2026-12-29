import { normalizeQuoteChip } from "./delegation.js";

const defaultOneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export const REWIND_SESSION_ALIASES_FILE = "rewind-session-aliases.json";
export const CODEX_REWIND_LIST_CONTROL = "\u0000herdr-loom:codex-rewind:list:v1";
export const CODEX_REWIND_CONTROL_PREFIX = "\u0000herdr-loom:codex-rewind:apply:v1:";
export const CLAUDE_REWIND_LIST_CONTROL = CODEX_REWIND_LIST_CONTROL.replace("codex-rewind", "claude-rewind");
export const CLAUDE_REWIND_CONTROL_PREFIX = CODEX_REWIND_CONTROL_PREFIX.replace("codex-rewind", "claude-rewind");
export const REWIND_IMAGE_MARKER = "\u0000herdr-loom:codex-rewind:image:v1";
const REWIND_POINT_TEXT_PREFIX = "\u0000herdr-loom:rewind-point:v1:";

/** Encode one ACP user turn and its completed reply into the existing point.text field. */
export function encodeRewindPointText(point) {
  const value = isObject(point) ? point : {};
  const payload = {
    text: String(value.text ?? ""),
    reply: typeof value.reply === "string" ? value.reply : "",
    exact: value.exact === true,
    requiresAttachments: value.requiresAttachments === true,
  };
  return `${REWIND_POINT_TEXT_PREFIX}${encodeURIComponent(JSON.stringify(payload))}`;
}

/** Decode one encoded ACP point, leaving ordinary provider text untouched. */
export function decodeRewindPointText(value) {
  const raw = String(value ?? "");
  if (!raw.startsWith(REWIND_POINT_TEXT_PREFIX)) {
    return { encoded: false, text: raw, reply: null, exact: false, requiresAttachments: false };
  }
  try {
    const payload = JSON.parse(decodeURIComponent(raw.slice(REWIND_POINT_TEXT_PREFIX.length)));
    if (!isObject(payload) || typeof payload.text !== "string"
      || typeof payload.reply !== "string" || typeof payload.exact !== "boolean"
      || typeof payload.requiresAttachments !== "boolean") throw new Error("invalid rewind point payload");
    return {
      encoded: true,
      text: payload.text,
      reply: payload.reply,
      exact: payload.exact,
      requiresAttachments: payload.requiresAttachments,
    };
  } catch {
    return { encoded: false, text: raw, reply: null, exact: false, requiresAttachments: false };
  }
}

export function rewindImageMarker(provider = "codex") {
  const name = typeof provider === "string" && provider ? provider : "codex";
  return REWIND_IMAGE_MARKER.replace("codex-rewind", `${name}-rewind`);
}

/** Remove complete generated context blocks without changing surrounding message text. */
export function stripRewindContext(value) {
  const raw = String(value ?? "");
  return raw.replace(/(^|\r?\n(?:\r?\n)?)\[\[herdr:rewind-context v=1 rounds=\d+\]\]\r?\n[\s\S]*?\r?\n\[\[\/herdr:rewind-context\]\](?=\r?\n|$)/g, "");
}

export function cleanRewindPointText(value, provider = "codex") {
  const decoded = decodeRewindPointText(value);
  const raw = decoded.text;
  const marker = rewindImageMarker(provider);
  const requiresAttachments = raw.includes(marker);
  return {
    text: stripRewindContext(raw).split(marker).join("").trim(),
    requiresAttachments: decoded.requiresAttachments || requiresAttachments,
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
  const metadata = value.indexOf("#", separator + 1);
  const encodedId = value.slice(separator + 1, metadata < 0 ? undefined : metadata);
  try {
    const id = decodeURIComponent(encodedId);
    return id || null;
  } catch {
    return null;
  }
}

/** Local files bound to an opaque Codex point's verified native turn selection. */
export function rewindImageDetails(value) {
  if (typeof value !== "string") return null;
  const separator = value.indexOf("~");
  const metadata = separator < 1 ? -1 : value.indexOf("#", separator + 1);
  if (metadata < 0) return null;
  const encoded = value.slice(metadata + 1);
  const colon = encoded.indexOf(":");
  if (colon < 1 || !/^\d+$/.test(encoded.slice(0, colon))) return null;
  const imageCount = Number(encoded.slice(0, colon));
  if (!Number.isSafeInteger(imageCount) || imageCount < 1) return null;
  try {
    const paths = JSON.parse(decodeURIComponent(encoded.slice(colon + 1)));
    if (!Array.isArray(paths)) return null;
    const imageFiles = paths.slice(0, 32).filter((path) => typeof path === "string" && !path.includes("\0")
      && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path))).map((path) => ({ path }));
    return { imageCount, imageFiles };
  } catch {
    return null;
  }
}

const emptyAliases = () => ({ version: 1, aliases: {}, drafts: {}, rewindHistory: {} });
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

function normalizeBlockedRewind(value) {
  if (!isObject(value) || !["codex", "pi", "claude", "agy", "myflicker"].includes(value.provider)
    || typeof value.sessionFile !== "string" || !value.sessionFile
    || !["exact", "context"].includes(value.mode)
    || typeof value.beforeTurnId !== "string" || !value.beforeTurnId) return null;
  const ids = (items) => Array.isArray(items) && items.every((id) => typeof id === "string") ? [...items] : null;
  const expectedTurnIds = ids(value.expectedTurnIds);
  const snapshotTurnIds = ids(value.snapshotTurnIds);
  if (!expectedTurnIds || !snapshotTurnIds || !isObject(value.originalDraft)) return null;
  const originalDraft = normalizeComposerDraft({
    text: value.originalDraft.text,
    images: value.originalDraft.images,
    quotes: value.originalDraft.quotes,
  });
  const selectedImages = normalizeComposerDraft({ images: value.selectedImages }).images;
  const expectedAttachmentCount = Number.isSafeInteger(value.expectedAttachmentCount)
    ? Math.max(0, Math.min(32, value.expectedAttachmentCount)) : 0;
  const range = (entry) => isObject(entry) && Number.isSafeInteger(entry.count) && entry.count >= 0
    && typeof entry.fromId === "string" && typeof entry.toId === "string"
    ? { count: entry.count, fromId: entry.fromId, toId: entry.toId } : null;
  return {
    provider: value.provider,
    sessionFile: value.sessionFile,
    originSessionFile: typeof value.originSessionFile === "string" && value.originSessionFile ? value.originSessionFile : value.sessionFile,
    mode: value.mode,
    beforeTurnId: value.beforeTurnId,
    expectedTurnIds,
    snapshotTurnIds,
    keptAnchorIds: ids(value.keptAnchorIds) ?? [],
    originalDraft,
    selectedImages,
    expectedAttachmentCount,
    requiresAttachments: value.requiresAttachments === true,
    recoveryId: typeof value.recoveryId === "string" && value.recoveryId ? value.recoveryId : null,
    pauseAdded: value.pauseAdded === true,
    previousPause: isObject(value.previousPause) && typeof value.previousPause.status === "string"
      ? { status: value.previousPause.status, reason: typeof value.previousPause.reason === "string" ? value.previousPause.reason : "" }
      : null,
    previousRewindDraftActive: value.previousRewindDraftActive === true,
    previousRewindRequiresAttachments: value.previousRewindRequiresAttachments === true,
    contextReference: typeof value.contextReference === "string" && value.contextReference.length <= 24_000 ? value.contextReference : null,
    contextIncluded: range(value.contextIncluded),
    contextOmitted: range(value.contextOmitted),
  };
}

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
      size: isObject(entry.size) && Number.isFinite(entry.size.w) && entry.size.w >= 0
        && Number.isFinite(entry.size.h) && entry.size.h >= 0
        ? { w: entry.size.w, h: entry.size.h } : null,
      label: typeof entry.label === "string" && entry.label ? entry.label : null,
      pending: entry.pending === true,
    };
  }).filter(Boolean);
  const rewindBlocked = normalizeBlockedRewind(draft.rewindBlocked);
  return {
    text: String(draft.text ?? "").slice(0, 256_000),
    ...(typeof draft.kind === "string" && draft.kind ? { kind: draft.kind } : {}),
    ...(typeof draft.provider === "string" && draft.provider ? { provider: draft.provider } : {}),
    ...(typeof draft.label === "string" && draft.label ? { label: draft.label } : {}),
    ...(typeof draft.sessionId === "string" && draft.sessionId ? { sessionId: draft.sessionId } : {}),
    images,
    quotes: Array.isArray(draft.quotes) ? draft.quotes.slice(0, 32).map(normalizeQuoteChip) : [],
    ...(rewindBlocked ? { rewindBlocked } : {}),
  };
}

function normalizeRecovery(value) {
  if (!isObject(value) || typeof value.id !== "string" || !value.id) return null;
  return { id: value.id, ...normalizeComposerDraft(value), ...(value.requiresAttachments === true ? { requiresAttachments: true } : {}) };
}

function sameRecoveryContent(left, right) {
  const content = (value) => {
    const draft = normalizeComposerDraft(value);
    if (!draft.kind && !draft.provider && !draft.sessionId) delete draft.label;
    return JSON.stringify({ ...draft, requiresAttachments: value?.requiresAttachments === true });
  };
  return content(left) === content(right);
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
      const mode = entry?.mode === "exact" || entry?.mode === "context" ? entry.mode : null;
      const hasBeforeTurnId = typeof entry?.beforeTurnId === "string" && entry.beforeTurnId;
      if (!targetPath || !isObject(entry) || typeof entry.sourcePath !== "string" || !entry.sourcePath
        || (!hasBeforeTurnId && mode !== "context")) continue;
      valid[targetPath] = {
        sourcePath: entry.sourcePath,
        ...(hasBeforeTurnId ? { beforeTurnId: entry.beforeTurnId } : {}),
        ...(entry.beforeTurnId === null ? { beforeTurnId: null } : {}),
        ...(typeof entry.sourceId === "string" && entry.sourceId ? { sourceId: entry.sourceId } : {}),
        ...(typeof entry.beforeAssistantId === "string" && entry.beforeAssistantId ? { beforeAssistantId: entry.beforeAssistantId } : {}),
        ...(entry.beforeAssistantId === null ? { beforeAssistantId: null } : {}),
        ...(typeof entry.replacementId === "string" && entry.replacementId ? { replacementId: entry.replacementId } : {}),
        ...(typeof entry.forkSourcePath === "string" && entry.forkSourcePath ? { forkSourcePath: entry.forkSourcePath } : {}),
        ...(typeof entry.forkSourceId === "string" && entry.forkSourceId ? { forkSourceId: entry.forkSourceId } : {}),
        ...(typeof entry.pending === "boolean" ? { pending: entry.pending } : {}),
        ...(mode ? { mode } : {}),
        ...(typeof entry.cwd === "string" && entry.cwd ? { cwd: entry.cwd } : {}),
        ...(typeof entry.projectDir === "string" && entry.projectDir ? { projectDir: entry.projectDir } : {}),
        ...(Array.isArray(entry.prefix) ? { prefix: cleanContextPrefix(entry.prefix) } : {}),
      };
    }
    if (Object.keys(valid).length) rewindHistory[provider] = valid;
  }
  return { version: 1, aliases, drafts, rewindHistory };
}

function myflickerSessionReference(value) {
  if (typeof value !== "string" || !value.endsWith(".jsonl")) return null;
  const normalized = value.replace(/\\/g, "/");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1, -".jsonl".length);
  const acpMarker = "/.local/state/herdr-chat/acp/myflicker/";
  const acpIndex = normalized.lastIndexOf(acpMarker);
  if (acpIndex >= 0) {
    try {
      return { kind: "acp", id: decodeURIComponent(basename) };
    } catch {
      return null;
    }
  }
  const projectsMarker = "/projects/";
  const projectsIndex = normalized.lastIndexOf(projectsMarker);
  if (projectsIndex >= 0 && normalized.slice(projectsIndex + projectsMarker.length).split("/").length === 2 && basename) {
    return { kind: "physical", id: basename };
  }
  return null;
}

function myflickerProjectDirectory(value) {
  if (typeof value !== "string" || !value) return null;
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const separator = normalized.lastIndexOf("/");
  return separator < 0 ? "" : normalized.slice(0, separator);
}

function normalizedProjectDirectory(value) {
  return typeof value === "string" && value
    ? value.replace(/\\/g, "/").replace(/\/+$/, "")
    : null;
}

function myflickerReplacementId(state, sessionId, sourceDirectory) {
  const history = state?.version === 1 && isObject(state.rewindHistory)
    ? state.rewindHistory.myflicker
    : null;
  if (!isObject(history)) return null;
  for (const [newRef, metadata] of Object.entries(history)) {
    if (!isObject(metadata) || typeof metadata.sourceId !== "string" || !metadata.sourceId
      || typeof metadata.replacementId !== "string" || !metadata.replacementId
      || metadata.sourceId !== sessionId) continue;
    if (myflickerSessionReference(metadata.sourcePath)?.id !== metadata.sourceId
      || myflickerSessionReference(newRef)?.id !== metadata.replacementId) continue;
    const projectDir = normalizedProjectDirectory(metadata.projectDir);
    if (projectDir && normalizedProjectDirectory(sourceDirectory) !== projectDir) continue;
    return metadata.replacementId;
  }
  return null;
}

function replaceMyflickerReferenceId(reference, identity, sessionId) {
  const separator = Math.max(reference.lastIndexOf("/"), reference.lastIndexOf("\\"));
  const directory = separator < 0 ? "" : reference.slice(0, separator + 1);
  const fileId = identity.kind === "acp" ? encodeURIComponent(sessionId) : sessionId;
  return `${directory}${fileId}.jsonl`;
}

/** Resolve a saved native session reference through the latest known replacement. */
export function resolveRewindSession(state, provider, reference) {
  if (typeof reference !== "string" || !reference) return reference;
  const providerId = String(provider ?? "");
  const map = state?.version === 1 && isObject(state.aliases) && isObject(state.aliases[providerId])
    ? state.aliases[providerId]
    : null;
  let current = reference;
  const seen = new Set([current]);
  for (let i = 0; i < 100; i++) {
    const identity = providerId === "myflicker" ? myflickerSessionReference(current) : null;
    if (identity?.kind === "physical") {
      const replacementId = myflickerReplacementId(state, identity.id, myflickerProjectDirectory(current));
      if (replacementId && replacementId !== identity.id) {
        const nextReference = replaceMyflickerReferenceId(current, identity, replacementId);
        if (seen.has(nextReference)) break;
        current = nextReference;
        seen.add(current);
        continue;
      }
      const nextPhysicalAlias = map?.[current];
      if (typeof nextPhysicalAlias === "string" && nextPhysicalAlias && !seen.has(nextPhysicalAlias)
        && myflickerSessionReference(nextPhysicalAlias)?.kind === "physical") {
        current = nextPhysicalAlias;
        seen.add(current);
        continue;
      }
      break;
    }
    const nextAlias = map?.[current];
    if (typeof nextAlias === "string" && nextAlias && nextAlias !== current && !seen.has(nextAlias)) {
      current = nextAlias;
      seen.add(current);
      continue;
    }
    if (providerId !== "myflicker") break;
    const replacementId = identity && myflickerReplacementId(state, identity.id, myflickerProjectDirectory(current));
    if (!identity || !replacementId || replacementId === identity.id) break;
    const nextReference = replaceMyflickerReferenceId(current, identity, replacementId);
    if (seen.has(nextReference)) break;
    current = nextReference;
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
  if (metadata && from !== latest && ((typeof metadata.beforeTurnId === "string" && metadata.beforeTurnId)
    || metadata.mode === "context")) {
    const entry = {
      sourcePath: from,
      ...(typeof metadata.beforeTurnId === "string" && metadata.beforeTurnId ? { beforeTurnId: metadata.beforeTurnId } : {}),
      ...(metadata.beforeTurnId === null ? { beforeTurnId: null } : {}),
      ...(typeof metadata.sourceId === "string" && metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
      ...(typeof metadata.beforeAssistantId === "string" && metadata.beforeAssistantId ? { beforeAssistantId: metadata.beforeAssistantId } : {}),
      ...(metadata.beforeAssistantId === null ? { beforeAssistantId: null } : {}),
      ...(typeof metadata.replacementId === "string" && metadata.replacementId ? { replacementId: metadata.replacementId } : {}),
      ...(typeof metadata.forkSourcePath === "string" && metadata.forkSourcePath ? { forkSourcePath: metadata.forkSourcePath } : {}),
      ...(typeof metadata.forkSourceId === "string" && metadata.forkSourceId ? { forkSourceId: metadata.forkSourceId } : {}),
      ...(typeof metadata.pending === "boolean" ? { pending: metadata.pending } : {}),
      ...(metadata.mode === "exact" || metadata.mode === "context" ? { mode: metadata.mode } : {}),
      ...(typeof metadata.cwd === "string" && metadata.cwd ? { cwd: metadata.cwd } : {}),
      ...(typeof metadata.projectDir === "string" && metadata.projectDir ? { projectDir: metadata.projectDir } : {}),
      ...(Array.isArray(metadata.prefix) ? { prefix: cleanContextPrefix(metadata.prefix) } : {}),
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
      const alreadyRecoverable = [...recoveries.values()].some((recovery) => sameRecoveryContent(recovery, existing));
      if (!alreadyRecoverable) {
        const baseId = `rewind:${sourceDraftKey ?? targetDraftKey}`;
        let id = baseId;
        let suffix = 1;
        while (recoveries.has(id)) id = `${baseId}:${suffix++}`;
        recoveries.set(id, normalizeRecovery({ id, ...existing }));
      }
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

  async #writeUpdate(build, onCommit = null) {
    if (!this.loaded) await this.load();
    for (let attempt = 0; attempt < 5; attempt++) {
      const previousText = this.expected;
      const update = build(this.state);
      if (update == null) return false;
      const serialized = JSON.stringify(update.state);
      try {
        await this.io.write(this.file, serialized, this.expected);
        this.state = update.state;
        this.expected = serialized;
        if (typeof onCommit === "function") onCommit({ previousText, text: serialized });
        return typeof update.result === "function" ? update.result() : update.result;
      } catch (error) {
        if (error?.conflict !== true && error?.code !== "ESTALE") throw error;
        this.loaded = false;
        if (attempt === 4) throw error;
        await this.load();
      }
    }
    throw new Error("Could not save the rewind session map");
  }

  async saveDraft(chatId, draft) {
    const key = String(chatId ?? "");
    if (!key) return false;
    return this.#writeUpdate((state) => {
      const next = normalizeAliases(state);
      const normalized = normalizeComposerDraft(draft);
      const requiresAttachments = draft?.requiresAttachments === true;
      const recoveries = next.drafts[key]?.recoveries ?? [];
      if (!normalized.text && !normalized.images.length && !normalized.quotes.length && !requiresAttachments && !recoveries.length) delete next.drafts[key];
      else next.drafts[key] = { ...normalized, requiresAttachments, updatedAt: Date.now(), recoveries };
      return { state: next, result: true };
    });
  }

  async saveRecoveryDraft(chatId, id, draft) {
    const key = String(chatId ?? "");
    if (!key || typeof id !== "string" || !id) return false;
    return this.#writeUpdate((state) => {
      const next = normalizeAliases(state);
      const normalized = normalizeComposerDraft(draft);
      const recovery = { id, ...normalized, ...(draft?.requiresAttachments === true ? { requiresAttachments: true } : {}) };
      if (!recovery.text && !recovery.images.length && !recovery.quotes.length) return null;
      const current = next.drafts[key] ?? {
        text: "", images: [], quotes: [], requiresAttachments: false, updatedAt: null, recoveries: [],
      };
      const recoveries = current.recoveries.filter((entry) => entry.id !== id);
      next.drafts[key] = { ...current, recoveries: [...recoveries, recovery].slice(-16), updatedAt: Date.now() };
      return { state: next, result: true };
    });
  }

  async removeRecoveryDraft(chatId, id) {
    const key = String(chatId ?? "");
    if (!key || typeof id !== "string" || !id) return false;
    return this.#writeUpdate((state) => {
      const next = normalizeAliases(state);
      const current = next.drafts[key];
      if (!current?.recoveries?.some((entry) => entry.id === id)) return null;
      const recoveries = current.recoveries.filter((entry) => entry.id !== id);
      if (!current.text && !current.images.length && !current.quotes.length && !current.requiresAttachments && !recoveries.length) delete next.drafts[key];
      else next.drafts[key] = { ...current, recoveries };
      return { state: next, result: true };
    });
  }

  async clearDraft(chatId) {
    return this.saveDraft(chatId, { text: "", requiresAttachments: false });
  }

  async link(provider, from, to, metadata = null, onCommit = null) {
    return this.#writeUpdate((state) => ({
      state: linkRewindSession(state, provider, from, to, metadata),
      result: () => this.resolve(provider, from),
    }), onCommit);
  }

  /** Link a replacement and return a compare-and-swap rollback for a staged provider commit. */
  async linkReversible(provider, from, to, metadata = null) {
    let committed = null;
    const reference = await this.link(provider, from, to, metadata, (snapshot) => { committed = snapshot; });
    if (!committed) throw new Error("The rewind session map did not commit its replacement link");
    const store = this;
    let active = true;
    return {
      reference,
      async rollback() {
        if (!active) return true;
        if (!store.loaded || store.expected !== committed.text) {
          await store.load();
          if (store.expected !== committed.text) return false;
        }
        const restoredText = committed.previousText ?? JSON.stringify(emptyAliases());
        try {
          await store.io.write(store.file, restoredText, committed.text);
        } catch (error) {
          if (error?.conflict === true || error?.code === "ESTALE") {
            await store.load();
            return false;
          }
          throw error;
        }
        store.state = normalizeAliases(JSON.parse(restoredText));
        store.expected = restoredText;
        store.loaded = true;
        active = false;
        return true;
      },
    };
  }
}

function cleanContextPart(value) {
  return stripRewindContext(String(value ?? ""))
    .replace(/\u0000herdr-loom:[a-z0-9-]+-rewind:image:v1/gi, "")
    .trim();
}

function cleanContextPrefix(prefix) {
  return (Array.isArray(prefix) ? prefix : []).map((entry) => {
    if (!isObject(entry) || typeof entry.id !== "string" || !entry.id) return null;
    const decoded = decodeRewindPointText(entry.text);
    const rawText = typeof entry.text === "string" && !decoded.encoded ? entry.text : decoded.text;
    const rawReply = typeof entry.reply === "string" ? entry.reply : decoded.reply;
    const text = cleanContextPart(rawText);
    const reply = cleanContextPart(rawReply);
    return {
      id: entry.id,
      text,
      reply,
      ...(entry.requiresAttachments === true || decoded.requiresAttachments ? { requiresAttachments: true } : {}),
      ...(Number.isSafeInteger(entry.timestampMs) && entry.timestampMs >= 0 ? { timestampMs: entry.timestampMs } : {}),
    };
  }).filter(Boolean);
}

function escapeContextBoundary(value) {
  return String(value ?? "").replace(/\[\[\/?herdr:rewind-context\b/g, "\\$&");
}

function renderRewindContext(prefix) {
  if (!prefix.length) return "";
  const rounds = prefix.map((turn) => {
    const user = `User: ${escapeContextBoundary(turn.text)}`;
    return typeof turn.reply === "string" && turn.reply
      ? `${user}\nAssistant: ${escapeContextBoundary(turn.reply)}`
      : user;
  });
  return [
    `[[herdr:rewind-context v=1 rounds=${rounds.length}]]`,
    "Earlier conversation is included as reference only.",
    rounds.join("\n\n"),
    "[[/herdr:rewind-context]]",
  ].join("\n");
}

function contextRange(prefix) {
  if (!prefix.length) return null;
  return { count: prefix.length, fromId: prefix[0].id, toId: prefix.at(-1).id };
}

/** Build the same bounded, readable reference string for the preview and Host prompt. */
export function rewindContextPreview(prefix, options = {}) {
  const fullPrefix = cleanContextPrefix(prefix);
  const requestedMax = Number.isSafeInteger(options?.maxChars) && options.maxChars >= 0
    ? options.maxChars
    : 24_000;
  let includedPrefix = [];
  for (let index = fullPrefix.length - 1; index >= 0; index--) {
    const candidate = [fullPrefix[index], ...includedPrefix];
    if (renderRewindContext(candidate).length > requestedMax) break;
    includedPrefix = candidate;
  }
  const reference = renderRewindContext(includedPrefix);
  const omittedPrefix = fullPrefix.slice(0, fullPrefix.length - includedPrefix.length);
  return {
    text: reference,
    reference,
    prefix: fullPrefix,
    includedPrefix,
    included: contextRange(includedPrefix),
    omitted: contextRange(omittedPrefix),
  };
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
    const decoded = decodeRewindPointText(point?.text);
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
      ...(decoded.encoded ? {
        reply: stripRewindContext(decoded.reply).trim(),
        exact: decoded.exact,
      } : {}),
      provider,
      turn,
      total,
      keep: turn - 1,
      remove: total - turn + 1,
    };
  }).filter((row) => typeof row.value === "string" && row.value);
}

/** The selected user turn is removed, along with every later turn. */
export function rewindPreview(row, provider = row?.provider ?? "codex", prefix = null, options = {}) {
  if (!row || !Number.isInteger(row.turn) || !Number.isInteger(row.total) || row.turn < 1 || row.turn > row.total) return null;
  const decoded = decodeRewindPointText(row.point?.text);
  const preview = {
    turn: row.turn,
    total: row.total,
    keep: row.turn - 1,
    remove: row.total - row.turn + 1,
    ...cleanRewindPointText(row.point?.text, provider),
    ...(decoded.encoded ? {
      reply: stripRewindContext(decoded.reply).trim(),
      exact: decoded.exact,
    } : {}),
  };
  if (Array.isArray(prefix)) preview.context = rewindContextPreview(prefix, options);
  return preview;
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
