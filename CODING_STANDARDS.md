# Coding Standards

Judgement-based standards applied during `/code-review` (alongside deterministic guardrails enforced by `node scripts/check.mjs`).

## Testing & Verification

- **Behavioral tests over source-regex assertions**: Tests for `mods/chat` UI and view wiring execute real functions (`footerControls`, view methods, `FakeElement` test fixtures, real CLI subprocesses against temporary IPC mailboxes) rather than asserting on `.js` source text with regexes.
- **Non-vacuous test stubs**: Verify that every test stub reaches and exercises its target branch (assert downstream calls, returned state, or emitted events) rather than short-circuiting early and passing vacuously.

## Runtime & Architecture

- **Single source of truth for installed runtime paths**: Resolve bundled runtime executables (`host`, `delegate`) through `readConfig()` from `mods/chat/config.json`; derive legacy fallbacks from `cfg.host` rather than guessing subdirectories under `stateDir()`.
- **Outgoing prompt composition and send failure recovery**: Append client-injected blocks (Quote Chips, one-shot directive envelopes) after the user's message body so `host/main.js` still recognizes leading `/skill:` invocations and host `builtin` commands (`/new`, `/compact`). Skip client directives on host builtins, and restore consumed one-shot send state whenever `send` fails with `NotTaken`.
- **Session binding vs session switching**: Treat `primarySessionFile` transitioning `null -> file` as binding the initial conversation (preserve active turn/Chat counters). Reset per-Chat windows, clear stale in-memory notices, re-arm active directives, and release leaving-scope concurrent slots only on genuine session switches (`non-null A -> B`, `/new`, or `/resume`).
- **Background `--keep` host reattach and ownership boundaries**: Before launching a fresh `--keep --name <id>` host, check the live registry for a matching healthy entry (validating `entry.chat`, `role`, `group`, and `provider`) and reattach first. Buffer `onUpdate` events until the handshake confirms health, fast-fail on `exited` or `bye`, and refuse to reattach, kill, or spawn a competing host when an entry has been promoted to `role=host`.
- **Reliable CAS writes and `close()` state flush**: Retry or serialize `writeTextFile` CAS updates instead of swallowing errors with bare `catch {}`. Flush external gate/lock files to their disabled state during `View.close()`.
- **Verify async collection appends by index**: After invoking an `async` dispatch helper whose synchronous preamble pushes to an array, record `before = array.length` and verify `array.length === before + 1` before reading `array[before]`, rather than peeking at `array[array.length - 1]`.
- **Cross-theme surface contrast and horizontal axis parity**: Never rely on bare `t.raised` over `t.background` when theme palettes share the same token value; add explicit alpha tinting and visible hairline borders (`alpha(t.foreground, ...)`). Keep headed rows and continuation rows aligned on the same left content axis (avatar + gutter width).

## Domain & ADRs

- **Domain language and ADR adherence**: Use exact canonical terms from `GLOSSARY.md` and avoid every term listed under `_Avoid_` in UI copy, specs, ADRs, and test identifiers; surface ADR conflicts explicitly rather than bypassing accepted ADRs.
