import { randomUUID } from "crypto";
import * as turnEvents from "./turn-events.js";

const TERMINAL = new Set(["completed", "stopped", "failed"]);
const STATUSES = new Set(["starting", "running", "completed", "stopped", "failed"]);

// ---- Quote Chips ------------------------------------------------------------
//
// A Quote Chip is one explicit piece of context the person attaches in the
// composer: a finalized Primary Agent reply, or a completed Delegation Run's
// result. Delegation Runs never push their output into the Primary Agent on
// their own; only a person clicking Quote / Quote back creates one of these.
// Attached chips travel as structured blocks beside the person's instruction so
// the timeline can stay compact.

export const QUOTE_HEADER = "--- Quote · ";
export const QUOTE_FOOTER = "--- End Quote ---";

export function quoteChipLabel(chip) {
  return `${chip.source} · ${chip.label}`;
}

function quoteText(value) {
  if (typeof value === "string") return value.replace(/\s+$/, "");
  if (value == null) return "";
  return JSON.stringify(value, null, 2);
}

export function normalizeQuoteChip(chip) {
  const source = chip?.source === "Delegation Run" ? "Delegation Run" : "Primary Agent";
  const label = String(chip?.label ?? (source === "Delegation Run" ? "result" : "reply")).trim() || "result";
  return {
    id: String(chip?.id ?? `${source === "Delegation Run" ? "run" : "reply"}:${label}`),
    source,
    label,
    text: quoteText(chip?.text),
  };
}

function replyLabel(text) {
  const first = String(text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  if (!first) return "reply";
  return `reply · ${first.length > 48 ? `${first.slice(0, 48)}…` : first}`;
}

export function quoteChipFromReply(item) {
  const text = item?.text ?? "";
  return normalizeQuoteChip({
    id: `reply:${item?.id ?? "message"}`,
    source: "Primary Agent",
    label: replyLabel(text),
    text,
  });
}

export function quoteChipFromDelegationRun(run) {
  return normalizeQuoteChip({
    id: `run:${run?.id ?? "delegation"}`,
    source: "Delegation Run",
    label: String(run?.label ?? run?.provider ?? "result"),
    text: quoteText(run?.result) || quoteText(run?.error),
  });
}

// A quoted body may itself contain a delimiter line; escape it so the block
// boundaries stay unambiguous, and restore it when reading the block back.
function escapeQuoteBody(text) {
  return String(text ?? "").replace(/^(--- Quote · .*? ---|--- End Quote ---)$/gm, "\\$1");
}

function unescapeQuoteBody(text) {
  return String(text ?? "").replace(/^\\(--- Quote · .*? ---|--- End Quote ---)$/gm, "$1");
}

export function serializeQuoteChip(chip) {
  return `${QUOTE_HEADER}${chip.source} · ${chip.label} ---\n${escapeQuoteBody(chip.text)}\n${QUOTE_FOOTER}`;
}

export function serializeQuoteChips(chips = []) {
  return chips.map(serializeQuoteChip).join("\n\n");
}

export function composeOutgoingMessage(instruction, chips = []) {
  const body = String(instruction ?? "").replace(/\s+$/, "");
  const context = serializeQuoteChips((chips ?? []).map(normalizeQuoteChip));
  if (!context) return body;
  // The instruction stays first so the host still reads a leading `/skill`
  // command; the quoted context follows as its structured block.
  return body ? `${body}\n\n${context}` : context;
}

export function parseQuotedMessage(text) {
  const source = String(text ?? "");
  const quotes = [];
  const re = /^--- Quote · (.*?) · (.*?) ---\n([\s\S]*?)\n--- End Quote ---$/gm;
  let rest = "";
  let at = 0;
  for (const match of source.matchAll(re)) {
    rest += source.slice(at, match.index);
    at = match.index + match[0].length;
    quotes.push(normalizeQuoteChip({ id: `parsed:${quotes.length}`, source: match[1], label: match[2], text: unescapeQuoteBody(match[3]) }));
  }
  rest += source.slice(at);
  return { quotes, instruction: quotes.length ? rest.trim() : source };
}

// ---- Approvals --------------------------------------------------------------
//
// A Delegated Session's host blocks on `state.dialog` while it needs the person.
// A permission request can be answered right in the Delegation Run card (the
// card asks through `DelegationController.answer`); every other dialog
// (questions, input, editor, select, confirm) is answered in the Peek dialog.

const PERMISSION_KINDS = new Set(["allow", "allow_always", "deny", "other"]);

function answerChoice(choice) {
  const kind = PERMISSION_KINDS.has(choice?.kind) ? choice.kind : "other";
  return {
    id: String(choice?.id ?? ""),
    kind,
    label: String(choice?.label ?? choice?.id ?? "Choose"),
    ...(choice?.description ? { description: String(choice.description) } : {}),
  };
}

// The tool a permission is about, as the card reads it: the command about to run
// or the change about to land. The host's own detail (its type, plan, …) travels
// with it; only the two fields a card renders are normalized.
function permissionTool(tool) {
  if (!tool || typeof tool !== "object") return null;
  const detail = tool.detail && typeof tool.detail === "object" ? tool.detail : {};
  const name = typeof tool.name === "string" && tool.name.trim() ? tool.name : null;
  const command = typeof detail.command === "string" && detail.command.trim() ? detail.command : null;
  const diff = typeof detail.diff === "string" && detail.diff.trim() ? detail.diff : null;
  const diffLines = Array.isArray(detail.diffLines) && detail.diffLines.length ? detail.diffLines : null;
  if (!name && !command && !diff && !diffLines) return null;
  return {
    ...(name ? { name } : {}),
    detail: { ...detail, ...(command ? { command } : {}), ...(diff ? { diff } : {}), ...(diffLines ? { diffLines } : {}) },
  };
}

// The permission dialog a host is blocked on, as a card needs it: the question,
// the tool it is about (its command or diff), and the choices its host accepts.
// Null for any other dialog method.
export function permissionDialog(dialog) {
  if (!dialog || dialog.method !== "permission") return null;
  const choices = (dialog.choices ?? []).map(answerChoice).filter((choice) => choice.id);
  if (!choices.length) return null;
  const tool = permissionTool(dialog.tool);
  return {
    id: String(dialog.id),
    title: String(dialog.title ?? ""),
    message: typeof dialog.message === "string" ? dialog.message : "",
    ...(tool ? { tool } : {}),
    choices,
  };
}

// Any dialog a host waits on, as the timeline needs it to point at Peek.
export function waitingDialog(dialog) {
  if (!dialog) return null;
  return { id: String(dialog.id), method: String(dialog.method ?? "input"), title: String(dialog.title ?? "") };
}

// Which Delegated Session each Chat's DelegationController owns, so a Peek
// dialog (a separate view) can mark its session promoted on the parent's
// controller: promotion detaches it from the parent Chat's close cleanup.
const controllers = new Map();

export function markDelegationPromoted(sessionId) {
  const controller = controllers.get(sessionId);
  return controller ? controller.markPromoted(sessionId) : false;
}

function errorText(error) {
  if (typeof error === "string") return error;
  if (error && typeof error.message === "string") return error.message;
  return String(error);
}

// Dialogs are compared whole: a host may rewrite the same dialog id's question
// or choices, and the card must follow. Both shapes are built here with a fixed
// key order, so their JSON is a stable signature.
const sameDialog = (a, b) => (a ? JSON.stringify(a) : null) === (b ? JSON.stringify(b) : null);

function abortError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

// One Delegated Session per provider target, kept warm while the parent Chat
// lives. A session owns the adapter host and the ordered Delegation Runs
// dispatched into it; runs stay in the parent timeline after the session closes
// so completed snapshots survive an explicit Close.
//
// `persist` (a DelegationSidecar, sidecar.js) is optional: while set, the
// controller mirrors its Delegated Session descriptors and Delegation Run
// snapshots into the sidecar scoped to the Chat's primary session file, and
// restores them when a scope opens. Restored sessions start cold (`host: null`)
// and lazily relaunch their host from the saved native session file on demand.
export class DelegationController {
  constructor({ installedProviders, startHost, reattachRun = null, isRunActive = null, now = Date.now, onChange = () => {}, onRecipientSettled = () => {}, openTab = null, persist = null, latestAnchor = null }) {
    this.installedProviders = installedProviders;
    this.startHost = startHost;
    this.reattachRun = reattachRun;
    this.isRunActive = isRunActive;
    this.now = now;
    this.onChange = onChange;
    this.onRecipientSettled = onRecipientSettled;
    this.openTab = openTab;
    this.persist = persist;
    // Where the Primary Chat's newest top-level item sits right now: a Peek turn
    // appended to the timeline anchors there. Optional so a controller without a
    // view keeps restoring its session-level anchor.
    this.latestAnchor = latestAnchor;
    this.runs = [];
    this.runById = new Map();
    this.settledRunIds = new Set();
    this.discardedRunIds = new Set();
    this.sessions = new Map();
    this.sessionOrder = [];
    this.nextByProvider = new Map();
    this.providersPromise = null;
    this.closed = false;
    this.closePromise = null;
    // The Primary Agent's native session file: the scope every run belongs to.
    // Null until the host writes it (a brand-new conversation), when the
    // in-memory runs are buffered and bound to the first file that appears.
    this.primarySessionFile = null;
    this.scopeReady = false;
    this.scopeSwitch = null;
    this.rewinding = false;
    this.rewindApplying = false;
  }

  // Installed providers are static for the process: cache the first successful
  // lookup so `@` keystrokes never re-read config or probe agents; a failed
  // lookup clears itself so the next keystroke retries.
  async providers() {
    this.providersPromise ??= this.installedProviders().catch((error) => {
      this.providersPromise = null;
      throw error;
    });
    return await this.providersPromise;
  }

  // Open (unclosed) Delegated Sessions created in this Chat, ordered by
  // provider then sequential number. Other Chats own their own controller, so
  // this list can never leak sessions from another tab. A restored session with
  // no saved native session file cannot be continued, so it is not an @ target.
  openSessions() {
    return this.sessionOrder
      .filter((session) => session.status === "open" && !session.promoted && !this.#unresumableCold(session))
      .map(({ id, provider, ordinal, label }) => ({ id, provider, ordinal, label }))
      .sort((a, b) => a.provider.localeCompare(b.provider) || a.ordinal - b.ordinal);
  }

  // A restored session starts cold and can only be relaunched from its saved
  // native session file. Without one there is nothing to resume, so Peek, ↗ Tab
  // and `@agent` refuse instead of silently starting an empty conversation.
  #unresumableCold(session) {
    return Boolean(session.restored) && !session.host && !session.starting && !session.sessionFile;
  }

  // The warm host of a session, dropping it when its client or terminal already
  // went away: a dead address must never be handed to Peek or a prompt.
  #aliveHost(session) {
    const host = session?.host;
    if (!host) return null;
    if (host.isAlive?.() === false) {
      this.#hostGone(session);
      return null;
    }
    return host;
  }

  // A host exited on its own (bye, exited phase, lost connection): forget every
  // handle into it so Peek / promotion / the next run lazily relaunch a fresh
  // host on the session's saved native session file. Stale approvals go too.
  #hostGone(session) {
    if (!session || session.retired || session.status !== "open") return;
    session.host = null;
    session.starting = null;
    session.dialog = null;
    session.waiting = null;
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (!run) continue;
      run.dialog = null;
      run.waiting = null;
    }
    this.onChange(this.runs);
  }

  // The leading `@` targets: existing Delegated Sessions first, then installed
  // providers that each start a new one.
  async targets() {
    const sessions = this.openSessions().map(({ id, provider, label }) => ({ kind: "session", id, provider, label }));
    const providers = (await this.providers()).map((provider) => ({ kind: "provider", provider }));
    return [...sessions, ...providers];
  }

  session(id) {
    const session = this.sessions.get(id);
    return session && session.status === "open" ? { id: session.id, provider: session.provider, ordinal: session.ordinal, label: session.label } : null;
  }

  // Resolve a queue recipient before reserving a send. Creating a provider
  // target is explicit so editing a queued item never creates a session.
  resolveRecipient(input = {}, { create = false } = {}) {
    if (this.rewinding) return null;
    const target = input.target ?? (input.kind ? input : null);
    const sessionId = input.sessionId ?? null;
    const provider = input.provider ?? null;
    const autonomous = input.autonomous === true;
    const requested = target ?? (sessionId ? { kind: "session", id: sessionId } : provider ? { kind: "provider", provider } : null);
    let session = null;
    if (requested?.kind === "session") {
      session = this.sessions.get(requested.id ?? requested.sessionId);
      if (!session || session.status !== "open" || session.promoted || this.#unresumableCold(session)) return null;
    } else if (requested?.kind === "provider" && requested.provider && create) {
      session = this.#newSession(requested.provider, { autonomous });
    }
    return session ? {
      recipientId: `delegated:${session.id}`,
      target: { kind: "session", id: session.id, sessionId: session.id, provider: session.provider, label: session.label },
      sessionId: session.id,
      provider: session.provider,
      label: session.label,
    } : null;
  }

  recipientState(recipientId) {
    const sessionId = typeof recipientId === "string" && recipientId.startsWith("delegated:")
      ? recipientId.slice("delegated:".length) : null;
    const session = sessionId ? this.sessions.get(sessionId) : null;
    const host = this.#aliveHost(session);
    const state = host?.store?.state;
    const capabilities = host?.getCapabilities?.() ?? state?.capabilities ?? {};
    const activity = turnEvents.activity(state);
    const waiting = Boolean(session?.dialog || session?.waiting || state?.waiting || activity.waiting);
    const busy = Boolean(session?.starting || activity.busy
      || (session?.runIds ?? []).some((id) => {
        const run = this.runById.get(id);
        return run && !TERMINAL.has(run.status) && !run.dialog && !run.waiting;
      }));
    return { busy, waiting, capabilities: { steer: capabilities.steer === true } };
  }

  #notifyRecipientSettled(run, status) {
    if (!run || !TERMINAL.has(status) || run.steered || this.settledRunIds.has(run.id)) return;
    this.settledRunIds.add(run.id);
    this.onRecipientSettled({
      recipientId: `delegated:${run.sessionId}`,
      runId: run.id,
      status,
      ...(run.external ? { external: true } : {}),
    });
  }

  // What a card and the Peek dialog need to know about one Delegated Session:
  // where its warm host listens, whether it still waits on the person, and
  // whether a cold (restored or closed-then-restarted) session can be resumed
  // from its saved native session file.
  sessionState(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const host = session.host && session.host.isAlive?.() !== false ? session.host : null;
    return {
      id: session.id,
      provider: session.provider,
      label: session.label,
      status: session.status,
      promoted: session.promoted,
      sessionFile: session.sessionFile ?? null,
      resumable: session.status === "open" && !session.promoted && Boolean(session.sessionFile),
      // The person's Close ended the session for good, but its saved native
      // conversation is still on disk: the card can reopen it (Peek with
      // `reopenClosed`). A closed session without a file has nothing to reopen.
      reopenable: session.status === "closed" && Boolean(session.sessionFile),
      // Whether the Primary Agent started this session autonomously (ADR-0004).
      // Persisted in the sidecar so a Chat reload recognizes its own sessions.
      autonomous: session.autonomous === true,
      // A promoted session's conversation lives in its own tab: the last address
      // it held stays named so Open tab still points there.
      terminal: host?.address ?? (session.promoted ? session.promotedTerminal ?? null : null),
      // Approvals belong to a live host: without one nothing can answer them.
      dialog: host ? session.dialog : null,
      waiting: host ? session.waiting : null,
    };
  }

  // Where to attach a Peek dialog: the warm host's terminal, so the dialog
  // reads the same continuous history the next Delegation Run continues. A cold
  // session is lazily relaunched on its saved session file first.
  //
  // A session the person Closed stays closed by default (an old card is only a
  // snapshot). `reopenClosed: true` — the card's Reopen — brings it back as an
  // open, resumable session on its saved native conversation.
  async peek(id, { reopenClosed = false } = {}) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const wasClosed = session.status === "closed";
    if (wasClosed) {
      if (!reopenClosed || !session.sessionFile) return null;
      this.#reopen(session);
    }
    if (session.status !== "open") return null;
    // A promoted session lives in its own Chat tab, which owns its host. Peek
    // only reports where that conversation is so the caller can focus it.
    if (session.promoted) {
      return {
        chat: session.id,
        provider: session.provider,
        terminal: this.#aliveHost(session)?.address ?? session.promotedTerminal ?? null,
        label: session.label,
        sessionFile: session.sessionFile ?? null,
        reason: "promoted",
      };
    }
    if (!this.#aliveHost(session)) {
      if (!session.sessionFile) return { chat: session.id, provider: session.provider, terminal: null, reason: "unresumable" };
      try {
        await this.#hostFor(session);
      } catch {
        // Reopening a Closed card failed before its host came up: keep it
        // closed instead of leaving a dead session open in `@` and the sidecar.
        if (wasClosed) this.#rollbackReopen(session);
        return { chat: session.id, provider: session.provider, terminal: null, reason: "failed" };
      }
      // The card now has a live terminal: let it and the sidebar redraw.
      this.onChange(this.runs);
    }
    const terminal = this.#aliveHost(session)?.address ?? null;
    return { chat: session.id, provider: session.provider, terminal };
  }

  // Answer the permission request a Delegated Session's host blocks on, over the
  // host's dialog-answer protocol. The host clears `state.dialog` itself.
  async answer(id, { choice, message } = {}) {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Unknown Delegated Session: ${id}`);
    if (session.status !== "open") throw abortError("The Delegated Session is closed");
    const dialog = session.dialog;
    if (!dialog) throw new Error("The Delegated Session is not waiting for approval");
    const picked = dialog.choices.find((candidate) => candidate.id === choice);
    if (!picked) throw new Error(`Unknown approval choice: ${choice}`);
    const host = session.host;
    if (!host) throw new Error("The Delegated Session has no running host");
    const reason = typeof message === "string" ? message.trim() : "";
    await host.answer({ dialog: dialog.id, choice: picked.id, ...(reason ? { message: reason } : {}) });
    return true;
  }

  // Promote a Delegated Session into an independent Chat tab: its host stays
  // underneath its parent (closing the tab leaves it running), and `promoted`
  // detaches it from the parent Chat's close cleanup and from the `@` list.
  // A cold session is lazily relaunched on its saved session file first: the
  // tab attaches to that very host, so its restored history stays continuous.
  async promote(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "open") return { ok: false, reason: "closed" };
    if (session.promoted) return { ok: false, reason: "promoted" };
    if (!this.#aliveHost(session)) {
      if (!session.sessionFile) return { ok: false, reason: "unresumable" };
      try {
        await this.#hostFor(session);
      } catch {
        return { ok: false, reason: "failed" };
      }
    }
    const terminal = this.#aliveHost(session)?.address ?? null;
    if (!terminal) return { ok: false, reason: "starting" };
    const wasPromoted = session.promoted;
    session.promoted = true;
    this.onChange(this.runs);
    this.#persist();
    try {
      await this.openTab({ chat: session.id, terminal, provider: session.provider, label: session.label });
    } catch (error) {
      session.promoted = wasPromoted;
      this.onChange(this.runs);
      this.#persist();
      throw error;
    }
    // The tab has its own client on that host now: the parent disconnects the
    // one it started, so no frame of the session's turns mirrors back into this
    // Chat while its host keeps running for the tab.
    this.#releasePromoted(session);
    this.onChange(this.runs);
    return { ok: true, chat: session.id, terminal, provider: session.provider };
  }

  // Reopen a promoted Delegated Session's tab. The tab is usually still there
  // (or its pansless host still runs); if the tab was closed and the host with
  // it, this relaunches one host on the saved native session file so the tab
  // opens onto the same conversation again.
  async reopenPromoted(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "open") return { ok: false, reason: "closed" };
    if (!session.promoted) return { ok: false, reason: "unpromoted" };
    let host = this.#aliveHost(session);
    if (!host) {
      if (!session.sessionFile) return { ok: false, reason: "unresumable" };
      try {
        host = await this.#hostFor(session);
      } catch {
        return { ok: false, reason: "failed" };
      }
      this.onChange(this.runs);
    }
    const terminal = host.address ?? null;
    if (!terminal) return { ok: false, reason: "starting" };
    return { ok: true, chat: session.id, terminal, provider: session.provider, label: session.label };
  }

  // A promoted session lives in its own Chat tab, which owns its host: promotion
  // detaches it from this Chat completely. When the parent lets go (a scope
  // switch or its own close) it only disconnects the client it started; the
  // tab's host is never the parent's to end and no turn of it is mirrored back.
  #releasePromoted(session) {
    if (!session?.promoted) return;
    const host = session.host;
    // The address the tab now owns, kept only so Peek / Open tab can still name
    // that conversation; this Chat holds no client into it any more.
    if (host?.address) session.promotedTerminal = host.address;
    session.host = null;
    session.dialog = null;
    session.waiting = null;
    try { host?.close?.(); } catch {}
  }

  #newSession(provider, { autonomous = false } = {}) {
    const ordinal = (this.nextByProvider.get(provider) ?? 0) + 1;
    this.nextByProvider.set(provider, ordinal);
    const id = `s-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const label = `${provider} #${ordinal}`;
    const session = {
      id, provider, ordinal, label,
      status: "open", promoted: false, sessionFile: null,
      autonomous: autonomous === true,
      host: null, starting: null, runIds: [],
      dialog: null, waiting: null,
    };
    this.sessions.set(id, session);
    this.sessionOrder.push(session);
    controllers.set(id, this);
    this.#persist();
    return session;
  }

  #hostFor(session) {
    if (this.rewinding) return Promise.reject(abortError("The Primary Chat is rewinding its Delegation Runs"));
    if (session.retired) return Promise.reject(abortError("The Delegated Session is hibernating with its Chat"));
    if (this.#aliveHost(session)) return Promise.resolve(session.host);
    if (session.starting) return session.starting.then((host) => host ?? this.#hostFor(session));
    if (this.closed) return Promise.reject(new Error("Delegation controller is closed"));
    const starting = session.starting = (async () => {
      const host = await this.startHost({
        id: session.id,
        provider: session.provider,
        label: session.label,
        // Continue the agent's own native conversation when the session was
        // restored (or already saved once): the host resumes that exact file.
        sessionFile: session.sessionFile ?? null,
        onUpdate: (update, runId) => this.#applyUpdate(session, update, runId),
      });
      if (session.starting === starting) session.starting = null;
      if (this.closed || session.retired || session.status !== "open") {
        // A host that arrives while the view is detaching for a reload stays
        // warm for the new build to reattach; a real Close shuts it down.
        if (this.detachedForReload && !session.retired && session.status === "open") {
          session.host = host;
          throw abortError("The Delegated Session is detaching for a reload");
        }
        await this.#shutdownHost(host);
        throw abortError("The Delegated Session closed before the task was sent");
      }
      session.host = host;
      return host;
    })().catch((error) => {
      if (session.starting === starting) session.starting = null;
      throw error;
    });
    return starting;
  }

  // Dispatch a Delegation Run: to a new Delegated Session (`provider`) or to an
  // existing one (`sessionId`). Enter sends `mode: "auto"` (steer while the
  // session runs); Alt+Enter sends `mode: "followUp"` (queued after this turn).
  // `anchorItemId` is the Primary Agent's newest top-level item at dispatch:
  // the sidecar restores this run exactly after it, whatever the clocks did.
  // `autonomous` marks a session the Primary Agent started through the opt-in
  // bridge (ADR-0004): the marker follows the session into the sidecar so a Chat
  // reload can keep continuing its own sessions and still never a manual one.
  async dispatch({ provider, sessionId, target, text, images = [], mode = "auto", anchorItemId = null, autonomous = false, runId = null }) {
    if (this.closed) throw new Error("Delegation controller is closed");
    if (this.rewinding) throw abortError("The Primary Chat is rewinding its Delegation Runs");
    const requestedRunId = typeof runId === "string" ? runId.trim() : "";
    if (requestedRunId && this.discardedRunIds.has(requestedRunId)) {
      throw new Error("That Delegation Run id was removed by Primary Chat rewind");
    }
    const requested = target ?? (sessionId ? { kind: "session", id: sessionId } : { kind: "provider", provider });
    const resolved = this.resolveRecipient({ target: requested, autonomous }, { create: requested.kind === "provider" });
    if (!resolved) {
      if (requested.kind === "session") {
        const existing = this.sessions.get(requested.id ?? requested.sessionId);
        if (!existing) throw new Error(`Unknown Delegated Session: ${requested.id ?? requested.sessionId}`);
        if (existing.status !== "open") throw abortError("The Delegated Session is closed");
        throw new Error("That Delegated Session has no saved conversation to resume yet");
      }
      if (!requested.provider) throw new Error("A new task needs a provider");
      throw new Error("The provider could not create a Delegated Session");
    }
    const session = this.sessions.get(resolved.sessionId);

    const ts = this.now();
    const callerRunId = typeof runId === "string" && runId.trim() ? runId.trim() : null;
    const id = callerRunId ?? `c-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (this.runById.has(id)) throw new Error(`Delegation Run already exists: ${id}`);
    const priorRunIds = session.runIds.slice();
    const run = {
      id, ts, sessionId: session.id, provider: session.provider, label: session.label,
      text, images, imageCount: images.length, mode, status: "starting", progress: null, result: null, error: null,
      anchorItemId: typeof anchorItemId === "string" && anchorItemId ? anchorItemId : null,
      terminal: null, dialog: null, waiting: null, sessionClosed: false,
      external: false, steered: false, streamText: null, processItems: [], lastEventAt: null, model: null, durationMs: null,
      terminalAt: null,
      stopRequested: false, stopPromise: null,
    };
    this.runs.push(run);
    this.runById.set(id, run);
    session.runIds.push(id);
    this.onChange(this.runs);
    this.#persist();

    try {
      const host = await this.#hostFor(session);
      run.terminal = host.address ?? null;
      if (run.stopRequested) {
        await this.#stopRun(session, run);
        throw abortError("Delegation stopped before sending");
      }
      const data = await host.send({ runId: id, text, images, mode });
      const acknowledgement = turnEvents.acknowledgement(data?.disposition, mode, { accepted: true });
      // A rejected/unaccepted steer must leave the prior run intact. Supersede
      // it only after the host took this prompt, and never for a queued turn.
      if (acknowledgement.supersedes) {
        this.#settleSuperseded(session, priorRunIds);
      }
      if (run.status === "starting") {
        this.#setStatus(run, acknowledgement.status);
      }
      return run;
    } catch (error) {
      if (error?.name === "AbortError") {
        // A user Stop or a closed Chat before the prompt was sent: never a failure card.
        this.#setStatus(run, "stopped");
        this.#reapSessionWithoutHost(session, { preserve: Boolean(callerRunId) });
        throw error;
      }
      if (run.stopRequested) {
        this.#setStatus(run, "stopped");
        this.#reapSessionWithoutHost(session, { preserve: Boolean(callerRunId) });
        throw abortError("Delegation stopped while the host was starting");
      }
      this.#updateRun(run, { status: "failed", error });
      this.#reapSessionWithoutHost(session, { preserve: Boolean(callerRunId) });
      throw error;
    }
  }

  // A brand-new Delegated Session that never got a warm host has nothing to
  // continue: retire it instead of leaving a ghost in `@` and openSessions().
  #reapSessionWithoutHost(session, { preserve = false } = {}) {
    if (preserve) return;
    if (!session || session.host || session.status !== "open") return;
    // A session hibernating with its Chat or scope is open by definition: its
    // host stopping is not the person closing it.
    if (session.retired) return;
    const reusable = session.runIds.some((id) => {
      const run = this.runById.get(id);
      return run && (run.status === "running" || run.status === "completed");
    });
    if (reusable) return;
    session.status = "closed";
    this.#release(session);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (run) run.sessionClosed = true;
    }
    this.onChange(this.runs);
    this.#persist();
  }

  // A closed session owes nothing to the cross-view promotion registry: the
  // parent Chat can no longer be told to detach it.
  #release(session) {
    if (controllers.get(session.id) === this) controllers.delete(session.id);
  }

  // Enter while a Delegated Session works steers it: every turn still in flight
  // is superseded by the prompt just sent. Its partial streamed text and answer
  // are dropped so the stop reads like any other Stop, and `steered` tells the
  // timeline to label it instead of hinting at a reply that never came.
  #settleSuperseded(session, runIds = session.runIds) {
    for (const id of runIds) {
      const run = this.runById.get(id);
      if (!run || TERMINAL.has(run.status)) continue;
      // A turn waiting on the person is not superseded: its approval must stay
      // answerable, and the host decides what to do with the new prompt.
      if (run.dialog || run.waiting) continue;
      // A queued Alt+Enter follow-up is its own turn: steering supersedes only
      // the turn actually working (or an Enter prompt still on its way to it).
      if (run.status === "starting" && run.mode !== "auto") continue;
      run.steered = true;
      this.#markStopped(run);
    }
  }

  // A stopped turn keeps no half-streamed text and no answer: an abort looks the
  // same in memory, in the sidecar and after a restart.
  #markStopped(run) {
    run.status = "stopped";
    run.terminalAt = this.now();
    run.result = turnEvents.terminalResult("stopped", { steered: run.steered, result: run.result, streamText: run.streamText });
    run.streamText = null;
    this.#clearDialogs(run);
  }

  #latestRun(session) {
    for (let i = session.runIds.length - 1; i >= 0; i--) {
      const run = this.runById.get(session.runIds[i]);
      if (run && !TERMINAL.has(run.status)) return run;
    }
    return null;
  }

  #applyUpdate(session, update = {}, runId = null) {
    if (this.rewindApplying) return;
    if (session.retired) return; // its scope left memory; its host is going away
    // A promoted session belongs to its own tab: a frame still queued from the
    // client this Chat released never becomes a card here again.
    if (session.promoted) return;
    const eventRunId = typeof runId === "string" && runId
      ? runId
      : typeof update.runId === "string" && update.runId ? update.runId : null;
    const externalStart = update.externalTurn === "start";
    if (eventRunId && this.discardedRunIds.has(eventRunId)) return;
    if (eventRunId && !externalStart && !this.runById.has(eventRunId)) return;
    // The host went away: no card may keep pointing at its dead address or ask
    // an approval nobody can answer any more.
    if (update.hostExited) this.#hostGone(session);
    // The delegated host reports the agent's own native session file as soon as
    // its snapshot carries one: it is what a later cold relaunch resumes.
    if (Object.hasOwn(update, "sessionFile")) this.#setSessionFile(session, update.sessionFile);
    if (Object.hasOwn(update, "dialog")) this.#setDialog(session, update.dialog);
    // A turn the person started in the Peek dialog: the parent Chat's card for
    // this session records it as a new Delegation Run, so its state follows.
    // Its text, progress and terminal are taken once here; no second pass.
    if (update.externalTurn === "start") {
      this.#startExternalRun(session, update);
      return;
    }
    const run = (eventRunId && this.runById.get(eventRunId)) || this.#latestRun(session);
    if (!run) return;
    this.#updateRun(run, update);
  }

  // Track a Peek-started turn exactly like a dispatched one: the session's card
  // moves Completed → Working again, and its result becomes the new Quote back.
  #startExternalRun(session, update) {
    // A promoted session's Peek turns belong to its own tab, which mirrors
    // nothing back into the Chat it was delegated from.
    if (session.promoted) return null;
    // A host state switch typed in Peek is not a conversation turn.
    if (/^\/(?:compact|new|clear|reset|resume|init)\b/i.test(String(update.text ?? "").trim())) return null;
    const id = typeof update.runId === "string" && update.runId ? update.runId : `c-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const existing = this.runById.get(id);
    if (existing) return existing;
    const run = {
      id, ts: this.now(), sessionId: session.id, provider: session.provider, label: session.label,
      text: String(update.text ?? ""), images: [], imageCount: 0, mode: "auto", status: "running",
      progress: update.progress ?? null, result: null, error: null,
      // The turn lands where the person is reading now (see #externalAnchor).
      anchorItemId: this.#externalAnchor(session),
      terminal: session.host?.address ?? null, dialog: null, waiting: null, sessionClosed: false,
      external: true, steered: false, streamText: null,
      processItems: Array.isArray(update.processItems) ? update.processItems : [],
      lastEventAt: Number.isFinite(update.lastEventAt) ? update.lastEventAt : null,
      blocks: null, model: null, durationMs: null, terminalAt: null,
      stopRequested: false, stopPromise: null,
    };
    this.runs.push(run);
    this.runById.set(id, run);
    session.runIds.push(id);
    this.onChange(this.runs);
    this.#persist();
    return run;
  }

  // A turn the person starts in the Peek dialog lands where they are reading
  // now, not at the session's first card: the parent Chat supplies its newest
  // top-level anchor. A view that cannot say (or an older controller) keeps the
  // first run's anchor, which is where a session-level card was anchored before.
  #externalAnchor(session) {
    const latest = typeof this.latestAnchor === "function" ? this.latestAnchor() : null;
    if (typeof latest === "string" && latest) return latest;
    const first = session.runIds.length ? this.runById.get(session.runIds[0]) : null;
    return first?.anchorItemId ?? null;
  }

  #setSessionFile(session, sessionFile) {
    const next = typeof sessionFile === "string" && sessionFile ? sessionFile : null;
    if (!next || session.sessionFile === next) return;
    session.sessionFile = next;
    this.#persist();
  }

  #setStatus(run, status) {
    if (TERMINAL.has(run.status) || run.status === status) return;
    if (status === "stopped") this.#markStopped(run);
    else {
      run.status = status;
      if (TERMINAL.has(status)) run.terminalAt = this.now();
      if (TERMINAL.has(status)) this.#clearDialogs(run);
    }
    this.onChange(this.runs);
    this.#persist();
    this.#notifyRecipientSettled(run, status);
  }

  // A run that reached a terminal state answers nothing any more: clearing its
  // dialog keeps a stopped or failed card from sitting on "Needs you" forever.
  #clearDialogs(run) {
    run.dialog = null;
    run.waiting = null;
    // Nothing of that session runs any more: no card may still answer a dialog.
    const session = this.sessions.get(run.sessionId);
    if (session && !this.#latestRun(session)) {
      session.dialog = null;
      session.waiting = null;
    }
  }

  // The card a host's dialog belongs to: the run it is serving, which is the
  // newest running one — a queued follow-up (Alt+Enter) is still `starting` and
  // must not take the approval away from the turn actually executing.
  #dialogTarget(session) {
    for (let i = session.runIds.length - 1; i >= 0; i--) {
      const run = this.runById.get(session.runIds[i]);
      if (run && run.status === "running") return run;
    }
    return this.#latestRun(session);
  }

  // Which Delegation Run card carries the host's dialog, and whether that card
  // can answer it inline (a permission request) or must point at Peek (any
  // other question). Only one card of a session is the one waiting.
  #setDialog(session, dialog) {
    const permission = permissionDialog(dialog);
    const waiting = permission ? { id: permission.id, method: "permission", title: permission.title } : waitingDialog(dialog);
    let changed = !sameDialog(session.dialog, permission) || !sameDialog(session.waiting, waiting);
    session.dialog = permission;
    session.waiting = waiting;
    const target = this.#dialogTarget(session);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (!run) continue;
      const mine = run === target ? permission : null;
      const pending = run === target ? waiting : null;
      if (sameDialog(run.dialog, mine) && sameDialog(run.waiting, pending)) continue;
      run.dialog = mine;
      run.waiting = pending;
      changed = true;
    }
    if (changed) this.onChange(this.runs);
  }

  #updateRun(run, update = {}) {
    if (TERMINAL.has(run.status)) return;
    let changed = false;
    let durable = false;
    if (update.promptItemId && !run.promptItemId) {
      run.promptItemId = update.promptItemId;
      durable = true;
    }
    // A Peek turn can start (working) before its user item arrives: adopt the
    // prompt text once it does so the card's summary stops being blank.
    if (Object.hasOwn(update, "text") && !run.text) {
      run.text = String(update.text ?? "");
      changed = true;
      durable = true;
    }
    if (Object.hasOwn(update, "progress")) {
      run.progress = update.progress;
      changed = true;
    }
    // The live streaming answer body, separate from the single-line progress
    // pulse. It changes on every host frame, so it is never written to the
    // sidecar: a restart reads the settled reply instead.
    if (Object.hasOwn(update, "streamText")) {
      const text = typeof update.streamText === "string" ? update.streamText : null;
      if (run.streamText !== text) {
        run.streamText = text;
        changed = true;
      }
    }
    // The provider item snapshot is a warm-session UI detail. It remains
    // turn-scoped in memory and never participates in the durable result.
    // `lastEventAt` is a display timestamp; callback order, not wall-clock time,
    // determines which full process snapshot is latest.
    const eventAt = Number.isFinite(update.lastEventAt) ? update.lastEventAt : null;
    if (Array.isArray(update.processItems)) {
      run.processItems = update.processItems;
      changed = true;
    }
    if (eventAt !== null && run.lastEventAt !== eventAt) {
      run.lastEventAt = eventAt;
      changed = true;
    }
    // Rich warm blocks (syntax-highlighted code, Mermaid) for a finished reply,
    // kept in memory only: a cold restore reads Markdown instead.
    if (Object.hasOwn(update, "blocks")) {
      const blocks = Array.isArray(update.blocks) && update.blocks.length ? update.blocks : null;
      if (run.blocks !== blocks) {
        run.blocks = blocks;
        changed = true;
      }
    }
    if (Object.hasOwn(update, "result")) {
      run.result = update.result;
      changed = true;
      durable = true;
    }
    if (Object.hasOwn(update, "error")) {
      run.error = errorText(update.error);
      changed = true;
      durable = true;
    }
    if (Object.hasOwn(update, "noFinalReply")) {
      run.noFinalReply = update.noFinalReply === true;
      changed = true;
      durable = true;
    }
    if (Object.hasOwn(update, "partial")) {
      run.partial = typeof update.partial === "string" ? update.partial : null;
      changed = true;
      durable = true;
    }
    // What a finished turn reports about itself: the model that answered and how
    // long its turn took. Both stay optional (older hosts never send them).
    if (Object.hasOwn(update, "model")) {
      const model = typeof update.model === "string" && update.model ? update.model : null;
      if (run.model !== model) {
        run.model = model;
        changed = true;
        durable = true;
      }
    }
    if (Object.hasOwn(update, "durationMs")) {
      const durationMs = Number.isFinite(update.durationMs) && update.durationMs >= 0 ? update.durationMs : null;
      if (run.durationMs !== durationMs) {
        run.durationMs = durationMs;
        changed = true;
        durable = true;
      }
    }
    const status = STATUSES.has(update.status) ? update.status : Object.hasOwn(update, "error") ? "failed" : null;
    if (status && run.status !== status) {
      if (status === "stopped") this.#markStopped(run);
      else {
        run.status = status;
        if (TERMINAL.has(status)) run.terminalAt = this.now();
        if (status === "failed") {
          run.result = turnEvents.terminalResult(status, { result: run.result, streamText: run.streamText });
          run.streamText = null;
        }
        if (TERMINAL.has(status)) this.#clearDialogs(run);
      }
      changed = true;
      durable = true;
      this.#notifyRecipientSettled(run, status);
    }
    if (changed) this.onChange(this.runs);
    if (durable) this.#persist();
  }

  async stop(id) {
    const run = this.runById.get(id);
    if (!run || TERMINAL.has(run.status)) return false;
    const session = this.sessions.get(run.sessionId);
    if (!session) return false;
    run.stopRequested = true;
    if (!session.host) return true; // dispatch settles it once the host arrives
    return this.#stopRun(session, run);
  }

  // Stop the running turn of a Delegated Session: its host aborts and every
  // pending run of that session records Stopped. The warm host stays alive.
  #stopRun(session, run) {
    if (run.stopPromise) return run.stopPromise;
    run.stopPromise = (async () => {
      try {
        await session.host.stop();
        for (const id of session.runIds) {
          const pending = this.runById.get(id);
          if (pending && !TERMINAL.has(pending.status)) this.#setStatus(pending, "stopped");
        }
        return true;
      } finally {
        run.stopPromise = null;
      }
    })();
    return run.stopPromise;
  }

  // The card's Close: shut this Delegated Session's host down, drop it from the
  // `@` list, and keep its Delegation Run snapshots in the timeline. A promoted
  // session lives on in its own tab: the parent Chat never ends it.
  async closeSession(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "open" || session.promoted) return false;
    await this.#shutdownSession(session);
    this.onChange(this.runs);
    this.#persist();
    return true;
  }

  // A promoted session becomes an independent tab and is detached from the
  // parent Chat's close cleanup. The Peek dialog's own ↗ Open as tab marks the
  // parent's controller through `markDelegationPromoted`.
  markPromoted(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "open") return false;
    if (!session.promoted) {
      session.promoted = true;
      this.onChange(this.runs);
      this.#persist();
    }
    return true;
  }

  // The card's Reopen on its own: a Closed Delegated Session becomes a cold,
  // open one again — back in `@`, its Runs no longer reading as closed — without
  // launching a host and without opening Peek. A closed session that saved no
  // native conversation has nothing to restore, so it stays a snapshot.
  reopenSession(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "closed" || !session.sessionFile) return false;
    this.#reopen(session);
    return true;
  }

  // Reopen a session the person Closed: it becomes an open, resumable session
  // again (its warm host is relaunched lazily on the saved native conversation).
  // Its runs stop reading as sessionClosed, so the card can show Peek / ↗ Tab.
  #reopen(session) {
    session.status = "open";
    session.retired = false;
    controllers.set(session.id, this);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (run) run.sessionClosed = false;
    }
    this.onChange(this.runs);
    this.#persist();
  }

  #rollbackReopen(session) {
    session.status = "closed";
    this.#release(session);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (run) run.sessionClosed = true;
    }
    this.onChange(this.runs);
    this.#persist();
  }

  // The person's explicit Close on a card: end the session for good. It leaves
  // the `@` list, its runs record `sessionClosed`, and a restart must not offer
  // to resume it.
  async #shutdownSession(session) {
    if (session.status === "closed") return;
    session.status = "closed";
    await this.#stopHost(session);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (!run) continue;
      run.sessionClosed = true;
      run.dialog = null;
      run.waiting = null;
      if (!TERMINAL.has(run.status)) this.#setStatus(run, "stopped");
    }
    this.#persist();
  }

  // The parent Chat closing, or its Primary Agent switching conversations
  // (/new, /resume): this controller goes away, but the Delegated Session itself
  // did not end by the person's choice. Stop its host and settle in-flight runs,
  // yet keep `status: "open"` and `sessionClosed: false`, so reopening the Chat
  // or switching back restores it as a resumable `@` target.
  async #suspendSession(session) {
    if (session.status !== "open") return;
    session.retired = true;
    await this.#stopHost(session);
    for (const id of session.runIds) {
      const run = this.runById.get(id);
      if (!run) continue;
      run.dialog = null;
      run.waiting = null;
      if (!TERMINAL.has(run.status)) this.#setStatus(run, "stopped");
    }
    this.#persist();
  }

  // Detach a session's warm host without ending the session: shared by explicit
  // Close and by hibernation. Waits for an in-flight start so no host survives.
  async #stopHost(session) {
    session.dialog = null;
    session.waiting = null;
    this.#release(session);
    const starting = session.starting;
    if (starting) await starting.catch(() => {});
    const host = session.host;
    session.host = null;
    if (host) await this.#shutdownHost(host);
  }

  async #shutdownHost(host) {
    try {
      if (typeof host.shutdown === "function") await host.shutdown();
      else await host.close?.();
    } catch {}
  }

  // ---- sidecar scope -----------------------------------------------------------

  // Prune Delegation Runs against the verified rewind time. Native item IDs can
  // be reconstructed on restart, so dispatch time is the fallback when an
  // anchor no longer matches. Missing timing evidence is not proof of safety.
  // An affected Delegated Session cannot be resumed: its native history may
  // contain the removed turn even when an earlier Run from it remains.
  async rewindPrimarySession(sessionFile, keptAnchorIds = new Set(), { cutTimestamp } = {}) {
    if (this.closed) throw new Error("Delegation controller is closed");
    if (this.rewinding) throw new Error("A Primary Chat rewind is already being applied");
    this.rewinding = true;
    try {
      if (this.scopeSwitch) await this.scopeSwitch.catch(() => {});
      const activeRun = this.runs.some((run) => !TERMINAL.has(run.status) || run.dialog || run.waiting || this.isRunActive?.(run));
      const activeSession = this.sessionOrder.some((session) => {
        if (session.status !== "open") return false;
        const state = this.recipientState(`delegated:${session.id}`);
        return Boolean(session.starting || state.busy || state.waiting);
      });
      if (activeRun || activeSession) {
        throw new Error("Wait for Delegation Runs and approvals to finish before rewinding the Primary Chat");
      }

      const retainedAnchors = keptAnchorIds instanceof Set
        ? keptAnchorIds
        : new Set(Array.isArray(keptAnchorIds) ? keptAnchorIds : []);
      const verifiedCut = Number.isFinite(cutTimestamp) && cutTimestamp >= 0 ? cutTimestamp : null;
      const isBeforeCut = (timestamp) => verifiedCut !== null && Number.isFinite(timestamp) && timestamp < verifiedCut;
      const removedRuns = this.runs.filter((run) => {
        const anchorRetained = typeof run.anchorItemId === "string" && retainedAnchors.has(run.anchorItemId);
        const completedBeforeCut = isBeforeCut(run.terminalAt);
        const startedBeforeCut = isBeforeCut(run.ts);
        return !(completedBeforeCut && (anchorRetained || startedBeforeCut));
      });
      const removedIds = new Set(removedRuns.map((run) => run.id));
      const affectedSessions = new Set(removedRuns.map((run) => run.sessionId));
      const removedSessions = new Set();
      const hostsToStop = [];
      this.rewindApplying = true;

      this.runs = this.runs.filter((run) => !removedIds.has(run.id));
      for (const run of removedRuns) {
        this.runById.delete(run.id);
        this.settledRunIds.delete(run.id);
        this.discardedRunIds.add(run.id);
      }
      for (const session of this.sessionOrder) {
        if (!affectedSessions.has(session.id)) continue;
        session.runIds = session.runIds.filter((id) => !removedIds.has(id));
        session.dialog = null;
        session.waiting = null;
        // A promoted Delegated Session belongs to its own Primary Chat. The
        // parent only drops its old timeline references and leaves that host.
        if (session.promoted) continue;

        session.retired = true;
        session.status = "closed";
        session.sessionFile = null;
        this.#release(session);
        const host = session.host;
        session.host = null;
        if (host) hostsToStop.push(host);
        for (const id of session.runIds) {
          const run = this.runById.get(id);
          if (!run) continue;
          run.sessionClosed = true;
          run.dialog = null;
          run.waiting = null;
        }
        if (!session.runIds.length) {
          this.sessions.delete(session.id);
          removedSessions.add(session.id);
        }
      }
      if (removedSessions.size) this.sessionOrder = this.sessionOrder.filter((session) => !removedSessions.has(session.id));
      this.onChange(this.runs);
      this.#persist();
      await Promise.all(hostsToStop.map((host) => this.#shutdownHost(host)));

      const previousFile = this.primarySessionFile;
      const nextFile = typeof sessionFile === "string" && sessionFile ? sessionFile : previousFile;
      await this.persist?.flush?.();
      if (nextFile && nextFile !== previousFile) await this.persist?.load?.(nextFile);
      this.primarySessionFile = nextFile ?? null;
      this.scopeReady = true;
      if (!nextFile) this.persist?.detach?.();
      else this.#persist();
      await this.persist?.flush?.();
      return { sessionFile: this.primarySessionFile, keptRuns: this.runs.length, removedRuns: removedRuns.length };
    } finally {
      this.rewindApplying = false;
      this.rewinding = false;
    }
  }

  // The Primary Agent's native session file changed: `/new`, a `/resume` pick, or
  // the first snapshot that names it. Save the leaving scope, retire its warm
  // sessions, then restore the arriving one. Calls are serialized: `afterState`
  // can fire again before the previous switch finished. Resolves true when a
  // switch ran, false when the scope was already the requested one.
  setPrimarySession(sessionFile) {
    if (this.closed) return Promise.resolve(false);
    if (this.rewinding) return Promise.resolve(false);
    const next = typeof sessionFile === "string" && sessionFile ? sessionFile : null;
    if (this.scopeReady && next === this.primarySessionFile) return Promise.resolve(false);
    const switching = (this.scopeSwitch ?? Promise.resolve()).catch(() => {}).then(() => this.#switchScope(next));
    this.scopeSwitch = switching.catch(() => {});
    return switching;
  }

  async #switchScope(sessionFile) {
    // A scope that was bound (A → B, A → /new): the old delegation timeline
    // belongs to A and is saved before it leaves memory. Its warm, unpromoted
    // sessions hibernate; a promoted one is an independent Chat tab and keeps
    // its host.
    const bound = this.primarySessionFile != null;
    if (bound) {
      this.#persist();
      await this.persist?.flush?.().catch(() => {});
      await this.#retireScope();
      await this.persist?.flush?.().catch(() => {});
    }
    this.primarySessionFile = sessionFile;
    this.scopeReady = true;
    if (!sessionFile) {
      this.persist?.detach?.();
      this.onChange(this.runs);
      return true;
    }
    if (!this.persist) {
      this.onChange(this.runs);
      return true;
    }
    const state = await this.persist.load(sessionFile).catch(() => null);
    if (this.closed) return false;
    // The first binding (a brand-new Chat whose file appears after its first
    // dispatch) merges with whatever this Chat buffered until then.
    this.#restore(state, { merge: !bound });
    if (this.reattachRun) {
      await Promise.all(this.sessionOrder.map((session) => this.#reattachLatest(session)));
      if (this.closed) return false;
    }
    this.onChange(this.runs);
    this.#persist();
    return true;
  }

  async #retireScope() {
    // Warm, unpromoted sessions hibernate: their hosts stop, but they stay open
    // and resumable in the saved scope instead of the person's Close ending them.
    const leaving = this.sessionOrder.filter((session) => session.status === "open" && !session.promoted);
    await Promise.all(leaving.map((session) => this.#suspendSession(session)));
    // A promoted session's host belongs to its own tab: it is dropped from this
    // scope's bookkeeping, never shut down here. Only the client this Chat
    // started is disconnected.
    for (const session of this.sessionOrder) this.#releasePromoted(session);
    for (const session of this.sessionOrder) this.#release(session);
    this.runs = [];
    this.runById = new Map();
    this.sessions = new Map();
    this.sessionOrder = [];
    this.nextByProvider = new Map();
    this.discardedRunIds.clear();
  }

  // Reconnect only to an existing host. Older builds already saved "stopped"
  // on reload, but the recipient's accepted queue ticket still names that run.
  async #reattachLatest(session) {
    if (!session.restored || session.status !== "open" || session.promoted || session.host || session.starting) return;
    const run = this.runById.get(session.runIds.at(-1));
    if (!run || run.status !== "stopped" || run.steered || run.sessionClosed) return;
    if (!run.interrupted && !this.isRunActive?.(run)) return;
    let pending = [];
    const starting = session.starting = this.reattachRun({
      id: session.id, provider: session.provider, sessionFile: session.sessionFile, run,
      onUpdate: (update, id) => {
        if (pending) pending.push([update, id]);
        else this.#applyUpdate(session, update, id);
      },
    });
    // Bind the host before an overlapping Peek resumes from the same promise.
    let host;
    try {
      host = await starting;
    } finally {
      if (session.starting === starting) session.starting = null;
    }
    if (!host) return;
    if (this.closed || session.retired || session.promoted || session.status !== "open") {
      host.close();
      return;
    }
    session.host = host;
    run.terminal = host.address;
    run.status = "running";
    for (const [update, id] of pending) this.#applyUpdate(session, update, id);
    pending = null;
  }

  // Cold restoration never starts a background host. A saved native session
  // file is only relaunched when the person asks to continue it.
  //
  // `state.runs` is already in dispatch order; it is kept as saved rather than
  // re-sorted by time, so runs sharing an anchor keep the order they were
  // dispatched in. On the first binding, restored history goes before whatever
  // this Chat buffered while its primary session file was still unknown.
  #restore(state, { merge = false } = {}) {
    if (!state) return;
    if (!merge) {
      this.runs = [];
      this.runById = new Map();
      this.sessions = new Map();
      this.sessionOrder = [];
      this.nextByProvider = new Map();
    }
    const buffered = merge ? [...this.runs] : [];
    const restored = [];
    const restoredIds = new Map();
    for (const descriptor of state.sessions ?? []) {
      if (!this.sessions.has(descriptor.id)) {
        const session = {
          id: descriptor.id,
          provider: descriptor.provider,
          ordinal: descriptor.ordinal,
          label: descriptor.label,
          status: descriptor.status,
          promoted: descriptor.promoted === true,
          autonomous: descriptor.autonomous === true,
          sessionFile: descriptor.sessionFile ?? null,
          host: null,
          starting: null,
          runIds: [],
          dialog: null,
          waiting: null,
          restored: true,
        };
        this.sessions.set(session.id, session);
        this.sessionOrder.push(session);
        if (session.status === "open") controllers.set(session.id, this);
      }
      // Keep numbering continuous: the next `codex` dispatch cannot collide
      // with a restored `codex #2`.
      this.nextByProvider.set(descriptor.provider, Math.max(this.nextByProvider.get(descriptor.provider) ?? 0, descriptor.ordinal));
    }
    for (const saved of state.runs ?? []) {
      if (this.runById.has(saved.id)) continue;
      const session = this.sessions.get(saved.sessionId);
      if (!session) continue;
      const run = {
        ...saved,
        images: [],
        mode: "auto",
        // The live streaming body is never written to the sidecar: a restored
        // turn reads its settled reply instead.
        streamText: null,
        processItems: [],
        lastEventAt: null,
        steered: saved.steered === true,
        imageCount: Number.isInteger(saved.imageCount) ? saved.imageCount : 0,
        external: saved.external === true,
        model: typeof saved.model === "string" ? saved.model : null,
        durationMs: Number.isFinite(saved.durationMs) ? saved.durationMs : null,
        terminalAt: Number.isFinite(saved.terminalAt) ? saved.terminalAt : null,
        progress: null,
        terminal: null,
        dialog: null,
        waiting: null,
        stopRequested: false,
        stopPromise: null,
      };
      restored.push(run);
      this.runById.set(run.id, run);
      const ids = restoredIds.get(session.id);
      if (ids) ids.push(run.id);
      else restoredIds.set(session.id, [run.id]);
    }
    this.runs = [...restored, ...buffered];
    for (const [id, ids] of restoredIds) {
      const session = this.sessions.get(id);
      if (session) session.runIds = [...ids, ...session.runIds];
    }
  }

  // What the sidecar records: descriptors and run snapshots, no live handles.
  // `autonomous: true` is written only for autonomous sessions, so a manifest
  // written before the marker existed stays byte-compatible (SIDECAR_VERSION 1).
  #snapshot() {
    return {
      sessions: this.sessionOrder.map(({ id, provider, ordinal, label, sessionFile, status, promoted, autonomous }) => ({
        id, provider, ordinal, label, sessionFile: sessionFile ?? null, status, promoted: promoted === true,
        ...(autonomous === true ? { autonomous: true } : {}),
      })),
      runs: this.runs.map(({ id, sessionId, provider, label, ts, anchorItemId, text, status, result, error, sessionClosed, steered, imageCount, external, model, durationMs, terminalAt, noFinalReply, partial, promptItemId }) => ({
        id, sessionId, provider, label, ts, anchorItemId: anchorItemId ?? null, text,
        status, result: result ?? null, error: error ?? null, sessionClosed: sessionClosed === true,
        ...(promptItemId ? { promptItemId } : {}),
        ...(noFinalReply === true ? { noFinalReply: true } : {}),
        ...(typeof partial === "string" ? { partial } : {}),
        // Optional additive fields: written only when they carry something, so a
        // manifest of plain completed turns keeps the shape it always had.
        ...(steered === true ? { steered: true } : {}),
        ...(imageCount > 0 ? { imageCount } : {}),
        ...(external === true ? { external: true } : {}),
        ...(typeof model === "string" && model ? { model } : {}),
        ...(Number.isFinite(durationMs) ? { durationMs } : {}),
        ...(Number.isFinite(terminalAt) ? { terminalAt } : {}),
      })),
    };
  }

  #persist() {
    if (!this.persist || this.closed) return;
    this.persist.save(this.#snapshot());
  }

  // Closing the parent Chat hibernates every non-promoted Delegated Session it
  // derived (their hosts stop, the sessions stay open and resumable), while
  // completed snapshots stay in `runs`. The sidecar takes one last snapshot
  // before it is closed, so a restart restores the same open sessions.
  close() {
    if (this.closed) return this.closePromise ?? Promise.resolve();
    this.closed = true;
    for (const session of this.sessionOrder) this.#release(session);
    // Promoted sessions stay warm in their own tabs: this Chat only disconnects
    // the clients it started (a disconnect, never a shutdown).
    for (const session of this.sessionOrder) this.#releasePromoted(session);
    const sessions = this.sessionOrder.filter((session) => session.status === "open" && !session.promoted);
    this.closePromise = Promise.all(sessions.map((session) => this.#suspendSession(session)))
      .then(() => {
        if (!this.persist) return;
        this.persist.save(this.#snapshot());
        return this.persist.close();
      })
      .then(() => undefined);
    return this.closePromise;
  }

  // A mod reload replaces the Chat view while its tab stays open: unlike
  // close(), the hosts of open non-promoted Delegated Sessions stay alive for the
  // new build to reattach to (and resume an interrupted latest run). Save the
  // active state first, then disconnect this build's clients without asking the
  // hosts to shut down.
  detachForReload() {
    if (this.closed) return this.closePromise ?? Promise.resolve();
    this.closed = true;
    this.detachedForReload = true;
    for (const session of this.sessionOrder) this.#release(session);
    for (const session of this.sessionOrder) this.#releasePromoted(session);
    for (const session of this.sessionOrder) {
      const host = session.host;
      session.host = null;
      session.dialog = null;
      session.waiting = null;
      try { host?.close?.(); } catch {}
    }
    // Flush what was already saved (the active run stays `running`, never
    // `stopped`); the new build restores and reattaches it from this manifest.
    // Do not write a fresh snapshot here: the new view may already be writing.
    this.closePromise = !this.persist
      ? Promise.resolve()
      : this.persist.close().then(() => undefined);
    return this.closePromise;
  }
}
