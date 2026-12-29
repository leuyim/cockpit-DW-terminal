# Security Policy & OWASP Top 10 Hardening

**cockpit-DW-terminal** is designed for production Linux servers running [Cockpit](https://cockpit-project.org/) across AlmaLinux, Rocky Linux, RHEL, Fedora, Ubuntu, Debian, openSUSE, and Arch Linux.

## Threat Model & Controls

| OWASP Category | Control Implemented in `cockpit-DW-terminal` |
| :--- | :--- |
| **A01 Broken Access Control** | Relies exclusively on Cockpit's native PAM/SSH session authentication (`cockpit-bridge`). Exposes explicit `RO` / `USER` / `ADMIN` role modes: `ADMIN` (`superuser: "try"`) is unlocked **only** when `cockpit.permission({ admin: true }).allowed === true`; `RO` hard-locks all `term.onData` writes, paste operations, and mutating `tmux` calls while attaching with `tmux attach-session -r`. Snapshot directories are enforced `0700` and files `0600` with symlink rejection (`is_symlink()` checks). |
| **A02 Cryptographic / Transport** | Zero custom listening sockets, zero credentials stored in `localStorage`, zero telemetry. Inherits Cockpit's HTTPS/TLS and WebSocket session security. |
| **A03 Injection (Command / XSS / Terminal)** | **Zero `sh -c`, zero `shell=True` (AST-verified in CI), zero string concatenation.** Every subprocess invocation passes a strict `argv` array. Session names (`^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$`), window names (cannot start with `-`), layouts, and absolute paths are strictly validated. Restored scrollback previews strip CSI/OSC/control escape sequences, bracketed paste strips embedded `\x1b[200~`/`\x1b[201~` terminators, `WebLinksAddon` allows strictly `http:`/`https:` (`noopener,noreferrer`), and all UI rendering uses safe DOM APIs (`textContent`). |
| **A04 Insecure Design** | Multi-line paste confirmation guard prevents accidental clipboard command execution. **Server-reboot resurrection NEVER auto-executes previous shell commands** — it safely restores session names, windows, exact `window_id` splits/layouts, verified directories, and sanitized scrollback previews only. |
| **A05 Security Misconfiguration** | Strict Cockpit `manifest.json` Content Security Policy: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`. Zero inline `<script>` blocks and **zero external CDN requests**. |
| **A06 Vulnerable Components** | Pre-bundled locally with Rollup from pinned `@xterm/*` packages; target servers require zero Node.js runtime or npm network access. |
| **A07 Auth & Session Integrity** | Zero custom auth tokens; session persistence is handled strictly per-OS-user inside `tmux`/`screen` Unix sockets. |
| **A08 Software & Data Integrity** | Release artifacts (`.tar.gz`, `.deb`, `.rpm`) include verified `SHA256SUMS`. OSC 52 clipboard payloads are strictly validated base64 and capped at **2 MiB** to prevent memory DoS. |
| **A09 Logging & Monitoring** | Export scrollback generates a clean client-side download (`.log`) with no server-side temp files left behind. |
| **A10 SSRF** | Zero server-side outbound network requests. |

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories at `https://github.com/leuyim/cockpit-DW-terminal/security/advisories/new` or through [www.dimworks.org](https://www.dimworks.org).
