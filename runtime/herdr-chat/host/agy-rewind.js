import { homedir } from "node:os";
import { join } from "node:path";

const enhancedAdapters = new WeakSet();
const enhancedProcesses = new WeakSet();
const initializedProcesses = new WeakSet();
const REPLAY_STREAM_EVENTS = new Set(["assistant_start", "assistant_block_start", "assistant_delta", "assistant_block_end"]);
const VOLATILE_EVENT_FIELDS = new Set(["durationMs", "model", "usage"]);

const stringValue = (value) => (typeof value === "string" ? value : "");
const nonEmptyString = (value) => (typeof value === "string" && value.length ? value : null);

function nativeSessionRef(sessionId) {
  const id = nonEmptyString(sessionId);
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
  return join(homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
}

function rewindError(category, reason, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.category = category;
  error.rewindCategory = category;
  error.rewindReason = reason;
  return error;
}

function rejectedSession(error, sessionId) {
  error.rejectedSessionId = sessionId;
  error.rejectedSessionRef = nativeSessionRef(sessionId);
  return error;
}

function isBusy(adapter) {
  return adapter.activePrompt === true
    || adapter.aborting === true
    || (adapter.asks?.size ?? 0) > 0
    || (adapter.steeringPending?.size ?? 0) > 0;
}

function makeSessionState() {
  return { turns: [], current: null, revision: 0, updates: [] };
}

function appendContent(turn, content) {
  if (content?.type === "text" && typeof content.text === "string") turn.text += content.text;
  else if (content?.type === "image") turn.requiresAttachments = true;
}

function userImageBlocks(turn) {
  return (Array.isArray(turn?.updates) ? turn.updates : []).flatMap((update) => {
    const content = update?.sessionUpdate === "user_message_chunk" ? update.content : null;
    return content?.type === "image"
      ? [{ type: "image", data: content.data, mimeType: content.mimeType }]
      : [];
  });
}

function finishTurn(state) {
  const turn = state.current;
  state.current = null;
  if (!turn || !turn.hasUser || !turn.hasReply) return;
  state.turns.push({
    text: turn.text,
    reply: turn.reply,
    messageId: turn.messageId,
    requiresAttachments: turn.requiresAttachments,
    updates: turn.updates,
  });
}

function livePromptTurn(prompt) {
  const turn = { text: "", reply: "", messageId: null, assistantSegment: null, requiresAttachments: false, hasUser: true, hasReply: false, updates: [] };
  if (!Array.isArray(prompt)) return turn;
  for (const block of prompt) {
    if (block?.type === "text" && typeof block.text === "string") {
      turn.text += block.text;
      turn.updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text: block.text } });
    } else if (block?.type === "image") {
      turn.requiresAttachments = true;
      turn.updates.push({ sessionUpdate: "user_message_chunk", content: block });
    }
  }
  return turn;
}

function appendAssistantChunk(turn, update) {
  const text = update?.content?.type === "text" && typeof update.content.text === "string" ? update.content.text : "";
  if (!text) return;
  const messageId = nonEmptyString(update.messageId);
  if (!turn.assistantSegment || turn.assistantSegment.messageId !== messageId) {
    turn.assistantSegment = { messageId, text: "" };
  }
  turn.assistantSegment.text += text;
  turn.reply = turn.assistantSegment.text;
  turn.messageId = messageId;
  turn.hasReply = true;
}

function finishAssistantSegment(turn) {
  turn.assistantSegment = null;
  turn.reply = "";
  turn.messageId = null;
  turn.hasReply = false;
}

function addLiveUpdate(turn, update) {
  if (update?.sessionUpdate === "user_message_chunk") return;
  turn.updates.push(update);
  if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
    finishAssistantSegment(turn);
  } else if (update?.sessionUpdate === "agent_message_chunk") {
    appendAssistantChunk(turn, update);
  }
}

function updateSession(state, update) {
  if (update.sessionUpdate === "user_message_chunk") {
    if (state.current?.hasReply) finishTurn(state);
    state.current ??= { text: "", reply: "", messageId: null, assistantSegment: null, requiresAttachments: false, hasUser: true, hasReply: false, updates: [] };
    state.current.updates.push(update);
    appendContent(state.current, update.content);
    return;
  }
  if (state.current) state.current.updates.push(update);
  const turn = state.current;
  if (!turn) return;
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") finishAssistantSegment(turn);
  else if (update.sessionUpdate === "agent_message_chunk") appendAssistantChunk(turn, update);
}

function snapshotTurns(state) {
  const turns = state.turns.map((turn) => ({ ...turn }));
  if (state.current?.hasUser && state.current.hasReply) {
    turns.push({
      text: state.current.text,
      reply: state.current.reply,
      messageId: state.current.messageId,
      requiresAttachments: state.current.requiresAttachments,
      updates: state.current.updates,
    });
  }
  return turns;
}

function contextId(turn, index) {
  return `context:${index}:${turn.messageId ?? "no-message-id"}`;
}

function comparableHistory(turns) {
  return turns.map((turn) => ({
    text: stringValue(turn.text),
    reply: stringValue(turn.reply),
    requiresAttachments: Boolean(turn.requiresAttachments),
  }));
}

function sameHistory(expected, actual) {
  return JSON.stringify(comparableHistory(expected)) === JSON.stringify(comparableHistory(actual));
}

function comparableEvent(value) {
  if (Array.isArray(value)) return value.map(comparableEvent);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).filter((key) => !VOLATILE_EVENT_FIELDS.has(key)).sort().map((key) => [key, comparableEvent(value[key])]));
}

function sameReplayHistory(expected, actual) {
  const semantic = (events) => events.filter((event) => !REPLAY_STREAM_EVENTS.has(event?.type)).map(comparableEvent);
  return JSON.stringify(semantic(expected)) === JSON.stringify(semantic(actual));
}

function replayHistory(adapter, updates) {
  const Mapper = adapter.mapper?.constructor;
  if (typeof Mapper !== "function") throw new Error("Antigravity mapper is unavailable for loaded history");
  const mapper = new Mapper();
  const model = typeof adapter.modelRef === "function" ? adapter.modelRef() : undefined;
  const history = [];
  for (const update of updates) {
    const kind = update?.sessionUpdate;
    if (kind === "available_commands_update" || kind === "usage_update" || kind === "config_option_update") continue;
    const events = mapper.onUpdate(update, { replay: true, model });
    for (const event of events) {
      if (event?.type !== "session" && event?.type !== "permission_mode") history.push(event);
    }
  }
  history.push(...mapper.finishTurn({ stopReason: "stop", model }));
  return history;
}

function forkClientCapabilities(params) {
  const clientCapabilities = params?.clientCapabilities ?? {};
  const jetbrains = clientCapabilities?._meta?.jetbrains ?? {};
  const air = jetbrains.air ?? {};
  return {
    ...params,
    clientCapabilities: {
      ...clientCapabilities,
      session: { ...(clientCapabilities.session ?? {}), cursors: true },
      _meta: {
        ...(clientCapabilities._meta ?? {}),
        jetbrains: {
          ...jetbrains,
          air: { ...air, version: 1, capabilities: [] },
        },
      },
    },
  };
}

export function enhanceAgyRewindAdapter(adapter) {
  if (!adapter || typeof adapter !== "object" || adapter.id !== "agy") throw new TypeError("An Agy adapter is required");
  if (enhancedAdapters.has(adapter)) return adapter;
  enhancedAdapters.add(adapter);

  const runtime = { supportsExactFork: false };
  const states = new WeakMap();
  const verifications = new WeakMap();
  const livePrompts = new WeakMap();
  const pendingLoads = new WeakMap();
  const issuedPoints = new Map();

  const stateFor = (process, sessionId) => {
    if (!process || typeof process !== "object" || !sessionId) return null;
    let bySession = states.get(process);
    if (!bySession) {
      bySession = new Map();
      states.set(process, bySession);
    }
    if (!bySession.has(sessionId)) bySession.set(sessionId, makeSessionState());
    return bySession.get(sessionId);
  };

  const verifiedStateFor = (process, sessionId, create = false) => {
    let bySession = verifications.get(process);
    if (!bySession && create) {
      bySession = new Map();
      verifications.set(process, bySession);
    }
    if (!bySession) return null;
    if (!bySession.has(sessionId) && create) bySession.set(sessionId, makeSessionState());
    return bySession.get(sessionId) ?? null;
  };

  const attachProcess = (process) => {
    if (!process || typeof process !== "object" || enhancedProcesses.has(process) || typeof process.request !== "function") return;
    enhancedProcesses.add(process);
    const originalRequest = process.request.bind(process);
    process.request = async (method, params, timeoutMs) => {
      const requestParams = method === "initialize" ? forkClientCapabilities(params) : params;
      if (method === "session/load") {
        const sessionId = nonEmptyString(requestParams?.sessionId);
        if (sessionId === adapter.sessionId && !verifiedStateFor(process, sessionId)) {
          let bySession = pendingLoads.get(process);
          if (!bySession) {
            bySession = new Map();
            pendingLoads.set(process, bySession);
          }
          const load = makeSessionState();
          const ownsCapture = !bySession.has(sessionId);
          if (ownsCapture) bySession.set(sessionId, load);
          try {
            const result = await originalRequest(method, requestParams, timeoutMs);
            if (ownsCapture && bySession.get(sessionId) === load) {
              bySession.delete(sessionId);
              const returnedSessionId = nonEmptyString(result?.sessionId);
              if (!returnedSessionId || returnedSessionId === sessionId) {
                load.revision += stateFor(process, sessionId).revision + 1;
                states.get(process).set(sessionId, load);
                issuedPoints.clear();
              }
            }
            return result;
          } catch (error) {
            if (ownsCapture && bySession.get(sessionId) === load) bySession.delete(sessionId);
            throw error;
          }
        }
      }
      if (method === "session/prompt") {
        const sessionId = nonEmptyString(requestParams?.sessionId);
        const live = livePromptTurn(requestParams?.prompt);
        let bySession = livePrompts.get(process);
        if (!bySession) {
          bySession = new Map();
          livePrompts.set(process, bySession);
        }
        const ownsCapture = Boolean(sessionId && !bySession.has(sessionId));
        if (ownsCapture) {
          const prior = stateFor(process, sessionId);
          if (prior?.current?.hasReply) finishTurn(prior);
          bySession.set(sessionId, live);
        }
        try {
          const result = await originalRequest(method, requestParams, timeoutMs);
          if (ownsCapture && bySession.get(sessionId) === live) {
            bySession.delete(sessionId);
            if (adapter.proc === process && !adapter.aborting && result?.stopReason === "end_turn" && live.hasReply) {
              const state = stateFor(process, sessionId);
              live.updates.push(...live.streamUpdates ?? []);
              delete live.streamUpdates;
              state.turns.push(live);
              state.revision += 1;
            }
          }
          return result;
        } catch (error) {
          if (ownsCapture && bySession.get(sessionId) === live) bySession.delete(sessionId);
          throw error;
        }
      }
      const result = await originalRequest(method, requestParams, timeoutMs);
      if (method === "initialize") {
        const capabilities = result?.agentCapabilities ?? {};
        const supportsFork = capabilities.loadSession === true && Boolean(capabilities.sessionCapabilities?.fork);
        try {
          if (initializedProcesses.has(process)) runtime.supportsExactFork = supportsFork;
          else if (typeof process.notify === "function") {
            process.notify("initialized", {});
            initializedProcesses.add(process);
            runtime.supportsExactFork = supportsFork;
          } else runtime.supportsExactFork = false;
        } catch {
          runtime.supportsExactFork = false;
        }
      }
      return result;
    };
  };

  const processDescriptor = Object.getOwnPropertyDescriptor(adapter, "proc");
  if (processDescriptor?.configurable !== false) {
    let currentProcess = processDescriptor?.get ? processDescriptor.get.call(adapter) : adapter.proc;
    Object.defineProperty(adapter, "proc", {
      configurable: true,
      enumerable: processDescriptor?.enumerable ?? true,
      get() {
        return processDescriptor?.get ? processDescriptor.get.call(adapter) : currentProcess;
      },
      set(process) {
        if (processDescriptor?.set) processDescriptor.set.call(adapter, process);
        else currentProcess = process;
        attachProcess(process);
      },
    });
  }
  attachProcess(adapter.proc);

  const originalOnNotification = adapter.onNotification.bind(adapter);
  adapter.onNotification = function agyRewindOnNotification(method, params = {}) {
    if (method === "session/update") {
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      const update = params?.update;
      const process = adapter.proc;
      if (sessionId && update && process) {
        const verified = verifiedStateFor(process, sessionId);
        if (verified) {
          verified.updates.push(update);
          updateSession(verified, update);
        }
        if (sessionId === adapter.sessionId) {
          const pendingLoad = pendingLoads.get(process)?.get(sessionId);
          const state = pendingLoad ?? stateFor(process, sessionId);
          state.revision += 1;
          const live = livePrompts.get(process)?.get(sessionId);
          if (live && !pendingLoad) {
            live.streamUpdates ??= [];
            addLiveUpdate(live, update);
          } else updateSession(state, update);
        }
      }
    }
    return originalOnNotification(method, params);
  };

  adapter.acpRewind = {
    sessionRef(sessionId) {
      return nativeSessionRef(sessionId);
    },

    async listPoints(sourceSessionId) {
      const process = adapter.proc;
      if (!process || process.exited || !adapter.sessionId) {
        throw rewindError("missing-session", "missing-session", "Antigravity has no active session to rewind.");
      }
      if (sourceSessionId !== adapter.sessionId) {
        throw rewindError("stale-target", "source-session-changed", "The Antigravity session changed. Load the rewind list again.");
      }
      if (isBusy(adapter)) {
        throw rewindError("provider-error", "busy", "Antigravity must be idle before listing rewind points.");
      }
      issuedPoints.clear();
      const state = stateFor(process, sourceSessionId);
      const turns = snapshotTurns(state);
      const seen = new Set();
      const points = turns.map((turn, index) => {
        const preceding = turns[index - 1];
        let exactId = runtime.supportsExactFork && index > 0 ? nonEmptyString(preceding?.messageId) : null;
        if (exactId && seen.has(exactId)) exactId = null;
        const id = exactId ?? contextId(turn, index);
        seen.add(id);
      const imageBlocks = userImageBlocks(turn);
        const point = {
          id,
          text: stringValue(turn.text),
          reply: stringValue(turn.reply),
          exact: Boolean(exactId),
          requiresAttachments: Boolean(turn.requiresAttachments),
          ...(imageBlocks.length ? { imageBlocks } : {}),
        };
        issuedPoints.set(id, {
          process,
          sourceSessionId,
          revision: state.revision,
          index,
          exact: point.exact,
          turns,
        });
        return point;
      });
      return points;
    },

    async applyExact({ sourceSessionId, pointId } = {}) {
      const process = adapter.proc;
      if (!process || process.exited || !adapter.sessionId) {
        throw rewindError("missing-session", "missing-session", "Antigravity has no active session to rewind.");
      }
      if (sourceSessionId !== adapter.sessionId) {
        throw rewindError("stale-target", "source-session-changed", "The Antigravity session changed. Load the rewind list again.");
      }
      const issued = issuedPoints.get(pointId);
      issuedPoints.delete(pointId);
      if (isBusy(adapter)) {
        throw rewindError("provider-error", "busy", "Antigravity must be idle before applying a rewind point.");
      }
      if (!issued || issued.process !== process || issued.sourceSessionId !== sourceSessionId || !issued.exact) {
        throw rewindError("unsupported-cut", "unvalidated-cutpoint", "Antigravity has no validated message-level cut for that point.");
      }
      const sourceState = stateFor(process, sourceSessionId);
      if (!sourceState || sourceState.revision !== issued.revision) {
        throw rewindError("stale-target", "session-advanced", "The Antigravity session changed after the rewind list was loaded.");
      }
      if (!runtime.supportsExactFork) {
        throw rewindError("unsupported-cut", "fork-not-advertised", "Antigravity did not advertise message-level session forking.");
      }
      const targetTurn = issued.turns[issued.index];
      const precedingTurn = issued.turns[issued.index - 1];
      const pointMessageId = nonEmptyString(precedingTurn?.messageId);
      if (!targetTurn || !pointMessageId || pointMessageId !== pointId) {
        throw rewindError("stale-target", "message-id-changed", "The selected Antigravity message no longer identifies this rewind point.");
      }
      const expected = issued.turns.slice(0, issued.index);

      let forkResult;
      try {
        forkResult = await process.request("session/fork", {
          sessionId: sourceSessionId,
          cwd: adapter.opts?.cwd,
          mcpServers: [],
          _meta: { jetbrains: { air: { fork: { version: 1, messageId: pointMessageId } } } },
        }, 30000);
      } catch (error) {
        throw rewindError("provider-error", "fork-failed", "Antigravity could not create the requested message-level fork.", error);
      }
      const forkedSessionId = nonEmptyString(forkResult?.sessionId);
      if (!forkedSessionId || forkedSessionId === sourceSessionId) {
        throw rewindError("unsupported-cut", "fork-not-created", "Antigravity did not return a new session for the selected message-level fork.");
      }

      const verification = verifiedStateFor(process, forkedSessionId, true);
      let loaded;
      try {
        loaded = await process.request("session/load", {
          sessionId: forkedSessionId,
          cwd: adapter.opts?.cwd,
          mcpServers: [],
        }, 30000);
      } catch (error) {
        verifications.get(process)?.delete(forkedSessionId);
        throw rejectedSession(rewindError("provider-error", "session-load-failed", "Antigravity could not reload the forked session for verification.", error), forkedSessionId);
      }
      const actual = snapshotTurns(verification);
      verifications.get(process)?.delete(forkedSessionId);
      const returnedSessionId = nonEmptyString(loaded?.sessionId);
      if (returnedSessionId && returnedSessionId !== forkedSessionId) {
        throw rejectedSession(rewindError("provider-error", "session-load-id-changed", "Antigravity reloaded a different session than the fork returned."), forkedSessionId);
      }
      if (!sameHistory(expected, actual)) {
        throw rejectedSession(rewindError("unsupported-cut", "history-mismatch", "Antigravity did not reload exactly the history before the selected turn."), forkedSessionId);
      }
      let expectedHistory;
      let verifiedHistory;
      try {
        expectedHistory = replayHistory(adapter, expected.flatMap((turn) => turn.updates));
        verifiedHistory = replayHistory(adapter, verification.updates);
      } catch (error) {
        throw rejectedSession(rewindError("provider-error", "history-replay-failed", "Antigravity could not prepare the verified replacement history.", error), forkedSessionId);
      }
      if (!sameReplayHistory(expectedHistory, verifiedHistory)) {
        throw rejectedSession(rewindError("unsupported-cut", "replay-mismatch", "Antigravity did not replay the complete selected history prefix."), forkedSessionId);
      }
      if (adapter.proc !== process || adapter.sessionId !== sourceSessionId || sourceState.revision !== issued.revision || isBusy(adapter)) {
        throw rejectedSession(rewindError("stale-target", "session-changed-during-fork", "The Antigravity session changed while the rewind was being verified."), forkedSessionId);
      }

      const history = expected.map((turn) => ({
        ...(turn.messageId ? { id: turn.messageId } : {}),
        text: stringValue(turn.text),
        reply: stringValue(turn.reply),
        requiresAttachments: Boolean(turn.requiresAttachments),
      }));
      const sessionRef = nativeSessionRef(forkedSessionId);
      if (!sessionRef) {
        throw rejectedSession(rewindError("provider-error", "session-reference-missing", "Antigravity did not provide a stable reference for the verified fork."), forkedSessionId);
      }

      const childState = makeSessionState();
      childState.turns = expected.map((turn) => ({ ...turn }));
      let committed = false;
      return {
        sessionId: forkedSessionId,
        sessionRef,
        history,
        commit() {
          if (committed) throw rejectedSession(rewindError("stale-target", "already-committed", "This verified Antigravity fork has already been committed."), forkedSessionId);
          if (adapter.proc !== process || adapter.sessionId !== sourceSessionId || sourceState.revision !== issued.revision || isBusy(adapter)) {
            throw rejectedSession(rewindError("stale-target", "session-changed-before-commit", "The Antigravity session changed before the verified fork could be committed."), forkedSessionId);
          }
          adapter.sessionId = forkedSessionId;
          adapter.fresh = false;
          adapter.loadedHistory = verifiedHistory;
          states.get(process)?.set(forkedSessionId, childState);
          issuedPoints.clear();
          committed = true;
        },
      };
    },
  };
  return adapter;
}
