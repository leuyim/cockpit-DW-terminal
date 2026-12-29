#!/usr/bin/env sh
set -eu

PLUGIN_NAME="dw-terminal"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC_DIR="$SCRIPT_DIR/$PLUGIN_NAME"
RESURRECT_SRC="$SCRIPT_DIR/scripts/dw-terminal-resurrect.py"

MODE="user"
UNINSTALL=0
ENABLE_BOOT=1
SKIP_DEPS=0

usage() {
  cat <<EOF
Usage: ./install.sh [options]

All-in-one installer (Developed by Dim Works): automatically checks/installs
required dependencies (tmux, python3) and enables server-reboot persistence.

Options:
  --user                 Install to \${XDG_DATA_HOME:-\$HOME/.local/share}/cockpit/$PLUGIN_NAME (default, no sudo)
  --system               Install to /usr/share/cockpit/$PLUGIN_NAME (requires root/sudo)
  --enable-boot-persist  (Default) Enable systemd --user reboot recovery units
  --no-boot-persist      Skip installing systemd --user reboot recovery units
  --skip-deps            Skip automatic package installation of tmux/python3 (for offline/CI sandboxes)
  --uninstall            Remove the plugin (and any installed boot-persist units)
  -h, --help             Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user) MODE="user" ;;
    --system) MODE="system" ;;
    --enable-boot-persist) ENABLE_BOOT=1 ;;
    --no-boot-persist) ENABLE_BOOT=0 ;;
    --skip-deps) SKIP_DEPS=1 ;;
    --uninstall) UNINSTALL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

if [ "$MODE" = "system" ]; then
  TARGET_DIR="/usr/share/cockpit/$PLUGIN_NAME"
  SYSTEMD_USER_DIR="/usr/lib/systemd/user"
else
  DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
  TARGET_DIR="$DATA_HOME/cockpit/$PLUGIN_NAME"
  CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
  SYSTEMD_USER_DIR="$CONFIG_HOME/systemd/user"
fi

ensure_dependencies() {
  if [ "$SKIP_DEPS" -eq 1 ]; then
    return 0
  fi
  MISSING=""
  command -v tmux >/dev/null 2>&1 || MISSING="$MISSING tmux"
  command -v python3 >/dev/null 2>&1 || MISSING="$MISSING python3"
  MISSING="${MISSING# }"
  if [ -z "$MISSING" ]; then
    return 0
  fi
  echo "Installing required runtime dependencies: $MISSING"
  PREFIX=""
  if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      PREFIX="sudo"
    else
      echo "Error: missing ($MISSING) and sudo not available. Install them as root and re-run." >&2
      return 1
    fi
  fi
  if command -v dnf >/dev/null 2>&1; then
    $PREFIX dnf install -y $MISSING
  elif command -v apt-get >/dev/null 2>&1; then
    $PREFIX apt-get update && $PREFIX apt-get install -y $MISSING
  elif command -v zypper >/dev/null 2>&1; then
    $PREFIX zypper install -y $MISSING
  elif command -v pacman >/dev/null 2>&1; then
    $PREFIX pacman -S --noconfirm $MISSING
  elif command -v apk >/dev/null 2>&1; then
    $PREFIX apk add $MISSING
  else
    echo "Warning: unsupported package manager; please install: $MISSING" >&2
    return 1
  fi
}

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

ensure_dependencies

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

if [ "$ENABLE_BOOT" -eq 1 ] && [ -f "$TARGET_DIR/bin/dw-terminal-resurrect.py" ]; then
  mkdir -p "$SYSTEMD_USER_DIR"
  RESURRECT_BIN="$TARGET_DIR/bin/dw-terminal-resurrect.py"
  if [ "$MODE" = "user" ] && [ "$DATA_HOME" = "$HOME/.local/share" ]; then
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
  chmod 644 "$SYSTEMD_USER_DIR/dw-terminal-resurrect.service" \
            "$SYSTEMD_USER_DIR/dw-terminal-snapshot.service" \
            "$SYSTEMD_USER_DIR/dw-terminal-snapshot.timer"
  echo "Installed systemd --user reboot persistence units in: $SYSTEMD_USER_DIR"
  if [ "$MODE" = "user" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    systemctl --user enable --now dw-terminal-resurrect.service dw-terminal-snapshot.timer >/dev/null 2>&1 || true
  fi
  echo "Tip: to auto-restore sessions on boot even before logging in, run once:"
  echo "  sudo loginctl enable-linger \"\$USER\""
fi

if command -v cockpit-bridge >/dev/null 2>&1; then
  if cockpit-bridge --packages 2>/dev/null | grep -q "$PLUGIN_NAME"; then
    echo "Cockpit detected plugin '$PLUGIN_NAME'."
  else
    echo "Note: reload Cockpit in your browser (Ctrl+Shift+R)."
  fi
fi
