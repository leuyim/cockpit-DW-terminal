<div align="center">

# cockpit-DW-terminal

**Ultra-fast, persistent `tmux`/PTY WebGL terminal plugin for [Linux Cockpit](https://cockpit-project.org/) — developed by [Dim Works](https://www.dimworks.org).**

[![CI](https://github.com/leuyim/cockpit-DW-terminal/actions/workflows/test.yml/badge.svg)](https://github.com/leuyim/cockpit-DW-terminal/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/leuyim/cockpit-DW-terminal?sort=semver)](https://github.com/leuyim/cockpit-DW-terminal/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cockpit](https://img.shields.io/badge/Cockpit-180%E2%80%93362%2B-0ea5e9.svg)](https://cockpit-project.org/)
[![Zero-CDN](https://img.shields.io/badge/Bundle-Rollup_Zero--CDN-38bdf8.svg)](rollup.config.mjs)
[![Security](https://img.shields.io/badge/OWASP_Top_10-Hardened-22c55e.svg)](SECURITY.md)

**English** · [Español (README.es.md)](README.es.md) · [Live Site](https://leuyim.github.io/cockpit-DW-terminal/)

<br>

![DW Terminal preview](docs/social-preview.png)

</div>

---

## Why `cockpit-DW-terminal`?

Cockpit's default terminal closes when your browser tab disconnects or network drops, forces memorizing `tmux` shortcuts, and fights mouse selection vs copy/paste. **DW Terminal v1.3.1** solves all of it in a single **all-in-one, zero-CDN, Rollup-bundled (`464 KB`)** package — **auto-installing `tmux`, `python3`, and server-reboot persistence (`systemd --user`)** so every single feature works out of the box with zero manual setup, hardened through **15 OWASP Top 10 cycles** (`npm audit`: **0 vulnerabilities**), exact `tmux` `=session` / `=session:` targeting (zero numeric/`main` collisions), and **Developed by Dim Works**.

### Highlights
- **All-In-One Packaged Setup (`v1.3.0`):** `.deb` (`Depends: cockpit, tmux, python3`), `.rpm` (`Requires: tmux, python3`), and `./install.sh` **automatically install** `tmux`, `python3`, and the **`systemd --user` reboot recovery units** (`/usr/lib/systemd/user/` or `~/.config/systemd/user/`) so 100% of features work immediately on install — zero manual extra steps!
- **Multi-Tab Concurrent Terminals:** Open up to **16 simultaneous live PTY tabs** with independent per-tab roles (`RO`/`USER`/`ADMIN`), unread activity indicator dots on background tabs, **single-active-WebGL context pooling** (zero GPU context exhaustion), automatic tab restoration across reloads, and Zen Roll-Up `< / >` tab switcher (`Alt+T` new, `Alt+W` detach, `Alt+1..9` jump, `Alt+[`/`]` cycle). Closing a tab only **detaches** — your `tmux` session stays alive!
- **Persistent Sessions (Never Lose Work):** Backed by `tmux` (with automatic fallback to `screen` or login shell) over native Cockpit PTY channels with bounded auto-reconnect backoff (`1.5s`, `3s`, `6s`). Close your tab, reload, or drop Wi-Fi — your processes and scrollback stay alive.
- **Roll-Up / Zen Collapse + Long Scrollback:** Collapse the sidebar or roll up the entire toolbar into a compact floating pill (`32 px`, `F11`). Configurable scrollback up to **100,000 lines** with inline search (`Ctrl+F`, case/regex) and 1-click `.log` export.
- **Frictionless Mouse & Copy/Paste:**
  - **Smart `Ctrl+C`:** copies selected text when highlighted, otherwise sends `SIGINT`.
  - **Copy-on-Select** (PuTTY/MobaXterm style toggle) + toast feedback.
  - **Right-Click Mode:** configurable **Context Menu** or **Direct Paste**.
  - **Mouse Mode Toggle:** switch cleanly between **Free Copy** (`tmux mouse off`) and **Tmux/App Mouse** (`tmux mouse on`).
  - **OSC 52 Clipboard** (2 MiB capped, base64 validated) + HTTP `execCommand` fallback.
  - **Safe Paste & Bracketed-Paste Injection Guard:** warns before pasting multi-line scripts, strips embedded `\x1b[200~`/`\x1b[201~` terminators, and `Safe paste` strips newlines.
- **Role-Based Access Modes (`RO` / `USER` / `ADMIN`):**
  - `RO` (**Read-Only**): attaches with `tmux attach-session -r` and hard-locks keyboard input, paste, and all mutating actions.
  - `USER`: standard authenticated Cockpit OS user.
  - `ADMIN (sudo)`: uses `superuser: "try"` strictly when Cockpit admin permission is active.
- **8 TrueColor Themes & 6 Languages (100% Key Parity):** *Dim Works Dark*, *Tokyo Night*, *Catppuccin Mocha*, *Dracula*, *Gruvbox Dark*, *Solarized Dark*, *Solarized Light*, and *Matrix High Contrast*. Verified 100% key parity across **EN / ES / PT / FR / DE / IT**.
- **WebGL Accelerated (Zero-CDN):** `xterm.js` v5 + `FitAddon` + `WebglAddon` (auto-fallback to Canvas) + `SearchAddon` + `WebLinksAddon` (`http`/`https` only), bundled locally with **Rollup**.
- **OWASP Top 10 Hardened (15 Cycles, `v1.2.1`):** **`npm audit`: 0 vulnerabilities** (`@rollup/plugin-terser@^1.1.0`), zero `sh -c`/`shell=True` (AST-audited), zero SSRF, `O_NOFOLLOW` + owner/mode snapshot validation, secret redaction in scrollback previews, bare-`\r` & C1/CSI bracketed-paste guards, ReDoS guard, prototype-pollution guards, strict CSP (`frame-src`/`media-src`/`worker-src 'none'`), and `UMask=0077` systemd units. See [SECURITY.md](SECURITY.md).

---

## All-In-One Install (Everything Included)

Works across **Cockpit `180`–`362+`** on AlmaLinux, Rocky Linux, RHEL, Fedora, Ubuntu, Debian, openSUSE, and Arch Linux. **`tmux`, `python3`, the WebGL bundle, and server-reboot recovery (`systemd --user`) are automatically installed and enabled in one step.**

### Option 1 — Native Packages (Recommended)
Download the latest release from [GitHub Releases](https://github.com/leuyim/cockpit-DW-terminal/releases/latest):

```bash
# Ubuntu / Debian (pulls cockpit, tmux, python3 & installs systemd --user units)
sudo apt install ./cockpit-dw-terminal_*_all.deb

# AlmaLinux / Rocky Linux / RHEL / Fedora (pulls cockpit, tmux, python3 & systemd --user units)
sudo dnf install ./cockpit-DW-terminal-*.noarch.rpm
```

### Option 2 — One-Step Script (Auto-installs `tmux` + `python3` + Boot Persistence)
```bash
git clone https://github.com/leuyim/cockpit-DW-terminal.git
cd cockpit-DW-terminal

# Per-user (survives apt/dnf upgrades, enables reboot recovery automatically)
./install.sh --user

# Or system-wide
sudo ./install.sh --system
```

> Optional: to auto-restore `tmux` sessions on server boot even before your first SSH/Cockpit login, run `sudo loginctl enable-linger "$USER"`. Pass `--no-boot-persist` or `--skip-deps` only if you explicitly want to opt out.

---

## Building from Source (Rollup)

Prebuilt `dw-terminal/dist/dw-terminal.min.js` and `dw-terminal/dist/xterm.css` are committed so target servers never need Node.js. For development:

```bash
npm install
npm run build
make test
```

## License

MIT License — © 2026 [Dim Works](https://www.dimworks.org) / Oliver Leuyim Angel ([@leuyim](https://github.com/leuyim)).
