// Opt-in autonomous delegation (ADR-0004).
//
// A top-level Chat owns one of these while it lives. It is the client-side hard
// gate between a Primary Agent's local `herdr-delegate` CLI and the Chat's real
// DelegationController: a per-Chat file mailbox under the app's chat state
// directory, a synchronous request/response contract, and purely in-memory
// opt-in/budget state that resets to off whenever the Chat restarts.
//
// Pure ESM: no herdr imports. The chat mod injects its filesystem primitives,
// the provider registry lookup and the controller; tests inject real `node:fs`
// and a fake host adapter, so the mailbox, the CLI and the controller are the
// same production path.

import { randomUUID } from "crypto";

import {
  composeOutgoingMessage,
  quoteChipFromDelegationRun,
  quoteChipFromReply,
} from "./delegation.js";

export const AUTONOMOUS_MAX_DEPTH = 1;
export const AUTONOMOUS_DEFAULTS = { maxPerTurn: 2, maxConcurrent: 2, maxPerChat: 10 };
export const AUTONOMOUS_SKILL_RELATIVE = ".agents/skills/agent-delegation/SKILL.md";
export const GATE_FILE = "gate.json";
export const ENVELOPE = {
  on: ["[[herdr:auto-delegate:on]]", "[[/herdr:auto-delegate:on]]"],
  off: ["[[herdr:auto-delegate:off]]", "[[/herdr:auto-delegate:off]]"],
};
export const PREVIEW_MAX = 160;
const TERMINAL = new Set(["completed", "stopped", "failed"]);
// Quote Chips cite completed work only: a stopped run has no result to hand on.
const QUOTABLE = new Set(["completed", "failed"]);

export class DelegationError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "DelegationError";
    this.code = code;
  }
}

// The four variables a top-level Chat's primary host receives. Delegated
// Session hosts never call this: structural depth 1 at the process boundary.
export function delegationEnv({ chatId, token, cli, stateDir }) {
  return {
    HERDR_CHAT_ID: String(chatId),
    HERDR_CHAT_DELEGATE_DIR: `${stateDir}/delegation-ipc/${chatId}`,
    HERDR_CHAT_DELEGATE_TOKEN: String(token),
    HERDR_CHAT_DELEGATE_CLI: String(cli),
  };
}

const envelopePattern = (marker) => {
  const [open, close] = ENVELOPE[marker];
  return new RegExp(`${escapeRegExp(open)}[\\s\\S]*?${escapeRegExp(close)}\\s*`, "g");
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Strip the one-shot activation/revocation directives from a rendered or
// re-editable message: only the person's own words stay visible.
export function stripClientEnvelopes(text) {
  const source = String(text ?? "");
  if (!source.includes("[[herdr:auto-delegate:")) return source;
  return source
    .replace(envelopePattern("on"), "")
    .replace(envelopePattern("off"), "")
    .replace(/\n{3,}/g, "\n\n")
    .trimStart()
    .trimEnd();
}

// The render-path form: leave ordinary strings untouched, fold only envelopes.
export function foldClientEnvelopes(text) {
  return typeof text === "string" && text.includes("[[herdr:auto-delegate:") ? stripClientEnvelopes(text) : text;
}

export function buildActivationEnvelope({ skill = "", providers = [], cli }) {
  const installed = providers.length ? providers.join(", ") : "(none detected)";
  const guidance = String(skill ?? "").replace(/\s+$/, "");
  const lines = [
    ENVELOPE.on[0],
    "Autonomous delegation is enabled for this Chat. It is an explicit opt-in exemption from the default manual-only delegation rule; the passive inbound boundary never changes.",
    "",
    "Use your own judgement on whether, when, and which installed provider to delegate a background subtask to (for example, parallel independent work, a second opinion, or a provider better suited to a subtask). Handle straightforward requests directly without delegating unnecessarily.",
    "",
    `Local CLI (its absolute path is in $HERDR_CHAT_DELEGATE_CLI): ${cli}`,
    "- `\"$HERDR_CHAT_DELEGATE_CLI\" dispatch --provider <provider> --instruction \"<task>\" [--quote <ref> ...]` starts a fresh background Delegated Session and returns immediately (with `sessionId` and `runId`).",
    "- `\"$HERDR_CHAT_DELEGATE_CLI\" dispatch --session <sessionId> --instruction \"<task>\" [--quote <ref> ...]` continues an idle, unpromoted Delegated Session you started in this Chat and updates its card in place.",
    "- `\"$HERDR_CHAT_DELEGATE_CLI\" list-sessions` lists your continuable Delegated Sessions in this Chat.",
    "- `\"$HERDR_CHAT_DELEGATE_CLI\" list-quotes` returns recent quotable references (bounded metadata, no full bodies).",
    "Quote references: `last_reply`, `last_run`, `reply:<itemId>`, `run:<runId>`. A request with any unresolved reference launches nothing.",
    "Manual `@agent` delegation, your Composer draft and Quote Chip tray are never touched by this bridge. Completed runs never return to you automatically.",
    "",
    `Installed providers: ${installed}`,
  ];
  if (guidance.trim()) {
    lines.push(
      "",
      "Additional delegation guidance (SKILL.md):",
      "```markdown",
      guidance,
      "```",
    );
  }
  lines.push(ENVELOPE.on[1]);
  return lines.join("\n");
}

export function buildRevocationEnvelope() {
  return [
    ENVELOPE.off[0],
    "Autonomous delegation is now disabled for this Chat. Do not invoke `herdr-delegate` in this turn or any later turn until the person enables it again.",
    ENVELOPE.off[1],
  ].join("\n");
}

export function previewText(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1)}…` : text;
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

// Positive integers only: zero, negative, fractional, Infinity and NaN all fall
// back to the conservative default, so settings can never mean "unlimited".
export function resolveLimits(settings = {}) {
  // One documented shape: `{ "autoDelegation": { "maxPerTurn": 2, ... } }`.
  const source = settings?.autoDelegation ?? {};
  return {
    maxPerTurn: positiveInteger(source.maxPerTurn, AUTONOMOUS_DEFAULTS.maxPerTurn),
    maxConcurrent: positiveInteger(source.maxConcurrent, AUTONOMOUS_DEFAULTS.maxConcurrent),
    maxPerChat: positiveInteger(source.maxPerChat, AUTONOMOUS_DEFAULTS.maxPerChat),
  };
}

function terminal(status) {
  return TERMINAL.has(status);
}

function errorText(error) {
  if (typeof error === "string") return error;
  if (error && typeof error.message === "string") return error.message;
  return String(error ?? "");
}

// The coordinator. `io` is {read, write, list, unlink, mkdir} (all async).
// `readSkill` defaults to reading `skillPath`; `settings` is an async getter.
export class AutonomousDelegation {
  constructor({
    chatId,
    dir,
    stateDir,
    token,
    cli,
    controller,
    store = null,
    io,
    skillPath,
    settings = async () => ({}),
    now = Date.now,
    onChange = () => {},
    onNotice = () => {},
    log = () => {},
  }) {
    this.chatId = chatId;
    this.dir = dir;
    this.stateDir = stateDir ?? dir.split("/delegation-ipc/")[0];
    this.requestsDir = `${dir}/requests`;
    this.responsesDir = `${dir}/responses`;
    this.gatePath = `${dir}/${GATE_FILE}`;
    this.token = token || randomUUID().replace(/-/g, "");
    this.cli = cli;
    this.controller = controller;
    this.store = store;
    this.io = io;
    this.skillPath = skillPath;
    this.settings = settings;
    this.now = now;
    this.onChange = onChange;
    this.onNotice = onNotice;
    this.log = log;

    this.enabled = false;
    this.pendingActivation = null;
    this.pendingRevocation = false;
    this.turnCount = 0;
    this.chatCount = 0;
    this.active = 0;
    this.admitted = new Map();
    this.ownedSessions = new Set();
    this.notices = [];
    this.providers = [];
    this.lastLimits = { ...AUTONOMOUS_DEFAULTS };
    this.seen = new Set();
    this.watch = null;
    this.stopped = false;
    this.looping = false;
    this.ready = this.#init();
  }

  async #init() {
    await this.io.mkdir(this.requestsDir);
    await this.io.mkdir(this.responsesDir);
    // Herdr mod reloads and reconnections keep the token the live primary host
    // was started with; a restart keeps the token too but always starts off.
    const gate = await this.#readGate();
    if (gate?.chatId === this.chatId && typeof gate.token === "string" && gate.token) this.token = gate.token;
    await this.#writeGate(false);
    await this.#clearStaleRequests();
    await this.limits();
    return this;
  }

  async #readGate() {
    try {
      const text = await this.io.read(this.gatePath);
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  async #writeGate(enabled) {
    const text = JSON.stringify({ v: 1, chatId: this.chatId, token: this.token, enabled, updatedAt: this.now() }) + "\n";
    // One serial chain for gate.json: enable/disable/startup never interleave.
    this.gateWrite = (this.gateWrite ?? Promise.resolve()).catch(() => {}).then(async () => {
      try {
        await this.io.write(this.gatePath, text);
      } catch (error) {
        this.log(`autonomous delegation: could not write gate.json: ${errorText(error)}`);
      }
    });
    await this.gateWrite;
  }

  async #cliPath() {
    if (typeof this.cli === "function") this.cli = await this.cli();
    return typeof this.cli === "string" ? this.cli : "";
  }

  async #clearStaleRequests() {
    for (const name of await this.io.list(this.requestsDir)) {
      if (!name.endsWith(".json")) continue;
      await this.io.unlink(`${this.requestsDir}/${name}`);
    }
  }

  async env() {
    await this.ready;
    const cli = await this.#cliPath();
    return delegationEnv({ chatId: this.chatId, token: this.token, cli, stateDir: this.stateDir });
  }

  isEnabled() {
    return this.enabled;
  }

  async limits() {
    this.lastLimits = resolveLimits(await this.settings());
    return this.lastLimits;
  }

  // A synchronous view for the footer: no settings I/O per frame.
  snapshot() {
    const limits = this.lastLimits;
    return {
      enabled: this.enabled,
      remaining: Math.max(0, limits.maxPerChat - this.chatCount),
      max: limits.maxPerChat,
      perTurn: this.turnCount,
      concurrent: this.active,
      perChat: this.chatCount,
    };
  }

  async budget() {
    const limits = await this.limits();
    return {
      maxDepth: AUTONOMOUS_MAX_DEPTH,
      maxPerTurn: limits.maxPerTurn,
      maxConcurrent: limits.maxConcurrent,
      maxPerChat: limits.maxPerChat,
      perTurn: this.turnCount,
      concurrent: this.active,
      perChat: this.chatCount,
      remainingPerTurn: Math.max(0, limits.maxPerTurn - this.turnCount),
      remainingPerChat: Math.max(0, limits.maxPerChat - this.chatCount),
      enabled: this.enabled,
    };
  }

  async #readOptionalSkill() {
    if (!this.skillPath) return "";
    try {
      const text = await this.io.read(this.skillPath);
      return typeof text === "string" && text.trim() ? text : "";
    } catch {
      return "";
    }
  }

  // Turn on without restarting the primary host. Built-in CLI instructions
  // are always injected on the next user message; an optional global SKILL.md
  // is appended as extra guidance if present.
  async enable() {
    if (this.enabled) return { ok: true, enabled: true };
    await this.ready;
    const skill = await this.#readOptionalSkill();
    this.providers = await this.controller.providers().catch(() => this.providers);
    await this.#cliPath();
    await this.limits();
    this.enabled = true;
    this.pendingActivation = { skill };
    this.pendingRevocation = false;
    // A deliberate re-grant starts a fresh per-Chat window.
    this.chatCount = 0;
    await this.#writeGate(true);
    this.onChange();
    return { ok: true, enabled: true };
  }

  // Turn off: gate first (fast fail for the CLI), cancel the folder watch, and
  // queue one folded revocation notice on the next user message.
  async disable({ reason = "manual" } = {}) {
    if (!this.enabled) return { ok: true, enabled: false };
    this.enabled = false;
    this.pendingActivation = null;
    this.pendingRevocation = reason !== "shutdown";
    this.cancelWatch();
    await this.#writeGate(false);
    this.onChange();
    return { ok: true, enabled: false, reason };
  }

  // `/new` or `/resume`: a new primary conversation gets a fresh per-Chat
  // window, while the opt-in toggle stays exactly as the person left it.
  resetChatWindow() {
    this.turnCount = 0;
    this.chatCount = 0;
    // Live runs still own their concurrent slots: their terminal transition
    // releases them, even if the primary scope changed underneath them.
    this.onChange();
  }

  // A new user message to the Primary Agent resets the per-turn window and
  // releases the one-shot envelope. Synchronous: the cached provider list and
  // skill body were captured when the toggle turned on.
  takeTurnEnvelope() {
    this.turnCount = 0;
    if (this.pendingActivation) {
      const { skill } = this.pendingActivation;
      this.pendingActivation = null;
      this.pendingRevocation = false;
      return buildActivationEnvelope({ skill, providers: this.providers, cli: this.cli });
    }
    if (this.pendingRevocation) {
      this.pendingRevocation = false;
      return buildRevocationEnvelope();
    }
    return "";
  }

  // A failed send must not swallow the one-shot directive: the send path
  // snapshots, consumes, and restores on a NotTaken rejection.
  checkpointEnvelope() {
    return { activation: this.pendingActivation, revocation: this.pendingRevocation, turnCount: this.turnCount };
  }

  restoreEnvelope(snapshot) {
    if (!snapshot) return;
    this.pendingActivation = snapshot.activation;
    this.pendingRevocation = snapshot.revocation;
    this.turnCount = snapshot.turnCount;
  }

  // The Primary Agent switched conversations (/new, /resume): budgets reset,
  // old warnings disappear, and an enabled Chat re-arms the activation envelope
  // so the new conversation's Primary Agent receives the capability prompt.
  async sessionChanged() {
    this.resetChatWindow();
    this.ownedSessions.clear();
    this.notices = [];
    if (this.enabled) {
      const skill = await this.#readOptionalSkill();
      this.pendingActivation = { skill };
      this.pendingRevocation = false;
    }
    this.onChange();
  }

  // DelegationController.setPrimarySession() retires the leaving scope and
  // replaces controller.runs: admitted runs that no longer exist there can
  // never reach a terminal transition, so release their concurrent slots.
  reapRuns(runs = this.controller?.runs ?? []) {
    if (!this.admitted.size) return;
    const live = new Set(runs.map((run) => run.id));
    let changed = false;
    for (const [runId, info] of this.admitted) {
      if (info.settled || live.has(runId)) continue;
      info.settled = true;
      this.active = Math.max(0, this.active - 1);
      changed = true;
    }
    if (changed) this.onChange();
  }

  // Closing the Chat: stop watching and write gate.json disabled so a late CLI
  // fails in milliseconds instead of hanging on its response timeout.
  async shutdown() {
    this.stop();
    if (this.enabled) await this.disable({ reason: "shutdown" });
    else await this.#writeGate(false);
  }

  timelineNotices() {
    return this.notices.slice();
  }

  #notice(text, level = "warning") {
    const notice = {
      id: `auto-${this.now()}-${this.notices.length + 1}`,
      kind: "notice",
      source: "delegation",
      level,
      text: String(text),
      ts: this.now(),
    };
    this.notices.push(notice);
    this.onNotice(notice, this.notices);
    this.onChange();
    return notice;
  }

  // Keep the concurrent slot truthful: a run that reaches a terminal state
  // releases capacity, while per-turn and per-Chat counts are retained (failed
  // or user-stopped runs must not fuel retry loops).
  syncRuns(runs = this.controller?.runs ?? []) {
    if (!this.admitted.size) return;
    const byId = new Map(runs.map((run) => [run.id, run]));
    let changed = false;
    for (const [runId, info] of this.admitted) {
      if (info.settled) continue;
      const run = byId.get(runId);
      if (!run || !terminal(run.status)) continue;
      info.settled = true;
      this.active = Math.max(0, this.active - 1);
      changed = true;
    }
    if (changed) this.onChange();
  }

  cancelWatch() {
    try {
      this.watch?.cancel?.();
    } catch {}
    this.watch = null;
  }

  stop() {
    this.stopped = true;
    this.cancelWatch();
  }

  // The request loop: one folder watch while enabled with a low-overhead poll
  // fallback for watch reclamation. Disabling cancels the watch immediately, so
  // an off Chat holds zero watch slots and this resolves.
  async run({ watchFolder, sleep = async () => {} } = {}) {
    if (this.looping) return;
    this.looping = true;
    this.stopped = false;
    try {
      await this.poll();
      while (this.enabled && !this.stopped) {
        try {
          const watch = watchFolder?.(this.requestsDir);
          this.watch = watch;
          if (watch) await Promise.race([watch, sleep(1500).then(() => [])]);
          else await sleep(1500);
        } catch {
          await sleep(300);
        } finally {
          // A poll-fallback win must release its pending watch, not leak one
          // every interval; cancel() is safe after settlement too.
          try { this.watch?.cancel?.(); } catch {}
          this.watch = null;
        }
        if (!this.enabled || this.stopped) break;
        await this.poll();
      }
    } finally {
      this.looping = false;
    }
  }

  // Read every pending atomic request file, answer it, then remove it. Requests
  // are processed once per id even if the person's filesystem lags behind.
  async poll() {
    const names = await this.io.list(this.requestsDir).catch(() => []);
    for (const name of [...names].sort()) {
      if (!name.endsWith(".json")) continue;
      const file = `${this.requestsDir}/${name}`;
      let request = null;
      try {
        const text = await this.io.read(file);
        request = text ? JSON.parse(text) : null;
      } catch {
        request = null;
      }
      if (!request || typeof request !== "object") {
        await this.io.unlink(file);
        continue;
      }
      if (this.seen.has(request.id)) {
        await this.io.unlink(file);
        continue;
      }
      const response = await this.handle(request);
      this.seen.add(request.id);
      try {
        await this.io.write(`${this.responsesDir}/${request.id}.json`, JSON.stringify(response) + "\n");
      } catch {}
      await this.io.unlink(file);
    }
  }

  async handle(request) {
    const id = typeof request?.id === "string" ? request.id : "unknown";
    try {
      await this.ready;
      if (request?.token !== this.token) throw new DelegationError("unauthorized", "The delegation token does not belong to this Chat's primary host");
      if (!this.enabled) throw new DelegationError("delegation_disabled", "Autonomous delegation is off for this Chat");
      if (request.action === "list-quotes") return { id, ok: true, ...this.listQuotes() };
      if (request.action === "list-sessions") return { id, ok: true, ...this.listSessions() };
      if (request.action === "dispatch") return { id, ok: true, ...(await this.dispatch(request.payload ?? {})) };
      throw new DelegationError("unknown_action", `Unknown herdr-delegate action: ${request.action}`);
    } catch (error) {
      return { id, ok: false, error: { code: error?.code ?? "failed", message: errorText(error) } };
    }
  }

  async dispatch(payload = {}) {
    if (!this.enabled) throw new DelegationError("delegation_disabled", "Autonomous delegation is off for this Chat");
    const rawSession = payload.sessionId ?? (payload.target?.kind === "session" ? payload.target.id ?? payload.target.sessionId : null);
    const sessionId = typeof rawSession === "string" ? rawSession.trim() : "";
    const provider = typeof payload.provider === "string" ? payload.provider.trim() : "";
    const isSessionTarget = Boolean(sessionId) || payload.kind === "session" || payload.target?.kind === "session";
    if (isSessionTarget && !sessionId) {
      throw new DelegationError("invalid_target", "Continuing a Delegated Session requires --session <sessionId>");
    }
    if (sessionId && provider) {
      throw new DelegationError("invalid_target", "Pass either --provider (new session) or --session (continue existing session), not both");
    }

    let expectedProvider = provider;
    if (sessionId) {
      if (!this.#owned(sessionId)) {
        throw new DelegationError("invalid_target", "Autonomous delegation can only continue an open, unpromoted Delegated Session started autonomously in this Chat");
      }
      const state = this.controller.sessionState?.(sessionId) ?? null;
      if (!state || state.status !== "open" || state.promoted) {
        throw new DelegationError("invalid_target", `Delegated Session ${sessionId} is closed, promoted, or unavailable`);
      }
      const busy = (this.controller.runs ?? []).some((run) => run.sessionId === sessionId && !terminal(run.status));
      if (busy) {
        throw new DelegationError("session_busy", `Delegated Session ${state.label} (${sessionId}) is currently busy; wait until it settles before continuing it`);
      }
      if (!state.terminal && !state.resumable) {
        throw new DelegationError("invalid_target", `Delegated Session ${state.label} (${sessionId}) has no live host or saved conversation to resume`);
      }
      expectedProvider = state.provider;
    } else {
      const installed = await this.controller.providers();
      if (!provider || !installed.includes(provider)) {
        throw new DelegationError("invalid_provider", `Unknown or uninstalled provider: ${provider || "(none)"}`);
      }
    }

    const instruction = typeof payload.instruction === "string" ? payload.instruction : "";
    if (!instruction.trim()) throw new DelegationError("invalid_instruction", "A Delegation Run needs an instruction");
    const refs = normalizeQuoteRefs(payload.quotes);
    const limits = await this.limits();
    if (this.turnCount >= limits.maxPerTurn) {
      throw this.#reject("budget_per_turn", `This turn already dispatched ${limits.maxPerTurn} autonomous Delegation Runs`);
    }
    if (this.active >= limits.maxConcurrent) {
      throw this.#reject("budget_concurrent", `${limits.maxConcurrent} autonomous Delegation Runs are already active`);
    }
    if (this.chatCount >= limits.maxPerChat) {
      const error = this.#reject("budget_per_chat", `This Chat already dispatched ${limits.maxPerChat} autonomous Delegation Runs`);
      await this.disable({ reason: "circuit-breaker" });
      throw error;
    }
    // References resolve before a run exists and before any quota is deducted:
    // one bad reference fails the whole call closed.
    const chips = this.resolveQuoteRefs(refs);

    this.turnCount += 1;
    this.chatCount += 1;
    this.active += 1;
    const text = composeOutgoingMessage(instruction, chips);
    const anchorItemId = this.latestAnchor();
    const before = this.controller.runs.length;
    let pending;
    const rollback = () => {
      this.turnCount -= 1;
      this.chatCount -= 1;
      this.active -= 1;
    };
    const request = sessionId
      ? { sessionId, text, images: [], mode: "auto", ...(anchorItemId ? { anchorItemId } : {}) }
      : { provider, text, images: [], mode: "auto", autonomous: true, ...(anchorItemId ? { anchorItemId } : {}) };
    try {
      pending = this.controller.dispatch(request);
    } catch (error) {
      rollback();
      throw error;
    }
    // A closed controller can reject asynchronously before appending a run: only
    // a run appended at exactly `before` is this call's own new Delegation Run.
    Promise.resolve(pending).catch((error) => this.#notice(`Autonomous Delegation Run failed to start: ${errorText(error)}`, "error"));
    const run = this.controller.runs[before];
    const matched = sessionId ? run?.sessionId === sessionId : run?.provider === expectedProvider;
    if (this.controller.runs.length !== before + 1 || !run || !matched) {
      rollback();
      throw new DelegationError("failed", "The Delegation Run could not be created");
    }
    this.admitted.set(run.id, { settled: false });
    if (!sessionId && run.sessionId) this.ownedSessions.add(run.sessionId);
    // Background work: never await cold host startup or run completion here.
    return { runId: run.id, sessionId: run.sessionId, provider: run.provider, label: run.label, status: "starting" };
  }

  // A session this Chat's Primary Agent may continue: one it started in this
  // live window, or one the sidecar restored as autonomous (a mod reload or a
  // restart). A manual `@agent` session carries no marker and is never owned.
  #owned(sessionId) {
    if (this.ownedSessions.has(sessionId)) return true;
    return this.controller.sessionState?.(sessionId)?.autonomous === true;
  }

  // Every continuable autonomous session id: the live window's plus any the
  // restored scope marked autonomous.
  #ownedIds() {
    const ids = new Set(this.ownedSessions);
    for (const [id, session] of this.controller.sessions ?? []) {
      if (session.autonomous === true) ids.add(id);
    }
    return ids;
  }

  #reject(code, reason) {
    const error = new DelegationError(code, reason);
    this.#notice(`Autonomous delegation limit reached · ${reason}`, "warning");
    return error;
  }

  resolveQuoteRefs(refs) {
    const chips = [];
    const ids = new Set();
    for (const ref of refs) {
      const chip = this.resolveQuoteRef(ref);
      if (ids.has(chip.id)) continue;
      ids.add(chip.id);
      chips.push(chip);
    }
    return chips;
  }

  resolveQuoteRef(ref) {
    if (typeof ref !== "string") {
      throw new DelegationError("invalid_quote", "Quote references must be reference strings, not inline { label, text } payloads");
    }
    const text = ref.trim();
    if (!text) throw new DelegationError("invalid_quote", "An empty Quote Chip reference is not allowed");
    if (text.startsWith("{")) {
      throw new DelegationError("invalid_quote", "Agent-authored inline { label, text } Quote Chips are not allowed: pass a reference");
    }
    if (text === "last_reply") {
      const item = this.newestReply();
      if (!item) throw new DelegationError("unknown_quote_ref", "There is no finalized Primary Agent reply to quote yet");
      return quoteChipFromReply(item);
    }
    if (text === "last_run") {
      const run = this.newestTerminalRun();
      if (!run) throw new DelegationError("unknown_quote_ref", "There is no terminal Delegation Run with output to quote yet");
      return quoteChipFromDelegationRun(run);
    }
    const match = /^(reply|run):(.+)$/.exec(text);
    if (!match) throw new DelegationError("unknown_quote_ref", `Unknown Quote Chip reference: ${text}`);
    const [, kind, id] = match;
    if (kind === "reply") {
      const item = (this.store?.items ?? []).find((it) => it.id === id);
      if (!isFinalizedReply(item)) throw new DelegationError("unknown_quote_ref", `No finalized Primary Agent reply with id ${id}`);
      return quoteChipFromReply(item);
    }
    const run = (this.controller.runs ?? []).find((candidate) => candidate.id === id);
    if (!run) throw new DelegationError("unknown_quote_ref", `No Delegation Run with id ${id}`);
    if (!terminal(run.status)) throw new DelegationError("run_not_completed", `Delegation Run ${id} is still ${run.status}`);
    if (!QUOTABLE.has(run.status) || (!run.result && !run.error)) {
      throw new DelegationError("unknown_quote_ref", `Delegation Run ${id} has no completed output to quote`);
    }
    return quoteChipFromDelegationRun(run);
  }

  newestReply() {
    const items = this.store?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) if (isFinalizedReply(items[i])) return items[i];
    return null;
  }

  newestTerminalRun() {
    const runs = this.controller.runById ? [...this.controller.runById.values()] : (this.controller.runs ?? []);
    for (let i = runs.length - 1; i >= 0; i--) {
      const run = runs[i];
      if (QUOTABLE.has(run.status) && (run.result || run.error)) return run;
    }
    return null;
  }

  // Read-only, zero quota: autonomous-created, open, unpromoted sessions in this Chat.
  listSessions() {
    const sessions = [];
    const runs = this.controller.runs ?? [];
    for (const sessionId of this.#ownedIds()) {
      const state = this.controller.sessionState?.(sessionId) ?? null;
      if (!state || state.status !== "open" || state.promoted) continue;
      if (!state.terminal && !state.resumable) continue;
      const mine = runs.filter((run) => run.sessionId === sessionId);
      const latest = mine.at(-1) ?? null;
      const busy = mine.some((run) => !terminal(run.status));
      sessions.push({
        sessionId,
        provider: state.provider,
        label: state.label,
        busy,
        turns: mine.length,
        lastStatus: latest?.status ?? null,
        preview: previewText(latest?.result || latest?.error || latest?.text || ""),
      });
    }
    return { sessions };
  }

  // Read-only, zero quota: bounded metadata and short previews only.
  listQuotes() {
    const quotes = [];
    const items = this.store?.items ?? [];
    for (let i = items.length - 1; i >= 0 && quotes.filter((q) => q.source === "Primary Agent").length < 10; i--) {
      const item = items[i];
      if (!isFinalizedReply(item)) continue;
      quotes.push({ ref: `reply:${item.id}`, source: "Primary Agent", label: "reply", preview: previewText(item.text) });
    }
    const runs = this.controller.runs ?? [];
    let seen = 0;
    for (let i = runs.length - 1; i >= 0 && seen < 10; i--) {
      const run = runs[i];
      if (!QUOTABLE.has(run.status) || (!run.result && !run.error)) continue;
      seen += 1;
      quotes.push({ ref: `run:${run.id}`, source: "Delegation Run", label: run.label, status: run.status, preview: previewText(run.result || run.error) });
    }
    return { quotes };
  }

  latestAnchor() {
    const items = this.store?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (!it.parent && it.kind !== "notice") return it.id;
    }
    return null;
  }
}

function isFinalizedReply(item) {
  return Boolean(item && item.kind === "assistant" && !item.streaming && String(item.text ?? "").trim());
}

function normalizeQuoteRefs(quotes) {
  if (quotes == null) return [];
  return Array.isArray(quotes) ? quotes : [quotes];
}
