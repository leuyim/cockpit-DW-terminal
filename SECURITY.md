# Security Policy & OWASP Top 10 Hardening

**cockpit-DW-terminal** is designed for production Linux servers running [Cockpit](https://cockpit-project.org/) across AlmaLinux, Rocky Linux, RHEL, Fedora, Ubuntu, Debian, openSUSE, and Arch Linux.

## Threat Model & Controls

| OWASP Category | Control Implemented in `cockpit-DW-terminal` |
| :--- | :--- |
| **A01 Broken Access Control** | Relies exclusively on Cockpit's native PAM/SSH session authentication (`cockpit-bridge`). Exposes explicit `RO` / `USER` / `ADMIN` role modes: `ADMIN` (`superuser: "try"`) is unlocked **only** when `cockpit.permission({ admin: true }).allowed === true`; `RO` hard-locks all `term.onData` writes, paste operations, and mutating `tmux` calls while attaching with `tmux attach-session -r`. |
| **A02 Cryptographic / Transport** | Zero custom listening sockets, zero credentials stored in `localStorage`, zero telemetry. Inherits Cockpit's HTTPS/TLS and WebSocket session security. |
| **A03 Injection (Command / XSS)** | **Zero `sh -c` or shell string concatenation.** Every subprocess invocation passes a strict `argv` array to `cockpit.spawn` / `cockpit.channel`. Session names are strictly validated by `validateSessionName()` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$`), blocking flag injection (`-L`, `-S`), traversal, and metacharacters. All UI rendering uses safe DOM APIs (`textContent` / element creation), never untrusted `innerHTML`. |
| **A04 Insecure Design** | Multi-line paste confirmation guard warns before sending pasted scripts containing newlines to prevent accidental clipboard command execution. |
| **A05 Security Misconfiguration** | Strict Cockpit `manifest.json` Content Security Policy: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`. Zero inline `<script>` blocks and **zero external CDN requests**. |
| **A06 Vulnerable Components** | Pre-bundled locally with Rollup from pinned `@xterm/*` packages; target servers require zero Node.js runtime or npm network access. |
| **A07 Auth & Session Integrity** | Zero custom auth tokens; session persistence is handled strictly per-OS-user inside `tmux`/`screen` Unix sockets. |
| **A08 Software & Data Integrity** | Release artifacts (`.tar.gz`, `.deb`, `.rpm`) include verified `SHA256SUMS`. OSC 52 clipboard payloads are strictly validated base64 and capped at **2 MiB** to prevent memory DoS. |
| **A09 Logging & Monitoring** | Export scrollback generates a clean client-side download (`.log`) with no server-side temp files left behind. |
| **A10 SSRF** | Zero server-side outbound network requests. |

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories at `https://github.com/leuyim/cockpit-DW-terminal/security/advisories/new` or through [www.dimworks.org](https://www.dimworks.org).
