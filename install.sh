#!/usr/bin/env sh
set -eu

PLUGIN_NAME="dw-terminal"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC_DIR="$SCRIPT_DIR/$PLUGIN_NAME"

MODE="user"
UNINSTALL=0

usage() {
  cat <<EOF
Usage: ./install.sh [options]

Options:
  --user        Install to \${XDG_DATA_HOME:-\$HOME/.local/share}/cockpit/$PLUGIN_NAME (default, no sudo)
  --system      Install to /usr/share/cockpit/$PLUGIN_NAME (requires root/sudo)
  --uninstall   Remove the plugin from the selected destination
  -h, --help    Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user) MODE="user" ;;
    --system) MODE="system" ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

if [ "$MODE" = "system" ]; then
  TARGET_DIR="/usr/share/cockpit/$PLUGIN_NAME"
else
  DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
  TARGET_DIR="$DATA_HOME/cockpit/$PLUGIN_NAME"
fi

if [ "$UNINSTALL" -eq 1 ]; then
  if [ -d "$TARGET_DIR" ]; then
    rm -rf "$TARGET_DIR"
    echo "Uninstalled: $TARGET_DIR"
  else
    echo "Not installed at: $TARGET_DIR"
  fi
  exit 0
fi

if [ ! -f "$SRC_DIR/manifest.json" ] || [ ! -f "$SRC_DIR/dist/dw-terminal.min.js" ] || [ ! -f "$SRC_DIR/dist/xterm.css" ]; then
  echo "Error: missing plugin files under $SRC_DIR (run 'npm run build' if developing from source)." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR/dist"
cp "$SRC_DIR/manifest.json" "$TARGET_DIR/manifest.json"
cp "$SRC_DIR/index.html" "$TARGET_DIR/index.html"
cp "$SRC_DIR/index.css" "$TARGET_DIR/index.css"
cp "$SRC_DIR/dist/dw-terminal.min.js" "$TARGET_DIR/dist/dw-terminal.min.js"
cp "$SRC_DIR/dist/xterm.css" "$TARGET_DIR/dist/xterm.css"
chmod 644 "$TARGET_DIR/manifest.json" "$TARGET_DIR/index.html" "$TARGET_DIR/index.css" \
          "$TARGET_DIR/dist/dw-terminal.min.js" "$TARGET_DIR/dist/xterm.css"

echo "Installed $PLUGIN_NAME to: $TARGET_DIR"

if command -v cockpit-bridge >/dev/null 2>&1; then
  if cockpit-bridge --packages 2>/dev/null | grep -q "$PLUGIN_NAME"; then
    echo "Cockpit detected plugin '$PLUGIN_NAME'."
  else
    echo "Note: reload Cockpit in your browser (Ctrl+Shift+R)."
  fi
fi

if ! command -v tmux >/dev/null 2>&1; then
  HINT="sudo dnf install -y tmux  # or: sudo apt install -y tmux"
  if [ -r /etc/os-release ]; then
    OS_ID=$(tr '[:upper:]' '[:lower:]' < /etc/os-release)
    case "$OS_ID" in
      *almalinux*|*rocky*|*rhel*|*centos*|*fedora*)
        HINT="sudo dnf install -y tmux" ;;
      *ubuntu*|*debian*|*mint*|*pop*)
        HINT="sudo apt update && sudo apt install -y tmux" ;;
      *opensuse*|*sles*|*suse*)
        HINT="sudo zypper install -y tmux" ;;
      *arch*|*manjaro*|*endeavouros*)
        HINT="sudo pacman -S --noconfirm tmux" ;;
      *alpine*)
        HINT="sudo apk add tmux" ;;
    esac
  fi
  echo "Tip: tmux is not installed. The plugin works with a fallback shell, or install tmux for persistent sessions:"
  echo "  $HINT"
fi
