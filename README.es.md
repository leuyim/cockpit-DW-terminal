<div align="center">

# cockpit-DW-terminal

**Terminal CLI persistente (`tmux`/PTY) con WebGL para [Linux Cockpit](https://cockpit-project.org/) — desarrollado por [Dim Works](https://www.dimworks.org).**

[![CI](https://github.com/leuyim/cockpit-DW-terminal/actions/workflows/test.yml/badge.svg)](https://github.com/leuyim/cockpit-DW-terminal/actions/workflows/test.yml)
[![Release](https://img.shields.io/github/v/release/leuyim/cockpit-DW-terminal?sort=semver)](https://github.com/leuyim/cockpit-DW-terminal/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cockpit](https://img.shields.io/badge/Cockpit-180%E2%80%93362%2B-0ea5e9.svg)](https://cockpit-project.org/)
[![Zero-CDN](https://img.shields.io/badge/Bundle-Rollup_Zero--CDN-38bdf8.svg)](rollup.config.mjs)
[![Security](https://img.shields.io/badge/OWASP_Top_10-Hardened-22c55e.svg)](SECURITY.md)

[English](README.md) · **Español** · [Sitio Web](https://leuyim.github.io/cockpit-DW-terminal/)

<br>

![Vista previa DW Terminal](docs/social-preview.png)

</div>

---

## Características Principales

- **Todo incluido y listo para usar (`v1.3.1`):** los paquetes `.deb` (`Depends: cockpit, tmux, python3`), `.rpm` (`Requires: tmux, python3`) y `./install.sh` **instalan automáticamente** `tmux`, `python3` y las unidades **`systemd --user`** de recuperación tras reinicio (`/usr/lib/systemd/user/` o `~/.config/systemd/user/`). Incluye **targeting exacto `tmux` (`=session` / `=session:`)** para evitar colisiones entre sesiones numéricas (`0`/`1`) y `main`, **auto-conexión inteligente** a la primera sesión existente al abrir por primera vez, aislamiento por alcance `USER`/`ADMIN`, y repintado inmediato al cambiar pestaña.
- **Persistencia tras reinicio del servidor:** detección automática mediante `/proc/sys/kernel/random/boot_id` e instantáneas atómicas `0600` (`snapshot.json` + espejo `localStorage`, tope 512 KiB) que restauran sesiones `tmux`, ventanas, divisiones exactas por `window_id`, carpetas verificadas y vistas previas **sin secretos (redactadas) y sanitizadas**. **Seguro (OWASP A04):** nunca auto-ejecuta comandos previos.
- **Multiterminal por pestañas:** hasta **16 pestañas PTY activas en paralelo**, roles independientes por pestaña (`RO`/`USER`/`ADMIN`), punto azul de actividad no leída, **pool de 1 solo contexto WebGL activo** (sin agotar GPU), restauración automática al recargar y selector `< / >` en modo Roll-Up (`Alt+T` nueva, `Alt+W` desconectar sin matar `tmux`, `Alt+1..9` ir directo, `Alt+[`/`]` cambiar).
- **Sesiones persistentes tipo `tmux` (no se cierran):** conectadas por PTY nativo de `cockpit-bridge` (fallback automático a `screen` o shell) con reconexión automática acotada (`1.5s`, `3s`, `6s`). Si cierras la pestaña o se corta el internet, tus procesos y paneles siguen vivos.
- **Roll-Up / Zen Mode + Scrollback largo:** enrolla la barra y el panel lateral en una píldora flotante compacta (`F11`). Historial persistente de hasta **100,000 líneas**, búsqueda en vivo (`Ctrl+F`) y exportación `.log`.
- **Bundle Rollup ultra liviano (zero-CDN, `463 KB`):** `xterm.js` v5 + `WebGL` (fallback automático a Canvas) + `Fit` + `Search` + `WebLinks` (`http`/`https` sin credenciales). Cero Node.js requerido en servidores destino.
- **Mouse + Copiar/Pegar sin peleas:**
  - **`Ctrl+C` inteligente:** copia si hay selección; si no, envía `SIGINT`.
  - **Copiar al seleccionar** (estilo PuTTY) y **clic derecho configurable** (menú contextual o pegado directo).
  - **Switch de modo Mouse** (`Copia libre` / `Tmux/App`) y soporte **OSC 52** (tope de 2 MiB) + fallback HTTP.
  - **Pegado seguro y anti-inyección:** quita saltos de línea, filtra secuencias `\x1b[200~`/`\x1b[201~` y pide confirmación para pegados multilínea.
- **Control de roles (`RO` / `USER` / `ADMIN`):**
  - `RO` (**Solo lectura**): bloquea teclado, pegado y mutaciones, y conecta con `tmux attach-session -r`.
  - `USER`: usuario autenticado de Cockpit.
  - `ADMIN (sudo)`: habilitado solo si la sesión de Cockpit tiene privilegios administrativos.
- **8 temas TrueColor y 6 idiomas con 100% paridad de claves (`EN`/`ES`/`PT`/`FR`/`DE`/`IT`)** guardados por usuario.
- **Multi-distro (Cockpit `180`–`362+`):** AlmaLinux, Rocky Linux, RHEL, Fedora, Ubuntu, Debian, openSUSE y Arch Linux.
- **Endurecido con 15 ciclos OWASP Top 10 (`npm audit`: 0 vulnerabilidades):** cero `sh -c`, cero `shell=True` (auditado por AST), cero SSRF, `O_NOFOLLOW` + validación de propietario/permisos, redacción de secretos, protección contra `\r`, escape bracketed-paste, ReDoS y prototype pollution, y CSP estricta (`frame-src`/`media-src`/`worker-src 'none'`). Ver [SECURITY.md](SECURITY.md).

## Instalación Todo-en-Uno (Sin Pasos Manuales)

```bash
# Opción 1 — Paquetes nativos (incluye cockpit, tmux, python3 y unidades systemd --user)
sudo apt install ./cockpit-dw-terminal_*_all.deb       # Ubuntu / Debian
sudo dnf install ./cockpit-DW-terminal-*.noarch.rpm    # AlmaLinux / Rocky / RHEL / Fedora

# Opción 2 — Script directo (instala tmux + python3 + persistencia tras reinicio automáticamente)
git clone https://github.com/leuyim/cockpit-DW-terminal.git
cd cockpit-DW-terminal
./install.sh --user        # Sobrevive actualizaciones apt/dnf
# o global: sudo ./install.sh --system
```

> Opcional: para restaurar sesiones tras reiniciar incluso antes de iniciar sesión, ejecuta `sudo loginctl enable-linger "$USER"`. Disponible también `.tar.gz` en [GitHub Releases](https://github.com/leuyim/cockpit-DW-terminal/releases/latest).

## Licencia

MIT — © 2026 [Dim Works](https://www.dimworks.org) / Oliver Leuyim Angel ([@leuyim](https://github.com/leuyim)).
