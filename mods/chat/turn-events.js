const setOf = (value) => value instanceof Set ? value : new Set(Array.isArray(value) ? value : []);

export function activity(state = {}) {
  const phase = state?.phase;
  return {
    busy: phase === "working" || phase === "compacting",
    waiting: Boolean(state?.dialog || state?.dialogsPending),
  };
}

export function matchesPrompt(item, prompt = {}) {
  if (!item || item.parent || item.kind !== "user" || !["composer", "queued"].includes(item.source)) return false;
  const expected = String(prompt?.text ?? "");
  const text = String(item.text ?? "");
  if (text === expected || expected.length > 256_000 && text.startsWith(expected.slice(0, 256_000))) return true;
  if ((Array.isArray(prompt?.images) ? prompt.images.length : Number(prompt?.images) || 0) > 0 && Number(item.images) > 0) return true;
  return expected.trimStart().startsWith("/") && Boolean(text);
}

export function isProviderOutput(item) {
  return !item?.parent && (item?.kind === "assistant" && item.stopReason !== "error"
    || item?.kind === "tool"
    || item?.kind === "thinking"
    || item?.kind === "plan");
}

export function isPromptRejection(item) {
  return !item?.parent && item?.kind === "notice" && item.source === "host" && item.level === "error"
    && typeof item.text === "string" && /^[^\r\n]+ rejected the message: /.test(item.text);
}

export function evidence(items = [], { baseIds = [], baseStreamingIds = [], prompt = null } = {}) {
  const base = setOf(baseIds);
  const streaming = setOf(baseStreamingIds);
  let final = null;
  let matchedPrompt = null;
  let providerOutput = false;
  let errorNotice = null;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.parent) continue;
    const fresh = !base.has(item.id);
    if (fresh && prompt && !matchedPrompt && matchesPrompt(item, prompt)) matchedPrompt = item;
    if (fresh && isProviderOutput(item)) providerOutput = true;
    if (fresh && item.kind === "notice" && item.level === "error") errorNotice = item;
    if (fresh && (item.kind === "tool" || item.kind === "user")) final = null;
    if (item.kind === "assistant" && !item.streaming && (fresh || streaming.has(item.id))) final = item;
    if (final === item && item.stopReason !== "error") errorNotice = null;
  }
  return { final, prompt: matchedPrompt, providerOutput, errorNotice };
}

const ACK_STATUS = Object.freeze({
  queued: "starting",
  handled: "completed",
  stopped: "stopped",
  pending: "running",
  started: "running",
});

export function acknowledgement(disposition = "started", mode, { accepted = false } = {}) {
  const value = Object.hasOwn(ACK_STATUS, disposition) ? disposition : "started";
  return {
    disposition: value,
    status: ACK_STATUS[value],
    supersedes: mode === "auto" && (value === "started" || value === "pending" && accepted === true),
  };
}

export function terminalResult(status, { steered = false, result = null, streamText = null } = {}) {
  if (status !== "stopped" && status !== "failed") return result;
  if (steered) return null;
  if (String(result ?? "").trim()) return result;
  if (typeof streamText === "string" && streamText.trim()) return streamText;
  return result;
}

export function decideTurn({
  phase,
  waiting = false,
  busySeen = false,
  accepted = false,
  disposition = null,
  hasPrompt = false,
  providerOutput = false,
  final = null,
  errorNotice = null,
  error = null,
  stopRequested = false,
  ignoreAborted = false,
  queued = false,
} = {}) {
  // `accepted`, `hasPrompt`, and `queued` describe evidence assigned to this round, not the host's labels alone.
  // A disposition is an ACK classification; terminal status is decided only from a settled, owned turn.
  if (phase === "exited") return { accepted: Boolean(accepted), status: stopRequested ? "stopped" : "failed" };
  if (error || phase === "error") return { accepted: Boolean(accepted), status: "failed" };
  if (disposition === "handled") return { accepted: true, status: "completed" };
  const startedAck = disposition === "started";
  const finalError = final?.stopReason === "error";
  const ignoredAbort = final?.stopReason === "aborted" && ignoreAborted && !busySeen && !hasPrompt;
  const finalConfirms = Boolean(final && !finalError && !ignoredAbort);
  const resumedPending = (disposition === "pending" || disposition === "queued")
    && hasPrompt && busySeen && phase === "idle" && !waiting && !stopRequested
    && !providerOutput && !errorNotice && !finalError && !ignoredAbort;
  const turnAccepted = Boolean(accepted || !queued && (startedAck || providerOutput || finalConfirms || resumedPending));
  if (disposition === "stopped") return { accepted: turnAccepted, status: "stopped" };
  if (waiting) return { accepted: turnAccepted, status: null };
  if (phase === "idle" && stopRequested) return { accepted: turnAccepted, status: "stopped" };

  if (queued || phase !== "idle") return { accepted: turnAccepted, status: null };

  if (errorNotice || finalError) {
    if (!turnAccepted && disposition == null) return { accepted: false, status: null };
    return { accepted: turnAccepted, status: "failed" };
  }
  if (final?.stopReason === "aborted") {
    if (ignoredAbort) return { accepted: turnAccepted, status: null };
    return { accepted: turnAccepted, status: "stopped" };
  }

  const settled = turnAccepted && (busySeen || Boolean(final));
  return {
    accepted: turnAccepted,
    status: settled ? "completed" : null,
  };
}
