[简体中文](README.zh-CN.md)

# Herdr Loom

**A calm, multi-project, multi-agent workbench for [Herdr](https://herdr.dev).**

Keep every project, live agent session, quota meter, file tree, Git diff, session history, and native multi-provider Chat in one hairline-free rounded workspace — built for running Pi, Claude Code, Codex, and Antigravity side by side.

![macOS](https://img.shields.io/badge/platform-macOS-black?style=flat-square)
![Herdr](https://img.shields.io/badge/Herdr-0.1.18%2B-0f766e?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

![Herdr Loom](preview.png)

## Quick start

**Prerequisites:** macOS, Herdr 0.1.18+, Node.js 20+, `hc`, and at least one supported CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH` (`rg` recommended for content search).

### Install via shell

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"quartz"}'
```

### Install via agent (`herdr.dev/layouts`)

Paste this into any agent running inside Herdr:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

> **Layout ID note:** Herdr Loom registers under the `quartz` layout ID (`layouts/quartz.json` / `layout:quartz`) to keep existing installs and scripts compatible. See [`RECIPE.md`](RECIPE.md) for the full gallery recipe and verification steps.

## Highlights

### Native multi-provider Chat
Open a native Chat tab (`⌘I`, or **Split right** beside your current pane) for **Pi**, **Claude Code**, **Codex**, or **Antigravity** — plus any custom ACP-compatible agent added to the unified provider registry. Enjoy readable Monocode output hierarchy, bounded scroll wells, clickable file links that open directly in the built-in editor, in-pane `⌘F` search, Codex fast service tier switching, and Antigravity ACP forms & `/skill` discovery.

### Two multi-agent workflows built in
- **Primary Chat with `@agent` delegation:** Keep one **Primary Agent** in charge while starting background **Delegation Runs** in Chat-scoped **Delegated Sessions** via `@agent`. Pass context cleanly in either direction with **Quote Chips**, approve tool calls inline, inspect live progress in Peek, promote any **Delegated Session** into its own **Primary Chat** tab, or opt in to bounded autonomous delegation.
- **Peer Group Chat:** Start a **Group Chat** with no **Primary Agent** where peer **Group Members** (`provider #N`) share the conversation body, take addressed **Member Turns** via `@member`, and can be promoted into independent **Primary Chat** tabs anytime.

### Project-scoped search, history, and recovery
- **Unified OmniSearch:** `⌘P` (files & recent files), `⌘⇧F` (content grep), and `⌃⇧F` (live search) share one project-scoped popup — press another shortcut while open to switch modes instantly.
- **Unified History (`⌘⇧H`):** Browse, filter, preview, and resume past sessions across supported providers per project.
- **Session Restore:** Reopen spaces, tabs, and Chat sidecars cleanly across Herdr restarts with lazy relaunch.

### Live context & quota observability
- **Inline context bars:** See live context usage next to every active Chat and local TUI session in the left rail.
- **Bottom-left Usage Meter:** Click the footer meter to inspect provider quota cards upward without covering your workspace.

### Hairline-free multi-project frame
- Always-visible **Projects** rail on the left, collapsible **Files / Git / History** rounded panel in the middle, and a clean tab strip with live line/column indicators in the center.
- Ships with adaptive `quartz-light` and `quartz-dark` themes that follow macOS appearance.

## Keyboard shortcuts

Defined in [`keys.json`](keys.json) (`layout:quartz`, `mod:ide-editor`, `mod:chat`):

| Shortcut | Action |
| --- | --- |
| `⌘I` | Open Chat launcher (Primary Chat, Group Chat, Split right) |
| `⌘P` / `⌘⇧F` / `⌃⇧F` | OmniSearch: files / content / live search |
| `⌘F` | Find inside active Chat or editor pane |
| `⌘⇧E` / `⌘⇧G` / `⌘⇧H` | Switch tool panel to Files / Git / History |
| `⌘B` | Toggle tool panel |
| `⌘⇧P` | Command palette |
| `⌘N` | Open a folder as a new space |
| `⌘S` | Save current file |
| `⌘W` / `⌘⇧W` | Close active tab / close active pane |

Chat-internal shortcuts (`Enter` steer, `⌥Enter` follow-up, `⇧⌘M` model, `⇧⌘T` effort, `⇧⌘A` mode, `⇧⌘R` resume, etc.) are listed in [`mods/chat/KEYS.md`](mods/chat/KEYS.md).

## Customization

- **Themes:** `themes/quartz-light.json` and `themes/quartz-dark.json` follow system appearance; switching to any other Herdr theme preserves layout geometry and spacing.
- **Tab launchers:** Pin your own quick-launch commands (`claude`, `codex`, shell, or saved project shortcuts) in `mods/wb-tabs/config.js`.
- **Panel widths & keys:** Adjust column sizes (`projects`, `sidebar-panel`, `center`) in `layouts/quartz.json`, or override any chord in `~/.config/herdr-app/keys.json` — reinstalls preserve custom bindings.

## What's inside

The installer refreshes Loom's own mods and offline Chat runtime on every reinstall while installing shared `ide-*` editor mods only when missing (never overwriting existing local copies).

<details>
<summary>View bundled modules and runtime directories</summary>

| Component | Role |
| --- | --- |
| `wb-projects` | Persistent projects rail per Herdr space |
| `wb-tools` | Files / Git / History panel switcher |
| `wb-titlebar` | Search trigger, Git branch picker, and worktree picker |
| `wb-tabs`, `wb-home`, `wb-tab-menu` | Tab strip, custom launchers, dirty-file close handling, and line/column indicator |
| `wb-search`, `wb-commands` | Unified OmniSearch popup and command palette |
| `wb-explorer`, `wb-git` | Rounded file tree and Git changes panel |
| `wb-history` | Unified cross-provider session history with preview and resume |
| `wb-agents`, `wb-pane` | Live sessions list with inline context bars and rounded pane headers |
| `wb-session-restore`, `wb-links` | Cross-restart recovery and clickable file-path routing |
| `usage-meter` | Bottom-left provider quota popover and live activity |
| `chat`, `new-chat`, `chat-menu` | Native multi-provider Chat UI, `@agent` delegation, Group Chat, launcher, and terminal menu |
| `runtime/providers/`, `runtime/herdr-chat/` | Unified provider registry, history path resolvers, generic ACP adapter, and offline host runtime |

Shared editor foundation (installed when missing): `ide-editor`, `ide-changes`, `ide-editor-menu`, `ide-outline`, `ide-branches`, `ide-worktrees`, `ide-spaces`, `ide-fileops`, and `ide-explorer` from [herdr-ide](https://github.com/shanto462/herdr-ide) (MIT).

</details>

## Notes

- Herdr popups size to their content, so the OmniSearch results list uses a fixed height rather than stretching to the window height.
- Spaces show only tabs you open (no persistent Home page; stale Home tabs left by other layouts close automatically once another tab exists).
- Herdr's native dialogs, context menus, and terminal selection keep Herdr's native styling.

## Credits & license

Loom-authored code is MIT-licensed; see [`LICENSE`](LICENSE). Bundled upstream components retain their original MIT notices in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

- [herdr-ide](https://github.com/shanto462/herdr-ide) (MIT) — `ide-*` editor, diff/history pages, pickers, outline, and file icons.
- [herdr-chat](https://github.com/ChmaraX/herdr-chat) (MIT) — `chat`, `new-chat`, `chat-menu`, and `runtime/herdr-chat` foundation.
- [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter) (MIT) — `usage-meter` foundation.
- Herdr shipped mods — `wb-agents` and `wb-pane` base implementations.
