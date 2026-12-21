---
status: accepted
---

# Antigravity Orchestrator settings bridge and idle ACP reload

Antigravity's Orchestrator model pairs a Planner model with an Executor model inside a single Antigravity Chat, but `agy acp` exposes neither as an ACP `configOption`. To uphold ADR-0001 (never edit the bundled `runtime/herdr-chat/host/main.js`) and keep Chat and the Antigravity CLI in sync, an external enhancement module (`runtime/herdr-chat/host/agy-orchestrator.js`) wraps the native `AgyAdapter` in `providers-loader.js` (mirroring the Codex subagent seam). It bridges Planner/Executor changes through an atomic temp-file-and-rename write to the Antigravity CLI `settings.json` — mutating only `orchestrator.planner` / `orchestrator.executor` (plus aligning the top-level `model` between `Orchestrator (Neon)` and `Orchestrator (Carbon)` when the Planner family changes while Orchestrator is active) — and then, while idle, restarts `agy acp` and reattaches the active session via `session/load` (or `session/new` for a fresh session), leaving the host, conversation history, and unrelated settings intact.

## Considered Options

- **Add a native `set_config_option` or planner/executor option in `runtime/herdr-chat/host/main.js`** — cleaner RPC shape, but violates ADR-0001 by editing the bundled upstream host and still has no `agy acp` option to target.
- **Only change the CLI settings file without reloading** — simpler, but the running `agy acp` session keeps its old pair until the user restarts it manually.
- **Reload on every settings edit even mid-turn** — avoids a settings bridge, but interrupts an in-flight response and risks losing the active session.

## Consequences

- `runtime/herdr-chat/host/main.js` remains untouched and upgradeable; `/orchestrator` returns `{ disposition: "handled" }` so the host rolls back its optimistic timeline entry and leaves conversation history clean (ADR-0003).
- The Antigravity CLI `settings.json` stays the shared source of truth for the Planner/Executor pair; writes preserve unrelated keys and fail with a visible error notice without corrupting the file.
- Reloads happen only while idle and surface failures as visible error notices while keeping the session recoverable (new session or `/resume`).
- `Orchestrator`, `Planner`, and `Executor` stay scoped strictly to Antigravity's internal dual-model execution inside one Antigravity Chat and are distinct from `Delegated Session`, `Delegation Run`, and `Provider Runtime` in `GLOSSARY.md`.
