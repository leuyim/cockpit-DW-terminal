/**
 * OWASP-hardened tmux / screen / shell driver for Cockpit.
 * ZERO `sh -c` calls: every invocation uses strict argv arrays via `cockpit.spawn`.
 */

const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const WINDOW_ID_RE = /^@[0-9]{1,12}$/;
const LAYOUT_RE = /^[0-9a-fA-F,x\[\]{}]{4,512}$/;
const SAFE_WINDOW_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._\- /]{0,47}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function validateSessionName(name) {
  const trimmed = String(name || "").trim();
  if (!SESSION_RE.test(trimmed)) {
    throw new Error("Invalid session name");
  }
  return trimmed;
}

const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;

export function validateSafePath(p) {
  const s = String(p || "");
  if (!s || s.length > 512 || !s.startsWith("/") || CTRL_CHAR_RE.test(s) || PATH_TRAVERSAL_RE.test(s)) {
    return null;
  }
  return s;
}

export function validateLayout(layout) {
  const s = String(layout || "").trim();
  if (!s || !LAYOUT_RE.test(s)) return null;
  return s;
}

export function validateWindowName(name) {
  const s = String(name || "").trim();
  if (!s || CTRL_CHAR_RE.test(s) || !SAFE_WINDOW_NAME_RE.test(s)) return null;
  return s;
}

export function spawnOptions(role, adminAllowed) {
  const opts = { err: "ignore" };
  if (role === "admin" && adminAllowed) {
    opts.superuser = "try";
  }
  return opts;
}

function execArgv(argv, role, adminAllowed) {
  return cockpit.spawn(argv, spawnOptions(role, adminAllowed));
}

export async function detectBackend(role = "user", adminAllowed = false) {
  try {
    await execArgv(["/usr/bin/env", "tmux", "-V"], role, adminAllowed);
    return "tmux";
  } catch {
    // try screen
  }
  try {
    await execArgv(["/usr/bin/env", "screen", "-v"], role, adminAllowed);
    return "screen";
  } catch {
    return "shell";
  }
}

export async function detectFallbackShell(role = "user", adminAllowed = false) {
  for (const cand of ["bash", "zsh"]) {
    try {
      await execArgv(["/usr/bin/env", cand, "--version"], role, adminAllowed);
      return ["/usr/bin/env", cand, "-l"];
    } catch {
      // try next shell
    }
  }
  return ["/bin/sh", "-l"];
}

export async function detectDistroHint(role = "user", adminAllowed = false) {
  try {
    const raw = await execArgv(["/usr/bin/env", "cat", "/etc/os-release"], role, adminAllowed);
    const lower = String(raw || "").toLowerCase();
    if (/(almalinux|rocky|rhel|centos|fedora|oracle)/.test(lower)) {
      return "sudo dnf install -y tmux";
    }
    if (/(ubuntu|debian|mint|pop|kali|raspbian)/.test(lower)) {
      return "sudo apt update && sudo apt install -y tmux";
    }
    if (/(opensuse|suse|sles)/.test(lower)) {
      return "sudo zypper install -y tmux";
    }
    if (/(arch|manjaro|endeavouros)/.test(lower)) {
      return "sudo pacman -S --noconfirm tmux";
    }
    if (/alpine/.test(lower)) {
      return "sudo apk add tmux";
    }
  } catch {
    // ignore
  }
  return "sudo dnf install tmux  # or: sudo apt install tmux";
}

function exactSessionTarget(safe) {
  return `=${safe}`;
}

function exactPaneTarget(safe) {
  return `=${safe}:`;
}

export async function hasSession(name, role = "user", adminAllowed = false) {
  const safe = validateSessionName(name);
  try {
    await execArgv(["/usr/bin/env", "tmux", "has-session", "-t", exactSessionTarget(safe)], role, adminAllowed);
    return true;
  } catch {
    return false;
  }
}

export async function listSessions(backend, role = "user", adminAllowed = false) {
  if (backend === "tmux") {
    try {
      const out = await execArgv(
        [
          "/usr/bin/env",
          "tmux",
          "list-sessions",
          "-F",
          "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}\t#{window_name}",
        ],
        role,
        adminAllowed
      );
      return String(out || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, windows, attached, created, winName] = line.split("\t");
          return {
            name: name || "main",
            windows: Number.parseInt(windows || "1", 10) || 1,
            attached: Number.parseInt(attached || "0", 10) > 0,
            created: Number.parseInt(created || "0", 10) || 0,
            command: String(winName || "").replace(CTRL_CHAR_RE, "").trim().slice(0, 24),
          };
        })
        .filter((s) => SESSION_RE.test(s.name));
    } catch {
      return [];
    }
  }
  if (backend === "screen") {
    try {
      const out = await execArgv(["/usr/bin/env", "screen", "-ls"], role, adminAllowed);
      const rows = [];
      for (const line of String(out || "").split(/\r?\n/)) {
        const m = line.match(/^\s*\d+\.([A-Za-z0-9][A-Za-z0-9._-]{0,47})\s+\(([^)]+)\)/);
        if (m) {
          rows.push({
            name: m[1],
            windows: 1,
            attached: /attached/i.test(m[2]),
            created: 0,
          });
        }
      }
      return rows;
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Inspect all tmux windows and panes across all live sessions for reboot snapshots.
 */
export async function inspectAllPanes(role = "user", adminAllowed = false) {
  try {
    const out = await execArgv(
      [
        "/usr/bin/env",
        "tmux",
        "list-panes",
        "-a",
        "-F",
        "#{session_name}\t#{window_index}\t#{window_name}\t#{window_layout}\t#{pane_index}\t#{pane_current_path}\t#{pane_current_command}",
      ],
      role,
      adminAllowed
    );
    const sessions = new Map();
    for (const rawLine of String(out || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
      if (parts.length < 7) continue;
      const [sName, wIdxRaw, wNameRaw, wLayoutRaw, pIdxRaw, cwdRaw, cmdRaw] = parts;
      if (!SESSION_RE.test(sName)) continue;
      const wIdx = Number.parseInt(wIdxRaw, 10);
      const pIdx = Number.parseInt(pIdxRaw, 10);
      if (!Number.isFinite(wIdx) || !Number.isFinite(pIdx)) continue;
      if (!sessions.has(sName)) {
        sessions.set(sName, { name: sName, windows: new Map() });
      }
      const sess = sessions.get(sName);
      if (!sess.windows.has(wIdx)) {
        sess.windows.set(wIdx, {
          index: wIdx,
          name: validateWindowName(wNameRaw) || "",
          layout: validateLayout(wLayoutRaw) || "",
          panes: [],
        });
      }
      const win = sess.windows.get(wIdx);
      win.panes.push({
        index: pIdx,
        cwd: validateSafePath(cwdRaw) || "/",
        command: String(cmdRaw || "").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 64),
      });
    }
    return Array.from(sessions.values()).map((s) => ({
      name: s.name,
      windows: Array.from(s.windows.values())
        .sort((a, b) => a.index - b.index)
        .map((w) => ({
          ...w,
          panes: w.panes.sort((a, b) => a.index - b.index),
        })),
    }));
  } catch {
    return [];
  }
}

function assertMutable(role) {
  if (role === "ro") {
    throw new Error("Read-Only mode forbids mutating session actions.");
  }
}

async function applyTmuxSessionDefaults(safe, historyLimit, mouseOn, role, adminAllowed) {
  const safeLimit = String(Math.max(2000, Math.min(100000, Number(historyLimit) || 25000)));
  const target = exactPaneTarget(safe);
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", target, "history-limit", safeLimit], role, adminAllowed).catch(() => {});
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", target, "mouse", mouseOn ? "on" : "off"], role, adminAllowed).catch(() => {});
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", target, "status", "on"], role, adminAllowed).catch(() => {});
  // set-clipboard is a SERVER option in tmux 2.x/3.x (using -s, NOT -t)
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-s", "set-clipboard", "on"], role, adminAllowed).catch(() => {});
}

export async function ensureTmuxSession(name, historyLimit = 25000, mouseOn = false, role = "user", adminAllowed = false) {
  const safe = validateSessionName(name);
  const exists = await hasSession(safe, role, adminAllowed);
  if (!exists) {
    assertMutable(role);
    await execArgv(["/usr/bin/env", "tmux", "new-session", "-d", "-s", safe], role, adminAllowed);
  }
  if (role !== "ro") {
    await applyTmuxSessionDefaults(safe, historyLimit, mouseOn, role, adminAllowed);
  }
  return safe;
}

async function checkDirExists(dirPath, role, adminAllowed) {
  const safe = validateSafePath(dirPath);
  if (!safe) return null;
  try {
    await execArgv(["/usr/bin/env", "test", "-d", safe], role, adminAllowed);
    return safe;
  } catch {
    return null;
  }
}

/**
 * Safely resurrect a tmux session (windows, splits, layouts, verified cwds).
 * OWASP A04: NEVER auto-executes previous shell commands after reboot.
 */
export async function restoreSessionFromSnapshot(sessSpec, historyLimit = 25000, mouseOn = false, role = "user", adminAllowed = false) {
  assertMutable(role);
  if (!sessSpec || typeof sessSpec !== "object") return false;
  const safe = validateSessionName(sessSpec.name);
  if (await hasSession(safe, role, adminAllowed)) return false;

  const wins = Array.isArray(sessSpec.windows) ? sessSpec.windows.slice(0, 16) : [];
  if (wins.length === 0) {
    await execArgv(["/usr/bin/env", "tmux", "new-session", "-d", "-s", safe], role, adminAllowed);
    await applyTmuxSessionDefaults(safe, historyLimit, mouseOn, role, adminAllowed);
    return true;
  }

  for (let wi = 0; wi < wins.length; wi += 1) {
    const win = wins[wi] || {};
    const panes = Array.isArray(win.panes) ? win.panes.slice(0, 12) : [];
    const firstCwd = panes[0] ? await checkDirExists(panes[0].cwd, role, adminAllowed) : null;
    const winName = validateWindowName(win.name);

    let out = "";
    if (wi === 0) {
      const argv = ["/usr/bin/env", "tmux", "new-session", "-d", "-P", "-F", "#{window_id}", "-s", safe];
      if (winName) argv.push("-n", winName);
      if (firstCwd) argv.push("-c", firstCwd);
      out = await execArgv(argv, role, adminAllowed);
    } else {
      const argv = ["/usr/bin/env", "tmux", "new-window", "-d", "-P", "-F", "#{window_id}", "-t", exactPaneTarget(safe)];
      if (winName) argv.push("-n", winName);
      if (firstCwd) argv.push("-c", firstCwd);
      out = await execArgv(argv, role, adminAllowed);
    }

    // Target the exact immutable window_id (@N) so splits/layouts land in the right window
    const rawWinId = String(out || "").trim().split(/\r?\n/)[0] || "";
    const targetWin = WINDOW_ID_RE.test(rawWinId) ? rawWinId : exactPaneTarget(safe);

    for (let pi = 1; pi < panes.length; pi += 1) {
      const pCwd = await checkDirExists(panes[pi].cwd, role, adminAllowed);
      const argv = ["/usr/bin/env", "tmux", "split-window", "-d", "-t", targetWin];
      if (pCwd) argv.push("-c", pCwd);
      await execArgv(argv, role, adminAllowed).catch(() => {});
    }

    const layout = validateLayout(win.layout);
    if (layout && panes.length > 1) {
      await execArgv(["/usr/bin/env", "tmux", "select-layout", "-t", targetWin, layout], role, adminAllowed).catch(() => {});
    }
  }

  await applyTmuxSessionDefaults(safe, historyLimit, mouseOn, role, adminAllowed);
  return true;
}

export async function buildAttachSpawn(backend, sessionName, role = "user", adminAllowed = false, historyLimit = 25000, mouseOn = false) {
  if (backend === "tmux") {
    const safe = validateSessionName(sessionName);
    if (role === "ro") {
      const exists = await hasSession(safe, "user", adminAllowed);
      if (!exists) {
        const err = new Error("SESSION_NOT_FOUND");
        err.code = "SESSION_NOT_FOUND";
        throw err;
      }
      return ["/usr/bin/env", "tmux", "attach-session", "-r", "-t", exactSessionTarget(safe)];
    }
    await ensureTmuxSession(safe, historyLimit, mouseOn, role, adminAllowed);
    return ["/usr/bin/env", "tmux", "new-session", "-A", "-s", safe];
  }
  if (backend === "screen") {
    const safe = validateSessionName(sessionName);
    if (role === "ro") {
      return ["/usr/bin/env", "screen", "-x", safe];
    }
    return ["/usr/bin/env", "screen", "-DR", safe];
  }
  return detectFallbackShell(role, adminAllowed);
}

export async function setMouseMode(sessionName, enabled, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", exactPaneTarget(safe), "mouse", enabled ? "on" : "off"], role, adminAllowed);
}

export async function setHistoryLimit(sessionName, lines, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  const safeLimit = String(Math.max(2000, Math.min(100000, Number(lines) || 25000)));
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", exactPaneTarget(safe), "history-limit", safeLimit], role, adminAllowed);
}

export async function splitPane(sessionName, direction, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  const flag = direction === "v" ? "-v" : "-h";
  await execArgv(["/usr/bin/env", "tmux", "split-window", flag, "-t", exactPaneTarget(safe)], role, adminAllowed);
}

export async function newWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "new-window", "-t", exactPaneTarget(safe)], role, adminAllowed);
}

export async function nextWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "next-window", "-t", exactPaneTarget(safe)], role, adminAllowed);
}

export async function prevWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "previous-window", "-t", exactPaneTarget(safe)], role, adminAllowed);
}

export async function killSession(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "kill-session", "-t", exactSessionTarget(safe)], role, adminAllowed);
}

export async function captureScrollback(sessionName, lines = 50000, role = "user", adminAllowed = false) {
  const safe = validateSessionName(sessionName);
  const safeLines = String(Math.max(100, Math.min(100000, Number(lines) || 50000)));
  return execArgv(
    ["/usr/bin/env", "tmux", "capture-pane", "-p", "-S", `-${safeLines}`, "-t", exactPaneTarget(safe)],
    role,
    adminAllowed
  );
}
