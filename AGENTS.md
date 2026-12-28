# Herdr Loom (FrankXuL/herdr-loom) — Agent Notes

A multi-project workbench layout and native multi-agent Chat suite for Herdr.
The repository and brand name is **Herdr Loom** (`FrankXuL/herdr-loom`), and its layout ID and keybinding namespace are `herdr-loom` (`layouts/herdr-loom.json`, `layout:herdr-loom`). The layout uses VS Code Modern light/dark themes. Install scripts (`scripts/install-quartz.sh`, `scripts/configure-quartz.py`) and provider/runtime storage names retain `quartz` for compatibility. **Do not rename remaining internal `quartz` IDs unless explicitly asked.**

## Domain language & ADRs

- Read `GLOSSARY.md` and relevant `docs/adr/` files before changing Chat or delegation behavior.
- Use exact canonical terms from `GLOSSARY.md` and avoid every term listed under `_Avoid_`.
- Surface and confirm any change that contradicts an accepted ADR (`docs/adr/*`) rather than silently bypassing it.

## Architecture & hard boundaries

- **Never edit `runtime/herdr-chat/host/main.js`**: it is a ~170k-line bundled upstream `herdr-chat` artifact (ADR-0001). Implement host/provider extensions in `runtime/herdr-chat/host/acp-adapter.js`, `runtime/herdr-chat/host/providers-loader.js`, `runtime/providers/`, or `mods/chat/`.
- **Chat runtime gotchas**: read `docs/agents/chat-runtime.md` before changing `mods/chat/` runtime paths, async GPUI event handlers, host env injection, or outgoing prompt composition.
- **Keep bundled `mods/ide-*` minimal**: `ide-*` mods come from `herdr-ide` and are installed only when missing; put workbench features in `mods/wb-*`, `mods/chat*`, and `mods/usage-meter`.
- **GPUI-kit UI invariants**:
  - Never allocate a `ScrollHandle` inside `render()`.
  - Keep scroll wheel listeners outside `overflow_y_scrollbar` scroll wells.
  - Keep narrow sidebar rows (such as `history-filter-row` in `mods/wb-history`) wrap-safe (`flex_wrap`) so multi-provider controls never clip.

## Directory map

- `mods/chat/`, `mods/new-chat/`, `mods/chat-menu/` — Native multi-provider Chat UI, `@agent` delegation, Quote Chips, sidecar persistence, launcher (`⌘I`), and terminal menu.
- `mods/wb-*` — Workbench frame & panels (`wb-projects`, `wb-tools`, `wb-titlebar`, `wb-tabs`, `wb-search`, `wb-commands`, `wb-explorer`, `wb-git`, `wb-history`, `wb-agents`, `wb-pane`, `wb-session-restore`, `wb-links`).
- `mods/usage-meter/` — Adapted bottom-left provider quota meter and live routing.
- `mods/ide-*` — Shared upstream `herdr-ide` editor, diff, branch, worktree, outline, and space mods.
- `runtime/providers/`, `runtime/herdr-chat/` — Unified provider registry (`builtin.json`), history path resolvers, ACP adapter, and bundled host runtime.
- `layouts/`, `themes/`, `keys.json`, `scripts/` — Herdr Loom layout definition, light/dark themes, keybindings, and installer/configurator scripts.
- `docs/`, `tests/` — ADRs, agent docs, dev notes, and Node/Python automated test suites.

## Verification & git hygiene

- Full repo check (static guards + Node + Python + `herdr-app check`): `node scripts/check.mjs` (`--static` for fast local guards).
- Code review judgement standards: read `CODING_STANDARDS.md` during `/code-review`.
- Node unit tests: `node --test tests/*.test.mjs` (or `node --test tests/<file>.test.mjs` while iterating).
- Python script tests: `python3 -m unittest discover -s tests -p 'test_*.py'`.
- Herdr mod validation (when `herdr-app` is installed): `herdr-app check mods/<mod>`.
- `wb-file-preview` needs assembled native validation: `stage="$(mktemp -d)"; node scripts/assemble-file-preview.mjs "$PWD" "$stage/wb-file-preview"; herdr-app check "$stage/wb-file-preview"; rm -rf "$stage"` (the assembly includes `ide-editor` JavaScript and all files under `runtime/mermaid/`; the installer and `scripts/check.mjs` do this automatically).
- Local reinstall with native Chat enabled: `sh scripts/install-quartz.sh`.
- Keep working-draft notes in `docs/dev/` out of unrelated feature/fix commits.
- **Primary workspace & worktree workflow**: Keep the primary checkout clean on the latest `main` (`git pull --ff-only origin main`). Do all feature, bug-fix, and experiment development in a dedicated `git worktree` (for example `git worktree add ../herdr-loom-<topic> -b <branch> main`); integrate back into `main` only after verification passes, then prune the temporary worktree.
- Commit identity for this repository is `FrankXuL <FrankXuL@users.noreply.github.com>`.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `FrankXuL/herdr-loom`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

single-context: one root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.
