# Herdr Loom

Run Claude Code, Codex, Antigravity, and Pi together in one Herdr window. Keep every project pinned on the left with inline context bars and subscription limits underneath, switch a collapsible panel between Files, Git, and unified session History, and collaborate across agents inside native Chat with `@agent` delegation or peer Group Chat.

![Herdr Loom](preview.png)

## What you see

Herdr Loom installs under the `herdr-loom` layout ID (`layouts/herdr-loom.json` / `layout:herdr-loom`) with rounded panels and VS Code Light Modern / Dark Modern themes that follow Herdr's light/dark appearance:

- **Top bar (`titlebar`, 40 px):** Window drag strip, centered OmniSearch trigger (`⌘P` / `⌘⇧F` / `⌃⇧F`), Git branch picker, and worktree picker (`wb-titlebar`).
- **Left rail (`projects`, 240 px):** The projects list (`wb-projects`) saves its order when you drag a row. Existing <kbd>⌃</kbd>+number shortcuts keep working. Below it are live sessions with inline context bars (`wb-agents`) and a bottom-left quota meter (`usage-meter`).
- **Tool panel (`sidebar-panel`, 280 px):** Collapsible switcher (`wb-tools`) toggling Files (`wb-explorer`), Git (`wb-git`), and unified History (`wb-history`).
- **Center workspace (`center`):** Tab strip (`wb-tabs`) with custom launchers and line/column readout above terminals, editors, diffs, and native Chat panes (`wb-pane`).

## How it behaves

- **Native Chat over your own CLIs (`⌘I`):** Opens **Pi**, **Claude Code**, **Codex**, **Antigravity**, or custom ACP agents registered in the unified provider registry — keeping each CLI's login, settings, MCP servers, skills, and session history intact. Supports **Split right**, in-pane `⌘F` find, Antigravity **Orchestrator** Planner/Executor switching (`/orchestrator` or footer chip) with plan handoff cards, and clicking file paths straight into the built-in editor.
- **Delegate without leaving a Primary Chat:** Start a message with `@agent` (for example `@codex write tests for this parser`) to launch a background **Delegation Run** inside a Chat-scoped **Delegated Session** while the **Primary Agent** keeps ownership. Pass outputs explicitly via **Quote Chips**, approve tool calls inline, inspect live runs in Peek, promote any **Delegated Session** into its own **Primary Chat** tab, or toggle bounded opt-in autonomous delegation.
- **Collaborate in a peer Group Chat:** Open a **Group Chat** with no **Primary Agent**, add peer **Group Members** (`provider #N`), and address **Member Turns** via `@member` over the shared conversation body, with Peek and promotion to independent **Primary Chat** tabs.
- **Project-scoped search and history:** Press `⌘P` (files & recent files), `⌘⇧F` (content grep), or `⌃⇧F` (live search) in one popup that switches modes without closing; press `⌘⇧H` to browse, preview, and resume sessions across supported providers.
- **File previews and links:** Plain HTTP(S) URLs in native Chat replies are clickable. Markdown opens in its rendered view by default. Click **View Source** to edit in the same tab, using the editor's draft, save, and conflict handling. Supported Mermaid diagrams render locally. Unsupported syntax or render failures leave the source visible. HTML falls back to visible source plus an explicit system-browser button when Herdr Browser is unavailable.
- **Context and quota visibility:** Read live context fill beside every active Chat or TUI session, and open provider quota cards upward from the bottom-left `usage-meter`.

## Built from

Install from this repository using the plain installer script rather than rebuilding mods from scratch. The script checks every mod with `herdr-app check`, refreshes Loom's `wb-*` mods, `usage-meter`, and offline bundled Chat runtime, adds missing shared `ide-*` editor mods, and installs missing VS Code Modern theme files without overwriting existing theme files. It merges `layout:herdr-loom` keybindings without switching the active layout or changing other layout configuration:

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"herdr-loom"}'
```

Reinstalling is idempotent and preserves user-customized keybindings.

## Watch out

- Requires macOS, Herdr 0.1.18+, Node.js 20+, `hc`, and at least one supported CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH`; `rg` is recommended for content search.
- Registers under the `herdr-loom` layout ID (`layouts/herdr-loom.json` / `layout:herdr-loom`). The installer leaves the active layout unchanged. Run the command above to switch to Herdr Loom.
- Shared `ide-*` mods (from `herdr-ide`, MIT) are added only when missing so existing local copies are never replaced.
- Herdr popups size to their content, so OmniSearch uses a fixed list height; Herdr's own dialogs, menus, and terminal selection keep native styling.
- Licenses and notices for bundled upstream components are listed in `THIRD_PARTY_NOTICES.md`.

## Done when

1. Run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm it exits with status 0.
2. Run `herdr-app do layout.switch '{"name":"herdr-loom"}'` and verify the projects rail, live sessions list, bottom-left `usage-meter`, Files/Git/History panel, and tab strip render with VS Code Modern light or dark colors. Drag a project row and confirm the order stays saved and existing <kbd>⌃</kbd>+number shortcuts still work.
3. Press `⌘P` for project file search, `⌘⇧H` for unified session history, and `⌘I` to launch a **Primary Chat** or **Group Chat**.
4. In a **Primary Chat**, verify `@agent` starts a **Delegation Run** in a **Delegated Session**, a file link previews the file, and a path with a line number opens editable source at that line.
5. Re-run `~/code/herdr-loom/scripts/install-quartz.sh` and confirm reinstall is idempotent and preserves custom keybindings.
```
