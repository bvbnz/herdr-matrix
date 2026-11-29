#!/bin/sh
# Removes the Matrix layout from your Herdr app home.
#
# Nothing is deleted: the layout, theme, both mods and Matrix's data move to
# matrix-backups/removed-<date-time>/ in your Herdr app home. To remove them
# for good, delete that folder.
#
# Before you run this, switch Herdr to another layout (press ctrl-shift-l).
set -eu

HOME_DIR="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
PATHS="layouts/matrix.json layouts/matrix.svg themes/matrix.json mods/matrix mods/matrix-tabs data/matrix"
BACKUP="$HOME_DIR/matrix-backups/removed-$(date +%Y%m%d-%H%M%S)"

MOVED=""
for path in $PATHS; do
  if [ -e "$HOME_DIR/$path" ]; then
    mkdir -p "$BACKUP/$(dirname "$path")"
    mv "$HOME_DIR/$path" "$BACKUP/$path"
    MOVED="$MOVED $path"
  fi
done

if [ -z "$MOVED" ]; then
  echo "Matrix isn't installed in $HOME_DIR. Nothing to remove."
  exit 0
fi

echo "Moved Matrix to $BACKUP"
SETTINGS="$HOME_DIR/settings.json"
if [ -f "$SETTINGS" ] && grep -q "mods/matrix/sounds" "$SETTINGS" 2>/dev/null; then
  echo "Your settings.json still points Herdr's sounds at Matrix. To get Herdr's own sounds back, delete the \"done\" and \"blocked\" lines under \"sounds\" in $SETTINGS."
fi
echo "If you added the Matrix lines to your Claude Code status line script, delete them too."
