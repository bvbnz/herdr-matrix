#!/bin/sh
# Installs the Matrix layout into your Herdr app home.
#
#   ./install.sh           Installs. Stops if any Matrix file is already there.
#   ./install.sh --update  Replaces an earlier install. The old copy moves to
#                          matrix-backups/<date-time>/ in your Herdr app home.
#
# Your Matrix settings and data (data/matrix) stay as they are either way.
set -eu

HOME_DIR="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PATHS="layouts/matrix.json layouts/matrix.svg themes/matrix.json mods/matrix mods/matrix-tabs"
NEEDS="0.1.16"

case "${1:-}" in
  "") MODE=install ;;
  --update) MODE=update ;;
  *) echo "Usage: ./install.sh [--update]" >&2; exit 2 ;;
esac

case "$(uname -s)" in
  Darwin|Linux) ;;
  *) echo "Note: Matrix supports macOS and Linux. It may not work on this system." >&2 ;;
esac

if ! command -v herdr-app >/dev/null 2>&1; then
  echo "Stopped: herdr-app isn't on your PATH. Install the Herdr app ($NEEDS or later), then run this again." >&2
  exit 1
fi

# The version is the last word of `herdr-app --version`, for example 0.1.16.
HAVE="$(herdr-app --version 2>/dev/null | awk '{print $NF}')"
older() {
  # True when version $1 is older than version $2 (three numbers each).
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 }
    exit 1 }'
}
if [ -n "$HAVE" ] && older "$HAVE" "$NEEDS"; then
  echo "Stopped: Matrix needs Herdr $NEEDS or later, and you have $HAVE. Update Herdr, then run this again." >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1 && ! command -v python >/dev/null 2>&1; then
  echo "Note: Python 3.9 or later isn't on your PATH. Most Matrix panels need it to read Claude Code's files." >&2
fi

FOUND=""
for path in $PATHS; do
  [ -e "$HOME_DIR/$path" ] && FOUND="$FOUND $path"
done

if [ -n "$FOUND" ]; then
  if [ "$MODE" = install ]; then
    echo "Stopped: Matrix is already installed in $HOME_DIR. To replace it, run: ./install.sh --update" >&2
    exit 1
  fi
  BACKUP="$HOME_DIR/matrix-backups/$(date +%Y%m%d-%H%M%S)"
  for path in $FOUND; do
    mkdir -p "$BACKUP/$(dirname "$path")"
    mv "$HOME_DIR/$path" "$BACKUP/$path"
  done
  echo "Moved the old copy to $BACKUP"
fi

mkdir -p "$HOME_DIR/layouts" "$HOME_DIR/themes" "$HOME_DIR/mods"
cp "$HERE/layouts/matrix.json" "$HERE/layouts/matrix.svg" "$HOME_DIR/layouts/"
cp "$HERE/themes/matrix.json" "$HOME_DIR/themes/"
cp -R "$HERE/mods/matrix" "$HERE/mods/matrix-tabs" "$HOME_DIR/mods/"
herdr-app check "$HOME_DIR/mods/matrix"
herdr-app check "$HOME_DIR/mods/matrix-tabs"
echo "Installed. To show it, press ctrl-shift-l until Matrix appears, or run: herdr-app do layout.switch '{\"name\":\"matrix\"}'"
