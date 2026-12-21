[简体中文](README.zh-CN.md)

# Herdr Loom

A multi-project, multi-agent workbench for [Herdr](https://herdr.dev): every project sits in a persistent left rail with live sessions and provider usage underneath, a clean rounded sidebar switches between Files, Git, and unified session History, and the center workspace brings together terminals, file editors, diffs, and a native multi-provider Chat with `@agent` delegation, Quote Chips, and peer Group Chat.

> Herdr Loom installs into Herdr under the `quartz` layout ID (`layouts/quartz.json` / `layout:quartz`) to stay backwards-compatible with existing installs and scripts.

![Herdr Loom](preview.png)

```text
┌──────────────────────────────────────────────────────────────────────┐
│                   ⌕  Search files in <project>…  ⌘P        master ▾  │
├─────────────┬──────────────────┬─────────────────────────────────────┤
│ PROJECTS    │ 文件   Git  历史  │  Chat   main.js   terminal     + ▾  │
│ ● api       │                  ├─────────────────────────────────────┤
│   web       │  Files /         │                                     │
│   infra     │  Git changes /   │   Primary Chat (@agent runs, Quote  │
│             │  Session history │   Chips), Group Chat, terminal,     │
│ Agents      │                  │   editor, or diff                   │
│   ~ context │                  │                                     │
│ Usage       │                  │                         Ln 12, Col 3│
└─────────────┴──────────────────┴─────────────────────────────────────┘
```

## Core capabilities

- **Native multi-provider Chat.** Built-in `herdr-chat` (`mods/chat`, `mods/new-chat`, `mods/chat-menu`, `runtime/herdr-chat/`) supports **Pi**, **Claude Code**, **Codex**, and **Antigravity** out of the box, plus custom ACP providers through the unified provider registry (`runtime/providers/builtin.json`) and generic ACP adapter (`runtime/herdr-chat/host/acp-adapter.js`). Includes Monocode-style reading hierarchy, bounded scroll wells, draggable width handles, clickable file links (`wb-links`), **Split right** in the `⌘I` launcher, Codex fast service tier selection, Antigravity ACP elicitation & `/skill` discovery, and in-pane `⌘F` find.
- **Primary Chat delegation, Quote Chips, and opt-in autonomous delegation.** Typing a leading `@agent` starts a background **Delegation Run** in a new or existing Chat-scoped **Delegated Session** while the **Primary Agent** keeps ownership of the **Primary Chat**. Context moves explicitly in either direction via **Quote Chips**, with inline Allow/Deny approval controls, Peek inspection, promotion to an independent **Primary Chat** tab, and sidecar persistence across restarts with lazy relaunch. When opted in, the **Primary Agent** can also start bounded background **Delegation Runs** via the local delegation bridge.
- **Peer Group Chat.** Create a **Group Chat** with no **Primary Agent** where peer **Group Members** (`provider #N`) read the shared conversation body and execute addressed **Member Turns** via `@member`, complete with Peek inspection and promotion to an independent **Primary Chat** tab.
- **Unified History, OmniSearch & session restore.**
  - `wb-history` (`⌘⇧H`) browses, filters, previews, and resumes sessions across supported providers per project workspace.
  - `wb-search` merges file search (`⌘P`, empty box lists recent files), content grep (`⌘⇧F`), and live search (`⌃⇧F`) into one popup scoped to the active space's project folder; pressing another search key while open switches mode instead of closing.
  - `wb-session-restore` restores spaces and sessions across restarts.
- **Usage Meter & agent observability.** Bottom-left `usage-meter` opens provider quota cards upward (`bottom_left`), while `wb-agents` adds inline context bars for built-in Chat and local TUI agents alongside chat token telemetry and Codex background activity observability.
- **Clean workbench frame.** Always-visible projects rail (`wb-projects`), panel tabs (`文件` / `Git` / `历史`), line/column indicator at the end of the tab strip (`wb-tabs`), and hairline-free rounded panels with `quartz-light` and `quartz-dark` themes.

## Install

Requires macOS, Herdr 0.1.18 or newer, Node.js 20 or newer, `hc`, and at least one supported agent CLI (`pi`, `claude`, `codex`, or `agy`) on `PATH`. `rg` is recommended for content search.

### Shell installer

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh

herdr-app do layout.switch '{"name":"quartz"}'   # activate Herdr Loom (quartz layout)
```

### Agent-guided install (`herdr.dev/layouts`)

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

See [`RECIPE.md`](RECIPE.md) for the full layout specification and verification steps.

The installer copies Loom's `wb-*` mods, adapted `usage-meter`, bundled Chat mods (`chat`, `new-chat`, `chat-menu`), offline host runtime (`runtime/herdr-chat`), shared provider registry (`runtime/providers`), layout, both themes, and `layout:quartz` keybindings into `~/.config/herdr-app`. Loom's own mods and Chat runtime refresh on reinstall; shared `ide-*` editor mods (from [herdr-ide](https://github.com/shanto462/herdr-ide), MIT) are installed only when missing. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Keys

In [`keys.json`](keys.json) (`layout:quartz`, `mod:ide-editor`, `mod:chat`):

| Key | Does |
| --- | --- |
| `⌘P` | Search file names |
| `⌘⇧F` | Search file contents |
| `⌃⇧F` | Live workspace / session search |
| `⌘F` | Find in active Chat or editor pane |
| `⌘⇧E` / `⌘⇧G` / `⌘⇧H` | Show Files / Git / History in the tool panel |
| `⌘B` | Collapse or show the tool panel |
| `⌘⇧P` | Command palette |
| `⌘N` | New space from a folder |
| `⌘S` | Save the shown file |
| `⌘I` | Open the built-in Chat launcher |

Chat-specific shortcuts (`Enter` steer, `⌥Enter` follow-up, `⇧⌘M` model, `⇧⌘T` effort, `⇧⌘A` mode, `⇧⌘R` resume, etc.) are documented in [`mods/chat/KEYS.md`](mods/chat/KEYS.md).

## What is in the pack

| Component | What it provides |
| --- | --- |
| `wb-projects` | Persistent projects rail per Herdr space |
| `wb-tools` | `文件` / `Git` / `历史` switcher tabs at the top of the panel |
| `wb-titlebar` | Search field, branch picker, and worktree picker |
| `wb-tabs` | Tab strip with launchers and the shown file's line and column |
| `wb-search` | OmniSearch popup (files, content, live search, and replace) |
| `wb-commands` | Command palette |
| `wb-explorer`, `wb-git` | File tree and Git panel with rounded rows |
| `wb-history` | Unified session history across supported providers with preview and resume |
| `wb-agents`, `wb-pane` | Sessions list with inline context bars and rounded pane header |
| `wb-session-restore`, `wb-links` | Cross-restart session recovery and clickable file link routing |
| `usage-meter` | Bottom-left provider quota card and live activity |
| `chat`, `new-chat`, `chat-menu` | Native multi-provider Chat UI, `@agent` delegation, Group Chat, launcher (`⌘I`), and terminal menu |
| `runtime/providers/`, `runtime/herdr-chat/` | Unified provider registry, history path resolvers, generic ACP adapter, and host runtime |

Underneath sit `ide-editor`, `ide-changes`, `ide-editor-menu`, `ide-outline`, `ide-branches`, `ide-worktrees`, `ide-spaces`, `ide-fileops`, and `ide-explorer` from `herdr-ide`.

## Themes & customization

- **Themes.** `themes/quartz-light.json` and `themes/quartz-dark.json` follow the system appearance; any other Herdr theme still works without breaking shapes or spacing.
- **Launchers.** `mods/wb-tabs/config.js` lets you pin custom tab buttons (`claude`, `codex`, shell, etc.) and saved project shortcuts.
- **Panel widths & keys.** Edit `layouts/quartz.json` (`projects`, `sidebar-panel`, `center`) or copy any binding from `keys.json` into your Herdr `keys.json`.

## Notes and limits

- Popups size themselves to their content in Herdr; the search list therefore has a fixed height rather than filling the window.
- A space shows the tabs you opened in it: no Home page is shown, and any Home tab left by an earlier layout is closed (never a space's last tab).
- Herdr's own dialogs, menus, and terminal selection keep Herdr's native shapes.

## Credits and license

Loom-specific code is MIT; see [`LICENSE`](LICENSE). Bundled upstream mods retain their upstream MIT notices in their mod folders; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

- `ide-*` editor, diff/history pages, pickers, outline, and file icons: adapted/used from [herdr-ide](https://github.com/shanto462/herdr-ide) (MIT).
- `chat`, `new-chat`, `chat-menu`, `runtime/herdr-chat`: adapted from [herdr-chat](https://github.com/ChmaraX/herdr-chat) (MIT).
- `usage-meter`: adapted from [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter) (MIT).
- `wb-agents` and `wb-pane`: derived from Herdr's shipped mods and extended with inline context bars and Chat routing.
