#!/usr/bin/env python3
"""Server-reboot session snapshot & resurrector for cockpit-DW-terminal (Dim Works).

Stdlib only (Python 3.8+). ZERO `shell=True`, strict OWASP validation, atomic 0600 writes.
Usage:
  dw-terminal-resurrect.py --save    [--socket NAME] [--snapshot PATH]
  dw-terminal-resurrect.py --restore [--socket NAME] [--snapshot PATH] [--history-limit N]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$")
SOCKET_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$")
WINDOW_ID_RE = re.compile(r"^@[0-9]{1,12}$")
LAYOUT_RE = re.compile(r"^[0-9a-fA-F,x\[\]{}]{4,512}$")
WIN_NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._\- /]{0,47}$")
CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")

MAX_SESSIONS = 16
MAX_WINDOWS = 16
MAX_PANES = 12
MAX_SCROLLBACK_BYTES = 32 * 1024
MAX_SNAPSHOT_BYTES = 512 * 1024

SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"), "[REDACTED_PRIVATE_KEY]"),
    (re.compile(r"(Authorization\s*:\s*(?:Bearer|Basic)\s+)\S+", re.I), r"\1[REDACTED]"),
    (re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"), "[REDACTED_GH_TOKEN]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "[REDACTED_GH_PAT]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b"), "[REDACTED_API_KEY]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_AWS_KEY]"),
    (re.compile(r"(\b(?:password|passwd|secret|api_key|apikey|access_token|auth_token|aws_secret_access_key)\s*[:=]\s*['\"]?)[^\s'\"`]{4,}", re.I), r"\1[REDACTED]"),
]


def redact_secrets(text: str) -> str:
    out = str(text or "")
    for pat, repl in SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out


def default_snapshot_path() -> Path:
    data_home = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(data_home) / "cockpit-dw-terminal" / "snapshot.json"


def read_boot_id() -> str:
    try:
        return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def tmux_cmd(socket_name: str | None, args: list[str]) -> list[str]:
    base = ["tmux"]
    if socket_name:
        if not SOCKET_RE.match(socket_name):
            raise ValueError(f"Invalid tmux socket name: {socket_name!r}")
        base.extend(["-L", socket_name])
    base.extend(args)
    return base


def run_tmux(socket_name: str | None, args: list[str], *, check: bool = False) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        tmux_cmd(socket_name, args),
        capture_output=True,
        text=True,
        check=check,
    )


def valid_cwd(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    if not raw or len(raw) > 512 or not raw.startswith("/") or CTRL_RE.search(raw):
        return None
    if ".." in Path(raw).parts:
        return None
    return raw if os.path.isdir(raw) else None


def save_snapshot(socket_name: str | None, snapshot_path: Path, scrollback_lines: int = 400) -> int:
    res = run_tmux(
        socket_name,
        [
            "list-panes",
            "-a",
            "-F",
            "#{session_name}\t#{window_index}\t#{window_name}\t#{window_layout}\t#{pane_index}\t#{pane_current_path}\t#{pane_current_command}",
        ],
    )
    if res.returncode != 0:
        return 0  # No active tmux server; keep previous snapshot intact!

    sessions_map: dict[str, dict[int, dict[str, Any]]] = {}
    for raw_line in res.stdout.splitlines():
        parts = raw_line.strip().split("\t")
        if len(parts) < 7:
            continue
        s_name, w_idx_s, w_name, w_layout, p_idx_s, cwd, cmd = parts[:7]
        if not SESSION_RE.match(s_name):
            continue
        try:
            w_idx = int(w_idx_s)
            p_idx = int(p_idx_s)
        except ValueError:
            continue
        win_map = sessions_map.setdefault(s_name, {})
        win_obj = win_map.setdefault(
            w_idx,
            {
                "index": w_idx,
                "name": w_name if WIN_NAME_RE.match(w_name) and not CTRL_RE.search(w_name) else "",
                "layout": w_layout if LAYOUT_RE.match(w_layout) else "",
                "panes": [],
            },
        )
        safe_cwd = cwd if (cwd.startswith("/") and len(cwd) <= 512 and not CTRL_RE.search(cwd) and ".." not in Path(cwd).parts) else "/"
        win_obj["panes"].append(
            {
                "index": p_idx,
                "cwd": safe_cwd,
                "command": CTRL_RE.sub("", cmd)[:64],
            }
        )

    sessions: list[dict[str, Any]] = []
    scrollback: dict[str, str] = {}
    safe_scroll_lines = max(50, min(5000, int(scrollback_lines)))
    for s_name in list(sessions_map.keys())[:MAX_SESSIONS]:
        wins = [sessions_map[s_name][k] for k in sorted(sessions_map[s_name].keys())[:MAX_WINDOWS]]
        for w in wins:
            w["panes"] = sorted(w["panes"], key=lambda x: x["index"])[:MAX_PANES]
        sessions.append({"name": s_name, "windows": wins})
        cap = run_tmux(socket_name, ["capture-pane", "-p", "-S", f"-{safe_scroll_lines}", "-t", f"={s_name}:"])
        if cap.returncode == 0:
            text = redact_secrets(cap.stdout)
            if len(text) > MAX_SCROLLBACK_BYTES:
                text = text[-MAX_SCROLLBACK_BYTES:]
            scrollback[s_name] = text

    if not sessions:
        return 0

    payload: dict[str, Any] = {
        "version": 1,
        "boot_id": read_boot_id(),
        "saved_at": datetime.now(timezone.utc).isoformat(),
        "backend": "tmux",
        "openTabs": [{"sessionName": s["name"], "role": "user"} for s in sessions],
        "sessions": sessions,
        "scrollbackBySession": scrollback,
    }
    raw = json.dumps(payload, ensure_ascii=False)
    if len(raw.encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        payload["scrollbackBySession"] = {}
        raw = json.dumps(payload, ensure_ascii=False)

    if snapshot_path.parent.is_symlink():
        raise ValueError("Refusing symlink snapshot directory.")
    snapshot_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(snapshot_path.parent, 0o700)
    except OSError:
        pass
    p_st = os.lstat(snapshot_path.parent)
    if (p_st.st_mode & 0o022) != 0:
        raise ValueError("Refusing group/world-writable snapshot directory.")
    fd, tmp_name = tempfile.mkstemp(prefix=".dw-snap-", dir=str(snapshot_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(raw)
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, snapshot_path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    return len(sessions)


def restore_snapshot(socket_name: str | None, snapshot_path: Path, history_limit: int = 25000) -> int:
    if snapshot_path.parent.is_symlink():
        raise ValueError("Refusing symlink snapshot directory.")
    try:
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(snapshot_path, flags)
    except FileNotFoundError:
        return 0
    except OSError as exc:
        raise ValueError(f"Refusing unsafe snapshot path: {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Snapshot path must be a regular file.")
        if st.st_size > MAX_SNAPSHOT_BYTES * 2:
            raise ValueError("Snapshot file exceeds maximum safe size.")
        if st.st_uid != os.getuid():
            raise ValueError("Snapshot file owner mismatch.")
        if (st.st_mode & 0o022) != 0:
            raise ValueError("Refusing group/world-writable snapshot file.")
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            fd = -1
            raw_txt = fh.read()
    finally:
        if fd != -1:
            os.close(fd)
    data = json.loads(raw_txt)
    if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("sessions"), list):
        return 0

    safe_limit = str(max(2000, min(100000, int(history_limit))))
    restored = 0

    for sess in data["sessions"][:MAX_SESSIONS]:
        if not isinstance(sess, dict):
            continue
        s_name = str(sess.get("name") or "").strip()
        if not SESSION_RE.match(s_name):
            continue
        if run_tmux(socket_name, ["has-session", "-t", f"={s_name}"]).returncode == 0:
            continue

        wins = sess.get("windows") if isinstance(sess.get("windows"), list) else []
        wins = [w for w in wins if isinstance(w, dict)][:MAX_WINDOWS]
        if not wins:
            run_tmux(socket_name, ["new-session", "-d", "-s", s_name])
        else:
            for wi, win in enumerate(wins):
                panes = win.get("panes") if isinstance(win.get("panes"), list) else []
                panes = [p for p in panes if isinstance(p, dict)][:MAX_PANES]
                first_cwd = valid_cwd(panes[0].get("cwd")) if panes else None
                raw_wname = str(win.get("name") or "").strip()
                wname = raw_wname if (WIN_NAME_RE.match(raw_wname) and not CTRL_RE.search(raw_wname)) else ""

                if wi == 0:
                    argv = ["new-session", "-d", "-P", "-F", "#{window_id}", "-s", s_name]
                else:
                    argv = ["new-window", "-d", "-P", "-F", "#{window_id}", "-t", f"={s_name}:"]
                if wname:
                    argv.extend(["-n", wname])
                if first_cwd:
                    argv.extend(["-c", first_cwd])
                created = run_tmux(socket_name, argv)
                if created.returncode != 0:
                    continue

                raw_win_id = (created.stdout.strip().splitlines() or [""])[0].strip()
                target_win = raw_win_id if WINDOW_ID_RE.match(raw_win_id) else f"={s_name}:"

                for pane in panes[1:]:
                    p_cwd = valid_cwd(pane.get("cwd"))
                    s_argv = ["split-window", "-d", "-t", target_win]
                    if p_cwd:
                        s_argv.extend(["-c", p_cwd])
                    run_tmux(socket_name, s_argv)

                raw_layout = str(win.get("layout") or "").strip()
                if len(panes) > 1 and LAYOUT_RE.match(raw_layout):
                    run_tmux(socket_name, ["select-layout", "-t", target_win, raw_layout])

        run_tmux(socket_name, ["set-option", "-t", f"={s_name}:", "history-limit", safe_limit])
        run_tmux(socket_name, ["set-option", "-t", f"={s_name}:", "status", "on"])
        run_tmux(socket_name, ["set-option", "-s", "set-clipboard", "on"])
        restored += 1
    return restored


def main() -> int:
    parser = argparse.ArgumentParser(description="Save or restore cockpit-DW-terminal tmux snapshots across server reboots.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--save", action="store_true", help="Save live tmux sessions to snapshot file.")
    mode.add_argument("--restore", action="store_true", help="Restore tmux sessions from snapshot file.")
    parser.add_argument("--socket", default=None, help="Optional tmux socket name (-L).")
    parser.add_argument("--snapshot", default=None, help="Optional custom snapshot JSON path.")
    parser.add_argument("--history-limit", type=int, default=25000, help="tmux history-limit for restored sessions.")
    parser.add_argument("--scrollback-lines", type=int, default=400, help="Scrollback preview lines to capture on save.")
    args = parser.parse_args()

    snap_path = Path(args.snapshot) if args.snapshot else default_snapshot_path()
    try:
        if args.save:
            count = save_snapshot(args.socket, snap_path, scrollback_lines=args.scrollback_lines)
            print(f"SAVED {count} session(s) -> {snap_path}")
        else:
            count = restore_snapshot(args.socket, snap_path, history_limit=args.history_limit)
            print(f"RESTORED {count} session(s) <- {snap_path}")
        return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
