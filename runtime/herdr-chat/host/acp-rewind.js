import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { materializeRewindImageFiles, rewindImageFilesForMimeTypes, usableRewindImage } from "./rewind-images.js";

const LIST_WINDOW_MS = 10_000;
const NUL = String.fromCharCode(0);
const REWIND_IMAGE_CACHE = join(tmpdir(), "herdr-chat-rewind-images");

async function readAliasText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeAliasText(path, text, expected) {
  if (await readAliasText(path) !== expected) throw Object.assign(new Error("The rewind session map changed during write"), { conflict: true });
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    if (await readAliasText(path) !== expected) throw Object.assign(new Error("The rewind session map changed during write"), { conflict: true });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
}

function aliasIo() {
  return { readFile: readAliasText, write: writeAliasText };
}

export function acpRewindListControl(provider) {
  return `${NUL}herdr-loom:${provider}-rewind:list:v1`;
}

export function acpRewindApplyPrefix(provider) {
  return `${NUL}herdr-loom:${provider}-rewind:apply:v1:`;
}

function capabilityReader(adapter) {
  let current = adapter;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, "capabilities");
    if (descriptor) {
      if (typeof descriptor.get === "function") return () => descriptor.get.call(adapter);
      if (Object.hasOwn(descriptor, "value")) return () => descriptor.value;
    }
    current = Object.getPrototypeOf(current);
  }
  return () => ({});
}

function addCapability(adapter, name) {
  const own = Object.getOwnPropertyDescriptor(adapter, "capabilities");
  if (own && Object.hasOwn(own, "value") && own.writable) {
    adapter.capabilities = { ...(own.value ?? {}), [name]: true };
    return;
  }
  const read = capabilityReader(adapter);
  Object.defineProperty(adapter, "capabilities", {
    configurable: true,
    enumerable: true,
    get() { return { ...(read() ?? {}), [name]: true }; },
  });
}

function categoryError(category, message) {
  const error = new Error(message);
  error.code = category;
  error.category = category;
  return error;
}

function stableSnapshot(points) {
  return JSON.stringify(points.map((point) => ({
    id: point.id,
    text: String(point.text ?? ""),
    reply: typeof point.reply === "string" ? point.reply : "",
    exact: point.exact === true,
    requiresAttachments: point.requiresAttachments === true,
    imageCount: Array.isArray(point.imageBlocks) ? point.imageBlocks.length : 0,
    timestampMs: Number.isSafeInteger(point.timestampMs) ? point.timestampMs : null,
  })));
}

function isBusy(adapter, prompt) {
  return Boolean(prompt?.busy || adapter.activePrompt || adapter.activeTurn || adapter.turnStarting
    || adapter.runOpen || adapter.compacting || adapter.mapper?.running || adapter.mapper?.aborting);
}

function makePointId(createRef, point) {
  const ref = createRef();
  if (typeof ref !== "string" || !ref || ref.includes("~") || ref.includes(":")) {
    throw categoryError("provider-error", "The rewind provider could not create a unique selection reference");
  }
  const timestamp = Number.isSafeInteger(point.timestampMs) && point.timestampMs >= 0 ? `:${point.timestampMs}` : "";
  return `${ref}${timestamp}~${encodeURIComponent(point.id)}`;
}

/** Add issue 05 ACP list/apply controls without sending them through a provider prompt. */
export function enhanceAcpRewindAdapter(adapter, {
  provider = adapter?.id,
  helpers = null,
  aliasStore = null,
  stateFile = null,
  rewindModuleUrl = null,
  createRef = () => randomUUID().replaceAll("-", ""),
  listWindowMs = LIST_WINDOW_MS,
} = {}) {
  if (!adapter || typeof adapter.prompt !== "function" || !["agy", "myflicker"].includes(provider)) return adapter;
  if (adapter.herdrAcpRewind) return adapter;
  const originalPrompt = adapter.prompt.bind(adapter);
  const originalStart = typeof adapter.start === "function" ? adapter.start.bind(adapter) : null;
  const originalSwitchSession = typeof adapter.switchSession === "function" ? adapter.switchSession.bind(adapter) : null;
  const originalHistory = typeof adapter.history === "function" ? adapter.history.bind(adapter) : null;
  const originalSessionList = typeof adapter.sessions?.list === "function" ? adapter.sessions.list.bind(adapter.sessions) : null;
  const originalForkPoints = typeof adapter.forkPoints === "function" ? adapter.forkPoints.bind(adapter) : null;
  const originalFork = typeof adapter.fork === "function" ? adapter.fork.bind(adapter) : null;
  let selected = new Map();
  let listingUntil = 0;
  let helperPromise = null;
  let activeHelpers = helpers;
  let pendingContext = null;
  let recoveredSessionRef = null;
  let suppressSessionEvents = false;
  const failedExact = new Set();
  // Agy may omit user image chunks when the rejected exact history is replayed.
  // Keep only the latest failed selection until its same native cut is retried.
  let failedExactImage = null;
  function rememberFailedExactImages(selection) {
    if (provider !== "agy" || selection.mode !== "exact") return;
    const blocks = selection.nativeImageBlocks.map((block) => ({ ...block }));
    if (!blocks.some(usableRewindImage) && !selection.point.requiresAttachments) return;
    failedExactImage = {
      sourceSessionId: selection.sourceSessionId,
      stableId: selection.stableId,
      text: selection.nativePointText,
      reply: selection.nativePointReply,
      blocks,
      requiresAttachments: selection.point.requiresAttachments,
    };
  }
  async function helperApi() {
    if (helpers && typeof helpers === "object") return helpers;
    if (!rewindModuleUrl) throw categoryError("provider-error", "The rewind helper module is unavailable");
    helperPromise ??= import(rewindModuleUrl);
    activeHelpers = await helperPromise;
    adapter.acpRewind?.setContextStripper?.(activeHelpers.stripRewindContext);
    return activeHelpers;
  }
  async function aliases() {
    if (aliasStore) return aliasStore;
    if (typeof stateFile !== "string" || !stateFile) throw categoryError("provider-error", "The rewind session map is unavailable");
    const api = await helperApi();
    if (typeof api.RewindSessionAliases !== "function") throw categoryError("provider-error", "The rewind session map helper is unavailable");
    aliasStore = new api.RewindSessionAliases({ path: stateFile, io: aliasIo() });
    return aliasStore;
  }
  async function listNativePoints() {
    const sourceSessionId = adapter.sessionId;
    if (typeof sourceSessionId !== "string" || !sourceSessionId) throw categoryError("missing-session", "This provider has no active session to rewind");
    const nativeList = adapter.acpRewind?.listPoints;
    const extensionList = adapter.extension?.rewindPoints;
    if (typeof nativeList !== "function" && typeof extensionList !== "function") throw categoryError("unsupported-cut", "This provider cannot list stable rewind points");
    const points = typeof nativeList === "function"
      ? await nativeList.call(adapter.acpRewind, sourceSessionId)
      : await extensionList.call(adapter.extension, adapter, sourceSessionId);
    if (adapter.sessionId !== sourceSessionId) throw categoryError("stale-target", "The provider session changed while loading rewind points");
    if (!Array.isArray(points)) throw categoryError("provider-error", "The provider returned invalid rewind points");
    const prefix = await contextPrefixFor(sourceSessionId);
    return { sourceSessionId, points: [...prefix, ...points] };
  }
  adapter.forkPoints = async function forkPointsForAcpRewind() {
    if (listingUntil < Date.now()) {
      listingUntil = 0;
      selected.clear();
      if (originalForkPoints) return originalForkPoints();
      throw categoryError("stale-target", "The rewind point list expired; load it again");
    }
    listingUntil = 0;
    selected.clear();
    const { sourceSessionId, points } = await listNativePoints();
    if (failedExactImage && failedExactImage.sourceSessionId !== sourceSessionId) failedExactImage = null;
    const api = await helperApi();
    const snapshot = stableSnapshot(points);
    const sourceRef = referenceFor(adapter, sourceSessionId);
    const result = [];
    let failedImageSeen = false;
    for (const point of points) {
      if (!point || typeof point.id !== "string" || !point.id || typeof point.text !== "string") {
        throw categoryError("provider-error", "The provider returned a rewind point without a stable native id");
      }
      const exact = provider === "agy" && point.exact === true && !failedExact.has(`${sourceSessionId}\u0000${point.id}`);
      const nativeImageBlocks = Array.isArray(point.imageBlocks) ? point.imageBlocks : [];
      const nativeImageRefs = Array.isArray(point.imageRefs) ? point.imageRefs : [];
      const failedImage = provider === "agy" && failedExactImage?.sourceSessionId === sourceSessionId
        && failedExactImage.stableId === point.id && failedExact.has(`${sourceSessionId}\u0000${point.id}`)
        ? failedExactImage : null;
      if (failedImage) failedImageSeen = true;
      const reuseFailedImages = failedImage && point.text === failedImage.text
        && (typeof point.reply === "string" ? point.reply : "") === failedImage.reply
        && nativeImageBlocks.length === 0 && nativeImageRefs.length === 0;
      if (failedImage && !reuseFailedImages) failedExactImage = null;
      const restoreImageBlocks = reuseFailedImages ? failedImage.blocks : nativeImageBlocks;
      const clean = typeof api.cleanRewindPointText === "function"
        ? api.cleanRewindPointText(point.text, provider)
        : { text: point.text, requiresAttachments: point.requiresAttachments === true };
      const normalized = {
        text: clean.text,
        reply: api.stripRewindContext(typeof point.reply === "string" ? point.reply : ""),
        exact,
        requiresAttachments: point.requiresAttachments === true || clean.requiresAttachments === true
          || Boolean(reuseFailedImages && failedImage.requiresAttachments),
      };
      const imageTypes = nativeImageRefs.length
        ? nativeImageRefs.map((ref) => ref?.mimeType)
        : restoreImageBlocks.map((block) => block?.mimeType);
      const imageFiles = rewindImageFilesForMimeTypes(imageTypes, REWIND_IMAGE_CACHE);
      let fileIndex = 0;
      const imageFileSlots = imageTypes.map((mimeType) => {
        if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mimeType)) return null;
        return fileIndex++;
      });
      const pointId = makePointId(createRef, point);
      const imageCount = Math.max(restoreImageBlocks.length, nativeImageRefs.length);
      const id = imageCount ? `${pointId}#${imageCount}:${encodeURIComponent(JSON.stringify(imageFiles.map((file) => file.path)))}` : pointId;
      if (selected.has(id)) throw categoryError("provider-error", "The provider returned duplicate rewind references");
      selected.set(id, {
        provider,
        sourceSessionId,
        sourceRef,
        stableId: point.id,
        mode: exact ? "exact" : "context",
        snapshot,
        point: normalized,
        nativeImageBlocks,
        nativeImageRefs,
        restoreImageBlocks,
        nativePointText: point.text,
        nativePointReply: typeof point.reply === "string" ? point.reply : "",
        imageFiles,
        imageFileSlots,
      });
      result.push({ id, text: api.encodeRewindPointText(normalized) });
    }
    if (failedExactImage?.sourceSessionId === sourceSessionId && !failedImageSeen) failedExactImage = null;
    return result;
  };
  async function prefixBefore(points, index, api) {
    return points.slice(0, index).map((point) => {
      const clean = typeof api.cleanRewindPointText === "function"
        ? api.cleanRewindPointText(point.text, provider)
        : { text: String(point.text ?? ""), requiresAttachments: point.requiresAttachments === true };
      return {
        id: point.id,
        text: clean.text,
        reply: api.stripRewindContext(typeof point.reply === "string" ? point.reply : ""),
        requiresAttachments: point.requiresAttachments === true || clean.requiresAttachments === true,
        ...(Number.isSafeInteger(point.timestampMs) ? { timestampMs: point.timestampMs } : {}),
      };
    });
  }
  function referenceFor(adapter, sessionId) {
    return (typeof adapter.acpRewind?.sessionRef === "function" ? adapter.acpRewind.sessionRef(sessionId) : null)
      || (typeof adapter.file === "string" && adapter.file)
      || (typeof adapter.sessionRef === "function" ? adapter.sessionRef(sessionId) : null)
      || sessionId;
  }
  async function historyEntryFor(sessionId) {
    if (!aliasStore && (typeof stateFile !== "string" || !stateFile)) {
      return { store: null, reference: referenceFor(adapter, sessionId), entry: null };
    }
    const store = await aliases();
    if (typeof store.load === "function") await store.load();
    const reference = referenceFor(adapter, sessionId);
    const entry = typeof store.resolvedHistory === "function" ? store.resolvedHistory(provider, reference) : null;
    return { store, reference, entry };
  }
  async function contextPrefixFor(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return [];
    const { entry } = await historyEntryFor(sessionId);
    return entry?.mode === "context" && Array.isArray(entry.prefix) ? entry.prefix : [];
  }
  async function saveReplacement({ sourceSessionId, sourceRef, replacementSessionId, replacementRef, stableId, mode, prefix, point, pending = false }, { reversible = false } = {}) {
    const store = await aliases();
    if (typeof store.load === "function") await store.load();
    const projectDir = provider === "myflicker" && typeof adapter.extension?.rewindProjectDir === "function"
      ? await adapter.extension.rewindProjectDir(adapter, replacementSessionId)
      : undefined;
    const metadata = {
      mode,
      cwd: typeof adapter.opts?.cwd === "string" ? adapter.opts.cwd : undefined,
      ...(typeof projectDir === "string" && projectDir ? { projectDir } : {}),
      sourceId: sourceSessionId,
      replacementId: replacementSessionId,
      beforeTurnId: stableId,
      prefix,
      pending,
      draft: {
        text: point.text,
        images: [],
        quotes: [],
        requiresAttachments: point.requiresAttachments === true,
      },
    };
    if (reversible && typeof store.linkReversible === "function") {
      const transaction = await store.linkReversible(provider, sourceRef, replacementRef, metadata);
      return { store, rollback: transaction.rollback };
    }
    await store.link(provider, sourceRef, replacementRef, metadata);
    return { store, rollback: null };
  }
  async function applyExact(selection, sourceRef, points, index, api) {
    if (typeof adapter.acpRewind?.applyExact !== "function") throw categoryError("unsupported-cut", "This Agy cutpoint is no longer available; list the points again");
    const prefix = await prefixBefore(points, index, api);
    const originalSessionId = selection.sourceSessionId;
    let result;
    try {
      result = await adapter.acpRewind.applyExact({ sourceSessionId: originalSessionId, pointId: selection.stableId });
    } catch (error) {
      failedExact.add(`${originalSessionId}\u0000${selection.stableId}`);
      rememberFailedExactImages(selection);
      const rejectedId = typeof error?.rejectedSessionId === "string" ? error.rejectedSessionId : null;
      const rejectedRef = (typeof error?.rejectedSessionRef === "string" && error.rejectedSessionRef)
        || (rejectedId && typeof adapter.acpRewind?.sessionRef === "function" ? adapter.acpRewind.sessionRef(rejectedId) : null);
      if (rejectedRef && rejectedRef !== sourceRef) {
        try {
          const store = await aliases();
          if (typeof store.load === "function") await store.load();
          await store.link(provider, rejectedRef, sourceRef, null);
        } catch (quarantineError) {
          throw categoryError("provider-error", `The exact cutpoint failed and its unverified copy could not be hidden: ${quarantineError instanceof Error ? quarantineError.message : String(quarantineError)}`);
        }
      }
      const sourceCategory = error?.category ?? error?.code;
      const category = sourceCategory === "stale-target" ? "stale-target"
        : sourceCategory === "unsupported-native-cut" || sourceCategory === "unsupported-cut" ? "unsupported-cut"
          : sourceCategory === "missing-session" ? "missing-session" : "provider-error";
      throw categoryError(category, error instanceof Error ? error.message : "Agy could not verify this exact cutpoint");
    }
    const replacementSessionId = typeof result?.sessionId === "string" ? result.sessionId : "";
    const replacementRef = typeof result?.sessionRef === "string" && result.sessionRef
      ? result.sessionRef
      : referenceFor(adapter, replacementSessionId);
    if (!replacementSessionId || replacementSessionId === originalSessionId || !replacementRef || typeof result?.commit !== "function") {
      throw categoryError("provider-error", "Agy did not return a verified replacement session");
    }
    let staged = null;
    try {
      staged = await saveReplacement({
        sourceSessionId: originalSessionId,
        sourceRef,
        replacementSessionId,
        replacementRef,
        stableId: selection.stableId,
        mode: "exact",
        prefix,
        point: selection.point,
      }, { reversible: true });
      await result.commit();
    } catch (error) {
      failedExact.add(`${originalSessionId}\u0000${selection.stableId}`);
      rememberFailedExactImages(selection);
      let rollbackComplete = true;
      try {
        const store = staged?.store ?? await aliases();
        if (typeof store.load === "function") await store.load();
        if (staged?.rollback) rollbackComplete = await staged.rollback();
        if (!rollbackComplete) throw new Error("The rewind session map changed before rollback completed");
        await store.link(provider, replacementRef, sourceRef, null);
      } catch (rollbackError) {
        throw categoryError("provider-error", `Agy did not commit the verified fork, and the uncommitted replacement could not be hidden: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
      const sourceCategory = error?.category ?? error?.code;
      const category = sourceCategory === "stale-target" ? "stale-target"
        : sourceCategory === "unsupported-native-cut" || sourceCategory === "unsupported-cut" ? "unsupported-cut"
          : sourceCategory === "missing-session" ? "missing-session" : "provider-error";
      throw categoryError(category, error instanceof Error ? error.message : "Agy did not commit the verified fork");
    }
    recoveredSessionRef = replacementRef;
    adapter.emit?.({ type: "session", id: replacementSessionId, file: replacementRef, name: null });
    return { disposition: "handled" };
  }
  async function applyContext(selection, sourceRef, points, index, api) {
    if (typeof adapter.newSession !== "function" || typeof adapter.switchSession !== "function") {
      throw categoryError("unsupported-cut", "This ACP provider cannot create a context rebuild session");
    }
    const prefix = await prefixBefore(points, index, api);
    const context = api.rewindContextPreview(prefix);
    const sourceSessionId = selection.sourceSessionId;
    if (typeof sourceSessionId !== "string" || !sourceSessionId) throw categoryError("missing-session", "The source session is no longer available");
    const selectedPoint = points[index];
    const metadata = {
      mode: "context",
      cwd: typeof adapter.opts?.cwd === "string" ? adapter.opts.cwd : undefined,
      sourceId: sourceSessionId,
      beforeTurnId: selection.stableId,
      prefix: context.prefix,
      pending: Boolean(context.reference),
    };
    const previous = { sessionId: adapter.sessionId, ref: sourceRef };
    let replacementSessionId = null;
    let replacementRef = null;
    try {
      suppressSessionEvents = true;
      await adapter.newSession();
      replacementSessionId = adapter.sessionId;
      if (typeof replacementSessionId !== "string" || !replacementSessionId || replacementSessionId === sourceSessionId) {
        throw categoryError("provider-error", "The provider did not create a replacement session");
      }
      replacementRef = referenceFor(adapter, replacementSessionId);
      if (!replacementRef || replacementRef === sourceRef) throw categoryError("provider-error", "The replacement session has no stable native reference");
      metadata.replacementId = replacementSessionId;
      const { store } = await saveReplacement({
        sourceSessionId,
        sourceRef,
        replacementSessionId,
        replacementRef,
        stableId: selection.stableId,
        mode: "context",
        prefix: context.prefix,
        point: selection.point,
        pending: Boolean(context.reference),
      });
      pendingContext = context.reference ? {
        sourceRef,
        sourceSessionId,
        replacementRef,
        replacementSessionId,
        stableId: selection.stableId,
        metadata,
        reference: context.reference,
        store,
        helpers: api,
      } : null;
      adapter.fresh = false;
    } catch (error) {
      pendingContext = null;
      if (replacementSessionId && replacementSessionId !== previous.sessionId) {
        try {
          await adapter.switchSession(previous.ref);
        } catch (restoreError) {
          throw categoryError("provider-error", `The replacement session failed and the original session could not be restored: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
        }
      }
      throw error;
    } finally {
      suppressSessionEvents = false;
    }
    adapter.emit?.({ type: "session", id: replacementSessionId, file: replacementRef, name: null });
    return { disposition: "handled" };
  }
  async function consumeContext(pending) {
    const store = pending.store ?? await aliases();
    if (typeof store.load === "function") await store.load();
    await store.link(provider, pending.sourceRef, pending.replacementRef, { ...pending.metadata, pending: false });
    const draftScope = pending.helpers.rewindDraftScopeKey(provider, pending.replacementRef);
    if (draftScope && typeof store.clearDraft === "function") await store.clearDraft(draftScope);
  }
  async function restorePendingContext() {
    const replacementSessionId = adapter.sessionId;
    if (typeof replacementSessionId !== "string" || !replacementSessionId) return null;
    const replacementRef = referenceFor(adapter, replacementSessionId);
    if (pendingContext?.replacementSessionId === replacementSessionId && pendingContext.replacementRef === replacementRef) return pendingContext;
    pendingContext = null;
    if (recoveredSessionRef === replacementRef) return null;
    if (!aliasStore && (typeof stateFile !== "string" || !stateFile)) {
      recoveredSessionRef = replacementRef;
      return null;
    }
    const store = await aliases();
    if (typeof store.load === "function") await store.load();
    if (typeof store.recovery !== "function") {
      recoveredSessionRef = replacementRef;
      return null;
    }
    const recovery = store.recovery(provider, replacementRef);
    if (!recovery || recovery.pending !== true) {
      recoveredSessionRef = replacementRef;
      return null;
    }
    if (recovery.replacementPath !== replacementRef || recovery.replacementId !== replacementSessionId
      || typeof recovery.sourcePath !== "string" || !recovery.sourcePath
      || typeof recovery.sourceId !== "string" || !recovery.sourceId) {
      throw categoryError("provider-error", "The pending rewind context does not match the active native session");
    }
    const api = await helperApi();
    if (typeof api.rewindContextPreview !== "function") throw categoryError("provider-error", "The rewind context renderer is unavailable after restart");
    const context = api.rewindContextPreview(recovery.prefix);
    if (typeof context?.reference !== "string" || !context.reference) {
      throw categoryError("provider-error", "The pending rewind context has no complete model reference");
    }
    recoveredSessionRef = replacementRef;
    pendingContext = {
      sourceRef: recovery.sourcePath,
      sourceSessionId: recovery.sourceId,
      replacementRef,
      replacementSessionId,
      stableId: recovery.beforeTurnId,
      metadata: recovery,
      reference: context.reference,
      store,
      helpers: api,
    };
    return pendingContext;
  }
  function rememberResolvedSession(sessionWasProvided) {
    const sessionId = adapter.sessionId;
    if (typeof sessionId !== "string" || !sessionId) return;
    const reference = referenceFor(adapter, sessionId);
    if (!sessionWasProvided || !aliasStore || typeof aliasStore.resolvedHistory !== "function") {
      recoveredSessionRef = reference;
      return;
    }
    const entry = aliasStore.resolvedHistory(provider, reference);
    if (entry?.mode === "context" && entry.pending === true) return;
    recoveredSessionRef = reference;
  }
  async function sendWithPendingContext(prompt) {
    if (!aliasStore) return originalPrompt(prompt);
    const activeRef = referenceFor(adapter, adapter.sessionId);
    if (activeRef && recoveredSessionRef === activeRef && !pendingContext) return originalPrompt(prompt);
    const pending = await restorePendingContext();
    if (!pending || adapter.sessionId !== pending.replacementSessionId) return originalPrompt(prompt);
    const body = typeof prompt?.text === "string" ? prompt.text : "";
    const composed = { ...prompt, text: body ? `${body}\n\n${pending.reference}` : pending.reference };
    const result = await originalPrompt(composed);
    if (result?.disposition === "started") {
      pendingContext = null;
      recoveredSessionRef = pending.replacementRef;
      try {
        await consumeContext(pending);
      } catch (error) {
        adapter.emit?.({
          type: "notice",
          level: "warning",
          source: "host",
          text: `The correction was sent, but its one-time rewind state could not be finalized: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    return result;
  }
  function historyEventsForPrefix(prefix) {
    const events = [];
    for (const turn of prefix) {
      const userText = typeof turn?.text === "string" ? turn.text : "";
      const reply = typeof turn?.reply === "string" ? turn.reply : "";
      const index = 0;
      events.push({ type: "user_message", text: userText, images: 0, source: "composer", clientId: `rewind:${turn.id}` });
      if (reply) events.push(
        { type: "assistant_start" },
        { type: "assistant_block_start", index, kind: "text" },
        { type: "assistant_delta", index, kind: "text", delta: reply },
        { type: "assistant_block_end", index, kind: "text", text: reply },
        { type: "assistant_end", content: [{ type: "text", text: reply }], stopReason: "stop" },
      );
    }
    return events;
  }
  async function resolveSessionReference(reference) {
    if (typeof reference !== "string" || !reference) return reference;
    if (!aliasStore && (typeof stateFile !== "string" || !stateFile)) return reference;
    const store = await aliases();
    if (typeof store.load === "function") await store.load();
    return typeof store.resolve === "function" ? store.resolve(provider, reference) : reference;
  }
  async function apply(ref) {
    const selection = selected.get(ref);
    selected.delete(ref);
    if (!selection || selection.provider !== provider) throw categoryError("stale-target", "This rewind selection is invalid or expired; load the list again");
    if (adapter.sessionId !== selection.sourceSessionId) throw categoryError("stale-target", "The provider session changed; load the rewind list again");
    const sourceRef = referenceFor(adapter, selection.sourceSessionId);
    if (sourceRef !== selection.sourceRef) throw categoryError("stale-target", "The provider session reference changed; load the rewind list again");
    const { sourceSessionId, points } = await listNativePoints();
    if (sourceSessionId !== selection.sourceSessionId || stableSnapshot(points) !== selection.snapshot) {
      throw categoryError("stale-target", "The provider history changed; load the rewind list again");
    }
    const index = points.findIndex((point) => point?.id === selection.stableId);
    if (index < 0) throw categoryError("stale-target", "The selected native record is no longer in this session");
    const api = await helperApi();
    const currentImageBlocks = Array.isArray(points[index].imageBlocks) ? points[index].imageBlocks : [];
    const currentImageRefs = Array.isArray(points[index].imageRefs) ? points[index].imageRefs : [];
    if (JSON.stringify(currentImageBlocks) !== JSON.stringify(selection.nativeImageBlocks)
      || JSON.stringify(currentImageRefs) !== JSON.stringify(selection.nativeImageRefs)) {
      throw categoryError("stale-target", "The selected image data changed; load the rewind list again");
    }
    const imageBlocks = selection.nativeImageRefs.length && typeof adapter.extension?.readRewindImages === "function"
      ? await adapter.extension.readRewindImages(adapter, {
        sourceSessionId: selection.sourceSessionId,
        imageRefs: currentImageRefs,
      })
      : selection.restoreImageBlocks;
    const result = selection.mode === "exact"
      ? await applyExact(selection, sourceRef, points, index, api)
      : await applyContext(selection, sourceRef, points, index, api);
    if (selection.imageFiles.length) {
      const alignedImages = [];
      const alignedFiles = [];
      for (let index = 0; index < (imageBlocks?.length ?? 0); index++) {
        const image = imageBlocks[index];
        const slot = selection.imageFileSlots[index];
        const file = slot === null || slot === undefined ? null : selection.imageFiles[slot];
        if (usableRewindImage(image) && file) { alignedImages.push(image); alignedFiles.push(file); }
      }
      await materializeRewindImageFiles(alignedImages, alignedFiles, { imageCacheDir: REWIND_IMAGE_CACHE });
    }
    if (failedExactImage && adapter.sessionId !== failedExactImage.sourceSessionId) failedExactImage = null;
    return result;
  }
  if (originalStart) {
    adapter.start = async function startFromResolvedReference(session, ...args) {
      const resolved = await resolveSessionReference(session);
      const result = await originalStart(resolved, ...args);
      rememberResolvedSession(Boolean(session));
      return result;
    };
  }
  if (originalSwitchSession) {
    adapter.switchSession = async function switchToResolvedReference(reference, ...args) {
      const resolved = await resolveSessionReference(reference);
      const result = await originalSwitchSession(resolved, ...args);
      rememberResolvedSession(true);
      return result;
    };
  }
  if (originalHistory) {
    adapter.history = async function historyWithContextPrefix(...args) {
      const nativeHistory = await originalHistory(...args);
      const { entry } = await historyEntryFor(adapter.sessionId);
      if (entry?.mode !== "context" || !Array.isArray(entry.prefix) || entry.prefix.length === 0) return nativeHistory;
      const api = await helperApi();
      const cleanedNative = Array.isArray(nativeHistory)
        ? nativeHistory.map((event) => event?.type === "user_message" && typeof event.text === "string"
          ? { ...event, text: api.stripRewindContext(event.text) }
          : event)
        : [];
      return [...historyEventsForPrefix(entry.prefix), ...cleanedNative];
    };
  }
  if (originalSessionList) {
    adapter.sessions = {
      ...adapter.sessions,
      list: async (...args) => {
        const sessions = await originalSessionList(...args);
        if (!Array.isArray(sessions) || (!aliasStore && (typeof stateFile !== "string" || !stateFile))) return sessions;
        const store = await aliases();
        if (typeof store.load === "function") await store.load();
        return sessions.filter((session) => {
          const reference = typeof session?.path === "string" ? session.path : "";
          if (!reference) return true;
          return typeof store.resolve !== "function" || store.resolve(provider, reference) === reference;
        });
      },
    };
  }
  const capability = provider === "agy" ? "agyRewind" : "myflickerRewind";
  addCapability(adapter, capability);
  const originalEmit = typeof adapter.emit === "function" ? adapter.emit.bind(adapter) : null;
  if (originalEmit) {
    adapter.emit = function emitWithAcpRewind(event) {
      if (suppressSessionEvents && event?.type === "session") return;
      if (event?.type === "user_message" && typeof event.text === "string" && activeHelpers?.stripRewindContext) {
        event = { ...event, text: activeHelpers.stripRewindContext(event.text) };
      }
      if (event?.type === "capabilities") return originalEmit({ ...event, capabilities: { ...(event.capabilities ?? {}), [capability]: true } });
      return originalEmit(event);
    };
  }
  adapter.prompt = async function promptWithAcpRewindControl(prompt) {
    const text = typeof prompt?.text === "string" ? prompt.text : "";
    const listControl = acpRewindListControl(provider);
    const applyPrefix = acpRewindApplyPrefix(provider);
    const controlRoot = `${NUL}herdr-loom:${provider}-rewind:`;
    if (!text.startsWith(controlRoot)) return sendWithPendingContext(prompt);
    if (prompt?.images?.length) throw categoryError("provider-error", "ACP rewind controls cannot include attachments");
    if (isBusy(adapter, prompt)) throw categoryError("provider-error", "Wait until the provider is idle before rewinding");
    if (text === listControl) {
      selected.clear();
      listingUntil = Date.now() + listWindowMs;
      return { disposition: "handled" };
    }
    if (text.startsWith(applyPrefix)) return apply(text.slice(applyPrefix.length));
    throw categoryError("provider-error", "The ACP rewind control message is invalid");
  };
  if (!originalFork) {
    adapter.fork = async function rejectUnconfirmedAcpFork() {
      throw categoryError("unsupported-cut", "This provider requires the confirmed ACP rewind apply control.");
    };
  }
  adapter.herdrAcpRewind = true;
  return adapter;
}
