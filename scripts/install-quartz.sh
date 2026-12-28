#!/bin/sh
# Installs the Herdr Loom layout: its wb-* mods, the shared provider registry, bundled upstream
# mods and the editor mods it builds on (both added only when missing), layout, themes and keys.
# The frame is maintained here (`wb-*`); the other mods remain upstream-owned.
#
#   scripts/install-quartz.sh
#   HERDR_APP_HOME=... scripts/install-quartz.sh
set -eu

APP="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
NEW="wb-projects wb-tools wb-titlebar wb-tabs wb-home wb-tab-menu wb-search wb-commands wb-explorer wb-git wb-history wb-agents wb-pane wb-session-restore wb-links wb-file-preview usage-meter"
SHARED="ide-explorer ide-editor ide-editor-menu ide-changes ide-fileops ide-outline ide-branches ide-worktrees ide-spaces"

usage() {
  echo "usage: $0" >&2
  exit 2
}

if [ "$#" -ne 0 ]; then
  usage
fi

command -v herdr-app >/dev/null 2>&1 || { echo "herdr-app is not on PATH" >&2; exit 1; }
[ -d "$APP" ] || { echo "no Herdr app folder at $APP" >&2; exit 1; }

PREVIEW_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/herdr-loom-file-preview.XXXXXX")"
PREVIEW_MOD="$PREVIEW_STAGE/wb-file-preview"
STAGE=""
cleanup() {
  rm -rf "$PREVIEW_STAGE"
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
node "$REPO/scripts/assemble-file-preview.mjs" "$REPO" "$PREVIEW_MOD" >/dev/null

for m in $NEW $SHARED; do
  CHECK_MOD="$REPO/mods/$m"
  [ "$m" != "wb-file-preview" ] || CHECK_MOD="$PREVIEW_MOD"
  herdr-app check "$CHECK_MOD" >/dev/null 2>&1 || { echo "check failed: mods/$m" >&2; exit 1; }
done

# Compose and validate config before replacing installed mods or themes. The
# private staging directory is discarded if any later install step fails.
STAGE="$(mktemp -d "$APP/.quartz-install.XXXXXX")"
python3 "$REPO/scripts/configure-quartz.py" prepare "$REPO" "$APP" "$STAGE"

# A mod folder must appear with its mod.json already in place, or Herdr docks it.
# wb-* mods are this layout's own: always replaced. Bundled upstream mods and shared ide-*
# mods are only installed when missing, so an installed copy is never replaced or downgraded.
mkdir -p "$APP/mods-incoming"
for m in $NEW; do
  rm -rf "$APP/mods-incoming/$m"
  SOURCE_MOD="$REPO/mods/$m"
  [ "$m" != "wb-file-preview" ] || SOURCE_MOD="$PREVIEW_MOD"
  rsync -a --exclude '*.d.ts' --exclude 'jsconfig.json' --exclude '.DS_Store' --exclude '*.error' \
    "$SOURCE_MOD/" "$APP/mods-incoming/$m/"
  rm -rf "$APP/mods/$m"
  mv "$APP/mods-incoming/$m" "$APP/mods/"
done
MISSING=""
for m in $SHARED; do
  [ -d "$APP/mods/$m" ] && continue
  MISSING="$MISSING $m"
  rsync -a --exclude '*.d.ts' --exclude 'jsconfig.json' --exclude '.DS_Store' --exclude '*.error' \
    "$REPO/mods/$m/" "$APP/mods-incoming/$m/"
  mv "$APP/mods-incoming/$m" "$APP/mods/"
done
rmdir "$APP/mods-incoming" 2>/dev/null || true
[ -z "$MISSING" ] || echo "added missing shared mods:$MISSING"

install_theme_if_missing() {
  theme_source_path="$1"
  theme_target_path="$APP/themes/$(basename "$theme_source_path")"
  if [ ! -e "$theme_target_path" ] && [ ! -L "$theme_target_path" ]; then
    cp "$theme_source_path" "$theme_target_path"
  fi
}
mkdir -p "$APP/themes"
install_theme_if_missing "$REPO/themes/herdr-vscode-light-modern.json"
install_theme_if_missing "$REPO/themes/herdr-vscode-dark-modern.json"

for m in $NEW; do herdr-app check "$APP/mods/$m" >/dev/null 2>&1 || { echo "installed check failed: $m" >&2; exit 1; }; done

python3 "$REPO/scripts/configure-quartz.py" commit "$APP" "$STAGE"
rm -rf "$STAGE" "$PREVIEW_STAGE"
trap - EXIT HUP INT TERM

echo "installed: $(echo $NEW | wc -w | tr -d ' ') Herdr Loom mods, $(echo $SHARED | wc -w | tr -d ' ') shared mods, layouts/herdr-loom.json, layout:herdr-loom keys"
echo "switch to it:  herdr-app do layout.switch '{\"name\":\"herdr-loom\"}'"
echo "other layouts and the active layout are unchanged"
