#!/usr/bin/env sh
set -eu

PLUGIN_NAME="dw-terminal"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC_DIR="$SCRIPT_DIR/$PLUGIN_NAME"
RESURRECT_SRC="$SCRIPT_DIR/scripts/dw-terminal-resurrect.py"

MODE="user"
UNINSTALL=0
ENABLE_BOOT=0

usage() {
  cat <<EOF
Usage: ./install.sh [options]

Options:
  --user                 Install to \${XDG_DATA_HOME:-\$HOME/.local/share}/cockpit/$PLUGIN_NAME (default, no sudo)
  --system               Install to /usr/share/cockpit/$PLUGIN_NAME (requires root/sudo)
  --enable-boot-persist  (--user only) Enable systemd --user units to snapshot & restore tmux sessions on server reboot
  --uninstall            Remove the plugin (and any user boot-persist units) from the selected destination
  -h, --help             Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user) MODE="user" ;;
    --system) MODE="system" ;;
    --enable-boot-persist) ENABLE_BOOT=1 ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

if [ "$MODE" = "system" ]; then
  TARGET_DIR="/usr/share/cockpit/$PLUGIN_NAME"
  SYSTEMD_USER_DIR=""
else
  DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
  TARGET_DIR="$DATA_HOME/cockpit/$PLUGIN_NAME"
  CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
  SYSTEMD_USER_DIR="$CONFIG_HOME/systemd/user"
fi

remove_boot_units() {
  if [ -n "$SYSTEMD_USER_DIR" ] && [ -d "$SYSTEMD_USER_DIR" ]; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now dw-terminal-snapshot.timer dw-terminal-resurrect.service >/dev/null 2>&1 || true
    fi
    rm -f "$SYSTEMD_USER_DIR/dw-terminal-resurrect.service" \
          "$SYSTEMD_USER_DIR/dw-terminal-snapshot.service" \
          "$SYSTEMD_USER_DIR/dw-terminal-snapshot.timer"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  remove_boot_units
  case "$TARGET_DIR" in
    */cockpit/dw-terminal) ;;
    *) echo "Refusing unsafe target path: $TARGET_DIR" >&2; exit 1 ;;
  esac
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

mkdir -p "$TARGET_DIR/dist" "$TARGET_DIR/bin"
cp "$SRC_DIR/manifest.json" "$TARGET_DIR/manifest.json"
cp "$SRC_DIR/index.html" "$TARGET_DIR/index.html"
cp "$SRC_DIR/index.css" "$TARGET_DIR/index.css"
cp "$SRC_DIR/dist/dw-terminal.min.js" "$TARGET_DIR/dist/dw-terminal.min.js"
cp "$SRC_DIR/dist/xterm.css" "$TARGET_DIR/dist/xterm.css"
chmod 644 "$TARGET_DIR/manifest.json" "$TARGET_DIR/index.html" "$TARGET_DIR/index.css" \
          "$TARGET_DIR/dist/dw-terminal.min.js" "$TARGET_DIR/dist/xterm.css"

if [ -f "$RESURRECT_SRC" ]; then
  cp "$RESURRECT_SRC" "$TARGET_DIR/bin/dw-terminal-resurrect.py"
  chmod 755 "$TARGET_DIR/bin/dw-terminal-resurrect.py"
fi

echo "Installed $PLUGIN_NAME to: $TARGET_DIR"

if [ "$ENABLE_BOOT" -eq 1 ]; then
  if [ "$MODE" = "system" ]; then
    echo "Note: --enable-boot-persist applies to --user mode only. Skipping systemd --user units."
  elif [ -f "$TARGET_DIR/bin/dw-terminal-resurrect.py" ]; then
    mkdir -p "$SYSTEMD_USER_DIR"
    RESURRECT_BIN="$TARGET_DIR/bin/dw-terminal-resurrect.py"
    if [ "$DATA_HOME" = "$HOME/.local/share" ]; then
      RESURRECT_BIN="%h/.local/share/cockpit/$PLUGIN_NAME/bin/dw-terminal-resurrect.py"
    fi
    cat > "$SYSTEMD_USER_DIR/dw-terminal-resurrect.service" <<EOF
[Unit]
Description=Restore cockpit-DW-terminal tmux sessions after server reboot
After=network.target

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/env python3 "$RESURRECT_BIN" --restore
RemainAfterExit=yes

[Install]
WantedBy=default.target
EOF
    cat > "$SYSTEMD_USER_DIR/dw-terminal-snapshot.service" <<EOF
[Unit]
Description=Save cockpit-DW-terminal tmux snapshot for server-reboot recovery

[Service]
Type=oneshot
UMask=0077
NoNewPrivileges=yes
ExecStart=/usr/bin/env python3 "$RESURRECT_BIN" --save
EOF
    cat > "$SYSTEMD_USER_DIR/dw-terminal-snapshot.timer" <<EOF
[Unit]
Description=Periodically snapshot cockpit-DW-terminal tmux sessions

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
Persistent=true

[Install]
WantedBy=timers.target
EOF
    echo "Installed systemd --user reboot persistence units in: $SYSTEMD_USER_DIR"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      systemctl --user enable --now dw-terminal-resurrect.service dw-terminal-snapshot.timer >/dev/null 2>&1 || true
    fi
    echo "Tip: to auto-restore sessions on boot even before logging in, run once:"
    echo "  sudo loginctl enable-linger \"\$USER\""
  fi
fi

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
