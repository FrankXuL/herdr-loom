# Chat shortcuts

The chat binds these keys in its own key context only: they work while the
chat pane has the keyboard, never in a terminal pane, and none of them is one
of Herdr's keys or a key in the shipped `keys.json`. The same actions work for
every agent. An action the agent can't do (permission modes for Pi, effort for
a model without levels) says so in an in-pane toast notification.

The defaults below are macOS's (`keys.default.json`).

**On Linux and Windows** `keys.default.linux.json` replaces the chords that differ there:
Ctrl where macOS has ⌘ (Super belongs to the desktop), on chords that Herdr's
own Linux keys, the desktop and the chat's text fields leave free:

| Action | Linux default |
|---|---|
| `model` / `effort` / `mode` | Ctrl+Shift+M / Ctrl+Shift+I / Ctrl+Shift+A |
| `tui` | Ctrl+Alt+Shift+T |
| `resume` | Ctrl+Shift+R |
| `latest` | Ctrl+Shift+↓ |
| `focusComposer` | Ctrl+L |
| `newChat` | Ctrl+Alt+N |

The others are the same as on macOS. Ctrl+C is a text field's copy there, so
`stop` on Ctrl+C works outside the composer and the pickers' fields only (the
Stop button's tooltip leaves it out); Esc stops the run anywhere. Checked
against Herdr 0.1.16's Linux keys, gpui-kit's text fields
(`crates/base/src/input/base/state.rs`), GNOME's defaults
(`org.gnome.desktop.wm.keybindings`, gnome-shell, gnome-settings-daemon's
media keys with Ubuntu's Ctrl+Alt+T) and KDE Plasma's (KWin, plasma-workspace,
Konsole's Ctrl+Alt+T).

| Action | Default | What it does |
|---|---|---|
| `steer` | ↩ (`enter`) | Sends the message. While the recipient is busy, it adds the message to that recipient's FIFO. Enter never inserts into or interrupts the active turn. |
| `followUp` | ⌥↩ (`alt-enter`) | Adds the message to that recipient's FIFO while it is busy. It waits for the current turn to finish. |
| `model` | ⇧⌘M (`cmd-shift-m`) | Opens the model picker. Press it again to close the picker. |
| `effort` | ⇧⌘T (`cmd-shift-t`) | Opens the thinking-level (effort) picker. |
| `cycleEffort` | none | Switches to the next thinking level the model allows, wrapping around, and says it in an in-pane toast notification ("Thinking: high"). It works only in the composer, and not while a menu is open. |
| `mode` | ⇧⌘A (`cmd-shift-a`) | Opens the permission-mode picker (Claude Code, Codex, Antigravity). |
| `cycleMode` | ⇧⇥ (`shift-tab`) | Switches to the next permission mode. For an agent with no permission modes (Pi), it switches to the next thinking level. It works only in the composer, and not while a menu is open. |
| `stop` | ⌃C (`ctrl-c`) | Stops the agent's run. Esc stops it too. |
| `tui` | ⌥⌘T (`cmd-alt-t`) | Continues the chat in the agent's own terminal UI (`/tui`). |
| `resume` | ⇧⌘R (`cmd-shift-r`) | Opens the sessions picker (`/resume`). |
| `latest` | ⇧⌘B (`cmd-shift-b`) | Scrolls to the latest message. |
| `focusComposer` | ⌘L (`cmd-l`) | Puts the keyboard back in the composer and closes an open picker. |
| `newChat` | ⇧⌘N (`cmd-shift-n`) | Opens a new chat tab with the same agent in the same folder. |

`steer` and `followUp` work in the composer only. In a menu Enter picks, and
on an approval card with nothing typed it answers. Shift+Enter is always a new
line. If you unbind `steer` (or move it to another chord), Enter in the composer
types a new line.

## Cards

With nothing typed in the composer, a card the agent waits on takes the keys:

- An approval card: 1–9 pick a choice, Enter the allow choice, Esc denies.
- A question card: one option is highlighted, at first the one the agent
  recommends (else the first). ↑↓ move the highlight through every question's
  options and its Other field. Enter answers the question with the highlighted
  option and moves on to the next unanswered question; when none is left, it
  sends the answers. Space ticks options of a multi-select question (Enter
  takes the highlighted one only when none is ticked); on a single-select
  question it does nothing. 1–9 pick an option of the highlighted question.
  On an Other field, Enter puts the keyboard in it. There, Enter answers with
  what you typed, and Esc hands the keyboard back to the composer. On a
  single-select question an option and Other text exclude each other: the
  card shows what it sends. Esc in the composer cancels the card.

## The queue

The pending-send queue is shared by Composer and Peek for each recipient.
While a recipient is busy, Enter and Send add to its queue. Follow-up always
waits for the current turn to finish. The Host may also hold messages after
dispatch, separately from the app's pending-send queue.

Use **Send now** to try inserting a pending message into the current turn when
the active provider supports it. Loom offers this action for Agy CLI 1.5.13
and later.
MyFlicker supports it when the connected agent advertises the capability.
Otherwise, **Move to front** only reorders the pending message. Neither action
interrupts the current turn.

Stop pauses the recipient's pending-send queue. A new explicit message sent
while idle starts on its own and does not resume that backlog. **Continue
queue** resumes the paused queue.

The keys that open a chat (the launcher, ⌘I by default, and one per agent)
aren't chat keys: they are Herdr's global keys. Set them in the `"global"`
part of the same file, then run `./install.sh` again (it puts them in Herdr's
`keys.json`):

```json
{ "global": { "open": "cmd-i", "pi": "cmd-j p", "claude": null, "codex": null } }
```

`open` is the launcher (`mod.open:new-chat`), `pi`/`claude`/`codex` open that
agent's chat at once (`new-chat.pi`…). Left out: the default (⌘I for `open`,
⌘J A when ⌘I is taken; on Linux and Windows Ctrl+Alt+Shift+P; the others unbound). A chord you choose replaces what
had it, and uninstall puts that back. In the launcher, P, C and X pick.

macOS turns ⌘. into Esc before an app sees it, so `stop` uses ⌃C.

## Your own keys

Put your overrides in `~/.config/herdr-app/data/herdr-chat/keys.json`. It uses the
same shape as `keys.default.json` in this folder, and goes over the defaults
(on Linux, over the Linux ones):

```json
{
  "model": "cmd-shift-y",
  "stop": null,
  "latest": ["cmd-shift-b", "cmd-shift-down"]
}
```

- A string binds one chord. A list binds several.
- `null` unbinds the action.
- Actions you leave out keep their defaults.
- Chords use Herdr's spelling: `cmd`, `ctrl`, `alt`, `shift`, joined with `-`.
  A space separates the steps of a sequence. `cmd` is the platform key: ⌘ on
  macOS, Super on Linux (where the desktop often takes it), so on Linux you
  usually want `ctrl`. The chat and the installer show `cmd` as "Super" there.
- On Linux a chord that is a text field's own key (Ctrl+C, Ctrl+A, Ctrl+Z,
  Ctrl+End and the other Ctrl editing keys) works outside the chat's text
  fields only, whatever action you bind it to: inside them it stays theirs.
- A chord you give one action leaves the action that has it by default. For
  example `{"cycleEffort": "shift-tab"}` takes Shift+Tab from `cycleMode`, so
  you don't have to unbind `cycleMode` too.
- If a chord is invalid, only its own action loses its binding. The chat's
  debug dump lists the error under `keyErrors`, along with a chord you bound
  to two actions.

Pi's TUI keys, for example:

```json
{
  "model": "ctrl-l",
  "cycleEffort": "shift-tab",
  "cycleMode": null
}
```

Nothing in the composer binds ⌃L, so `ctrl-l` reaches the chat's action.

The chat reads the file when it starts. After you edit it, restart the app.
A mod reload rebinds your keys too, but a key that you removed can stay bound
until the app restarts.

Tooltips (the model, effort and mode chips, the Stop button), picker titles and
the `/` menu (`/model`, `/thinking`, `/resume`, `/tui`) show the key that is
bound now.
