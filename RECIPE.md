# Herdr Loom

Keep every project, live agent session, quota meter, file diff, and multi-agent Chat in one calm Herdr window. Switch projects from the left rail, search files or unified session history scoped to your active repo, and run Pi, Claude Code, Codex, and Antigravity together through `@agent` delegation or peer Group Chat.

![Herdr Loom](preview.png)

## What you see

Herdr Loom installs under the `quartz` layout ID (`layouts/quartz.json` / `layout:quartz`) with hairline-free rounded panels and adaptive `quartz-light` / `quartz-dark` themes:

- **Top bar (`titlebar`, 40 px):** Window drag region, centered OmniSearch trigger (`⌘P` / `⌘⇧F` / `⌃⇧F`), Git branch picker, and worktree picker (`wb-titlebar`).
- **Left rail (`projects`, 240 px):** Persistent projects list (`wb-projects`), live sessions list with inline context bars (`wb-agents`), and a bottom-left quota meter (`usage-meter`).
- **Collapsible tool panel (`sidebar-panel`, 280 px):** Rounded switcher (`wb-tools`) toggling Files (`wb-explorer`), Git (`wb-git`), and unified History (`wb-history`).
- **Center workspace (`center`):** Tab strip (`wb-tabs`) with custom launchers and live line/column readout above terminals, editors, diffs, and native Chat panes (`wb-pane`).

## How it behaves

- **Press `⌘I` to launch native Chat** (or **Split right** beside the current pane) with **Pi**, **Claude Code**, **Codex**, **Antigravity**, or any custom ACP provider added to the unified provider registry. Click any file path in Chat to open it directly in the built-in editor.
- **Delegate inside a Primary Chat:** Start a message with `@agent` to launch a background **Delegation Run** in a Chat-scoped **Delegated Session** while the **Primary Agent** stays in control. Pass context in either direction with **Quote Chips**, approve tool calls inline, inspect runs in Peek, promote any **Delegated Session** to an independent **Primary Chat** tab, or enable opt-in autonomous delegation within per-Chat budgets.
- **Collaborate in a Group Chat:** Open a peer **Group Chat** with no **Primary Agent** where **Group Members** (`provider #N`) read the shared conversation body, run addressed **Member Turns** via `@member`, and can be promoted into standalone **Primary Chat** tabs.
- **Search and resume per project:** Press `⌘P` for files and recent files, `⌘⇧F` for content grep, or `⌃⇧F` for live search inside one project-scoped popup (press another shortcut while open to switch modes). Press `⌘⇧H` to preview and resume sessions across supported providers.
- **Track limits at a glance:** Watch inline context bars beside every active Chat or TUI session, and click the bottom-left `usage-meter` to pop provider quota cards upward.

## Built from

Install directly from this repository using the plain installer script rather than rebuilding mods from scratch. The script validates mods with `herdr-app check`, refreshes Loom-owned `wb-*` mods, `usage-meter`, and the offline bundled Chat runtime, installs missing shared `ide-*` editor mods, copies both themes, and merges `layout:quartz` keybindings without touching other layouts:

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"quartz"}'
```

Reinstalling is idempotent and preserves user-customized keybindings.

## Watch out

- Requires macOS, Herdr 0.1.18+, Node.js 20+, `hc`, and at least one supported agent CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH`; `rg` is recommended for content search.
- Installs under the `quartz` layout ID (`layouts/quartz.json` / `layout:quartz`) for backwards compatibility with existing Herdr installs.
- Shared `ide-*` mods (from `herdr-ide`, MIT) are added only when missing so existing local copies are never replaced.
- Herdr popups size to their content, so OmniSearch uses a fixed list height; Herdr's native dialogs and menus keep native styling.
- Bundled upstream mods retain their original MIT notices in `THIRD_PARTY_NOTICES.md`.

## Done when

1. Run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm it exits cleanly.
2. Run `herdr-app do layout.switch '{"name":"quartz"}'` and verify the projects rail, live sessions list, bottom-left `usage-meter`, Files/Git/History panel, and tab strip render with `quartz-light` or `quartz-dark`.
3. Press `⌘P` for project file search, `⌘⇧H` for unified session history, and `⌘I` to launch a **Primary Chat** or **Group Chat**.
4. In a **Primary Chat**, verify `@agent` starts a **Delegation Run** in a **Delegated Session** and clicking a file path opens it in the built-in editor.
5. Re-run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm reinstall is idempotent and preserves custom keybindings.
