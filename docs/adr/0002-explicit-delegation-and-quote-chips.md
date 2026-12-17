---
status: accepted
---

# Single-owner Primary Chat with explicit delegation and Quote Chips

Within a single **Primary Chat**, `@agent` dispatches a background **Delegation Run** rather than switching the **Primary Chat**'s owner or running an unaddressed concurrent group chat. Leading `@` mentions select either a new **Delegated Session** or an existing **Delegated Session** scoped to the current **Primary Chat** (rendered as an inline pill, while mid-message `@` stays file autocomplete, max one target agent per message, supporting same-provider delegation). Context transfer in both directions is strictly explicit via **Quote Chips** — delegations send only the composed prompt unless the user attaches a **Primary Agent** reply, and completed **Delegation Runs** never auto-inject or auto-trigger the **Primary Agent** unless the user clicks to quote the result back.

## Considered Options

- **Turn-based agent handoff** — `@codex` switches the active agent of the **Primary Chat**; rejected because it blurs model/thinking/footer ownership and makes mixed-provider histories harder to reason about.
- **Unaddressed / free-running concurrent group chat** — multiple agents share one conversation stream and reply autonomously without explicit user addressing; rejected due to high UX, turn-ordering, and state complexity (contrast with explicitly user-addressed **Group Chats** in [ADR-0005](0005-peer-group-chat-and-unified-multi-agent-timeline.md)).
- **Automatic context forwarding / auto-report return turns** — automatically attaching the last **Primary Agent** reply or triggering a **Primary Agent** review turn on completion; rejected to prevent silent token spend, context pollution on unrelated quick tasks, and because `herdr-chat-host` has no silent context-injection op.

## Consequences

- The **Primary Agent** permanently owns the composer, footer controls (model, thinking, permission, usage), and default Enter/Stop behavior; newly created **Delegated Sessions** inherit their provider's defaults and can be tuned via the existing Peek dialog.
- Background **Delegation Runs** do not block the parent **Primary Chat**. Under [ADR-0005](0005-peer-group-chat-and-unified-multi-agent-timeline.md), each **Delegation Run** renders chronologically at its dispatch position as a paired chat entry (user `@agent` bubble plus inline Markdown reply with a 2px semantic rail) rather than updating a single first-run anchor card in place; continuing a **Delegated Session** via `@<session>` or directly in its Peek dialog appends a new **Delegation Run** entry at the current timeline position. Active runs surface inline Allow/Deny controls for `permission` approvals and escalate full logs or complex prompts to Peek, while full session lifecycle controls live on the session's newest timeline entry. Promoting a **Delegated Session** into a `subagent` tab detaches it from the parent **Primary Chat** (no `attachPromoted` read-only mirroring; the parent retains pre-promotion history and `in a tab · Open tab` / `reopenPromoted`). `DelegationController.runs` and `SIDECAR_VERSION = 1` remain backwards-compatible without migration, keeping `list-quotes`, `Quote back`, and history restoration intact.

> **Extension notes**:
> - [ADR-0004](0004-opt-in-autonomous-delegation-and-quote-chips.md) adds a strictly opt-in, client-gated exemption for **Primary Agent**-initiated **Delegation Runs** and outbound reference-resolved **Quote Chips**. This ADR remains `accepted` and governs the default baseline whenever a **Primary Chat**'s autonomous toggle is off, as well as the unconditional passive inbound boundary.
> - [ADR-0005](0005-peer-group-chat-and-unified-multi-agent-timeline.md) introduces peer user-addressed **Group Chats** as a parallel **Chat** mode alongside **Primary Chats** and defines the unified chronological conversational timeline shared by **Delegation Runs** and **Member Turns**. **Quote Chips** and zero silent context forwarding remain strictly scoped to **Primary Chats** under this ADR.
