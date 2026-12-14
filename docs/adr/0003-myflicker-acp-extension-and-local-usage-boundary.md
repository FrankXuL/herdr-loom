---
status: accepted
---

# Provider-specific ACP extensions without host edits and local-only private usage boundaries

MyFlicker 2.0 exposes capabilities beyond the baseline ACP controls already wired into the bundled `herdr-chat` host — including live `contextWindow` and Provider Runtime (`backend`) selection via `configOptions`, while dropping `session/list` — and its quota/credit accounting lives in user-local or organization-private systems rather than a public CLI API. To uphold ADR-0001 (keeping `runtime/herdr-chat/host/main.js` untouched and upgradeable) and keep the public repository free of private billing endpoints, we isolate MyFlicker-specific ACP behavior into a dedicated provider extension layer alongside the generic ACP adapter, bridge extra ACP `configOptions` to the Chat UI via `capabilities` state propagation and adapter-intercepted handled commands (`disposition: "handled"`), and keep private quota integrations strictly in user-local `usage-meter` `custom-providers.json` command providers.

## Considered Options

- **Add a native `set_config_option` op inside `runtime/herdr-chat/host/main.js`** — cleaner RPC shape, but contradicts ADR-0001 by editing the ~170k-line bundled upstream host artifact and raising merge friction on upgrades.
- **Force all MyFlicker behavior into the generic ACP adapter** — avoids an extension seam, but pollutes standard ACP handling with MyFlicker-specific binary discovery, transcript-based `/resume` fallbacks, and MyFlicker-only session operations.
- **Add a built-in MyFlicker usage provider reading stale local budget snapshots or hardcoding private billing endpoints** — either surfaces months-stale local files or leaks organization-specific URLs and SSO mechanics into a public repository.

## Consequences

- `runtime/herdr-chat/host/main.js` remains untouched; `capabilities` spreads adapter-emitted option metadata cleanly to the Chat UI, and adapter-handled commands return `{ disposition: "handled" }` so the host undoes any optimistic timeline entry without polluting conversation history.
- Generic ACP providers continue using standard ACP semantics while MyFlicker 2.0 gets first-class support for 2.0 binary discovery, local `/resume` fallback, `contextWindow`, Provider Runtime switching, and future MyFlicker-only session controls.
- The public `usage-meter` module stays vendor-neutral and credential-free, providing icon and custom-provider ergonomics while individual users plug private quota scripts into local `custom-providers.json`.
