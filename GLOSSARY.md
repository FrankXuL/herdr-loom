# Herdr Loom

A multi-project workbench layout (registered under the `herdr-loom` layout ID) and native multi-agent chat experience for Herdr, supporting both single-owner chats with background delegations and peer multi-agent group chats.

## Language

### Core

**Chat**:
A conversation workspace in Herdr Loom with a chronological timeline — either a **Primary Chat** or a **Group Chat**.
_Avoid_: Thread, Room, Channel

**Provider Runtime**:
An internal execution backend selected inside an agent session (**Primary Chat**, **Delegated Session**, or **Group Member**) without changing its provider identity or dispatching another agent.
_Avoid_: Harness, Sub-agent, Provider switch

### Primary Chat & Delegation

**Primary Chat**:
A **Chat** owned by a single **Primary Agent**, containing its default conversation turns along with any background **Delegated Sessions** and **Delegation Runs** dispatched from it.
_Avoid_: Single-agent chat, Direct chat, Main chat

**Primary Agent**:
The single agent provider that owns a **Primary Chat**, its default conversation turns, and its active workspace controls.
_Avoid_: Main agent, Host agent, Default agent

**Delegated Session**:
A background agent conversation created by and scoped to a specific **Primary Chat** (for example `codex #1`), capable of handling multiple **Delegation Runs** and optionally being promoted into an independent **Primary Chat**.
_Avoid_: Sub-session, Worker chat, Child tab

**Delegation Run**:
A single task turn dispatched from a **Primary Chat** (via `@agent`, Peek, or opt-in autonomous delegation) to a **Delegated Session**, recorded chronologically as its own entry in the parent **Primary Chat**'s timeline.
_Avoid_: Subtask, Dispatch, Delegation card

**Quote Chip**:
An explicit context reference attached to an outgoing message in a **Primary Chat** so a **Primary Agent** reply can be handed to a **Delegation Run**, or a **Delegation Run**'s result can be brought back to the **Primary Agent**.
_Avoid_: Context attachment, Reference pill, Handoff block

### Group Chat

**Group Chat**:
A peer multi-agent **Chat** with no **Primary Agent**, where the user explicitly addresses **Group Members** via `@member` and participants read the shared conversation body.
_Avoid_: Group room, Group channel, Multi-agent thread, Concurrent group chat

**Group Member**:
A peer agent session participating in a **Group Chat** (identified by `provider #N`, for example `codex #1`), addressable via `@member`, able to read the **Group Chat**'s shared conversation body, and optionally being promoted into an independent **Primary Chat**.
_Avoid_: Group agent, Participant chat, Sub-session

**Member Turn**:
A single addressed turn dispatched (via `@member` or Peek) to a **Group Member**, recorded chronologically as its own entry in the **Group Chat**'s timeline.
_Avoid_: Group dispatch, Subtask
