#!/bin/sh
# Copies the Matrix layout, theme and mods from your Herdr app home into this
# folder, ready to publish. Leaves behind what is yours or generated: data,
# caches, editor type files, and the rain picture the layout happens to show.
set -eu
HOME_DIR="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$HERE/layouts" "$HERE/themes" "$HERE/mods"
cp "$HOME_DIR/layouts/matrix.svg" "$HERE/layouts/"
cp "$HOME_DIR/themes/matrix.json" "$HERE/themes/"
# The live layout's pane background steps through rain pictures while the
# rain behind the chat window is on. The package starts plain: that setting
# is off for a new install.
python3 -I - "$HOME_DIR/layouts/matrix.json" "$HERE/layouts/matrix.json" <<'EOF'
import json, sys
src, dst = sys.argv[1], sys.argv[2]
tree = json.load(open(src))
def walk(node):
    if isinstance(node, dict):
        pane = (node.get("content") or {}).get("pane") if isinstance(node.get("content"), dict) else None
        if node.get("id") == "main" and isinstance(pane, dict):
            pane["background"] = "background"
        for child in node.get("children", []):
            walk(child)
walk(tree)
with open(dst, "w") as f:
    json.dump(tree, f, indent=2)
    f.write("\n")
EOF
for mod in matrix matrix-tabs; do
  rm -rf "$HERE/mods/$mod"
  rsync -a \
    --exclude 'gpui-kit.d.ts' --exclude '*.d.ts' --exclude 'jsconfig.json' --exclude '.DS_Store' \
    --exclude '__pycache__' --exclude '*.pyc' --exclude 'data' \
    "$HOME_DIR/mods/$mod/" "$HERE/mods/$mod/"
done
echo "Copied the Matrix layout, theme and mods into $HERE"
