import { appHome, hc, knownAgents, readTextFile, terminals } from "herdr";
import * as turnEvents from "./turn-events.js";
import { openLink } from "./transport.js";
import { Store } from "./store.js";
import { REWIND_SESSION_ALIASES_FILE, resolveRewindSession } from "./rewind.js";
import { DEFAULT_PROVIDER, MOD, PROVIDERS, message, providerFromAgentKey, providerRegistryReady } from "./util.js";

export const stateDir = () => `${appHome()}/data/herdr-chat`;
export const registryPath = (chat) => `${stateDir()}/chats/${chat}.json`;

async function readJson(path) {
  try {
    return JSON.parse((await readTextFile(path)) ?? "{}") ?? {};
  } catch {
    return {};
  }
}

async function resolvedSessionFile(provider, sessionFile) {
  if (!["codex", "claude", "agy", "myflicker"].includes(provider)
    || typeof sessionFile !== "string" || !sessionFile) return sessionFile;
  const providerLabel = ({ codex: "Codex", claude: "Claude", agy: "Agy", myflicker: "MyFlicker" })[provider];
  const file = `${stateDir()}/${REWIND_SESSION_ALIASES_FILE}`;
  let text;
  try { text = await readTextFile(file); } catch (error) {
    if (error?.code === "ENOENT") return sessionFile;
    throw new Error(`Could not check the latest ${providerLabel} session path: ${message(error)}`);
  }
  if (typeof text !== "string" || !text.trim()) return sessionFile;
  let state;
  try { state = JSON.parse(text); } catch { throw new Error(`The saved ${providerLabel} rewind map is invalid; open the latest session from Chat history`); }
  if (!state || state.version !== 1 || !state.aliases || typeof state.aliases !== "object") {
    throw new Error(`The saved ${providerLabel} rewind map has an unsupported format`);
  }
  return resolveRewindSession(state, provider, sessionFile);
}

const DELEGATION_START_MS = 15000;
const DELEGATION_SEND_MS = 90000;
const DELEGATION_SHUTDOWN_MS = 8000;
// How long a reattach waits for the still-running host's first snapshot before
// falling back to a fresh `hc run`: a hung host must not hold the turn.
const REATTACH_PROBE_MS = 5000;

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function installedProviders(cfg) {
  const records = await providerRegistryReady();
  const byId = new Map(records.map((provider) => [provider.id, provider]));
  const status = new Map();
  try {
    for (const agent of await knownAgents()) {
      const provider = providerFromAgentKey(agent?.key);
      if (provider) status.set(provider, agent.installed !== false);
    }
  } catch {}
  return PROVIDERS.filter((provider) => {
    const installed = status.get(provider);
    const agent = cfg.agent(provider);
    if (installed === true) return true;
    if (installed === false) return false;
    const record = byId.get(provider);
    if (record?.installed === true || record?.resolvedCommand) return true;
    return Boolean(agent.command);
  });
}

function validChatId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_.-]+$/.test(id);
}

function processItem(item) {
  return item?.kind === "tool" || item?.kind === "thinking" || item?.kind === "assistant";
}

function sameProcessItems(left = [], right = []) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function sameProcessItem(left, right) {
  return left === right || Boolean(left && right && JSON.stringify(left) === JSON.stringify(right));
}

function progressOf(store, items = store.items) {
  const liveTool = [...items].reverse().find((item) => item.kind === "tool" && (item.status === "running" || item.status === "pending"));
  if (liveTool) return liveTool.title || liveTool.name || "Running a tool";
  if (store.state.dialog) return "Waiting for approval";
  // The one-line pulse, kept orthogonal to the streamed Markdown body below it.
  const phase = store.state.phase;
  // A provider that streams its reasoning as an item says it is thinking even
  // before any phase reaches the snapshot.
  if ([...items].reverse().find((item) => item.kind === "thinking" && item.streaming)) return "Thinking…";
  if (phase === "thinking") return "Thinking…";
  if (phase === "compacting") return "Compacting…";
  return "Working…";
}

// Host builtins that switch session state, not a conversation turn: a Peek
// `/compact` must never become a `from Peek` card in the parent Chat.
const STATE_COMMAND = /^\/(?:compact|new|clear|reset|resume|init)\b/i;
function isStateCommand(text) {
  return STATE_COMMAND.test(String(text ?? "").trim());
}

// The live answer body may change on every host frame. It reaches the timeline
// at most once per window: the pulse (`progress`) stays immediate while the
// Markdown body coalesces.
const STREAM_THROTTLE_MS = 100;

// The model that answered, named as the chat state names it: a provider/id pair
// when the host reports both, else the id, else a plain string from a simpler
// host. Null when the host never said.
function modelOf(store) {
  const model = store.state.model;
  if (typeof model === "string" && model) return model;
  if (!model || typeof model !== "object") return null;
  const id = typeof model.id === "string" && model.id ? model.id : null;
  if (!id) return null;
  const provider = typeof model.provider === "string" && model.provider ? model.provider : null;
  return provider ? `${provider}/${id}` : id;
}

function runError(run, stateError, fallback) {
  return run?.assistantError || (typeof stateError === "string" && stateError.trim() ? stateError : null) || run?.lastError || fallback;
}

function trackTurnErrorNotice(previous, items, baseIds = []) {
  const { errorNotice, final } = turnEvents.evidence(items, { baseIds });
  const successfulFinal = final && final.stopReason !== "error" && final.stopReason !== "aborted" ? final : null;
  return {
    errorNotice: errorNotice ?? (successfulFinal ? null : previous ?? null),
    successfulFinal,
  };
}

/**
 * One warm Delegated Session host. It carries N Delegation Runs: a message
 * sent while the host is busy is steered (`mode: "auto"`) or queued after the
 * turn (`mode: "followUp"`), and each Delegation Run settles on the host
 * transition that ends its turn. `close()` disconnects this client only;
 * `shutdown()` asks the host to end itself (ADR-0001: the adapter owns host
 * lifecycle).
 */
export class DelegatedHost {
  constructor({ cx, connection, onUpdate }) {
    this.cx = cx;
    this.connection = connection;
    this.onUpdate = onUpdate;
    this.store = new Store();
    this.closed = false;
    this.stopRequested = false;
    this.stopPending = false;
    this.turnOwner = null;
    this.stopPromise = null;
    this.shutdownRequested = false;
    this.shutdownPromise = null;
    this.runs = [];
    this.lastBusy = false;
    this.dialogKey = null;
    this.sessionFile = undefined;
    this.exited = false;
    // The streaming answer body is published at a readable rate; one pending
    // publish per window is enough.
    this.lastStreamAt = null;
    this.streamPending = false;
    this.streamFlush = null;
    // A Peek dialog can send into this very host without the parent Chat
    // dispatching anything. `knownItemIds` notices such a new user turn, and
    // `external` tracks it until its answer lands so the parent card follows it.
    this.knownItemIds = null;
    this.external = null;
  }

  isAlive() {
    return !this.closed && !this.exited;
  }

  #markExited() {
    if (this.exited) return;
    this.exited = true;
    this.onUpdate?.({ hostExited: true }, null);
  }

  #isAnswerProgress(item) {
    return item.phase === "commentary" || item.stopReason === "toolUse";
  }

  // A turn may finish in several top-level assistant records. Keep the entire
  // trailing answer after its last user/tool boundary; never include an earlier
  // progress segment that preceded a tool.
  #finalAnswer(items, { includeStreaming = false } = {}) {
    const settled = (includeStreaming ? items : items.filter((item) => !item.streaming))
      .filter((item) => !this.#isAnswerProgress(item));
    if (!settled.length) return null;
    const readable = settled.filter((item) => String(item.text ?? "").trim()
      || (Array.isArray(item.blocks) && item.blocks.length));
    if (!readable.length) return null;
    const completed = readable.filter((item) => item.stopReason !== "error" && item.stopReason !== "aborted");
    const bodyItems = includeStreaming || !completed.length ? readable : completed;
    const allRich = bodyItems.every((item) => Array.isArray(item.blocks) && item.blocks.length);
    const text = bodyItems.map((item) => {
      if (String(item.text ?? "").trim()) return String(item.text);
      return (item.blocks ?? []).map((block) => {
        if (typeof block?.text === "string") return block.text;
        if (typeof block?.code === "string") return `\`\`\`${block.lang || ""}\n${block.code}\n\`\`\``;
        return typeof block?.diff === "string" ? block.diff : "";
      }).filter(Boolean).join("\n\n");
    }).filter((part) => String(part).trim()).join("\n\n");
    const blocks = allRich ? bodyItems.flatMap((item) => item.blocks) : null;
    return { items: bodyItems, text: text || null, blocks };
  }

  #trackAnswerItems(target, upserts) {
    if (!Array.isArray(target.answerItems)) target.answerItems = [];
    if (!(target.answerBoundaries instanceof Set)) target.answerBoundaries = new Set();
    for (const item of upserts) {
      if (item.parent || (target.baseIds?.has(item.id) && !target.steeringBaseStreamingIds?.has(item.id))) continue;
      if (item.kind === "user" || item.kind === "tool") {
        if (!target.answerBoundaries.has(item.id)) {
          target.answerBoundaries.add(item.id);
          target.answerItems = [];
          if (item.kind === "user") target.lastAssistantText = null;
          if (Object.hasOwn(target, "finalText")) target.finalText = null;
        }
        continue;
      }
      if (item.kind !== "assistant") continue;
      if (String(item.text ?? "").trim()) target.lastAssistantText = item.text;
      const at = target.answerItems.findIndex((saved) => saved.id === item.id);
      const prior = at >= 0 ? target.answerItems[at] : null;
      const next = {
        ...prior,
        ...item,
        text: String(item.text ?? "").trim() ? item.text : prior?.text ?? item.text,
        blocks: Array.isArray(item.blocks) && item.blocks.length ? item.blocks : prior?.blocks,
      };
      if (at >= 0) target.answerItems[at] = next;
      else target.answerItems.push(next);
    }
    for (const id of target.steeringBaseStreamingIds ?? []) {
      const item = upserts.find((candidate) => candidate.id === id && candidate.kind === "assistant");
      if (!item) continue;
      const at = target.answerItems.findIndex((saved) => saved.id === id);
      if (at >= 0) continue;
      target.answerItems.push({ ...item });
      if (String(item.text ?? "").trim()) target.lastAssistantText = item.text;
    }
  }

  // Whether a Delegation Run this Chat dispatched is still in flight. A Peek
  // turn only becomes a new card when nothing the parent Chat sent is running.
  #activeRun() {
    return this.runs.some((run) => !run.terminal && !run.rejection);
  }

  // The person continued this Delegated Session from its Peek dialog instead of
  // the parent Chat. Track that turn as a new Delegation Run so the existing
  // card follows Completed → Working → Needs you / Completed in place.
  #startExternal(fresh, becameBusy) {
    if (this.external || !this.isAlive() || this.shutdownRequested || this.#activeRun()) return;
    const user = fresh.find((item) => !item.parent && item.kind === "user"
      && ["composer", "external", "queued"].includes(item.source));
    if (!user && !becameBusy) return;
    // A Peek state switch (or a compaction with no real prompt) is not a turn.
    if (isStateCommand(user?.text)) return;
    if (!user && this.store.state.phase === "compacting") return;
    const freshIds = new Set(fresh.map((item) => item.id));
    this.externalSeq = (this.externalSeq ?? 0) + 1;
    const runId = `x-${Date.now().toString(36)}-${this.externalSeq}`;
    const processItems = fresh.filter(processItem);
    this.external = {
      runId,
      // A settled assistant from an earlier turn must not mark this one done;
      // a streaming placeholder emitted beside the user message still may.
      baseIds: new Set(this.store.items.filter((item) => !freshIds.has(item.id)
        && !(item.kind === "assistant" && item.streaming)).map((item) => item.id)),
      processItems,
      processItemById: new Map(processItems.map((item) => [item.id, item])),
      lastPhase: this.store.state.phase,
      text: String(user?.text ?? ""),
      accepted: true,
      sawWorking: false,
      finalText: null,
      errorNotice: null,
      error: null,
      lastProgress: null,
      lastStream: null,
      answerItems: [],
      lastAssistantText: null,
      completionPending: false,
      startedAt: Date.now(),
      lastEventAt: Date.now(),
    };
    this.onUpdate?.({ externalTurn: "start", runId, text: this.external.text,
      progress: progressOf(this.store, processItems), processItems, lastEventAt: this.external.lastEventAt }, null);
  }

  #trackExternal(busy, upserts = [], removes = [], snapshot = false) {
    const turn = this.external;
    if (!turn) return;
    this.updateProcessItems(turn, upserts, removes, { snapshot });
    this.#trackAnswerItems(turn, upserts);
    const notice = trackTurnErrorNotice(turn.errorNotice, upserts, turn.baseIds);
    turn.errorNotice = notice.errorNotice;
    if (turn.errorNotice) turn.error = turn.errorNotice.text || "The delegated agent reported an error";
    else if (notice.successfulFinal) turn.error = null;
    if (busy) turn.sawWorking = true;
    // A Peek turn can hit `working` before its user item lands: adopt the
    // prompt as soon as it does, so the parent card's summary is never blank.
    if (!turn.text) {
      const prompt = upserts.find((item) => !item.parent && item.kind === "user"
        && ["composer", "external", "queued"].includes(item.source) && String(item.text ?? "").trim());
      if (prompt) {
        turn.text = String(prompt.text);
        this.onUpdate?.({ text: turn.text }, turn.runId);
      }
    }
    // Errors and aborts settle the turn as such, never as a successful answer.
    for (const item of upserts) {
      if (item.parent || item.kind === "assistant" && turn.baseIds.has(item.id)) continue;
      if (item.kind === "assistant" && item.stopReason === "error") {
        const detail = typeof item.error === "string" && item.error.trim() ? item.error.trim() : null;
        turn.error = detail || turn.error || "The delegated agent failed during its turn";
      }
    }
    const final = this.#finalAnswer(turn.answerItems);
    if (final) {
      turn.finalText = final.text;
    } else if (turn.answerItems.some((item) => !item.streaming)) {
      turn.finalText = null;
    }
    const progress = progressOf(this.store, turn.processItems);
    if (progress !== turn.lastProgress && (busy || this.store.state.dialog)) {
      turn.lastProgress = progress;
      this.onUpdate?.({ progress }, turn.runId);
    }
    const decision = this.#externalDecision(turn);
    if (decision.status === "failed" || decision.status === "stopped") {
      this.#finishExternal(decision.status, turn.error || this.store.state.error || null);
      return;
    }
    if (decision.status !== "completed" || turn.completionPending) {
      if (decision.status !== "completed") turn.completionPending = false;
      return;
    }
    turn.completionPending = true;
    this.cx.spawn(async (cx) => {
      await cx.sleep(50);
      if (this.external !== turn) return;
      turn.completionPending = false;
      const settled = this.#externalDecision(turn);
      if (settled.status === "completed" || settled.status === "failed" || settled.status === "stopped") {
        this.#finishExternal(settled.status, turn.error || this.store.state.error || null);
      }
    });
  }

  #externalDecision(turn) {
    const { waiting } = turnEvents.activity(this.store.state);
    const observed = turnEvents.evidence(turn.answerItems);
    return turnEvents.decideTurn({
      phase: this.store.state.phase,
      waiting: waiting || this.stopPending,
      busySeen: turn.sawWorking,
      accepted: turn.accepted,
      providerOutput: observed.providerOutput,
      final: observed.final,
      errorNotice: turn.errorNotice ?? observed.errorNotice,
      error: this.store.state.phase === "error" ? this.store.state.error || turn.error : null,
      stopRequested: this.stopRequested,
    });
  }

  #finishExternal(status, error = null) {
    const turn = this.external;
    if (!turn) return;
    this.external = null;
    if (status === "completed") {
      // The finished reply's footer metadata (model, duration) and its rich
      // blocks: the same fields a Delegation Run reports, so a Peek turn's card
      // reads as fully as one the parent Chat dispatched.
      const final = this.#finalAnswer(turn.answerItems);
      const result = turn.finalText ?? final?.text ?? null;
      const blocks = final?.blocks ?? null;
      const model = modelOf(this.store);
      const durationMs = Number.isFinite(turn.startedAt) ? Math.max(0, Date.now() - turn.startedAt) : null;
      this.onUpdate?.({
        status: "completed",
        result,
        ...(!result ? { noFinalReply: true, partial: turn.lastAssistantText ?? null } : {}),
        ...(blocks ? { blocks } : {}),
        ...(model ? { model } : {}),
        ...(durationMs == null ? {} : { durationMs }),
      }, turn.runId);
    } else if (status === "failed") {
      const final = this.#finalAnswer(turn.answerItems, { includeStreaming: true });
      const result = turnEvents.terminalResult(status, { result: final?.text, streamText: turn.lastAssistantText });
      this.onUpdate?.({ status: "failed", error: error ?? "The delegated agent failed during its turn", result,
        ...(final?.blocks ? { blocks: final.blocks } : {}) }, turn.runId);
    } else {
      const final = this.#finalAnswer(turn.answerItems, { includeStreaming: true });
      const result = turnEvents.terminalResult(status, { result: final?.text, streamText: turn.lastAssistantText });
      this.onUpdate?.({ status: "stopped", result, ...(final?.blocks ? { blocks: final.blocks } : {}) }, turn.runId);
    }
  }

  #emit(run, update) {
    this.onUpdate?.(update, run.runId);
  }

  // The agent's own native session file, as the host reports it in its state.
  // The controller saves it on the Delegated Session so a later cold relaunch
  // can attach a new host to the very same conversation.
  #emitSessionFile() {
    const value = this.store.state.sessionFile;
    const sessionFile = typeof value === "string" && value ? value : null;
    if (sessionFile === this.sessionFile || sessionFile === null) return;
    this.sessionFile = sessionFile;
    this.onUpdate?.({ sessionFile }, null);
  }

  // The dialog the host blocks on, without a run id: it belongs to the whole
  // Delegated Session (the controller hands it to that session's waiting card).
  // Its signature covers the question and the choices, so a host that rewrites
  // them under the same id still re-renders the card.
  #emitDialog() {
    const dialog = this.store.state.dialog ?? null;
    const key = dialog ? JSON.stringify([
      dialog.id,
      this.store.state.dialogsPending ?? 0,
      dialog.title ?? null,
      dialog.message ?? null,
      (dialog.choices ?? []).map((choice) => [choice.id, choice.kind, choice.label, choice.description ?? null]),
    ]) : null;
    if (key === this.dialogKey) return;
    this.dialogKey = key;
    this.onUpdate?.({ dialog }, null);
    const target = this.#streamTarget();
    if (target) {
      target.lastEventAt = Date.now();
      this.onUpdate?.({ lastEventAt: target.lastEventAt }, target.runId);
    }
  }

  updateProcessItems(target, upserts = [], removes = [], { snapshot = false } = {}) {
    const byId = target.processItemById ??= new Map();
    let itemsChanged = false;
    if (snapshot) {
      const nextById = new Map();
      for (const item of this.store.items) {
        if (!processItem(item) || target.baseIds?.has(item.id)) continue;
        const prior = byId.get(item.id);
        nextById.set(item.id, sameProcessItem(prior, item) ? prior : item);
      }
      itemsChanged = !sameProcessItems(target.processItems ?? [], [...nextById.values()]);
      byId.clear();
      for (const [id, item] of nextById) byId.set(id, item);
    } else {
      for (const item of upserts) {
        if (target.baseIds?.has(item.id)) continue;
        const prior = byId.get(item.id);
        if (processItem(item)) {
          if (!sameProcessItem(prior, item)) {
            byId.set(item.id, item);
            itemsChanged = true;
          }
        } else if (byId.delete(item.id)) itemsChanged = true;
      }
      for (const id of removes) if (byId.delete(id)) itemsChanged = true;
    }

    if (itemsChanged) target.processItems = [...byId.values()];
    const phase = this.store.state.phase;
    const phaseChanged = target.lastPhase !== phase;
    if (phaseChanged) target.lastPhase = phase;
    if (!itemsChanged && !phaseChanged) return false;

    target.lastEventAt = Date.now();
    // A pending run has not been accepted by its provider yet. Keep its first
    // activity in memory so publishRunning can deliver one complete snapshot.
    if (target.accepted) {
      this.#emit(target, {
        ...(itemsChanged ? { processItems: target.processItems } : {}),
        lastEventAt: target.lastEventAt,
      });
    }
    return true;
  }

  record(rec) {
    if (rec.t === "snapshot") this.store.snapshot(rec);
    else if (rec.t === "patch") {
      if (!this.store.patch(rec)) {
        this.connection.resync();
        return;
      }
    } else if (rec.t === "bye") {
      for (const run of this.runs) {
        if (run.terminal) continue;
        if (run.accepted) this.finish(run, "stopped", null);
        else this.rejectSend(run, new Error("The delegated host exited before accepting the prompt"));
      }
      if (this.external) this.#finishExternal("stopped");
      this.#markExited();
      return;
    }
    if (rec.t !== "snapshot" && rec.t !== "patch") return;

    const upserts = rec.t === "snapshot" ? rec.items ?? [] : rec.upsert ?? [];
    const removes = rec.t === "patch" ? rec.remove ?? [] : [];
    const ids = rec.t === "snapshot" ? new Set(this.store.items.map((item) => item.id)) : null;
    const phase = this.store.state.phase;
    const { busy } = turnEvents.activity(this.store.state);
    const becameBusy = busy && !this.lastBusy;
    const firstItems = this.knownItemIds === null;
    const fresh = firstItems ? [] : this.store.items.filter((item) => !this.knownItemIds.has(item.id));
    this.knownItemIds ??= new Set();
    for (const item of this.store.items) this.knownItemIds.add(item.id);

    const rejectedNotices = new Set();
    for (const item of upserts) {
      if (!turnEvents.isPromptRejection?.(item)) continue;
      const pending = [...this.runs].reverse().find((run) => !run.terminal && !run.accepted
        && run.baseIds && !run.baseIds.has(item.id) && run.disposition === "pending"
        && run.steerCandidate && run.steerAck && !run.steerEcho);
      if (!pending) continue;
      rejectedNotices.add(item.id);
      void this.detachUnused(pending.copies ?? []);
      this.rejectSend(pending, new Error(item.text));
    }
    const turnUpserts = rejectedNotices.size ? upserts.filter((item) => !rejectedNotices.has(item.id)) : upserts;

    const claimedPromptIds = new Set(this.runs.flatMap((run) => [...(run.promptIds ?? [])]));
    for (const item of upserts) {
      if (claimedPromptIds.has(item.id)) continue;
      const owner = this.runs.find((run) => !run.terminal && !run.rejection && run.baseIds
        && !run.promptIds.size && !run.baseIds.has(item.id) && turnEvents.matchesPrompt(item, run));
      if (owner) {
        owner.promptIds.add(item.id);
        this.#emit(owner, { promptItemId: item.id });
        claimedPromptIds.add(item.id);
        if (!owner.steerCandidate || owner.steerEcho && owner.steerAck) this.turnOwner = owner;
      }
    }

    let queuedStarted = false;
    for (const run of this.runs) {
      if (run.terminal || !run.baseIds) continue;
      if (run.steerCandidate && !run.steerEcho && upserts.some((item) => run.promptIds.has(item.id))) {
        run.steerEcho = true;
        run.started = true;
        this.holdSteerPrior(run);
        // A merged steer continues the currently streaming answer, so an item
        // that existed at this send's boundary belongs to the merged turn too.
        for (const id of run.steeringBaseStreamingIds) run.baseIds.delete(id);
        if (run.steerAck) this.confirmSteer(run);
      }
      // Once a matching steer echo has tentatively joined this turn to a new
      // send, keep the old run frozen until the send ACK confirms or rejects
      // that interpretation. The new answer must not leak into its result.
      // A queued follow-up cannot borrow the still-running turn's answer. It
      // starts on its own busy edge or on an idle echo with its own output.
      const promptAppeared = upserts.some((item) => run.promptIds.has(item.id));
      const startsQueuedTurn = run.queued && !queuedStarted
        && (becameBusy || !busy && phase === "idle" && promptAppeared);
      if (startsQueuedTurn) {
        run.queued = false;
        run.started = true;
        if (becameBusy) run.sawWorking = true;
        this.turnOwner = run;
        queuedStarted = true;
      }
      if (!run.accepted) {
        const promptRemoved = [...run.promptIds].some((id) => removes.includes(id) || ids && !ids.has(id));
        if (promptRemoved) {
          run.promptRemoved = true;
          if (run.started) this.rejectSend(run, new Error("The delegated agent returned the prompt without accepting it"));
        }
      }
    }

    // Assign each provider frame to the first live, unqueued run whose send
    // boundary contains it. Siblings behind a Host-held turn cannot see its output.
    let eventOwner = this.turnOwner && !this.turnOwner.terminal && !this.turnOwner.queued
      ? this.turnOwner : null;
    for (const run of this.runs) {
      if (run.terminal || !run.baseIds) continue;
      if (run.queued || (run.steerPendingBy && run !== eventOwner)) continue;
      if (run.steerCandidate && (!run.steerEcho || !run.steerAck)) continue;
      const fresh = turnUpserts.filter((item) => !item.parent && !run.baseIds.has(item.id));
      const ownsTurnEvidence = fresh.some((item) => turnEvents.isProviderOutput(item)
        || item.kind === "notice" && item.level === "error"
        || item.kind === "assistant" && item.stopReason === "error");
      if (!eventOwner && ownsTurnEvidence) eventOwner = this.turnOwner = run;
      if (eventOwner !== run) continue;
      const notice = trackTurnErrorNotice(run.errorNotice, turnUpserts, run.baseIds);
      run.errorNotice = notice.errorNotice;
      if (run.errorNotice) run.lastError = run.errorNotice.text || "The delegated agent reported an error";
      else if (notice.successfulFinal) {
        run.lastError = null;
        run.assistantError = null;
      }
      for (const item of turnUpserts) {
        if (item.parent || run.baseIds.has(item.id)) continue;
        if (turnEvents.isProviderOutput(item)) run.providerOutput = true;
        if (item.kind === "assistant" && item.stopReason === "error") {
          const detail = typeof item.error === "string" && item.error.trim() ? item.error.trim() : null;
          if (detail) run.assistantError = detail;
          run.lastError = detail || run.lastError || "The delegated agent failed during its turn";
        }
      }
    }
    if (eventOwner) {
      this.#trackAnswerItems(eventOwner, turnUpserts);
      this.updateProcessItems(eventOwner, turnUpserts, removes, { snapshot: rec.t === "snapshot" });
    }

    this.lastBusy = busy;
    this.maybeFinish();
    // A reattach's first snapshot is history, not a new Peek turn: the host may
    // have been working before this client arrived, and its old user/assistant
    // items must never read as a `from Peek` backflow.
    if (!firstItems) this.#startExternal(fresh, becameBusy);
    this.#trackExternal(busy, upserts, removes, rec.t === "snapshot");
    for (const run of this.runs) {
      if (run.completionPending && run.accepted) this.queueFinish(run);
      if (run.accepted && !run.terminal) this.updateProgress(run);
    }
    const finalBodyArrived = upserts.some((item) => !item.parent && item.kind === "assistant"
      && !item.streaming && !this.#isAnswerProgress(item) && !item.error
      && !["error", "aborted"].includes(item.stopReason));
    this.#emitStream(finalBodyArrived);
    this.#emitSessionFile();
    this.#emitDialog();
  }

  rejectSend(run, error) {
    if (run.terminal) return;
    if (run.accepted) {
      if (!this.closed) this.finish(run, "failed", run.assistantError || message(error));
      return;
    }
    run.rejection ??= error instanceof Error ? error : new Error(String(error));
    run.terminal = true;
    run.acceptance.reject(run.rejection);
  }

  #runDecision(run) {
    const { waiting: hostWaiting } = turnEvents.activity(this.store.state);
    const waiting = hostWaiting || this.stopPending;
    const observed = run.baseIds ? turnEvents.evidence(run.answerItems ?? [], {
      baseStreamingIds: run.steeringBaseStreamingIds ?? [],
    }) : { final: null, prompt: null, providerOutput: false };
    const withdrawn = run.promptRemoved && !run.accepted;
    const decision = turnEvents.decideTurn({
      phase: this.store.state.phase,
      waiting,
      busySeen: run.sawWorking,
      accepted: run.accepted,
      disposition: run.queued ? "queued" : run.disposition,
      hasPrompt: run.promptIds.size > 0 && !withdrawn,
      providerOutput: !withdrawn && run.providerOutput === true,
      final: withdrawn ? null : observed.final,
      errorNotice: withdrawn ? null : run.errorNotice ?? observed.errorNotice,
      error: this.store.state.phase === "error" ? this.store.state.error : null,
      stopRequested: this.stopRequested,
      queued: run.queued || Boolean(run.steerPendingBy),
    });
    return decision;
  }

  maybeFinish() {
    const phase = this.store.state.phase;
    const { busy, waiting } = turnEvents.activity(this.store.state);
    let acceptNext = true;
    for (const run of this.runs) {
      if (run.terminal || run.rejection) continue;
      if (busy && !run.queued) run.sawWorking = true;
      const decision = this.#runDecision(run);
      if (run.disposition === "queued" && run.steerCandidate && run.steerAck && !run.steerEcho
        && phase === "idle" && !waiting) {
        run.steerCandidate = false;
        run.queued = true;
        this.publishWaiting(run);
        run.acceptance.resolve();
      }
      if (run.steerCandidate && run.steerEcho && !run.steerAck) continue;

      if (acceptNext && decision.accepted && !run.accepted) {
        if (!run.promptRemoved && !run.rejection) this.acceptPending(run);
        acceptNext = false;
      }
      if (decision.status === "failed") {
        const fallback = phase === "exited"
          ? (run.accepted ? "The delegated agent exited before completing its turn" : "The delegated agent exited before accepting the prompt")
          : "The delegated agent failed to start";
        const detail = runError(run, this.store.state.error, fallback);
        if (run.accepted) this.finish(run, "failed", detail);
        else this.rejectSend(run, new Error(detail));
      } else if (decision.status === "stopped") {
        if (run.accepted) this.finish(run, "stopped", null);
        else this.rejectSend(run, new Error("The delegated agent stopped before accepting the prompt"));
      } else if (decision.status === "completed" && run.accepted && !run.completionPending) {
        run.completionPending = true;
        this.queueFinish(run);
      }
    }
    if (phase === "exited") this.#markExited();
  }

  #newRun(runId, text, images, mode) {
    const acceptance = deferred();
    acceptance.promise.catch(() => {});
    const run = {
      runId, baseIds: null, promptIds: new Set(), answerItems: [], lastAssistantText: null,
      processItems: [], processItemById: new Map(), lastPhase: null, lastEventAt: null,
      text, images, mode, startedAt: Date.now(),
      accepted: false, started: false, queued: false, promptRemoved: false, sawWorking: false, completionPending: false,
      disposition: null, providerOutput: false,
      steerCandidate: false,
      steerAck: false, steerEcho: false, steeringBaseStreamingIds: null,
      rejection: null, terminal: false, acceptance,
      errorNotice: null, lastError: null, assistantError: null, lastProgress: null, lastStream: null, finishQueued: false,
    };
    this.runs.push(run);
    return run;
  }

  // Bind the original ticket before record() consumes the first snapshot.
  // Earlier turns remain history and the normal event/settlement path takes over.
  async restoreTurn({ run: saved, sessionFile }, snapshot) {
    const { state = {} } = snapshot;
    if (sessionFile && state.sessionFile !== sessionFile) return false;
    // A long turn can outgrow the snapshot window. Only read back to its
    // most recent top-level prompt, within the same bounded attach probe.
    let { items = [], hasOlder } = snapshot;
    const isPrompt = (item) => !item.parent && item.kind === "user";
    let at = items.findLastIndex(isPrompt);
    while (at < 0 && hasOlder && items.length && this.isAlive()) {
      const before = items[0].id;
      const page = await this.connection.req("history", { before, limit: 100 }, { timeout: REATTACH_PROBE_MS });
      if (!page?.items?.length || page.items[0].id === before) return false;
      at = page.items.findLastIndex(isPrompt);
      items = [...page.items, ...items];
      hasOlder = page.hasOlder;
    }
    const prompt = items[at];
    if (!this.isAlive() || !prompt || (saved.promptItemId && saved.promptItemId !== prompt.id)) return false;
    if (!saved.promptItemId && Number.isFinite(prompt.ts) && prompt.ts < saved.ts) return false;
    if (!turnEvents.matchesPrompt(prompt, { text: saved.text, images: saved.imageCount })) return false;
    const { busy, waiting } = turnEvents.activity(state);
    const tail = turnEvents.evidence(items.slice(at + 1));
    if (!busy && !waiting && state.phase !== "error" && !tail.final && !tail.errorNotice) return false;
    const run = this.#newRun(saved.id, saved.text, [], "followUp");
    run.baseIds = new Set(items.slice(0, at).map((item) => item.id));
    run.promptIds.add(prompt.id);
    run.startedAt = saved.ts;
    run.accepted = run.started = true;
    run.disposition = "started";
    run.acceptance.resolve();
    this.turnOwner = run;
    this.#emit(run, { promptItemId: prompt.id });
    this.record({ ...snapshot, items, hasOlder });
    return true;
  }

  async send({ runId, text, images = [], mode = "auto" }) {
    if (this.closed) throw new NotTaken("delegated host client is closed");
    if (this.shutdownRequested) throw new NotTaken("delegated host is shutting down");
    text = String(text ?? "");
    images = Array.isArray(images) ? images.map(String) : [];
    if (!text.trim() && !images.length) throw new Error("Nothing to send");
    const run = this.#newRun(runId, text, images, mode);
    const copies = [];
    run.copies = copies;
    try {
      for (const path of images) {
        const attached = await this.connection.req("attach_image", { path }, { timeout: 30000 });
        if (typeof attached.path !== "string" || !attached.path) throw new Error(`Could not attach image ${path}`);
        copies.push(attached.path);
        if (run.terminal) {
          await this.detachUnused(copies);
          return { disposition: "stopped" };
        }
      }
      // Ignore host activity while images attach. Only items new relative to this
      // send boundary can confirm that this prompt was accepted.
      run.steerCandidate = mode === "auto" && ["working", "compacting"].includes(this.store.state.phase)
        && this.store.state.capabilities?.steer === true;
      if (run.steerCandidate) {
        run.steeringBaseStreamingIds = new Set(this.store.items.filter((item) => item.kind === "assistant" && item.streaming).map((item) => item.id));
      }
      run.baseIds = new Set(this.store.items.map((item) => item.id));
      run.lastPhase = this.store.state.phase;
      const data = await this.connection.req("send", { text, images: copies, mode }, { timeout: DELEGATION_SEND_MS });
      run.disposition = turnEvents.acknowledgement(data?.disposition, mode, { accepted: run.accepted }).disposition;
      if (run.steerCandidate && ["started", "pending"].includes(run.disposition)) run.steerAck = true;
      if (run.rejection) throw run.rejection;
      if (run.terminal && !run.accepted) {
        await this.detachUnused(copies);
        return { disposition: "stopped" };
      }
      if (run.disposition === "queued" && !run.accepted && !run.started) this.publishWaiting(run);
      if (data.disposition !== "handled" && run.promptRemoved) {
        const error = new Error("The delegated agent returned the prompt without accepting it");
        if (!run.terminal) this.rejectSend(run, error);
        throw run.rejection ?? error;
      }
      if (data.disposition === "pending") {
        run.started = true;
        // A steer-capable Host's pending ACK resolves this direct send call,
        // while its shared handle waits for acceptance before reporting delivery.
        if (run.steerCandidate) {
          if (run.steerEcho) this.confirmSteer(run);
          else return data;
        }
        this.maybeFinish();
        await run.acceptance.promise;
        if (run.accepted && run.steerEcho) this.confirmSteer(run);
        else if (run.steerPriorRuns?.length) this.releaseSteer(run);
        return data;
      }
      if (data.disposition === "queued" && run.steerCandidate) {
        run.steerAck = true;
        if (run.steerEcho) {
          this.confirmSteer(run);
          this.maybeFinish();
          return { disposition: "started" };
        }
        if (["idle", "error", "exited"].includes(this.store.state.phase) || run.terminal) {
          run.steerCandidate = false;
          run.queued = true;
          return data;
        }
        await run.acceptance.promise;
        if (run.accepted) return { disposition: "started" };
        if (run.terminal) return { disposition: "stopped" };
        return { disposition: "queued" };
      }
      if (run.steerCandidate && run.steerEcho && data.disposition !== "handled") this.confirmSteer(run);
      else if (run.steerPriorRuns?.length) this.releaseSteer(run);
      this.accept(run, data.disposition);
      return data;
    } catch (error) {
      if (run.steerPriorRuns?.length) {
        this.releaseSteer(run);
        if (!run.accepted && !run.terminal) this.rejectSend(run, error);
      }
      if (error instanceof NotTaken || run.rejection) {
        if (!run.terminal) run.terminal = true;
        await this.detachUnused(copies);
        throw error instanceof NotTaken ? error : run.rejection;
      }
      if (run.accepted) {
        if (!run.terminal) this.finish(run, "failed", run.assistantError || message(error));
        return { disposition: "pending" };
      }
      if (run.terminal) await this.detachUnused(copies);
      throw error;
    }
  }

  async waitForAcceptance(runId) {
    const run = this.runs.find((candidate) => candidate.runId === runId);
    if (!run) throw new Error(`Unknown delegated run: ${runId}`);
    await run.acceptance.promise;
    return run.accepted ? { disposition: run.disposition } : { disposition: "stopped" };
  }

  accept(run, disposition) {
    if (run.terminal) return;
    const ack = turnEvents.acknowledgement(disposition, run.mode, { accepted: run.accepted });
    run.disposition = ack.disposition;
    if (ack.disposition === "handled") {
      run.accepted = true;
      run.started = true;
      run.acceptance.resolve();
      this.finish(run, "completed", null);
      return;
    }
    if (ack.disposition === "queued") {
      if (!run.accepted) {
        run.queued = true;
        run.started = false;
        run.sawWorking = false;
        run.providerOutput = false;
        run.errorNotice = null;
        run.lastError = null;
        run.assistantError = null;
        run.answerItems = [];
        run.processItems = [];
        run.processItemById.clear();
        run.baseIds = new Set(this.store.items.filter((item) => !run.promptIds.has(item.id)).map((item) => item.id));
        run.lastPhase = this.store.state.phase;
      }
      if (!run.terminal && !run.accepted && !run.started) this.publishWaiting(run);
      return;
    }
    run.started = true;
    this.acceptPending(run);
    // The provider can finish before this acknowledgement is observed: judge
    // the already-settled turn now instead of leaving the card on Working.
    if (run.accepted && !run.terminal) this.maybeFinish();
    if (run.completionPending) this.queueFinish(run);
    else if (run.accepted && !run.terminal) this.updateProgress(run);
  }

  acceptPending(run) {
    if (run.terminal || run.accepted || run.rejection) return;
    run.accepted = true;
    run.started = true;
    if (!run.steerCandidate || run.steerEcho && run.steerAck) this.turnOwner = run;
    run.queued = false;
    this.publishRunning(run);
    run.acceptance.resolve();
    if (run.completionPending) this.queueFinish(run);
  }

  confirmSteer(run) {
    run.queued = false;
    run.steerCandidate = false;
    run.steerAck = true;
    this.acceptPending(run);
    this.turnOwner = run;
    this.#trackAnswerItems(run, this.store.items);
    for (const prior of run.steerPriorRuns ?? []) {
      if (prior.steerPendingBy === run && !prior.terminal) prior.terminal = true;
      prior.steerPendingBy = null;
    }
    run.steerPriorRuns = [];
  }

  holdSteerPrior(run) {
    run.steerPriorRuns = this.runs.slice(0, this.runs.indexOf(run))
      .filter((prior) => prior.accepted && !prior.terminal);
    for (const prior of run.steerPriorRuns) prior.steerPendingBy = run;
  }

  releaseSteer(run) {
    for (const prior of run.steerPriorRuns ?? []) {
      prior.steerPendingBy = null;
      if (prior.accepted && prior.completionPending) this.queueFinish(prior);
    }
    run.steerPriorRuns = [];
    this.maybeFinish();
  }

  publishRunning(run) {
    const progress = progressOf(this.store, run.processItems) || "Working";
    run.lastProgress = progress;
    this.#emit(run, {
      status: "running",
      progress,
      ...(run.processItemById.size ? { processItems: run.processItems } : {}),
      ...(run.lastEventAt == null ? {} : { lastEventAt: run.lastEventAt }),
    });
  }

  updateProgress(run, fallback = null) {
    const progress = progressOf(this.store, run.processItems) || fallback || "Working";
    if (run.lastProgress === progress) return;
    run.lastProgress = progress;
    this.#emit(run, { progress });
  }

  publishWaiting(run) {
    const progress = "Waiting for previous turn…";
    if (run.lastProgress === progress) return;
    run.lastProgress = progress;
    this.#emit(run, { progress });
  }

  // The turn whose live answer is being streamed: a Peek turn while one runs,
  // else the newest accepted turn (a queued follow-up has no turn of its own
  // yet, so its prompt echo cannot borrow the previous turn's body).
  #streamTarget() {
    if (this.external) return this.external;
    for (let i = this.runs.length - 1; i >= 0; i--) {
      const run = this.runs[i];
      if (run.accepted && !run.terminal && !run.queued) return run;
    }
    return null;
  }

  // The streaming assistant body of that turn, never an earlier turn's answer.
  #streamBody(target) {
    const assistant = [...(target.processItems ?? [])].reverse().find((item) => !item.parent && item.kind === "assistant");
    if (!assistant || assistant.error || ["error", "aborted"].includes(assistant.stopReason)) return null;
    const text = assistant?.text;
    return typeof text === "string" && text.trim() && (assistant.streaming || !this.#isAnswerProgress(assistant)) ? text : null;
  }

  // Publish the live answer body as its own update, distinct from `progress`:
  // the card keeps its pulse immediate while the Markdown follows at a readable
  // rate. An unchanged body is never published twice.
  #emitStream(force = false) {
    const target = this.#streamTarget();
    if (!target) return;
    const text = this.#streamBody(target);
    if (text == null || text === target.lastStream) return;
    const now = Date.now();
    const wait = this.lastStreamAt == null || force ? 0 : STREAM_THROTTLE_MS - (now - this.lastStreamAt);
    if (wait > 0) {
      this.streamPending = true;
      this.#flushStream(wait);
      return;
    }
    target.lastStream = text;
    this.lastStreamAt = now;
    this.streamPending = false;
    this.onUpdate?.({ streamText: text }, target.runId);
  }

  #flushStream(wait) {
    if (this.streamFlush) return;
    this.streamFlush = this.cx.spawn(async (cx) => {
      await cx.sleep(wait);
      this.streamFlush = null;
      if (this.closed || this.exited || !this.streamPending) return;
      this.streamPending = false;
      this.#emitStream(true);
    });
  }

  queueFinish(run) {
    if (run.finishQueued || run.terminal) return;
    run.finishQueued = true;
    this.cx.spawn(async (cx) => {
      await cx.sleep(50);
      run.finishQueued = false;
      if (this.closed || run.terminal || run.steerPendingBy || !run.accepted || !run.completionPending) return;
      const decision = this.#runDecision(run);
      if (decision.status === "failed") {
        this.finish(run, "failed", run.assistantError || run.lastError || "The delegated agent failed");
      } else if (decision.status === "stopped") {
        this.finish(run, "stopped", null);
      } else if (decision.status === "completed") {
        const final = this.#finalAnswer(run.answerItems);
        this.finish(run, "completed", final?.text ?? null, !final?.text ? { noFinalReply: true, partial: run.lastAssistantText ?? null } : {});
      }
    });
  }

  finish(run, status, value, extra = {}) {
    if (run.terminal) return;
    run.terminal = true;
    if (status === "failed") {
      const final = this.#finalAnswer(run.answerItems, { includeStreaming: true });
      const result = turnEvents.terminalResult(status, { result: final?.text, streamText: run.lastAssistantText, steered: run.steered });
      this.#emit(run, { status, error: value ?? "The delegated agent failed", result,
        ...(final?.blocks ? { blocks: final.blocks } : {}) });
      return;
    }
    if (status === "completed") {
      // What the timeline's footer shows for a finished reply: the model that
      // answered and the turn's own duration, each only when it is known.
      const model = modelOf(this.store);
      const durationMs = Number.isFinite(run.startedAt) ? Math.max(0, Date.now() - run.startedAt) : null;
      const final = this.#finalAnswer(run.answerItems);
      const blocks = final?.blocks ?? null;
      this.#emit(run, {
        status,
        result: value ?? final?.text ?? null,
        ...extra,
        ...(blocks ? { blocks } : {}),
        ...(model ? { model } : {}),
        ...(durationMs == null ? {} : { durationMs }),
      });
      return;
    }
    const final = this.#finalAnswer(run.answerItems, { includeStreaming: true });
    const result = value ?? turnEvents.terminalResult(status, { result: final?.text, streamText: run.lastAssistantText, steered: run.steered });
    this.#emit(run, { status, result, ...(final?.blocks ? { blocks: final.blocks } : {}) });
  }

  // The host's dialog-answer protocol: an approval decision from this client.
  answer(args) {
    if (this.closed) throw new NotTaken("delegated host client is closed");
    return this.connection.req("dialog_answer", args, { timeout: 30000 });
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopRequested = true;
    this.stopPending = true;
    this.stopPromise = this.connection.req("abort", {}, { timeout: 30000 }).then((result) => {
      this.stopPending = false;
      // A Peek-started turn is stopped only after the Host accepts the abort.
      if (this.external) this.#finishExternal("stopped");
      for (const run of this.runs) {
        if (run.terminal) continue;
        run.disposition = turnEvents.acknowledgement("stopped", run.mode, { accepted: run.accepted }).disposition;
        if (run.accepted) this.finish(run, "stopped", null);
        else {
          run.terminal = true;
          run.acceptance.resolve(); // the pending send returns its ACK; the controller records Stopped
        }
      }
      return result;
    }).catch((error) => {
      this.stopPending = false;
      this.stopRequested = false;
      this.maybeFinish();
      const { busy } = turnEvents.activity(this.store.state);
      this.#trackExternal(busy, []);
      throw error;
    }).finally(() => {
      this.stopPending = false;
      this.stopRequested = false;
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  // Ask the host to end itself. The adapter wrapper then waits for its terminal
  // and falls back to `hc kill`; this only ends the client side.
  shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      this.shutdownRequested = true;
      if (this.external) this.#finishExternal("stopped");
      for (const run of this.runs) {
        if (run.terminal) continue;
        if (run.accepted) this.finish(run, "stopped", null);
        else this.rejectSend(run, new NotTaken("delegated host is shutting down"));
      }
      try {
        await this.connection.req("shutdown", {}, { timeout: 5000 });
      } catch {}
      this.close();
    })();
    return this.shutdownPromise;
  }

  async detachUnused(paths) {
    for (const path of paths) {
      const used = this.store.items.some((item) => item.imagePaths?.includes(path)
        || (Array.isArray(item.images) && item.images.includes(path)));
      if (!used) await this.connection.req("detach_image", { path }, { timeout: 5000 }).catch(() => {});
    }
  }

  connectionChanged() {
    const status = this.connection.status;
    for (const run of this.runs) {
      if (run.terminal || this.stopRequested) continue;
      if (status === "reconnecting" && !run.accepted) this.rejectSend(run, new Error("The delegated host disconnected before accepting the prompt"));
      else if (status === "stopped" && run.accepted) this.finish(run, "stopped", null);
      else if (status === "failed" && run.accepted) this.finish(run, "failed", this.connection.error || "The delegated host failed");
      else if (status === "stopped" || status === "failed") {
        this.rejectSend(run, new Error(this.connection.error || "The delegated host stopped before accepting the prompt"));
      }
    }
    if (status !== "stopped" && status !== "failed") return;
    // Before the first successful welcome a fresh host can look `stopped`
    // (terminals() lags a moment behind hc run): that is not an exit.
    if (!(this.connection.connects > 0)) return;
    if (this.external) {
      this.#finishExternal(status === "failed" ? "failed" : "stopped",
        this.connection.error || "The delegated host stopped during its turn");
    }
    this.#markExited();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const run of this.runs) {
      if (!run.terminal) this.rejectSend(run, new NotTaken("delegated host client is closed"));
    }
    this.connection.close();
  }
}

// A live terminal still running a Chat's own host, when the registry names it
// and its labels still say this owner holds it. A promoted host (`role=host`)
// belongs to its own tab and is never taken back, a Group Member only answers
// its own Group Chat, and a host recorded for another provider is not this
// session's (the person switched the agent).
export function reattachTarget(entry, { chat, role, group = null, provider = null }) {
  if (!entry || entry.chat !== chat) return null;
  const terminal = registeredHost(entry);
  if (!terminal) return null;
  const labels = terminal.labels ?? {};
  if (labels["herdr-chat.role"] !== role) return null;
  if (role === "group-member" && (!group || labels["herdr-chat.group"] !== group)) return null;
  const recorded = entry.provider ?? labels["herdr-chat.provider"] ?? null;
  if (provider && recorded && recorded !== provider) return null;
  return terminal;
}

// The live terminal of a session already Promoted into its own tab. Its host is
// that tab's to run: the parent Chat must never start a second one beside it
// (both would fight for `--name`) and must never kill it.
function promotedHost(chat) {
  return terminals().find((t) => t && t.state === "live"
    && t.labels?.["herdr-chat.chat"] === chat
    && t.labels?.["herdr-chat.role"] === "host") ?? null;
}

// A live terminal still squatting on the host's `--name`: herdr-core refuses a
// second one with `name_taken`. Kill only a terminal that is provably this
// Chat's own leftover — it must carry this Chat's label, its own role (and, for
// a Group Member, the same Group Chat) and be exactly named after the session.
// A promoted host's terminal, another Group Chat's member and a stranger's
// shell are never touched.
export function squatterFor(chat, { role, group = null }) {
  return terminals().find((t) => {
    if (!t || t.state !== "live" || t.name !== chat) return false;
    const labels = t.labels ?? {};
    if (labels["herdr-chat.chat"] !== chat) return false;
    if (labels["herdr-chat.role"] === "host") return false;
    if (role === "group-member") {
      return Boolean(group) && labels["herdr-chat.role"] === "group-member" && labels["herdr-chat.group"] === group;
    }
    return labels["herdr-chat.role"] === role;
  }) ?? null;
}

// Kill the Chat's own leftover terminal holding the name, once. True only when
// herdr-core confirmed the kill: the caller retries `hc run` on that evidence.
async function clearSquatter(chat, owner) {
  const leftover = squatterFor(chat, owner);
  if (!leftover) return false;
  const killed = await hc(["kill", leftover.address]).catch(() => null);
  return killed?.code === 0;
}

// One host's client, waited on until its first snapshot or a short deadline: a
// hung host must not hold the turn, and a host already gone (a `bye`, an
// `exited` phase, a link that never welcomed) fails at once so the caller can
// clear its leftover and launch a fresh one. Updates stay buffered until the
// probe proves the host healthy, so a dying host never reaches the timeline.
async function attachHost({ cx, id, hostCwd, onUpdate, timeout, error, probe = false, restore = null }) {
  const ready = deferred();
  let restoring = restore ? [] : null;
  const buffered = [];
  let healthy = false;
  let host;
  const forward = (update, runId) => {
    if (!update) return;
    if (healthy) onUpdate?.(update, runId);
    else buffered.push([update, runId]);
  };
  const connection = new Connection({
    chat: id,
    cwd: hostCwd,
    attachOnly: true,
    onRecord: (rec) => {
      if (restoring && rec.t !== "bye") {
        if (!restoring.length && (rec.t !== "snapshot" || rec.state?.historyPending)) return;
        restoring.push(rec);
      } else host?.record(rec);
      if (rec.t === "snapshot") ready.resolve(rec);
    },
    onChange: () => host?.connectionChanged(),
  });
  host = new DelegatedHost({ cx, connection, onUpdate: forward });
  connection.start(cx);
  let stopWaiting = false;
  try {
    await Promise.race([
      restore ? ready.promise.then(async (snapshot) => {
        if (!await host.restoreTurn(restore, snapshot)) throw new Error("The live host is on a different turn");
        // Replay patches received while fetching the prompt in wire order.
        for (const frame of restoring.slice(1)) host.record(frame);
        restoring = null;
      }) : ready.promise,
      (async () => {
        // A bounded count of ticks, not wall-clock time: the probe must end even
        // when a fake clock (or a stalled one) never advances.
        const steps = Math.max(1, Math.ceil(timeout / 100));
        for (let i = 0; i < steps && !stopWaiting; i++) {
          // A reattach probe fails at once when the host said bye or the link
          // never welcomed: waiting the whole probe out would only delay the
          // fresh launch. A freshly launched host keeps its full budget (its
          // registry entry can exist a moment before terminals() lists it).
          if (probe && (host.exited || connection.status === "stopped" || connection.status === "failed")) {
            throw new Error(connection.error || error);
          }
          await cx.sleep(100);
        }
        if (!stopWaiting) throw new Error(error);
      })(),
    ]);
    // A snapshot from a host that is already gone (`exited` phase, or a client
    // the host said bye to) is not a host to send a turn into.
    if (host.exited || !host.isAlive() || host.store.state.phase === "exited") throw new Error(error);
    healthy = true;
    for (const [update, runId] of buffered.splice(0)) onUpdate?.(update, runId);
    return { host, connection };
  } catch (e) {
    try { host.close(); } catch {}
    throw e;
  } finally {
    stopWaiting = true;
  }
}

// The handle Delegated Sessions and Group Members share: one warm host, whatever
// started it (a fresh `hc run` or a reattach to the one still running).
function hostHandle({ cx, host, terminal, extra = null }) {
  const running = () => terminals().some((t) => t.address === terminal && t.state === "live");
  return {
    address: terminal,
    send: async (payload) => {
      const data = await host.send(payload);
      if (data?.disposition !== "pending") return data;
      const acceptance = await host.waitForAcceptance(payload.runId);
      return acceptance.disposition === "stopped" ? acceptance : data;
    },
    answer: (payload) => host.answer(payload),
    getCapabilities: () => host.store.state.capabilities ?? {},
    stop: () => host.stop(),
    close: () => host.close(),
    // Graceful close (ADR-0001): ask the host to end, wait for its terminal,
    // and only then fall back to `hc kill <terminal>`.
    shutdown: async () => {
      await host.shutdown().catch(() => {});
      const deadline = Date.now() + DELEGATION_SHUTDOWN_MS;
      while (Date.now() < deadline && running()) await cx.sleep(100);
      if (running()) await hc(["kill", terminal]).catch(() => {});
    },
    // Whether this host can still take a turn: its client is open, it has not
    // said bye, and its terminal still runs it (herdr-core keeps a terminal
    // address around as a login shell after a restart).
    isAlive: () => host.isAlive() && !terminals().some((t) => t.address === terminal && t.state !== "live"),
    ...(extra ?? {}),
  };
}

// A Group Member's own host answers the Group Chat's `@file` menu and its warm
// slash commands; both read this host's state, not the group's.
const groupExtras = (host, connection) => ({
  req: (op, args, opts) => connection.req(op, args, opts),
  store: host.store,
});

// Reattach to a healthy host still running under this Chat's id; null when no
// live terminal answers (the caller then launches a fresh one). Zero cold start:
// no `hc run`, so no `name_taken`, and the agent's own conversation continues.
async function reattachHost({ cx, id, hostCwd, onUpdate, role, group = null, provider = null, error, extra = null, restore = null }) {
  const live = reattachTarget(await readRegistry(id), { chat: id, role, group, provider });
  if (!live) return null;
  try {
    const { host, connection } = await attachHost({ cx, id, hostCwd, onUpdate, timeout: REATTACH_PROBE_MS, error, probe: true, restore });
    return hostHandle({ cx, host, terminal: live.address, extra: typeof extra === "function" ? extra(host, connection) : null });
  } catch {
    return null; // a hung host is a squatter now: the caller clears it below
  }
}

// The one orchestration a Delegated Session and a Group Member share: take back
// the live host, refuse one already Promoted into its own tab, clear this Chat's
// own leftover on the name, launch with `hc run --name`, wait for the new
// registry entry, then attach. `noun` names the owner in errors; `parent`
// supplies the Primary Chat's terminal (a Group Member has none); `extra` adds
// the handle fields an adapter needs.
async function startOrReattachHost({ cx, id, provider, label, hostCwd, onUpdate, sessionFile = null, role, group = null, parent = null, noun, extra = null }) {
  const live = await reattachHost({
    cx, id, hostCwd, onUpdate, role, group, provider,
    error: `the running ${noun} host did not answer`,
    extra,
  });
  if (live) return live;

  // A Promoted session lives in its own tab, which owns its host: a second one
  // here would fight for `--name`, and killing it would end a conversation the
  // person moved away from. Refuse instead of racing it.
  if (promotedHost(id)) throw new Error(`this ${noun} is already open in its own tab`);

  const cfg = await readConfig();
  const agent = cfg.agent(provider);
  if (!cfg.host) throw new Error(`mods/${MOD}/config.json has no "host"`);

  // No host answered: the name may still be held by this Chat's own leftover
  // (a kept login shell after a herdr-core restart, or a host whose client just
  // died). Only that terminal may go, and only now.
  await clearSquatter(id, { role, group });

  const parentAddress = parent ? await parent() : null;
  const env = { ...agent.env };
  if (cfg.node) env.HERDR_CHAT_NODE = cfg.node;
  if (cfg.hc) env.HERDR_CHAT_HC = cfg.hc;
  const labels = [`herdr-chat.chat=${id}`, `herdr-chat.role=${role}`];
  if (group) labels.push(`herdr-chat.group=${group}`);
  labels.push(`herdr-chat.provider=${provider}`);
  const args = [
    "run", "--bg", "--json", "--keep", "--no-notify",
    ...(parentAddress ? ["--parent", parentAddress, "--outlive-parent"] : ["--no-parent"]),
    "--name", id, "--cwd", hostCwd,
    ...labels.flatMap((value) => ["--label", value]),
    "--label", `herdr-chat.session-label=${label || provider}`,
    "--", ...hostArgv(cfg, cfg.host, Object.entries(env).map(([key, value]) => `${key}=${value}`)),
    "serve", "--chat", id, "--cwd", hostCwd, "--state-dir", stateDir(), "--app-home", appHome(), "--provider", provider,
    // A restored (or already saved) session continues the agent's own native
    // conversation, exactly as the primary Chat's host does.
    ...(sessionFile ? ["--session", sessionFile] : []),
    ...(agent.command ? [`--${provider}`, agent.command] : []),
    ...(agent.args.length ? ["--", ...agent.args] : []),
  ];
  const startedAt = Date.now();
  let started = await hc(args);
  // `hc run` can still lose a race with a leftover terminal that died just as
  // it was checked: one bounded retry after clearing exactly that terminal.
  if (started.code !== 0 && /name_taken/.test(started.stderr || started.stdout)
    && await clearSquatter(id, { role, group })) {
    started = await hc(args);
  }
  if (started.code !== 0) throw new Error(startError((started.stderr || started.stdout).trim(), hostCwd));
  let terminal;
  try { terminal = JSON.parse(started.stdout).address; } catch {}
  if (!terminal) throw new Error(`hc run returned no ${noun} terminal address`);

  // A stale chats/<id>.json from a host that already died must never be read as
  // this new host: the registry entry has to name the terminal just launched
  // (or, for an older host without one, be written no earlier than the start).
  const fresh = (candidate) => {
    if (!candidate?.pid || !candidate?.port || !candidate?.token) return false;
    if (candidate.chat && candidate.chat !== id) return false;
    if (candidate.terminal) return candidate.terminal === terminal;
    const at = Number(candidate.startedAt);
    return Number.isFinite(at) && at >= startedAt;
  };
  let entry = null;
  while (Date.now() - startedAt < DELEGATION_START_MS) {
    entry = await readRegistry(id);
    if (fresh(entry)) break;
    entry = null;
    await cx.sleep(100);
  }
  if (!entry) {
    await hc(["kill", terminal]).catch(() => {});
    throw new Error(`${noun} host did not become ready`);
  }

  try {
    const { host, connection } = await attachHost({
      cx, id, hostCwd, onUpdate,
      timeout: Math.max(0, DELEGATION_START_MS - (Date.now() - startedAt)),
      error: `${noun} host connection timed out`,
    });
    return hostHandle({ cx, host, terminal, extra: typeof extra === "function" ? extra(host, connection) : null });
  } catch (error) {
    await hc(["kill", terminal]).catch(() => {});
    throw error;
  }
}

/** The client-side boundary used by DelegationController. */
export function delegationAdapter({ cx, cwd, parentTerminal }) {
  const listProviders = async () => installedProviders(await readConfig());
  const parentAddress = async () => {
    for (let i = 0; i < DELEGATION_START_MS / 100; i++) {
      const address = typeof parentTerminal === "function" ? parentTerminal() : parentTerminal;
      if (address) return address;
      await cx.sleep(100);
    }
    throw new Error("The primary chat host has not started yet");
  };

  async function startHost({ id, provider, label, onUpdate, sessionFile = null }) {
    if (!validChatId(id)) throw new Error(`invalid delegated chat id: ${id}`);
    await providerRegistryReady();
    if (!PROVIDERS.includes(provider)) throw new Error(`unknown delegated provider: ${provider}`);
    const hostCwd = typeof cwd === "function" ? cwd() : cwd;
    return startOrReattachHost({
      cx, id, provider, label, hostCwd, onUpdate, sessionFile,
      role: "subagent", parent: parentAddress, noun: "Delegated Session",
    });
  }

  // Restoration may only attach. Never take startOrReattachHost's launch or
  // squatter-cleanup branches while rebuilding a timeline.
  async function reattachRun({ id, provider, sessionFile, run, onUpdate }) {
    return reattachHost({
      cx, id, provider, onUpdate, role: "subagent", restore: { run, sessionFile },
      hostCwd: typeof cwd === "function" ? cwd() : cwd,
      error: "The Delegated Session is no longer available",
    });
  }

  return { installedProviders: listProviders, now: () => Date.now(), startHost, reattachRun };
}

/**
 * A Group Member's host (spec #34 Phase 2C, ADR-0005): one single-provider
 * `herdr-chat-host` of its own, with its own `chats/<memberId>.json`, started
 * with `--no-parent` because a Group Chat has no Primary Agent to be a child of.
 * The labels let the workbench find it (`role=group-member`, `group=<groupId>`)
 * and a cold relaunch resume its own native session file.
 */
export function groupAdapter({ cx, cwd, groupId }) {
  const listProviders = async () => installedProviders(await readConfig());

  async function startHost({ memberId, provider, label, onUpdate, sessionFile = null }) {
    if (!validChatId(memberId)) throw new Error(`invalid Group Member id: ${memberId}`);
    await providerRegistryReady();
    if (!PROVIDERS.includes(provider)) throw new Error(`unknown Group Member provider: ${provider}`);
    const hostCwd = typeof cwd === "function" ? cwd() : cwd;
    return startOrReattachHost({
      cx, id: memberId, provider, label, hostCwd, onUpdate, sessionFile,
      role: "group-member", group: groupId, noun: "Group Member",
      extra: groupExtras,
    });
  }

  // Promote (`↗ Tab`): the member's warm host stops being a Group Member and
  // becomes a normal top-level Chat host (spec #34 2C). Labels are how the
  // workbench finds a host — and `key=` removes one — so this is a single
  // `hc label`: role=host, group cleared.
  async function relabelHost(address) {
    if (typeof address !== "string" || !address) return;
    const result = await hc(["label", address, "herdr-chat.role=host", "herdr-chat.group="]);
    if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `hc label ${address} failed`);
  }

  return { installedProviders: listProviders, now: () => Date.now(), startHost, relabelHost };
}

/** Where the person's settings live (README "Configuration"); install never writes it. */
export const settingsPath = () => `${stateDir()}/settings.json`;

/**
 * What install wrote (mods/chat/config.json: the host, node, hc and each agent
 * it found) with the person's settings over it. One agent's:
 * {command, args, env, tui}, `tui` an argv or null.
 */
export async function readConfig() {
  const cfg = await readJson(`${appHome()}/mods/${MOD}/config.json`);
  const mine = await readJson(settingsPath());
  const list = (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : null);
  const records = await providerRegistryReady();
  const resolveInstalled = (id, command) => {
    if (typeof command !== "string" || !command) return null;
    const record = records.find((provider) => provider.id === id);
    const name = command.split(/[\\/]/).pop();
    if (!record || name !== record.command) return command;
    const resolved = record.resolvedCommand;
    return typeof resolved === "string" && resolved ? resolved : command;
  };
  const agent = (id) => {
    const a = mine[id] && typeof mine[id] === "object" ? mine[id] : {};
    const configured = typeof a.command === "string" && a.command ? a.command : null;
    return {
      command: configured ?? resolveInstalled(id, typeof cfg[id] === "string" ? cfg[id] : null),
      args: list(a.args) ?? [],
      env: { ...(mine.env ?? {}), ...(a.env ?? {}) },
      tui: list(a.tui),
    };
  };
  const host = cfg.host ?? null;
  // The install records the CLI explicitly; an older config.json falls back to
  // the launcher beside the host, never to a guessed state-dir path.
  const delegate = typeof cfg.delegate === "string" && cfg.delegate
    ? cfg.delegate
    : host ? host.replace(/herdr-chat-host(\.mjs)?$/, (_match, ext) => `herdr-delegate${ext ?? ""}`) : null;
  return { host, delegate, node: cfg.node ?? null, hc: cfg.hc ?? null, version: cfg.version ?? null, build: cfg.build ?? null, installedAt: cfg.installedAt ?? null, agent };
}

export async function readRegistry(chat) {
  try {
    const text = await readTextFile(registryPath(chat));
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// Whether a terminal runs a host (herdr-chat-host, or herdr-chat-subagent for a
// sub-agent; a template runs it as `sh -c '…/herdr-chat-subagent …'`). After
// herdr-core restarts, it brings a kept terminal back as a login shell with
// the same labels: that shell is no host.
const HOST_BIN = /herdr-chat-(host|subagent)\b/;

// The host's argv with NAME=value env first: /usr/bin/env and the sh shim on macOS and Linux;
// on Windows (no sh) the install names bin/herdr-chat-host.mjs, which node runs and which
// takes the NAME=value arguments itself.
export function hostArgv(cfg, host, env = []) {
  return /\.mjs$/.test(host) ? [cfg.node || "node", host, ...env] : ["/usr/bin/env", ...env, host];
}
export function runsHost(t) {
  return !Array.isArray(t.argv) || t.argv.some((a) => HOST_BIN.test(a));
}

// The chat's host: the live terminal its registry names (`terminal`), still
// labelled with the chat (a core restart reuses addresses). A chat has one host
// (host/claim.ts), and only that host writes the registry, so a terminal that
// only carries the chat's label (a second host from before that, one that is
// starting or refusing) is not it. new-chat/update.js pairs them the same way.
export function registeredHost(entry) {
  const a = entry?.terminal;
  return (a && terminals().find((t) => t.address === a && t.state === "live" && runsHost(t) && t.labels?.["herdr-chat.chat"] === entry.chat)) || null;
}

// hc run's error, for the person. The host starts as /usr/bin/env, which is
// always there: "No such file" from the spawn is the folder (a space whose
// worktree was deleted).
export function startError(text, cwd) {
  if (/spawn_failed/.test(text) && /No such file or directory/.test(text)) {
    return `The chat's folder ${cwd} doesn't exist (a deleted worktree?). Open the chat in a space whose folder exists.`;
  }
  return `couldn't start the host: ${text}`;
}

const BACKOFF = [250, 500, 1000, 2000, 2000];
// A host this chat started is pending (none other is started) for START_GRACE after the
// start whatever happened (terminals() lists a new terminal a moment after hc run returns;
// a host that dies at once isn't restarted in a loop), then while its terminal runs a host,
// up to START_MAX: one that never registers (hung) is given up on.
const START_GRACE = 8000;
const START_MAX = 60000;

// A request the host never took: it answered with an error, or it was never sent. (A timeout or a
// dropped link leaves it unknown: the host may have acted on it.)
export class NotTaken extends Error {}

export class Connection {
  // opts: {chat, cwd, attachOnly (never start a host), place: () => ({space, tab}) | null (a host starts only once the chat's tab is known), session, hostEnv, handOver ({pid, model, thinking} | null), onRecord(rec, cx), onChange(cx), log}
  constructor(opts) {
    this.o = opts;
    this.status = "connecting"; // connecting | starting | connected | reconnecting | stopped | failed
    this.error = null;
    this.link = null;
    this.inboundSeq = 0;
    this.cancelRead = null;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.attempt = 0;
    this.deadlineTimer = null;
    this.entry = null; // the chat's registry entry as of the last connection attempt (hostTerminal)
    this.started = null; // {address, at}: the host this connection started last (address null while hc run is out)
    this.welcome = null;
    this.connects = 0;
    // Start a host when none runs: on open, and after Restart. Once a host
    // answered, its going away shows "host stopped" instead (main.js).
    this.autoStart = true;
  }

  // Start a host when none runs (after Restart, or the old host of a replacement ended).
  // A start already under way is not reset: it stays pending (startPending).
  restart() {
    this.startFailed = false;
    this.autoStart = true;
    this.attempt = 0;
  }

  /** The chat's host terminal (the registry's, as of the last connection attempt), while it runs; null otherwise. */
  hostTerminal() {
    return registeredHost(this.entry);
  }

  /** Whether a host this connection started may still become the chat's (not in the registry or terminals() yet). */
  startPending() {
    const s = this.started;
    if (!s) return false;
    const age = Date.now() - s.at;
    if (age < START_GRACE) return true;
    const runs = !s.address || terminals().some((t) => t.address === s.address && t.state === "live" && runsHost(t));
    return runs && age < START_MAX;
  }

  set(status, error, cx) {
    if (this.status === status && this.error === error) return;
    this.status = status;
    this.error = error ?? null;
    this.o.onChange?.(cx);
  }

  start(cx) {
    cx.spawn(async (cx) => {
      while (!this.closed) {
        try {
          await this.once(cx);
        } catch (e) {
          this.o.log?.(`connection: ${message(e)}`);
          if (!this.closed) this.set(this.connects ? "reconnecting" : "connecting", message(e), cx);
        }
        this.failPending("disconnected");
        if (this.closed) return;
        await cx.sleep(this.startingUp() ? 100 : BACKOFF[Math.min(this.attempt++, BACKOFF.length - 1)]);
      }
    });
    // Requests time out independently; only an unanswered silent WS sweep retires its link.
    this.deadlineTimer = cx.timer.every(1000, () => {
      if (this.closed) return;
      const now = Date.now();
      for (const [id, p] of this.pending) {
        if (now > p.deadline) {
          this.pending.delete(id);
          p.reject(new Error(`${p.op}: no reply from the host`));
          // The local attachment sweep is a liveness signal only when its WebSocket stayed silent.
          if (p.op === "sweep_attachments" && p.link === this.link && p.link?.kind === "websocket"
            && this.inboundSeq === p.inboundSeq) this.resync();
        }
      }
    });
  }

  // First open of this chat, waiting for its tab or for the host just started to register: poll
  // fast, the wait is short and the backoff is for a host that is really down.
  startingUp() {
    if (this.connects || this.closed) return false;
    if (this.started) return Date.now() - this.started.at < 4000;
    return !this.o.attachOnly && this.autoStart && !this.startFailed && !this.o.place?.();
  }

  // One connection attempt and, when it works, its whole read loop.
  async once(cx) {
    const entry = await readRegistry(this.o.chat);
    this.entry = entry;
    if (!entry?.port || !entry?.pid) {
      await this.ensureHost(cx, entry);
      return;
    }
    let link;
    try {
      link = await openLink(entry);
    } catch (e) {
      await this.ensureHost(cx, entry);
      return;
    }
    this.link = link;
    this.inboundSeq = 0;
    const retired = deferred();
    this.cancelRead = retired.resolve;
    try {
      // Retiring the connection wakes this wait even when the transport read never settles.
      await Promise.race([this.#receive(link, entry, cx), retired.promise]);
    } finally {
      this.#retireLink(link);
      if (!this.closed) this.set("reconnecting", null, cx);
    }
  }

  async #receive(link, entry, cx) {
    await link.send({ t: "hello", v: 1, token: entry.token, client: "mod" });
    if (this.link !== link || this.closed) return;
    let welcomed = false;
    while (this.link === link && !this.closed) {
      const texts = await link.next();
      if (this.link !== link || this.closed || texts === null) break;
      const recs = [];
      for (const text of texts) {
        try {
          recs.push(JSON.parse(text));
        } catch {
          this.o.log?.(`bad record: ${text.slice(0, 200)}`);
        }
      }
      this.inboundSeq += recs.length;
      for (const rec of recs) {
        if (rec.t === "welcome") {
          welcomed = true;
          this.welcome = rec;
          this.connects++;
          this.attempt = 0;
          this.autoStart = false;
          this.set("connected", null, cx);
        } else if (rec.t === "res") {
          const p = this.pending.get(rec.id);
          if (p) {
            this.pending.delete(rec.id);
            if (rec.ok) p.resolve(rec.data ?? {});
            else p.reject(new NotTaken(rec.error ?? "failed"));
          }
        }
        if (welcomed && rec.t !== "ping") this.o.onRecord(rec, cx); // ping: the host's keepalive
      }
      if (recs.length) this.o.onFlush?.(cx);
    }
    if (!welcomed) {
      // A wrong token (a newer host wrote the registry) closes without a reply.
      this.o.log?.("closed before welcome");
    }
  }

  #retireLink(link) {
    if (!link || this.link !== link) return;
    this.link = null;
    const cancelRead = this.cancelRead;
    this.cancelRead = null;
    cancelRead?.();
    link.close();
  }

  // No host answered: start one, unless the registry's host still runs (it may
  // be starting, or between clients) or the one we started may not be in yet.
  // Two starts at once can still happen (two windows on one core): the host
  // refuses to be a chat's second (host/claim.ts), so this only saves a process.
  async ensureHost(cx, entry) {
    // A sub-agent's chat only attaches: its host is the parent's to start and end.
    if (this.o.attachOnly) {
      if (this.hostTerminal()) this.set(this.connects ? "reconnecting" : "starting", null, cx);
      else this.set("stopped", "The sub-agent ended", cx);
      return;
    }
    // A start that failed stays failed (its error shown) until Retry (restart).
    if (this.startFailed) return;
    if (this.hostTerminal() || this.startPending()) {
      this.set(this.connects ? "reconnecting" : "starting", null, cx);
      return;
    }
    this.started = null;
    if (!this.autoStart) {
      this.set("stopped", "The chat's host stopped", cx);
      return;
    }
    const place = this.o.place?.();
    if (!place) {
      this.set("connecting", "waiting for the chat's tab", cx);
      return;
    }
    const started = (this.started = { address: null, at: Date.now() });
    this.set("starting", null, cx);
    const cfg = await readConfig();
    // The chat's agent: its props, else what the registry recorded (a reopened chat keeps it).
    const provider = this.o.provider ?? entry?.provider ?? DEFAULT_PROVIDER;
    this.provider = provider;
    const host = cfg.host;
    const agent = cfg.agent(provider);
    if (!host) {
      this.started = null;
      this.startFailed = true;
      this.set("failed", `mods/${MOD}/config.json has no "host"`, cx);
      return;
    }
    const injected = typeof this.o.hostEnv === "function" ? await this.o.hostEnv() : this.o.hostEnv;
    const env = { ...agent.env, ...(injected ?? {}) };
    if (provider === "codex") env.HERDR_CHAT_CODEX_ASYNC_QUESTIONS = "1";
    if (cfg.node) env.HERDR_CHAT_NODE = cfg.node;
    const savedSession = this.o.session ?? entry?.sessionFile ?? null;
    const session = await resolvedSessionFile(provider, savedSession);
    const args = [
      // No --name: the registry and the herdr-chat.chat label identify it, and
      // Herdr's toasts then show the title the host sets (OSC 0). No herdr.*
      // labels yet: the app would adopt it as a visible pane. The chat adds
      // its pane, hidden, to the layout document, then labels it (main.js
      // keepHostHidden). --keep: the core keeps it, as adoption would.
      "run", "--bg", "--json", "--keep", "--no-parent", "--cwd", this.o.cwd,
      "--label", `herdr-chat.chat=${this.o.chat}`, "--label", "herdr-chat.role=host",
      "--", ...hostArgv(cfg, host, Object.entries(env).map(([k, v]) => `${k}=${v}`)), "serve", "--chat", this.o.chat, "--cwd", this.o.cwd, "--state-dir", stateDir(), "--app-home", appHome(), "--provider", provider,
      ...(session ? ["--session", session] : []),
      // A Pi TUI this chat takes over: the host waits for its pid, then uses its model and
      // thinking (only while that pid lives: a later restart of the chat ignores them).
      ...(session && this.o.handOver?.pid ? ["--after-pid", String(this.o.handOver.pid),
        ...(this.o.handOver.model ? ["--model", this.o.handOver.model] : []),
        ...(this.o.handOver.thinking ? ["--thinking", this.o.handOver.thinking] : [])] : []),
      // The agent's command and arguments (readConfig).
      ...(agent.command ? [`--${provider}`, agent.command] : []),
      ...(agent.args.length ? ["--", ...agent.args] : []),
    ];
    const r = await hc(args);
    this.o.log?.(`hc run host: code ${r.code} ${r.stdout.trim()} ${r.stderr.trim()}`);
    if (r.code !== 0) {
      if (this.started === started) this.started = null;
      this.startFailed = true;
      this.set("failed", startError((r.stderr || r.stdout).trim(), this.o.cwd), cx);
      return;
    }
    try {
      started.address = JSON.parse(r.stdout).address ?? null;
    } catch {}
    if (!started.address) started.at = Date.now(); // no address to watch: the grace from now
  }

  req(op, args = {}, { timeout = 30000 } = {}) {
    const link = this.link;
    if (!link || this.status !== "connected") return Promise.reject(new NotTaken("not connected to the host"));
    const id = `m${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const pending = { resolve, reject, op, deadline: Date.now() + timeout };
      if (op === "sweep_attachments") Object.assign(pending, { link, inboundSeq: this.inboundSeq });
      this.pending.set(id, pending);
      Promise.resolve(link.send({ t: "req", id, op, ...args })).catch((e) => {
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  failPending(why) {
    for (const [, p] of this.pending) p.reject(new Error(why));
    this.pending.clear();
  }

  resync() {
    this.#retireLink(this.link);
  }

  close() {
    this.closed = true;
    this.deadlineTimer?.cancel();
    this.deadlineTimer = null;
    this.resync();
    this.failPending("connection closed");
  }
}
