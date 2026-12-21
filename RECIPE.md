# Herdr Loom

A multi-project, multi-agent workbench layout for Herdr with a persistent projects rail, rounded Files / Git / unified History sidebar, OmniSearch, provider quota tracking, and native multi-provider Chat supporting Primary Chat `@agent` delegation, Quote Chips, and peer Group Chat.

![Herdr Loom](preview.png)

## What you see

Herdr Loom installs into Herdr under the `quartz` layout ID (`layouts/quartz.json` / `layout:quartz`) for backwards compatibility with existing installs and scripts, while using hairline-free rounded panels and adaptive `quartz-light` and `quartz-dark` themes.

- **Top bar (`wb-titlebar`)**: Drag handle, centered project-scoped search trigger (`⌘P` / `⌘⇧F` / `⌃⇧F`), branch picker, and worktree picker.
- **Left rail (`projects`, 240 px)**: Always-visible projects list (`wb-projects`), live sessions list with inline context bars (`wb-agents`), and bottom-left provider quota card (`usage-meter`).
- **Tool panel (`sidebar-panel`, 280 px)**: Rounded switcher tabs (`wb-tools`) toggling Files (`wb-explorer`), Git (`wb-git`), and unified History (`wb-history`).
- **Center workspace (`center`)**: Tab strip (`wb-tabs`) with custom launchers and the shown file's line/column indicator above terminals, editors, diffs, and native multi-provider Chat panes (`wb-pane` headers).

## How it behaves

- **Native multi-provider Chat**: Built-in `chat`, `new-chat`, and `chat-menu` mods connect **Pi**, **Claude Code**, **Codex**, and **Antigravity** (plus custom ACP providers registered through the unified provider registry and generic ACP adapter). Features Monocode-style reading hierarchy, bounded scroll wells, draggable width handles, clickable file links (`wb-links`), **Split right** in the `⌘I` launcher, Codex fast service tier selection, Antigravity ACP elicitation and `/skill` discovery, and in-pane `⌘F` find.
- **Primary Chat delegation and Quote Chips**: In a **Primary Chat**, a leading `@agent` starts a background **Delegation Run** inside a Chat-scoped **Delegated Session** while the **Primary Agent** retains ownership. Pass context explicitly in either direction via **Quote Chips**, review inline Allow/Deny approvals, inspect progress in Peek, promote a **Delegated Session** into an independent **Primary Chat** tab, and recover persisted sidecars across restarts with lazy relaunch. Opt-in autonomous delegation lets the **Primary Agent** call the local delegation bridge within bounded per-Chat budgets.
- **Peer Group Chat**: Start a **Group Chat** with no **Primary Agent** where peer **Group Members** (`provider #N`) read the shared conversation body, run addressed **Member Turns** via `@member`, can be inspected in Peek, and can be promoted into independent **Primary Chat** tabs.
- **Unified History, OmniSearch, and Session Restore**: Browse, filter, preview, and resume sessions across supported providers per project (`⌘⇧H`). OmniSearch (`wb-search`) merges file lookup (`⌘P`), content grep (`⌘⇧F`), and live search (`⌃⇧F`) into one popup scoped to the active project; pressing another search shortcut switches modes instead of closing. `wb-session-restore` recovers spaces and sessions across restarts.
- **Quota and context observability**: Bottom-left `usage-meter` opens provider quota popovers upward (`bottom_left`), while `wb-agents` renders inline context bars for built-in Chat and local TUI agents alongside Chat token telemetry.

## Built from

Clone this repository and run the plain installer script (it checks mods with `herdr-app check`, refreshes Loom-owned mods and offline bundled Chat runtime, installs missing shared `ide-*` editor mods, copies `quartz-light` / `quartz-dark` themes, and merges `layout:quartz` keybindings without touching other layouts):

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"quartz"}'
```

The installer keeps the internal `quartz` layout ID so existing installs upgrade seamlessly. Reinstalling automatically clears any older layout overlay keys while preserving user-customized bindings.

## Watch out

- Requires macOS, Herdr 0.1.18 or newer, Node.js 20 or newer, `hc`, and at least one supported agent CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH`. `rg` is recommended for content search.
- Shared `ide-*` editor mods (from `herdr-ide`, MIT) are installed only when missing so existing local copies are never overwritten or downgraded.
- Herdr popups size to their content, so OmniSearch uses a fixed list height rather than filling the window.
- Herdr's own dialogs, menus, and terminal selection keep Herdr's native shapes.
- Bundled upstream mods retain their original MIT license notices; see `THIRD_PARTY_NOTICES.md`.

## Done when

1. Run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm it exits cleanly with no errors.
2. Run `herdr-app do layout.switch '{"name":"quartz"}'` and confirm the projects rail, live sessions list, bottom-left `usage-meter`, Files/Git/History panel, and tab strip appear with `quartz-light` or `quartz-dark`.
3. Press `⌘P` to search files in the active project, `⌘⇧H` to preview unified session history, and `⌘I` to open a native **Primary Chat** or **Group Chat**.
4. In a **Primary Chat**, verify a leading `@agent` starts a **Delegation Run** in a **Delegated Session** and that clicking a file path opens it in the built-in editor.
5. Re-run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm reinstall is idempotent and preserves any custom keybindings.
