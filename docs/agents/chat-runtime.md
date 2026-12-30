# Chat Runtime Reference

Reference notes for agents modifying `mods/chat/`, host launch wiring, or runtime install scripts.

## Two-Root Directory Split

- **User/app state root (`stateDir()` in `mods/chat/connection.js`)**: `<appHome>/data/herdr-chat/` (defaults to `~/.config/herdr-app/data/herdr-chat/`). Holds `settings.json`, `chats/<chatId>.json`, `delegations/` sidecars, and `delegation-ipc/<chatId>/` mailboxes. Optional user delegation guidance lives at `~/.agents/skills/agent-delegation/SKILL.md` and is never required to enable `Auto`.
- **Bundled runtime install root (`scripts/quartz_runtime.py`)**: `$XDG_DATA_HOME/herdr-chat/quartz/bin/` (for example `~/.local/share/herdr-chat/quartz/bin/`). Holds `herdr-chat-host` and `herdr-delegate` (`.mjs` on Windows).
- `scripts/quartz_runtime.py` writes the installed paths into `<appHome>/mods/chat/config.json` (`host`, `delegate`, `node`, `hc`). Always read executable paths via `readConfig()` — never construct them under `stateDir()`.

## QuickJS (`gpui-shell`) Boundaries

- **Client-only networking**: `net` and `websocket` in `gpui-shell` expose `connect()` only (no listening TCP/WS/HTTP server). Use `fs/promises`, atomic CAS `writeTextFile`, and `herdr.watchFolder()` for local host-to-client IPC.
- **`watchFolder()` quota**: Shared across all mods with an app-wide cap of 64 watched folders. Start watches only when actively needed and call `watch.cancel()` immediately when disabled or on `View.close()`.
- **Synchronous `Context` vs `AsyncContext`**: The `cx` passed to click handlers, `control()`, `clientCommand()`, and `nextCommand()` expires at the first `await`. Wrap every async UI action in `cx.spawn(async (cx) => ...)` and use only that callback's `AsyncContext` after awaiting.
- **Single-use linear GPUI elements**: Every GPUI element (`div()`, `h_flex()`, `v_flex()`, `icon()`) can be attached to a parent at most once. Construct branch-specific elements lazily inside the branch that attaches them (or via a factory helper), never upfront before branching.
- **`writeTextFile` CAS**: Expects the exact previous file content (or `null` for create) and rejects on stale snapshots; serialize per-file writes or retry reads before rewriting instead of using bare `catch {}`.

## Bundled Host & Provider Contracts

- **Environment inheritance**: All five built-in providers (`PiAdapter`, `ClaudeAdapter`, `CodexAdapter`, `AgyAdapter`, and `AcpAdapter`) inherit `process.env` from `herdr-chat-host`.
- **Primary vs delegated host boundary**: `Connection.ensureHost()` launches top-level primary hosts; `delegationAdapter.startHost()` launches Delegated Session hosts. Inject primary-only environment variables exclusively through `Connection`'s `hostEnv` option.
- **Leading slash & skill parsing**: In `runtime/herdr-chat/host/main.js`, `parseBuiltin` and `skillLead` inspect index `0` of outgoing `text`. Keep client-injected blocks (Quote Chips, one-shot directive envelopes) after the user's body text.
- The approved Chat interaction design for timeline retention, one shared FIFO per recipient across composer and Peek entry points, `wb-file-preview` Markdown/media behavior, input cache rate, and context detail is in [Unified Chat interaction design](../chat-unified-ux-design.md). Its acceptance criteria complement [ADR-0005](../adr/0005-peer-group-chat-and-unified-multi-agent-timeline.md).

## Delivery during an active turn

Busy Enter and the main Send action enqueue in the app's per-recipient FIFO. Only explicit **Send now** attempts to insert into the current turn, when the recipient is busy, not waiting on a dialog, and reports steering support. Otherwise **Move to front** only reorders a pending item.

Loom enables steering for Agy CLI versions 1.5.13 and later based on the [Antigravity ACP documentation](https://antigravity.google/docs/ide/extensions/acp/) and the [version observation](https://github.com/google-antigravity/antigravity-cli/issues/2422). This is Loom's compatibility floor.

MyFlicker steering requires ACP initialize metadata `_meta.steering.supported === true` and uses `_session/steering`, as described in the [steering extension protocol](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/steering.md). The capability comes from the connected agent.

Stop pauses the pending queue. A fresh explicit message can still start while idle, and only **Continue queue** resumes the backlog. Use `mods/chat/turn-events.js` to interpret Host acknowledgements and turn completion for Primary Chat, Peek, Delegation Runs, and Member Turns. Each entry path identifies the events that belong to its turn and applies the decision to UI or persistence. `mods/chat/send-queue.js` owns each recipient's FIFO and recovery.

## Mod reloads and Chat close

`View.close(cx)` runs both when the person closes a Chat tab and when a mod reload
(install/update) replaces the build while the tab stays open. `mods/chat/close-coordinator.js`
distinguishes them using the shared build counter (`transport.js`) and the registered Chat
view for that id, with a short grace (`cx.sleep`, 300 ms) for the replacement build/view to
appear. On a reload the old view disconnects only its clients and calls
`DelegationController.detachForReload()`: unpromoted Delegated Session hosts stay warm, the
sidecar keeps the active run as interrupted-resumable, and the new build reattaches through
`reattachRun`. A genuine tab close still hibernates them via `DelegationController.close()`.
Group Chats still hibernate their unpromoted members on close/reload.

## Offline Chat Checks

- `node scripts/check.mjs --no-native` runs static checks, all Node tests, and Python tests, then returns before looking for Herdr App. It does not impose a global network block.
- `tests/chat-provider-offline-contract.test.mjs` exercises capability, send, and stop paths for all five provider adapters with fake I/O.
- `tests/chat-send-queue.test.mjs` exercises the shared queue through Primary Chat, Delegated Session, Group Member, and Peek entry points.
- `tests/chat-delegated-host.test.mjs` checks message ordering and steering over a simulated connection.
- `tests/chat-myflicker-2-acp.test.mjs` covers MyFlicker 2.x metadata negotiation, config options, and prompt handling with an offline ACP fixture, including delayed prompt replies.
- `tests/chat-turn-events.test.mjs` covers the pure event policy, while `tests/helpers/chat-turn-scenarios.mjs` supplies shared offline scenarios to the queue and delegated-host checks.
- These checks cover local contracts. They do not prove real application interaction, real model behavior, or external CLI behavior.

## Navigating Large Files

- **`runtime/herdr-chat/host/main.js`** (~170k lines): Bundled syntax-highlighting grammars fill the top ~158k lines; actual host source sections start at `// host/` markers (`grep -n '^// host/' runtime/herdr-chat/host/main.js`).
- **`mods/chat/gpui-kit.d.ts`** (~23k lines): `Context` and `AsyncContext` declarations sit around lines 290–415; Node/shell shims and the `herdr` module declarations sit at the bottom starting at `declare module "herdr"`.
