<p align="right"><a href="README.zh-CN.md">简体中文</a></p>

# Herdr Loom

## Run Claude Code, Codex, Antigravity, and Pi together in one Herdr window.

<p>
  <a href="#providers">Providers</a> ·
  <a href="#the-tour">The tour</a> ·
  <a href="#install">Install</a> ·
  <a href="#keys">Keys</a> ·
  <a href="#customization">Customization</a> ·
  <a href="RECIPE.md">Recipe</a>
</p>

Herdr Loom turns [Herdr](https://herdr.dev) into a multi-project workbench with a native chat for your coding agents, built-in file editing and Git diffing, project-wide search, unified session history, and quota tracking.

Each agent is still the CLI you already run in a terminal — same login, settings, MCP servers, skills, and session history. Loom only draws the interface and lets multiple agents collaborate inside one window.

It is not a full IDE. If you write most code by hand, keep your editor open. If you spend your day steering coding agents across several repositories and got tired of bouncing between four terminals, a diff viewer, and separate chat windows, this is built for that.

![Herdr Loom](preview.png)

## Providers

| Provider | CLI | Native Chat | `@agent` delegation & Group Chat | Unified History | Usage Meter | Extras |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| **Claude Code** | `claude` | Yes | Yes | Yes | Yes | Permission modes, thinking levels |
| **Codex** | `codex` | Yes | Yes | Yes | Yes | Fast service tier, background activity tracking |
| **Antigravity** | `agy` | Yes | Yes | Yes | Yes | Orchestrator (Planner/Executor), ACP forms, `/skill` discovery |
| **Pi** | `pi` | Yes | Yes | Yes | Custom\* | Native RPC transport |
| **Custom ACP** | Any ACP CLI | Yes | Yes | Optional | Custom\* | Register via unified provider registry |

<sub>* Extra or custom quota sources can be plugged into `usage-meter` locally via `custom-providers.json`.</sub>

When an Antigravity Chat runs an **Orchestrator** model, Loom adds a footer Planner/Executor chip and `/orchestrator` picker (synced with Antigravity CLI settings via idle reload), plus readable plan handoff and step progress cards.

## The tour

### One Primary Chat, several agents

**Bring in a second agent without losing your place.** Working through a refactor with Claude and want a second opinion or quick test pass? Type `@codex write edge-case tests for the parser` in the same composer.

- **Single owner:** Claude stays the **Primary Agent** of the **Primary Chat** while Codex runs a background **Delegation Run** inside a Chat-scoped **Delegated Session**.
- **Explicit context handoff:** Click Quote on any reply or completed run to attach a **Quote Chip** and pass that exact output to the next agent — nothing leaks silently.
- **Inline approvals & Peek:** Allow or deny tool calls directly on the card, open Peek to watch live output, or promote any **Delegated Session** into its own **Primary Chat** tab.
- **Opt-in autonomous delegation:** Toggle `Auto` on a **Primary Chat** when you want the **Primary Agent** to start bounded background **Delegation Runs** on its own.

In a supported **Primary Chat**, type `/rewind` and choose from the turn preview, hover your own message and choose `Rewind to this turn…`, or select `Rewind to turn…` from the Chat menu. In a six-turn Chat, previewing turn 4 and confirming keeps turns 1–3, removes turns 4–6 from the active history, and restores the original turn 4 prompt as an editable draft. Edit it and send it yourself to continue. Workspace files stay unchanged.

Where supported, `/fork` creates a branch from a chosen turn. `/clone-session` copies the full session.

For providers that support rebuilding in a new Chat, Loom shows a preview before creating it when exact rewind is unavailable. The confirmed history reference is attached once when you manually send the correction. If the selected turn is the first turn or the preview contains no carryable text, no history reference is attached. Earlier backend records may remain.

### Peer Group Chat

**Put two or three agents in the same conversation.** Press <kbd>⌘</kbd>+<kbd>I</kbd> to open a **Group Chat**, add peers like `claude #1` and `codex #1`, then write `@claude #1 review the API shape` followed by `@codex #1 check failure modes`.

- **No single owner:** Every **Group Member** reads the shared conversation body and takes addressed **Member Turns** via `@member`.
- **Same lifecycle controls:** Inspect any **Group Member** in Peek, stop a running turn, or promote a member into an independent **Primary Chat** tab at any point.

### Stay in the repo: search, history, files, and Git

**Read what an agent changed without switching apps.** The left rail keeps every project pinned. Drag a project row to reorder it, and Herdr saves the order. Existing <kbd>⌃</kbd>+number shortcuts keep working. The collapsible panel beside it switches between Files, Git, and unified session History for the active repository.

- **One search popup:** <kbd>⌘</kbd>+<kbd>P</kbd> searches files (showing recent files when empty), <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> greps contents, and <kbd>⌃</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> runs live search. Pressing another search key while the popup is open switches modes instead of closing.

![OmniSearch popup over the workbench](docs/images/omnisearch.png)

- **Click paths straight into the editor:** File paths inside Chat and terminals open at the right line in the built-in editor tab beside your conversation, with Git diffs plus branch and worktree pickers in the top bar.
- **Preview files and follow links:** Plain HTTP(S) URLs in native Chat replies are clickable. Click files in the tree or ordinary Chat links to preview them. Markdown opens in its rendered view by default. Click **View Source** to edit it in the same tab, using the editor's draft, save, and conflict handling. Supported Mermaid diagrams render locally. Unsupported syntax or render failures leave the source visible. HTML opens as a full page when `herdr-web-browser` is available on `PATH`. Otherwise, the source stays visible with a button to open the system default browser when clicked. File links with line numbers open editable source at that line.

![Workbench Files panel and rendered README preview](docs/images/workbench-files.png)

![Git panel with branch status and agent turns](docs/images/git-panel.png)

- **Unified History (<kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>H</kbd>):** Browse past sessions across all supported providers for the current project; a filter box switches harnesses (All / Group Chats / each provider), with keyword search, preview, resume and delete behind a second confirming click; spaces and sessions restore across restarts with lazy relaunch.

### Context and quotas in plain sight

**Know when a context window is filling up or a quota window is running low.**

- **Inline context bars:** Every live Chat and local TUI session in the left rail shows live context usage directly on its row.
- **Agent tasks and attention:** Claude Code / Codex task checklists unfold under the agent row (others show the current task and `2/5` progress); click the ring on an idle row to mark it unread and move it to Done; titles follow the session topic automatically (Antigravity reads its conversation title); the list has search and an all-spaces / current-space switch.
- **Bottom-left Usage Meter:** Click the footer meter to open provider quota cards upward without covering your active panes.
- **Built for long reads:** Native Chat supports **Split right** from <kbd>⌘</kbd>+<kbd>I</kbd>, bounded scroll wells for long tool output, draggable column widths, and in-pane <kbd>⌘</kbd>+<kbd>F</kbd> find.

## Install

Requires **macOS**, **Herdr 0.1.18+**, **Node.js 20+**, `hc`, and at least one supported CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH`. `rg` is recommended for content search.

### Shell installer

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"herdr-loom"}'
```

### Agent install (`herdr.dev/layouts`)

Paste into an agent running in Herdr:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

Herdr Loom uses the `herdr-loom` layout ID (`layouts/herdr-loom.json` / `layout:herdr-loom`). The installer registers this layout without switching the active layout or changing other layouts. Run the command above once to switch to Herdr Loom. Existing Herdr Loom shortcuts keep their values, with user bindings taking precedence over repository defaults. Reinstalling refreshes Loom's own mods and offline Chat runtime and installs missing shared `ide-*` editor mods without overwriting existing copies. See [`RECIPE.md`](RECIPE.md) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Keys

Defined in [`keys.json`](keys.json) (`layout:herdr-loom`, `mod:ide-editor`, `mod:chat`):

| Key | Action |
| --- | --- |
| <kbd>⌘</kbd>+<kbd>I</kbd> | Open Chat launcher (Primary Chat, Group Chat, Split right) |
| <kbd>⌘</kbd>+<kbd>P</kbd> | Search file names (lists recent files when empty) |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> | Search file contents |
| <kbd>⌃</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> | Live workspace / session search |
| <kbd>⌘</kbd>+<kbd>F</kbd> | Find in active Chat or editor pane |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>E</kbd> / <kbd>G</kbd> / <kbd>H</kbd> | Switch tool panel to Files / Git / History |
| <kbd>⌘</kbd>+<kbd>B</kbd> | Collapse or show tool panel |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>P</kbd> | Command palette |
| <kbd>⌘</kbd>+<kbd>N</kbd> | New space from folder |
| <kbd>⌘</kbd>+<kbd>S</kbd> | Save active file |
| <kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>P</kbd> | Jump to the next agent needing attention |
| <kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>1</kbd>–<kbd>9</kbd> | Jump to the first nine agents in the list |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>M</kbd> | Mark the focused agent unread / read |
| <kbd>⌘</kbd>+<kbd>W</kbd> / <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>W</kbd> | Close tab / close pane |

Chat-internal shortcuts (<kbd>Enter</kbd> steer, <kbd>⌥</kbd>+<kbd>Enter</kbd> follow-up, <kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>M</kbd> model, <kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>T</kbd> effort, <kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>A</kbd> mode, <kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>R</kbd> resume) live in [`mods/chat/KEYS.md`](mods/chat/KEYS.md).

## Customization

- **Themes:** Uses VS Code Light Modern and Dark Modern for Herdr's light and dark appearances. The installer also adds optional Gruvbox (dark/light, hard/medium/soft) and Catppuccin (Mocha/Latte) themes, adding only missing files and preserving existing customizations. To switch as a pair, set `"theme": { "light": "herdr-catppuccin-latte", "dark": "herdr-catppuccin" }` in `~/.config/herdr-app/settings.json` (Gruvbox: `gruvbox-light` / `gruvbox`), or run `herdr-app do app.theme '{"name":"gruvbox-medium"}'` for one theme.
- **Tab launchers:** Pin custom quick-launch buttons (`claude`, `codex`, shell, project shortcuts) in `mods/wb-tabs/config.js`.
- **Widths & keys:** Adjust `projects`, `sidebar-panel`, and `center` widths in `layouts/herdr-loom.json`, or override any chord in `~/.config/herdr-app/keys.json`.

## What's included

<details>
<summary>View bundled mods and runtime directories</summary>

| Component | Role |
| --- | --- |
| `wb-projects` | Persistent projects rail per Herdr space |
| `wb-tools` | Files / Git / History panel switcher |
| `wb-titlebar` | Search trigger, branch picker, and worktree picker |
| `wb-tabs`, `wb-home`, `wb-tab-menu` | Tab strip, launchers, dirty-file close prompts, and line/column readout |
| `wb-search`, `wb-commands` | Unified OmniSearch popup and command palette |
| `wb-explorer`, `wb-git` | File tree and Git changes panel |
| `wb-history` | Unified cross-provider session history with harness filter, preview, resume and delete |
| `wb-agents`, `wb-pane` | Agents list (context bars, task checklists, unread marks, search / scope, automatic titles) and pane headers |
| `wb-icons` | Material Icon Theme file icons and lookup shared by the file tree, tabs, Git panel and search |
| `wb-session-restore`, `wb-links` | Cross-restart recovery and clickable file-path routing |
| `usage-meter` | Bottom-left provider quota popover and live activity |
| `chat`, `new-chat`, `chat-menu` | Native Chat UI, `@agent` delegation, Group Chat, launcher, and terminal menu |
| `runtime/providers/`, `runtime/herdr-chat/` | Unified provider registry, history path resolvers, generic ACP adapter, and offline host runtime |

Shared editor mods (installed only when missing): `ide-editor`, `ide-changes`, `ide-editor-menu`, `ide-outline`, `ide-branches`, `ide-worktrees`, `ide-spaces`, `ide-fileops`, `ide-explorer` from [herdr-ide](https://github.com/shanto462/herdr-ide) (MIT).

</details>

## Limits

- Herdr popups size to their content, so the OmniSearch results list uses a fixed height rather than stretching to the window.
- Spaces show only the tabs you open (no persistent Home page; stale Home tabs left by other layouts close automatically once another tab exists).
- Herdr's native dialogs, context menus, and terminal selection keep Herdr's native shapes.

## Credits and license

Loom-authored code is MIT; see [`LICENSE`](LICENSE). Licenses and notices for bundled upstream components are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

- [herdr-ide](https://github.com/shanto462/herdr-ide) (MIT) — editor, diff/history pages, pickers, outline, and file icons
- [herdr-chat](https://github.com/ChmaraX/herdr-chat) (MIT) — `chat`, `new-chat`, `chat-menu`, and `runtime/herdr-chat` base
- [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter) (MIT) — `usage-meter` base
- Herdr shipped mods — `wb-agents` and `wb-pane` base
