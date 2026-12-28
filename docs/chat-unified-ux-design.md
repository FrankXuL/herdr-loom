# Unified Chat interaction design

**Status:** Approved interaction design.

This document records the approved interaction contract for the **Primary Chat**, **Group Chat**, and **Delegated Session** timeline and composer. It supplements [ADR-0005](adr/0005-peer-group-chat-and-unified-multi-agent-timeline.md); where ADR-0005's older interaction details disagree with this document, this document is the current design baseline. Existing architecture boundaries in ADR-0001 through ADR-0004 remain in force.

## Timeline and response retention

- Render events from one speaker in chronological event order. While a turn is running, show its latest progress in the timeline and keep earlier tool/process events available in the turn's expandable process detail.
- When a turn completes, retain the entire final answer sequence emitted after its last tool/process event as one continuous answer. Do not collapse, replace, or truncate that final sequence in the timeline.
- When a turn stops or ends without a final answer, retain its trailing available output and show the terminal state (`stopped`, failed, or missing final answer) with it. Do not present partial output as a completed answer.
- Keep search, copy, Quote Chip creation/use, and approval error details available for retained entries. Searching must continue to exclude internal injected envelopes and serialized Quote Chip payloads.
- Preserve chronological dispatch placement for **Delegation Runs** and **Member Turns**, including out-of-order completion.

## Per-recipient outgoing queues

Maintain one independent FIFO of pending outgoing messages per recipient. All entry paths addressing the same recipient share that queue. A recipient is the **Primary Agent**, a specifically addressed **Group Member**, or a **Delegated Session**. When a **Primary Chat** switches to another native session in the same tab, keep each session's queue separate. Each path uses the same rules:

1. With an idle recipient and no earlier queued message, Enter or the primary send button sends immediately.
2. If the recipient is busy or has an active backlog, Enter or the primary send button adds the message to that recipient's queue. `Shift+Enter` inserts a newline. A backlog paused by the user's Stop follows rule 6.
3. On normal or handled completion, dispatch at most one queue head. A pending message stays editable and removable until dispatch. Its attachments and Quote Chips remain attached while it is queued.
4. Show **Send now** only when the current turn can accept the message. Otherwise, when the pending item can be reprioritized, show **Move to front**. It moves only that item to the head of the same recipient's queue and waits for the current turn to finish before dispatch. Neither action silently interrupts the current turn. Enqueuing never implicitly steers or interrupts.
5. Stop or an execution error pauses that recipient's queue and preserves pending messages for continuation. A permission or other confirmation wait must not dispatch the same queue item twice.
6. After the user stops a recipient, one new explicit message sent while the recipient is idle starts a new turn without resuming the paused backlog. Only **Continue queue** resumes that backlog.
7. The first binding of a **Primary Chat** to a native session does not interrupt an active turn. After session restore, idle alone does not prove delivery failed or authorize a resend. Settle the message automatically if later evidence confirms delivery. If delivery remains unknown, require an explicit **Retry** or **Mark sent** action.

Queues are per recipient: activity or backlog for one **Group Member** does not block another. One Group Chat message still explicitly addresses at most one member, per ADR-0005. Queue presentation must make recipient, order, and pending/paused state clear without losing access to the message body or its retained attachments/references.

## Rich content and native previews

- In the `wb-file-preview` Markdown rendered view, render Mermaid diagrams and supported previewable images. An image can be enlarged and closed back to its original position in the document.
- For an image that is also a link, preserve its original link click and destination, and provide a separate image-enlarge action. Enlarging the image must not consume or rewrite the link target.
- Preserve existing native viewer and preview routing for file, image, ordinary URL links, and existing Chat replies. Keep source text available when a preview is unavailable or fails, following the existing file-preview behavior.

## Input cache rate

Show input cache rate in Chat and in an Agent terminal when that session supplies usable cache and input counts. Use the session's provider-reported cached-input and eligible-input counts, and show the rate together with those counts and their scope (the applicable turn or session range). Do not infer counts from unrelated totals. A valid measured rate of `0%` is distinct from unavailable telemetry, which is shown as **Unknown**. If the provider does not expose enough information to calculate the rate, show **Unknown** and omit a fabricated percentage.

## Context details

- Clicking a context ring opens a detail view with used, remaining, and maximum context counts when those values are available from the session. Identify the scope of those counts.
- List only input references, files, and tool-produced sources that the client can confirm were included in the submitted input. Mark unavailable provenance as unknown; do not imply that an observed source list is exhaustive when the client cannot verify it.
- Do not invent model-internal token categories or claims about what the model retained. Context details report only known counts and confirmed input sources.
- In a **Group Chat**, show context details for the selected **Group Member**. Do not combine members' context counts into a group-wide total.

## Acceptance criteria

The design is accepted in implementation when all of the following can be demonstrated:

1. A timeline test with multiple same-speaker progress/tool events preserves event order, presents only the latest progress in the live timeline, and exposes earlier process events on demand. Completion retains all final answer events after the last process event; stop, failure, and missing-final-answer cases preserve the trailing available output and show the correct state.
2. Queue tests cover an idle send, a busy recipient, existing backlog, two independent Group Members, shared queues across composer and Peek entry points for the same recipient, edit/remove before dispatch, retained attachments and Quote Chips, Send now only when the current turn accepts the message, Move to front otherwise when applicable, stop/error pause and continuation, a fresh message after user stop, Primary Chat native-session isolation in the same tab and first binding, restore with unconfirmed delivery, later delivery confirmation, explicit Retry/Mark sent when delivery remains unknown, and a confirmation wait. Each normal or handled completion dispatches at most one queue head. Move to front changes only the selected pending item's position and does not interrupt the current turn.
3. `wb-file-preview` checks cover Markdown and Mermaid rendering, previewable image enlargement, return to the same document position on close, and linked images whose original click remains distinct from enlargement. File/web link destinations and existing native Chat viewers remain intact, and source remains accessible on preview failure.
4. Cache-rate checks distinguish valid zero from unknown telemetry, show the source counts and their scope for a known rate, and show no percentage when its inputs are unavailable. Chat and supported Agent terminals follow the same distinction.
5. Context-detail checks show available used/remaining/limit values and scope, show only confirmed input sources, label unknown provenance honestly, and isolate Group Member details.
6. Search, copy, Quote Chip references, and permission/approval error details remain usable with the new timeline presentation.

These criteria describe intended behavior. They do not assert that any of it has already shipped.
