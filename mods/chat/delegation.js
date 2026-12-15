import { randomUUID } from "crypto";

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

// The permission dialog a host is blocked on, as a card needs it: the question
// and the choices its host accepts. Null for any other dialog method.
export function permissionDialog(dialog) {
  if (!dialog || dialog.method !== "permission") return null;
  const choices = (dialog.choices ?? []).map(answerChoice).filter((choice) => choice.id);
  if (!choices.length) return null;
  return {
    id: String(dialog.id),
    title: String(dialog.title ?? ""),
    message: typeof dialog.message === "string" ? dialog.message : "",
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
  constructor({ installedProviders, startHost, attachHost = null, now = Date.now, onChange = () => {}, openTab = null, persist = null }) {
    this.installedProviders = installedProviders;
    this.startHost = startHost;
    this.attachHost = attachHost;
    this.now = now;
    this.onChange = onChange;
    this.openTab = openTab;
    this.persist = persist;
    this.runs = [];
    this.runById = new Map();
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
      terminal: host?.address ?? null,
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
        terminal: this.#aliveHost(session)?.address ?? null,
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

  // A promoted session lives in its own Chat tab, whose view owns the host. A
  // parent Chat can still follow that conversation: `attachHost` opens a
  // read-only client onto the already live host (`attachOnly`), so the tab's
  // later turns keep updating this Chat's single card. The tab's host is never
  // this Chat's to end: closing or switching scope only disconnects the client.
  async attachPromoted(id, terminal) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "open" || !session.promoted) return false;
    if (!this.attachHost || !terminal || this.closed) return false;
    if (session.starting || session.attaching || this.#aliveHost(session)) return false;
    const attaching = (async () => {
      const host = await this.attachHost({
        id: session.id,
        terminal,
        provider: session.provider,
        onUpdate: (update, runId) => this.#applyUpdate(session, update, runId),
      });
      if (this.closed || session.retired || this.sessions.get(id) !== session
        || session.status !== "open" || !session.promoted || session.host) {
        try { host?.close?.(); } catch {}
        return false;
      }
      session.host = host;
      session.observer = true;
      this.onChange(this.runs);
      return true;
    })();
    session.attaching = attaching;
    try {
      return await attaching;
    } finally {
      if (session.attaching === attaching) session.attaching = null;
    }
  }

  // The parent Chat lets go of a promoted session's host client: a disconnect,
  // never a shutdown. The tab (or the paneless host it left running) is not the
  // parent's to end. `observers` limits this to clients this Chat attached for
  // a tab it does not own (a Chat close keeps its own promotion client as it
  // always did).
  #disconnectPromoted(session, { observers = false } = {}) {
    if (!session?.promoted) return;
    if (observers && !session.observer) return;
    const host = session.host;
    session.observer = false;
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
    if (session.retired) return Promise.reject(abortError("The Delegated Session is hibernating with its Chat"));
    if (this.#aliveHost(session)) return Promise.resolve(session.host);
    if (session.starting) return session.starting;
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
  async dispatch({ provider, sessionId, target, text, images = [], mode = "auto", anchorItemId = null, autonomous = false }) {
    if (this.closed) throw new Error("Delegation controller is closed");
    const requested = target ?? (sessionId ? { kind: "session", id: sessionId } : { kind: "provider", provider });
    let session;
    if (requested.kind === "session") {
      session = this.sessions.get(requested.id ?? requested.sessionId);
      if (!session) throw new Error(`Unknown Delegated Session: ${requested.id ?? requested.sessionId}`);
      if (session.status !== "open") throw abortError("The Delegated Session is closed");
      if (this.#unresumableCold(session)) throw new Error("That Delegated Session has no saved conversation to resume yet");
    } else {
      if (!requested.provider) throw new Error("A new task needs a provider");
      session = this.#newSession(requested.provider, { autonomous });
    }

    const ts = this.now();
    const id = `c-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const run = {
      id, ts, sessionId: session.id, provider: session.provider, label: session.label,
      text, images, mode, status: "starting", progress: null, result: null, error: null,
      anchorItemId: typeof anchorItemId === "string" && anchorItemId ? anchorItemId : null,
      terminal: null, dialog: null, waiting: null, sessionClosed: false,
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
      if (run.status === "starting") {
        this.#setStatus(run, data?.disposition === "queued" ? "starting" : "running");
      }
      return run;
    } catch (error) {
      if (error?.name === "AbortError") {
        // A user Stop or a closed Chat before the prompt was sent: never a failure card.
        this.#setStatus(run, "stopped");
        this.#reapSessionWithoutHost(session);
        throw error;
      }
      if (run.stopRequested) {
        this.#setStatus(run, "stopped");
        this.#reapSessionWithoutHost(session);
        throw abortError("Delegation stopped while the host was starting");
      }
      this.#updateRun(run, { status: "failed", error });
      this.#reapSessionWithoutHost(session);
      throw error;
    }
  }

  // A brand-new Delegated Session that never got a warm host has nothing to
  // continue: retire it instead of leaving a ghost in `@` and openSessions().
  #reapSessionWithoutHost(session) {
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

  #latestRun(session) {
    for (let i = session.runIds.length - 1; i >= 0; i--) {
      const run = this.runById.get(session.runIds[i]);
      if (run && !TERMINAL.has(run.status)) return run;
    }
    return null;
  }

  #applyUpdate(session, update = {}, runId = null) {
    if (session.retired) return; // its scope left memory; its host is going away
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
    const run = (runId && this.runById.get(runId)) || (update.runId && this.runById.get(update.runId)) || this.#latestRun(session);
    if (!run) return;
    this.#updateRun(run, update);
  }

  // Track a Peek-started turn exactly like a dispatched one: the session's card
  // moves Completed → Working again, and its result becomes the new Quote back.
  #startExternalRun(session, update) {
    const id = typeof update.runId === "string" && update.runId ? update.runId : `c-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const existing = this.runById.get(id);
    if (existing) return existing;
    const first = session.runIds.length ? this.runById.get(session.runIds[0]) : null;
    const run = {
      id, ts: this.now(), sessionId: session.id, provider: session.provider, label: session.label,
      text: String(update.text ?? ""), images: [], mode: "auto", status: "running",
      progress: update.progress ?? null, result: null, error: null,
      // The card stays where the session's first run was dispatched.
      anchorItemId: first?.anchorItemId ?? null,
      terminal: session.host?.address ?? null, dialog: null, waiting: null, sessionClosed: false,
      stopRequested: false, stopPromise: null, external: true,
    };
    this.runs.push(run);
    this.runById.set(id, run);
    session.runIds.push(id);
    this.onChange(this.runs);
    this.#persist();
    return run;
  }

  #setSessionFile(session, sessionFile) {
    const next = typeof sessionFile === "string" && sessionFile ? sessionFile : null;
    if (!next || session.sessionFile === next) return;
    session.sessionFile = next;
    this.#persist();
  }

  #setStatus(run, status) {
    if (TERMINAL.has(run.status) || run.status === status) return;
    run.status = status;
    if (TERMINAL.has(status)) this.#clearDialogs(run);
    this.onChange(this.runs);
    this.#persist();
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
    const status = STATUSES.has(update.status) ? update.status : Object.hasOwn(update, "error") ? "failed" : null;
    if (status && run.status !== status) {
      run.status = status;
      if (TERMINAL.has(status)) this.#clearDialogs(run);
      changed = true;
      durable = true;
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

  // The Primary Agent's native session file changed: `/new`, a `/resume` pick, or
  // the first snapshot that names it. Save the leaving scope, retire its warm
  // sessions, then restore the arriving one. Calls are serialized: `afterState`
  // can fire again before the previous switch finished. Resolves true when a
  // switch ran, false when the scope was already the requested one.
  setPrimarySession(sessionFile) {
    if (this.closed) return Promise.resolve(false);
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
    // scope's bookkeeping, never shut down here. Only the observation client
    // this Chat attached is disconnected.
    for (const session of this.sessionOrder) this.#disconnectPromoted(session);
    for (const session of this.sessionOrder) this.#release(session);
    this.runs = [];
    this.runById = new Map();
    this.sessions = new Map();
    this.sessionOrder = [];
    this.nextByProvider = new Map();
  }

  // Cold restoration: every session starts with `host: null`, so loading a
  // Chat or restarting Herdr never spawns a background host. Its saved native
  // session file is only used when the person asks to continue it.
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
      runs: this.runs.map(({ id, sessionId, provider, label, ts, anchorItemId, text, status, result, error, sessionClosed }) => ({
        id, sessionId, provider, label, ts, anchorItemId: anchorItemId ?? null, text,
        status, result: result ?? null, error: error ?? null, sessionClosed: sessionClosed === true,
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
    // Promoted sessions stay warm in their own tabs; this Chat only drops the
    // observation clients it attached (a disconnect, never a shutdown).
    for (const session of this.sessionOrder) this.#disconnectPromoted(session, { observers: true });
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
}
