export const TELEMETRY_WINDOW_MS = 2_500;

const ASCII_TOKEN_WEIGHT = 0.25;
const WIDE_TOKEN_WEIGHT = 1;

export function createTelemetryState() {
  return {
    startedAt: null,
    firstOutputAt: null,
    generationStartedAt: null,
    generationMs: 0,
    streaming: false,
    samples: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    effectiveInputTokens: 0,
    cacheInputComplete: null,
    hasNativeUsage: false,
    usageObserved: false,
    inputKnown: null,
    cacheReadKnown: null,
    cacheWriteKnown: null,
    cacheReported: false,
    cacheUsageStatus: null,
    rate: null,
    rateEstimated: null,
    ttftMs: null,
    cacheHitPct: null,
    codexThreadId: null,
    codexTurnIds: [],
  };
}

export function startTelemetryRun(startedAt, event = {}) {
  const state = { ...createTelemetryState(), startedAt, streaming: true };
  return addCodexTurn(state, event);
}

export function observeTelemetryEvent(state, event, at, provider) {
  if (!event || event.parent) return state;

  switch (event.type) {
    case "run_started":
      return state.streaming ? addCodexTurn(state, event) : startTelemetryRun(at, event);
    case "run_turn_started":
      return addCodexTurn(state, event);
    case "assistant_start":
      return !state.streaming || state.generationStartedAt !== null
        ? state
        : { ...state, generationStartedAt: at };
    case "assistant_delta":
      return addTelemetryDelta(state, event.delta, at, event.kind);
    case "assistant_end": {
      const next = closeGeneration(state, at);
      if (provider === "codex" || !event.usage || !next.streaming) return next;
      return addTelemetryUsage(next, cacheUsageEvent(event.usage, provider), at, false);
    }
    case "codex_usage":
      if (!codexUsageBelongsToRun(state, event)) return state;
      return addTelemetryUsage(state, cacheUsageEvent(event.usage, provider), at, false);
    case "run_settled": {
      const next = closeGeneration(state, at);
      return next.streaming ? { ...next, streaming: false } : next;
    }
    default:
      return state;
  }
}

export function addTelemetryDelta(state, delta, at, kind = "text") {
  if (!state.streaming || (kind !== "text" && kind !== "thinking") || typeof delta !== "string" || !delta) return state;
  const tokens = estimateTextTokens(delta);
  if (!tokens) return state;

  const firstOutputAt = state.firstOutputAt ?? at;
  const samples = [
    ...state.samples.filter((sample) => sample.at >= at - TELEMETRY_WINDOW_MS),
    { at, tokens },
  ];
  return {
    ...state,
    firstOutputAt,
    generationStartedAt: state.generationStartedAt ?? at,
    samples,
    rate: estimateRate(samples, at),
    rateEstimated: true,
    ttftMs: state.ttftMs ?? (state.startedAt === null ? null : Math.max(0, firstOutputAt - state.startedAt)),
  };
}

export function addTelemetryUsage(state, usage, at, closeSegment = true) {
  if (state.startedAt === null || !usage || typeof usage !== "object") return state;
  const next = closeSegment ? closeGeneration(state, at) : state;
  const input = tokenCount(usage.input);
  const output = tokenCount(usage.output);
  const cacheRead = tokenCount(usage.cacheRead);
  const cacheWrite = tokenCount(usage.cacheWrite);
  const explicitEffectiveInput = tokenCount(usage.effectiveInputTokens);
  if ([input, output, cacheRead, cacheWrite, explicitEffectiveInput].every((value) => value === null)
    && usage.inputKnown !== true && usage.cacheReadKnown !== true && usage.cacheWriteKnown !== true) return next;

  const inputCount = input ?? (usage.inputKnown === true ? 0 : null);
  const cacheReadCount = cacheRead ?? (usage.cacheReadKnown === true ? 0 : null);
  const cacheWriteCount = cacheWrite ?? (usage.cacheWriteKnown === true ? 0 : null);
  const eventEffectiveInput = explicitEffectiveInput ?? (inputCount !== null && cacheReadCount !== null && cacheWriteCount !== null
    ? inputCount + cacheReadCount + cacheWriteCount
    : null);
  const cacheReportedEvent = explicitEffectiveInput !== null || cacheRead !== null || cacheWrite !== null
    || usage.cacheReadKnown === true || usage.cacheWriteKnown === true;
  const inputActivity = (inputCount ?? 0) > 0 || (cacheReadCount ?? 0) > 0 || (cacheWriteCount ?? 0) > 0
    || usage.inputKnown === true || usage.cacheReadKnown === true || usage.cacheWriteKnown === true
    || (eventEffectiveInput ?? 0) > 0;
  const inputDataEvent = inputActivity || cacheReportedEvent;
  const totals = {
    input: next.usage.input + (inputCount ?? 0),
    output: next.usage.output + (output ?? 0),
    cacheRead: next.usage.cacheRead + (cacheReadCount ?? 0),
    cacheWrite: next.usage.cacheWrite + (cacheWriteCount ?? 0),
  };
  const accumulatedKnown = (previous, present, explicit, incomplete) => previous === false ? false
    : present || explicit === true ? true
      : explicit === false || incomplete ? false : previous;
  const inputKnown = accumulatedKnown(next.inputKnown, inputCount !== null, usage.inputKnown, inputDataEvent);
  const cacheReadKnown = accumulatedKnown(next.cacheReadKnown, cacheReadCount !== null, usage.cacheReadKnown, inputDataEvent);
  const cacheWriteKnown = accumulatedKnown(next.cacheWriteKnown, cacheWriteCount !== null, usage.cacheWriteKnown, inputDataEvent);
  const cacheInputComplete = inputDataEvent
    ? next.cacheInputComplete !== false && cacheReadCount !== null && eventEffectiveInput !== null
    : next.cacheInputComplete;
  const effectiveInput = next.effectiveInputTokens + (eventEffectiveInput ?? 0);
  const cacheReported = next.cacheReported || cacheReportedEvent;
  const cacheComplete = cacheReported && cacheInputComplete === true;
  const cacheUsageStatus = !cacheReported ? "not_provided"
    : !cacheComplete ? "unknown"
      : effectiveInput === 0 ? "no_input" : "available";
  const cacheHitPct = cacheUsageStatus === "available" ? totals.cacheRead * 100 / effectiveInput : null;
  const generationMs = next.generationMs + (next.generationStartedAt === null ? 0 : Math.max(0, at - next.generationStartedAt));
  const hasNativeRate = totals.output > 0 && generationMs > 0;

  return {
    ...next,
    usage: totals,
    effectiveInputTokens: effectiveInput,
    cacheInputComplete,
    hasNativeUsage: true,
    usageObserved: true,
    inputKnown,
    cacheReadKnown,
    cacheWriteKnown,
    cacheReported,
    cacheUsageStatus,
    rate: hasNativeRate ? totals.output * 1_000 / generationMs : next.rate,
    rateEstimated: hasNativeRate ? false : next.rateEstimated,
    cacheHitPct,
  };
}

export function settleTelemetryRun(state, at = state.generationStartedAt ?? state.startedAt) {
  const next = closeGeneration(state, at);
  return next.streaming ? { ...next, streaming: false } : next;
}

export function telemetryPayload(state) {
  return {
    ...(state.rateEstimated !== null ? { rate: state.rate, rateEstimated: state.rateEstimated } : {}),
    ...(state.ttftMs !== null ? { ttftMs: state.ttftMs } : {}),
    ...(state.cacheHitPct !== null ? { cacheHitPct: state.cacheHitPct } : {}),
    ...(state.hasNativeUsage ? { outputTokens: state.usage.output } : {}),
    ...(state.usageObserved ? { cacheUsageStatus: state.cacheUsageStatus } : {}),
    ...(state.cacheReported ? { cacheScope: "this execution" } : {}),
    ...(state.cacheReported ? { cacheSource: "Provider Runtime telemetry" } : {}),
    ...(state.inputKnown === true ? { inputTokens: state.usage.input } : {}),
    ...(state.cacheReadKnown === true ? { cacheReadTokens: state.usage.cacheRead } : {}),
    ...(state.cacheWriteKnown === true ? { cacheWriteTokens: state.usage.cacheWrite } : {}),
    ...(state.cacheUsageStatus === "available" ? {
      effectiveInputTokens: state.effectiveInputTokens,
    } : {}),
    streaming: state.streaming,
  };
}

function closeGeneration(state, at) {
  if (state.generationStartedAt === null) return state;
  const next = {
    ...state,
    generationMs: state.generationMs + Math.max(0, at - state.generationStartedAt),
    generationStartedAt: null,
  };
  return calibrateNativeRate(next);
}

function calibrateNativeRate(state) {
  if (!state.hasNativeUsage || state.usage.output <= 0 || state.generationMs <= 0) return state;
  return {
    ...state,
    rate: state.usage.output * 1_000 / state.generationMs,
    rateEstimated: false,
  };
}

function addCodexTurn(state, event) {
  if (!state.streaming || typeof event.threadId !== "string" || typeof event.turnId !== "string") return state;
  if (state.codexThreadId && state.codexThreadId !== event.threadId) return state;
  if (state.codexTurnIds.includes(event.turnId)) return state;
  return {
    ...state,
    codexThreadId: state.codexThreadId ?? event.threadId,
    codexTurnIds: [...state.codexTurnIds, event.turnId],
  };
}

function codexUsageBelongsToRun(state, event) {
  return typeof event.threadId === "string"
    && event.threadId === state.codexThreadId
    && typeof event.turnId === "string"
    && state.codexTurnIds.includes(event.turnId);
}

function cacheUsageEvent(usage, provider) {
  if (!usage || typeof usage !== "object" || provider !== "codex") return usage;
  const input = tokenCount(usage.input);
  const cacheRead = tokenCount(usage.cacheRead);
  const cacheWrite = tokenCount(usage.cacheWrite);
  // Codex's bundled mapper has already subtracted cached input from `input`.
  // When it reports a positive read count, their sum (plus any write count)
  // recovers its native effective-input total without adding cached input twice.
  if (input === null || cacheRead === null || cacheRead <= 0) return usage;
  return {
    ...usage,
    inputKnown: input > 0 || cacheRead > 0,
    cacheReadKnown: true,
    ...(cacheWrite !== null ? { effectiveInputTokens: input + cacheRead + cacheWrite } : {}),
  };
}

function estimateRate(samples, at) {
  const start = Math.max(samples[0]?.at ?? at, at - TELEMETRY_WINDOW_MS);
  const elapsed = at - start;
  if (elapsed <= 0) return null;
  const tokens = samples.reduce((sum, sample) => sum + sample.tokens, 0);
  return tokens * 1_000 / elapsed;
}

function estimateTextTokens(text) {
  let tokens = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    tokens += isWideCharacter(codePoint) ? WIDE_TOKEN_WEIGHT : ASCII_TOKEN_WEIGHT;
  }
  return tokens;
}

function isWideCharacter(codePoint) {
  return codePoint >= 0x2e80 && codePoint <= 0x9fff
    || codePoint >= 0xf900 && codePoint <= 0xfaff
    || codePoint >= 0x20000 && codePoint <= 0x323af
    || codePoint >= 0x3040 && codePoint <= 0x30ff
    || codePoint >= 0xac00 && codePoint <= 0xd7af;
}

function tokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null;
}
