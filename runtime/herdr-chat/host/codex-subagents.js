/**
 * Codex subagent compatibility layer (`subAgentActivity` -> `agentCard`).
 *
 * Newer Codex CLI builds (`0.174+` / `0.177.4`) report subagent lifecycle via
 * `subAgentActivity` (`started`, `interacted`, `completed`, `interrupted`)
 * instead of `collabAgentToolCall (tool: "spawnAgent")`. Because upstream
 * `runtime/herdr-chat/host/main.js` stays unmodified (ADR-0001), this module
 * enhances the `CodexAdapter` instance returned by `providers-loader.js` so
 * live streaming, silent child polling, final completion sync, and `history()`
 * restoration all attach child tool calls to their parent subagent card.
 */

const enhancedAdapters = new WeakSet();
const CODEX_QUOTA_ERROR_CODES = new Set([
  "sessionBudgetExceeded",
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
  "rateLimitExceeded",
]);
const MAX_SYNTHESIZED_QUOTA_TERMINALS = 64;

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function rawNonEmptyString(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNum(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstLine(text, max = 80) {
  const s = String(text ?? "");
  const line = s.split("\n")[0] ?? "";
  const more = s.includes("\n") ? " \u2026" : "";
  return (line.length > max ? line.slice(0, max) + "\u2026" : line) + more;
}

/**
 * Derive a readable short label for a Codex subagent card from its `agentPath`
 * (e.g. `"/root/tracker"` -> `"tracker"`) or fallback to its thread ID prefix.
 */
export function formatAgentLabel(agentPath, agentThreadId) {
  const rawPath = nonEmptyString(agentPath);
  if (rawPath) {
    const stripped = rawPath.replace(/^\/root\//, "").replace(/^\/+/, "").trim();
    if (stripped) return stripped;
  }
  const id = rawNonEmptyString(agentThreadId);
  if (id) return id.slice(0, 8);
  return "agent";
}

/**
 * Convert a `subAgentActivity` item into a synthetic `collabAgentToolCall`
 * (`tool: "spawnAgent"`) shape understood by `CodexMapper` and `CodexAdapter`.
 */
export function synthesizeSpawnCall({ threadId, item, status = "inProgress", durationMs } = {}) {
  const childId = rawNonEmptyString(item?.agentThreadId);
  const model = nonEmptyString(item?.model);
  const reasoningEffort = nonEmptyString(item?.reasoningEffort);
  const startedAtMs = finiteNum(item?.startedAtMs);
  const completedAtMs = finiteNum(item?.completedAtMs);
  const dur = finiteNum(durationMs);

  return {
    type: "collabAgentToolCall",
    id: item.id,
    tool: "spawnAgent",
    status,
    senderThreadId: threadId,
    receiverThreadIds: childId ? [childId] : [],
    prompt: formatAgentLabel(item?.agentPath, childId),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    agentsStates: {},
    ...(dur !== undefined ? { durationMs: dur } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
  };
}

/**
 * Guard against cycles and back-references (e.g. child rollouts emitting
 * `subAgentActivity (interacted)` pointing back at `/root`).
 */
function isAncestorOrSelf(candidateId, currentThread, parentMap, rootThread) {
  if (!candidateId || candidateId === currentThread) return true;
  if (rootThread && candidateId === rootThread) return true;
  const visited = new Set([currentThread]);
  let cur = parentMap.get(currentThread);
  while (cur && !visited.has(cur)) {
    if (cur === candidateId) return true;
    visited.add(cur);
    cur = parentMap.get(cur);
  }
  return false;
}

function errText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wrap a `CodexAdapter` instance in-place so `subAgentActivity` events and
 * child thread turns render identically to legacy `spawnAgent` cards.
 */
export function enhanceCodexAdapter(adapter) {
  if (!adapter || typeof adapter.onNotification !== "function"
    || typeof adapter.turnsOf !== "function" || !adapter.mapper) {
    return adapter;
  }
  if (enhancedAdapters.has(adapter)) return adapter;
  enhancedAdapters.add(adapter);

  let sessionGen = 0;
  const parentThreadOf = new Map();
  const awaitingNextTurn = new Set();
  const synthesizedQuotaTerminals = new Set();
  let historyRun = null;

  const resetTracking = () => {
    sessionGen++;
    parentThreadOf.clear();
    awaitingNextTurn.clear();
    synthesizedQuotaTerminals.clear();
  };

  const quotaTerminalKey = (threadId, turnId) => JSON.stringify([threadId, turnId]);
  const rememberQuotaTerminal = (key) => {
    synthesizedQuotaTerminals.add(key);
    while (synthesizedQuotaTerminals.size > MAX_SYNTHESIZED_QUOTA_TERMINALS) {
      synthesizedQuotaTerminals.delete(synthesizedQuotaTerminals.values().next().value);
    }
  };

  // Surface subagent `model` as the agent badge chip when no explicit
  // `subagent_type` / `agentType` was supplied.
  if (adapter.tools && typeof adapter.tools === "object") {
    const baseTools = adapter.tools;
    const basePresent = typeof baseTools.present === "function"
      ? baseTools.present.bind(baseTools)
      : null;
    adapter.tools = {
      ...baseTools,
      present(name, args, rel) {
        if (name === "collabAgentToolCall" && args && typeof args === "object" && args.tool === "spawnAgent") {
          const explicitType = nonEmptyString(args.subagent_type) ?? nonEmptyString(args.agentType);
          const modelType = nonEmptyString(args.model);
          if (!explicitType && modelType) {
            const description = nonEmptyString(args.description) ?? nonEmptyString(args.prompt) ?? "";
            return {
              title: `Agent ${firstLine(description, 80)}`.trim(),
              detail: { type: "agent", description, agentType: modelType },
            };
          }
        }
        return basePresent ? basePresent(name, args, rel) : null;
      },
    };
  }

  for (const lifecycleMethod of ["resetRun", "applyThread", "dispose", "kill"]) {
    if (typeof adapter[lifecycleMethod] !== "function") continue;
    const orig = adapter[lifecycleMethod];
    adapter[lifecycleMethod] = function wrappedLifecycle(...args) {
      resetTracking();
      return orig.apply(this, args);
    };
  }

  function observeChildItems(childId, items, {
    terminal,
    forceCompleteMissingStatus = false,
    checkActive = null,
    allowGrandchildPull = true,
  }) {
    for (const [index, rawItem] of items.entries()) {
      if (checkActive && !checkActive()) return false;
      if (!rawItem || typeof rawItem !== "object" || typeof rawItem.id !== "string") continue;
      const itemStatus = rawNonEmptyString(rawItem.status);
      const completed = itemStatus !== undefined
        ? itemStatus !== "inProgress"
        : (forceCompleteMissingStatus || terminal || index < items.length - 1);

      if (rawItem.type === "subAgentActivity" && rawItem.kind === "started") {
        const grandchildId = rawNonEmptyString(rawItem.agentThreadId);
        const existingParentCall = grandchildId ? adapter.mapper.childParents.get(grandchildId) : undefined;
        if (grandchildId
          && !isAncestorOrSelf(grandchildId, childId, parentThreadOf, adapter.thread)
          && (!existingParentCall || existingParentCall === rawItem.id)) {
          parentThreadOf.set(grandchildId, childId);
          const normalized = synthesizeSpawnCall({
            threadId: childId,
            item: rawItem,
            status: completed ? "completed" : "inProgress",
          });
          adapter.emitAll(adapter.mapper.observeChildItem(childId, normalized, completed));
          if (allowGrandchildPull) adapter.startChildPull?.(grandchildId);
          continue;
        }
      }

      if (rawItem.type === "collabAgentToolCall" && rawItem.tool === "spawnAgent"
        && Array.isArray(rawItem.receiverThreadIds)) {
        for (const cid of rawItem.receiverThreadIds) {
          if (rawNonEmptyString(cid)) parentThreadOf.set(cid, childId);
        }
      }

      adapter.emitAll(adapter.mapper.observeChildItem(childId, rawItem, completed));
    }
    return true;
  }

  adapter.pollChild = async function pollChild(state) {
    if (!adapter.childPullActive(state) || state.inFlight || adapter.childPullBusy >= 2) return;
    state.inFlight = true;
    state.lastPolledAt = Date.now();
    adapter.childPullBusy++;
    try {
      const turnsPage = await state.proc.request(
        "thread/turns/list",
        { threadId: state.threadId, limit: 1, sortDirection: "desc", itemsView: "full" },
        5e3,
      );
      if (!adapter.childPullActive(state)) return;
      const turn = Array.isArray(turnsPage?.data) ? turnsPage.data[0] : null;
      const turnId = rawNonEmptyString(turn?.id);
      if (!turn || !turnId) return;

      const turnStatus = rawNonEmptyString(turn.status);
      const terminal = turnStatus !== undefined && turnStatus !== "inProgress";
      const completedKey = `${state.threadId}:${turnId}`;
      if (terminal && adapter.mapper.childTurnsCompleted?.has(completedKey) && awaitingNextTurn.has(state.threadId)) {
        return;
      }
      awaitingNextTurn.delete(state.threadId);

      if (state.turnId && state.turnId !== turnId) {
        if (state.turn?.status === "inProgress") {
          adapter.emitAll(adapter.mapper.turnCompleted(state.threadId, { ...state.turn, status: "completed" }));
        }
        state.cursor = null;
      }
      state.turnId = turnId;
      state.turn = turn;

      const items = Array.isArray(turn.items) ? turn.items : [];
      const ok = observeChildItems(state.threadId, items, {
        terminal,
        checkActive: () => adapter.childPullActive(state),
        allowGrandchildPull: true,
      });
      if (!ok) return;

      if (terminal && adapter.childPullActive(state)) {
        adapter.stopChildPull(state.threadId);
        adapter.emitAll(adapter.mapper.turnCompleted(state.threadId, turn));
      }
    } catch (error) {
      if (!state.logged && adapter.childPullActive(state)) {
        state.logged = true;
        adapter.host?.log(`subagent updates ${state.threadId}: ${errText(error)}`);
      }
    } finally {
      state.inFlight = false;
      adapter.childPullBusy = Math.max(0, adapter.childPullBusy - 1);
    }
  };

  async function syncChildFinalSnapshot(childId, { proc, rootThread, gen, terminalStatus }) {
    const stillValid = () => Boolean(
      proc && !proc.exited
      && adapter.proc === proc
      && adapter.thread === rootThread
      && !adapter.childPullDisabled
      && sessionGen === gen
      && adapter.mapper.isChild(childId),
    );
    if (!stillValid()) return;
    try {
      const turnsPage = await proc.request(
        "thread/turns/list",
        { threadId: childId, limit: 1, sortDirection: "desc", itemsView: "full" },
        5e3,
      );
      if (!stillValid()) return;
      const turn = Array.isArray(turnsPage?.data) ? turnsPage.data[0] : null;
      const turnId = rawNonEmptyString(turn?.id);
      if (!turn || !turnId) return;

      const turnStatus = rawNonEmptyString(turn.status);
      const terminal = turnStatus !== undefined && turnStatus !== "inProgress";
      const items = Array.isArray(turn.items) ? turn.items : [];
      const ok = observeChildItems(childId, items, {
        terminal: true,
        forceCompleteMissingStatus: true,
        checkActive: stillValid,
        allowGrandchildPull: false,
      });
      if (!ok || !stillValid()) return;

      adapter.emitAll(adapter.mapper.turnCompleted(childId, {
        ...turn,
        status: terminal ? turnStatus : terminalStatus,
      }));
    } catch (error) {
      if (stillValid()) {
        adapter.host?.log(`subagent final sync ${childId}: ${errText(error)}`);
      }
    }
  }

  function normalizeHistoryTurns(threadId, turns, more, ctx) {
    const startedSet = new Set();
    const terminalMsByChild = new Map();
    const terminalStateByChild = new Map();

    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent") {
          for (const cid of Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []) {
            if (!rawNonEmptyString(cid)) continue;
            ctx.realSpawnChildren.add(cid);
            ctx.parentThreadOf.set(cid, threadId);
            if (typeof item.id === "string" && !ctx.childSpawns.has(cid)) ctx.childSpawns.set(cid, item.id);
          }
          continue;
        }
        if (item.type === "subAgentActivity") {
          const childId = rawNonEmptyString(item.agentThreadId);
          if (!childId) continue;
          if (item.kind === "started") startedSet.add(childId);
          else if (item.kind === "completed" || item.kind === "interrupted") {
            const endMs = finiteNum(item.completedAtMs) ?? finiteNum(item.startedAtMs);
            if (endMs !== undefined) {
              const prev = terminalMsByChild.get(childId);
              if (prev === undefined || endMs > prev) terminalMsByChild.set(childId, endMs);
            }
            terminalStateByChild.set(childId, item.kind === "interrupted" ? "interrupted" : "completed");
          }
        }
      }
    }

    if (threadId !== ctx.rootThread) {
      for (const turn of turns) {
        const tid = rawNonEmptyString(turn?.id);
        const turnStatus = rawNonEmptyString(turn?.status);
        if (tid && turnStatus !== "inProgress") {
          ctx.childCompletedTurns.add(`${threadId}:${tid}`);
          ctx.childLatestTerminal.set(threadId, turnStatus === "failed" ? "errored" : turnStatus === "interrupted" ? "interrupted" : "completed");
        } else if (turnStatus === "inProgress") {
          ctx.childLatestTerminal.delete(threadId);
        }
      }
    }

    return turns.map((turn) => {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      let changed = false;
      const mapped = items.map((item) => {
        if (!item || typeof item !== "object" || item.type !== "subAgentActivity" || typeof item.id !== "string") {
          return item;
        }
        const childId = rawNonEmptyString(item.agentThreadId);
        if (!childId || isAncestorOrSelf(childId, threadId, ctx.parentThreadOf, ctx.rootThread)) {
          return item;
        }
        const promoteStarted = item.kind === "started"
          && !ctx.realSpawnChildren.has(childId)
          && !ctx.synthesizedChildren.has(childId);
        const promoteOrphanInteracted = item.kind === "interacted"
          && threadId === ctx.rootThread
          && more
          && !startedSet.has(childId)
          && !ctx.realSpawnChildren.has(childId)
          && !ctx.synthesizedChildren.has(childId);
        if (!promoteStarted && !promoteOrphanInteracted) return item;

        changed = true;
        ctx.synthesizedChildren.add(childId);
        ctx.parentThreadOf.set(childId, threadId);
        ctx.childSpawns.set(childId, item.id);
        const termStatus = terminalStateByChild.get(childId);
        if (termStatus && !ctx.childLatestTerminal.has(childId)) {
          ctx.childLatestTerminal.set(childId, termStatus);
        }

        const startMs = finiteNum(item.startedAtMs)
          ?? (finiteNum(turn.startedAt) !== undefined ? turn.startedAt * 1000 : undefined);
        let endMs = terminalMsByChild.get(childId);
        if (endMs === undefined && turn.status !== "inProgress" && finiteNum(turn.completedAt) !== undefined) {
          endMs = turn.completedAt * 1000;
        }
        const durationMs = startMs !== undefined && endMs !== undefined && endMs >= startMs
          ? Math.round(endMs - startMs)
          : undefined;

        return synthesizeSpawnCall({
          threadId,
          item,
          status: "completed",
          durationMs,
        });
      });
      return changed ? { ...turn, items: mapped } : turn;
    });
  }

  const origTurnsOf = adapter.turnsOf;
  adapter.turnsOf = async function wrappedTurnsOf(threadId, max) {
    const result = await origTurnsOf.call(this, threadId, max);
    if (!historyRun || !Array.isArray(result?.turns)) return result;
    return {
      ...result,
      turns: normalizeHistoryTurns(threadId, result.turns, Boolean(result.more), historyRun),
    };
  };

  if (typeof adapter.history === "function") {
    const origHistory = adapter.history;
    adapter.history = async function wrappedHistory(...args) {
      const rootThread = adapter.thread;
      const ctx = {
        rootThread,
        parentThreadOf: new Map(),
        childSpawns: new Map(),
        realSpawnChildren: new Set(),
        synthesizedChildren: new Set(),
        childCompletedTurns: new Set(),
        childLatestTerminal: new Map(),
      };
      historyRun = ctx;
      try {
        const events = await origHistory.apply(this, args);
        if (rootThread && adapter.thread === rootThread) {
          for (const [childId, parentThread] of ctx.parentThreadOf) {
            if (!parentThreadOf.has(childId)) parentThreadOf.set(childId, parentThread);
          }
          for (const [childId, spawnId] of ctx.childSpawns) {
            if (!adapter.mapper.childParents.has(childId)) {
              adapter.mapper.childParents.set(childId, spawnId);
            }
          }
          for (const key of ctx.childCompletedTurns) {
            adapter.mapper.childTurnsCompleted?.add(key);
          }
          for (const [childId, status] of ctx.childLatestTerminal) {
            if (!adapter.mapper.childStates.has(childId)) {
              adapter.mapper.childStates.set(childId, { status });
            }
          }
        }
        return events;
      } finally {
        if (historyRun === ctx) historyRun = null;
      }
    };
  }

  const origOnNotification = adapter.onNotification;
  adapter.onNotification = function wrappedOnNotification(method, params = {}) {
    let threadId;
    let turnId;
    if (method === "error") {
      threadId = rawNonEmptyString(params?.threadId);
      turnId = rawNonEmptyString(params?.turnId);
    } else if (method === "turn/completed") {
      threadId = rawNonEmptyString(params?.threadId);
      turnId = rawNonEmptyString(params?.turn?.id);
    }
    const hasTerminalIds = typeof threadId === "string" && threadId.length > 0
      && typeof turnId === "string" && turnId.length > 0;
    const terminalKey = hasTerminalIds ? quotaTerminalKey(threadId, turnId) : null;
    if (terminalKey && synthesizedQuotaTerminals.has(terminalKey)
      && (method === "error" || method === "turn/completed")) return;

    if (method === "error" && terminalKey && params?.willRetry === false
      && threadId === adapter.thread
      && turnId === adapter.activeTurn
      && CODEX_QUOTA_ERROR_CODES.has(rawNonEmptyString(params?.error?.codexErrorInfo))) {
      const result = origOnNotification.call(this, method, params);
      adapter.onNotification("turn/completed", {
        threadId,
        turn: { id: turnId, status: "failed", error: params.error },
      });
      rememberQuotaTerminal(terminalKey);
      return result;
    }

    if ((method === "item/started" || method === "item/completed") && params?.item && typeof params.item === "object") {
      const item = params.item;
      const thread = rawNonEmptyString(params.threadId) ?? adapter.thread ?? "";
      const known = !thread || thread === adapter.thread || adapter.mapper.isChild(thread);

      if (known && item.type === "collabAgentToolCall" && item.tool === "spawnAgent"
        && Array.isArray(item.receiverThreadIds)) {
        for (const cid of item.receiverThreadIds) {
          if (rawNonEmptyString(cid)) parentThreadOf.set(cid, thread);
        }
      }

      if (known && item.type === "subAgentActivity" && typeof item.id === "string") {
        const childId = rawNonEmptyString(item.agentThreadId);

        if (item.kind === "started") {
          if (childId && !isAncestorOrSelf(childId, thread, parentThreadOf, adapter.thread)) {
            const existingParentCall = adapter.mapper.childParents.get(childId);
            if (existingParentCall && existingParentCall !== item.id) {
              if (adapter.mapper.isTerminalChildState(adapter.mapper.childStates.get(childId)?.status)) {
                adapter.mapper.childStates.delete(childId);
              }
              adapter.startChildPull?.(childId);
              return origOnNotification.call(this, method, params);
            }
            parentThreadOf.set(childId, thread);
            const synthetic = synthesizeSpawnCall({
              threadId: thread,
              item,
              status: method === "item/started" ? "inProgress" : "completed",
            });
            return origOnNotification.call(this, method, { ...params, item: synthetic });
          }
        } else if (item.kind === "interacted") {
          if (childId && !isAncestorOrSelf(childId, thread, parentThreadOf, adapter.thread)) {
            if (adapter.mapper.isChild(childId)) {
              const res = origOnNotification.call(this, method, params);
              if (adapter.mapper.isTerminalChildState(adapter.mapper.childStates.get(childId)?.status)) {
                adapter.mapper.childStates.delete(childId);
                awaitingNextTurn.add(childId);
              }
              adapter.startChildPull?.(childId);
              return res;
            }
            if (thread === adapter.thread) {
              parentThreadOf.set(childId, thread);
              const synthetic = synthesizeSpawnCall({
                threadId: thread,
                item,
                status: method === "item/started" ? "inProgress" : "completed",
              });
              return origOnNotification.call(this, method, { ...params, item: synthetic });
            }
          }
        } else if (item.kind === "completed" || item.kind === "interrupted") {
          const shouldSync = method === "item/completed" && Boolean(childId) && adapter.mapper.isChild(childId);
          if (shouldSync) awaitingNextTurn.delete(childId);
          const snapCtx = shouldSync ? {
            proc: adapter.proc,
            rootThread: adapter.thread,
            gen: sessionGen,
            terminalStatus: item.kind === "interrupted" ? "interrupted" : "completed",
          } : null;
          const res = origOnNotification.call(this, method, params);
          if (snapCtx) void syncChildFinalSnapshot(childId, snapCtx);
          return res;
        }
      }
    }

    return origOnNotification.call(this, method, params);
  };

  return adapter;
}
