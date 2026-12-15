---
status: accepted
---

# Opt-in autonomous delegation with client hard gates and reference-resolved Quote Chips

ADR-0002 establishes single-owner Chats with strictly user-triggered `@agent` Delegation Runs and user-attached Quote Chips to prevent silent token spend and context pollution. To let a Primary Agent autonomously initiate background Delegation Runs according to user-authored rules without sacrificing those guarantees — and without editing the bundled `runtime/herdr-chat/host/main.js` artifact (ADR-0001) — we add an incremental, per-Chat opt-in exemption to ADR-0002's outbound clauses while keeping ADR-0002 as the default baseline whenever the toggle is off and preserving its passive inbound boundary unconditionally.

## Boundaries & Contracts

- **Per-Chat opt-in & built-in capability prompt (optional global guidance)**:
  - Enabling `Auto` requires no external rule file: the activation envelope itself provides the `herdr-delegate` CLI contract and installed provider list, and the Primary Agent decides when and which provider to delegate to under the client hard gates below.
  - Users may optionally place additional delegation preferences at `~/.agents/skills/agent-delegation/SKILL.md`. If present and non-empty, its contents are appended to the activation envelope; if absent or empty, `Auto` enables normally with the built-in capability prompt alone.
  - Because `Auto` does not require writing a file into `~/.agents/skills/`, default installations keep zero exposure to off-state Chats, Delegated Sessions, and outside-Herdr CLI sessions across all five providers (Pi, Claude Code, Codex, Antigravity, MyFlicker).
  - Only top-level Chats (`!this.sub`) expose the toggle via a composer footer chip (tooltip shows state and remaining per-Chat budget) and `/auto-delegate [on|off]`; Peek dialogs and promoted Chat tabs never expose it. Each Chat defaults to off and resets to off on restart.
  - Without restarting `herdr-chat-host`, toggling off → on sets `pendingActivation` to attach a one-shot folded client directive envelope (CLI contract, installed providers, and optional global `SKILL.md` guidance; folded/stripped on the Chat timeline like `parseQuotedMessage` / `unwrapHc`) to the next outgoing user message. Toggling on → off (manually or via circuit breaker) immediately disables `gate.json`, cancels `watchFolder`, and sets `pendingRevocation` to attach a brief one-shot folded revocation notice on the next user message.
- **Host → client invocation bridge & sync return boundary**:
  - A lightweight Node CLI (`herdr-delegate` under `runtime/herdr-chat/bin/`) communicates with `mods/chat` (QuickJS, which has client-only sockets and no listening server) over a per-Chat file-based synchronous IPC mailbox at `<stateDir>/delegation-ipc/<chatId>/` (`requests/`, `responses/`, `gate.json`).
  - `mods/chat/connection.js` injects `HERDR_CHAT_ID`, `HERDR_CHAT_DELEGATE_DIR`, `HERDR_CHAT_DELEGATE_TOKEN`, and the CLI path only when launching a top-level Chat's primary host — never on Delegated Sessions — double-locking structural depth `1` at the process boundary. The token remains valid across Herdr mod reloads/reconnects to a live primary host.
  - While the toggle is on, `mods/chat` monitors `requests/` with `herdr.watchFolder()` (plus a fallback poll); while off, the watch is cancelled (zero watch slots held) and `gate.json` causes the CLI to fail fast locally in milliseconds.
  - Once hard gates and pre-flight validation pass, `mods/chat` deducts budget, triggers `DelegationController.dispatch()` asynchronously in the background, and returns synchronously (`{ ok: true, runId, sessionId, provider, label, status: "starting" }`) without waiting for cold host startup or Delegation Run completion. Providers under strict workspace sandboxes use their normal tool approval flow for IPC writes; no hidden IPC directory is ever written into user Git repositories.
- **Safety & budget guardrails (client hard gate)**:
  - Applies exclusively to autonomous Delegation Runs; manual `@agent` is never restricted.
  - Structural depth is fixed at `maxDepth = 1` (non-configurable).
  - Three in-memory hard limits use conservative defaults — `maxPerTurn = 2`, `maxConcurrent = 2`, `maxPerChat = 10` — overridable in `<appHome>/data/herdr-chat/settings.json` with positive integers only (invalid, `<= 0`, or non-finite values fall back to defaults; unlimited configuration is disallowed; no settings panel UI in v1).
  - Limit rejections synchronously return an explicit reason to the Primary Agent and render an in-memory client warning `notice` on the timeline (neither persisted to sidecar nor injected into Primary Agent history).
  - Hitting `maxPerTurn` or `maxConcurrent` keeps the toggle on; hitting `maxPerChat` trips the toggle off automatically. Turning off or tripping never kills in-flight Delegation Runs.
  - Admitted runs consume quota immediately; `failed` and user-`stopped` runs retain their per-turn and per-chat counts and release their concurrent slot on terminal transition; gate-rejected calls consume zero quota. Per-turn counts reset on the next user message to the Primary Agent; per-Chat counts reset on restart, `/new`, `/resume`, or manually re-enabling the toggle.
- **Autonomous-owned Delegated Session policy (`kind: "provider"` + scoped `--session` continuation)**:
  - `dispatch --provider <provider>` creates a fresh Delegated Session owned by this Chat's Primary Agent (tracked in memory per primary conversation scope, keeping `SIDECAR_VERSION = 1` unchanged).
  - Ownership survives a mod reload or restart through one additive, optional sidecar field: an autonomous session's descriptor carries `autonomous: true` while a manual `@agent` session's descriptor omits it entirely (a manifest written before this field existed reads as all-manual). Restoration rehydrates the marker, so `--session` and `list-sessions` recognize the Chat's own autonomous sessions after a restart without ever adopting a manual one.
  - `dispatch --session <sessionId>` may continue ONLY an open, non-promoted, idle Delegated Session originally created autonomously in the same Chat scope (updating its single timeline card in place and consuming the same budget guardrails).
  - Manual `@agent` user sessions, promoted independent Chat tabs, closed sessions, foreign/unknown session IDs, and currently busy sessions (`session_busy`, preventing steer conflicts) are hard-rejected before any quota is deducted.
  - A read-only `list-sessions` action (gated by toggle on, zero quota cost) lists the continuable autonomous-owned Delegated Sessions in this Chat (`{ sessionId, provider, label, busy, turns, lastStatus, preview }`).
  - Warm host retention, manual Close, `#suspendSession` hibernation and lazy relaunch, `promote()` into an independent Chat tab, `#reapSessionWithoutHost`, user-side leading `@` / `openSessions()` / `nextByProvider` numbering, inline Allow/Deny approvals, Peek, and `mods/wb-agents` tree integration follow ADR-0001 unchanged.
- **Outbound reference-resolved Quote Chips & passive inbound boundary**:
  - Autonomous requests pass Quote Chips exclusively as reference identifiers in `quotes[]` (`last_reply`, `last_run`, `reply:<itemId>`, `run:<runId>`). `mods/chat` resolves them via existing `quoteChipFromReply()` / `quoteChipFromDelegationRun()` and encodes them onto the outgoing Delegation Run prompt with `composeOutgoingMessage()`, never calling `composer.addQuote()`.
  - Agent-authored inline `{ label, text }` Quote Chips are disallowed; Turn-1 or newly synthesized context travels in `instruction` with `quotes: []`.
  - `last_reply` strictly resolves to the newest finalized (`kind === "assistant" && !streaming`, non-empty) Primary Agent reply. Any unresolved or incomplete reference fails closed for the entire call (e.g., `unknown_quote_ref`, `run_not_completed`) without consuming quota.
  - A read-only `list-quotes` action (gated by toggle on, zero quota cost) returns bounded metadata only (e.g., up to 10 recent finalized Primary Agent replies and 10 recent completed/failed Delegation Runs with output or error: `{ ref, source, label, status?, preview (<=160 chars) }`) without returning full bodies.
  - Autonomous and user-constructed Quote Chips have no visual distinction on the timeline.
  - ADR-0002's inbound boundary remains strictly unchanged: completed Delegation Runs never auto-inject into or auto-trigger the Primary Agent; results enter Primary Agent context only when the user manually clicks `Quote back`.

## Considered Options

- **Client-side custom rules schema and rule engine** — deterministic matching in `mods/chat`, but duplicates intent understanding that the Primary Agent already handles well and adds config/maintenance burden; replaced by a natural-language `SKILL.md` paired with strict client hard gates.
- **Requiring a mandatory whitelist `SKILL.md` under `<appHome>/data/herdr-chat/skills/` before `Auto` can enable** — adds setup friction and conflates capability instructions (which `buildActivationEnvelope` already supplies) with optional user routing preferences; replaced by a built-in capability prompt with optional `~/.agents/skills/agent-delegation/SKILL.md` guidance, while client hard gates remain the safety boundary.
- **Local stdio MCP server or `acp-adapter.js`-only bridge** — cleaner tool schemas, but Pi, Claude Code, Codex, and Antigravity use native adapters inside immutable `runtime/herdr-chat/host/main.js`, and global MCP configs cannot be scoped per Chat across all five providers.
- **Allowing the Primary Agent to write into user-created `@agent` sessions, promoted tabs, or busy sessions** — risks clobbering user conversations and steer conflicts; scoped continuation limits `--session` strictly to idle, unpromoted, autonomous-owned sessions in the current Chat scope while keeping passive inbound boundaries unchanged.
- **Allowing agent-authored inline Quote Chips or mutating the Composer tray** — enables Turn-1 chips, but breaks the invariant that Quote Chips cite verifiable timeline artifacts, wastes output tokens re-emitting text, and interferes with the user's in-progress Composer draft.

## Consequences

- `runtime/herdr-chat/host/main.js` remains untouched and upgradeable, and `SIDECAR_VERSION = 1` requires zero schema changes (the optional per-session `autonomous: true` ownership marker is additive; optional `constructedBy` / `initiatedBy` audit tags live only in memory and debug logs, never in sidecar or UI).
- All five built-in providers share one uniform invocation and opt-in wiring contract with zero extra long-lived broker daemons or listening ports inside QuickJS.
- Autonomous Delegation Runs are indistinguishable in timeline cards, Quote Chip visuals, approvals, Peek, promotion, and `mods/wb-agents` from manual `@agent` Delegation Runs, while users can freely take over autonomous Delegated Sessions via `@`, Peek, or promotion without the Primary Agent ever writing back into them.
- All prior Wayfinder decisions backing this ADR live in [Map: Primary Agent autonomous delegation with enhanced Quote Chips](https://github.com/FrankXuL/herdr-loom/issues/7).
