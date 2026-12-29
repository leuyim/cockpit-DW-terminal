/**
 * OWASP-hardened tmux / screen / shell driver for Cockpit.
 * ZERO `sh -c` calls: every invocation uses strict argv arrays via `cockpit.spawn`.
 */

const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export function validateSessionName(name) {
  const trimmed = String(name || "").trim();
  if (!SESSION_RE.test(trimmed)) {
    throw new Error("Invalid session name");
  }
  return trimmed;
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

export async function listSessions(backend, role = "user", adminAllowed = false) {
  if (backend === "tmux") {
    try {
      const out = await execArgv(
        [
          "/usr/bin/env",
          "tmux",
          "list-sessions",
          "-F",
          "#{session_name}\t#{session_windows}\t#{session_attached}\t#{session_created}",
        ],
        role,
        adminAllowed
      );
      return String(out || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, windows, attached, created] = line.split("\t");
          return {
            name: name || "main",
            windows: Number.parseInt(windows || "1", 10) || 1,
            attached: Number.parseInt(attached || "0", 10) > 0,
            created: Number.parseInt(created || "0", 10) || 0,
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

function assertMutable(role) {
  if (role === "ro") {
    throw new Error("Read-Only mode forbids mutating session actions.");
  }
}

export async function ensureTmuxSession(name, historyLimit = 25000, mouseOn = false, role = "user", adminAllowed = false) {
  const safe = validateSessionName(name);
  const exists = await execArgv(["/usr/bin/env", "tmux", "has-session", "-t", safe], role, adminAllowed)
    .then(() => true)
    .catch(() => false);
  if (!exists) {
    assertMutable(role);
    await execArgv(["/usr/bin/env", "tmux", "new-session", "-d", "-s", safe], role, adminAllowed);
  }
  if (role !== "ro") {
    const safeLimit = String(Math.max(2000, Math.min(100000, Number(historyLimit) || 25000)));
    await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "history-limit", safeLimit], role, adminAllowed).catch(() => {});
    await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "mouse", mouseOn ? "on" : "off"], role, adminAllowed).catch(() => {});
    await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "set-clipboard", "on"], role, adminAllowed).catch(() => {});
    await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "status", "on"], role, adminAllowed).catch(() => {});
  }
  return safe;
}

export async function buildAttachSpawn(backend, sessionName, role = "user", adminAllowed = false, historyLimit = 25000, mouseOn = false) {
  if (backend === "tmux") {
    const safe = validateSessionName(sessionName);
    if (role === "ro") {
      // If session doesn't exist yet, RO cannot create it; try attaching directly
      return ["/usr/bin/env", "tmux", "attach-session", "-r", "-t", safe];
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
  return ["/usr/bin/env", "bash", "-l"];
}

export async function setMouseMode(sessionName, enabled, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "mouse", enabled ? "on" : "off"], role, adminAllowed);
}

export async function setHistoryLimit(sessionName, lines, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  const safeLimit = String(Math.max(2000, Math.min(100000, Number(lines) || 25000)));
  await execArgv(["/usr/bin/env", "tmux", "set-option", "-t", safe, "history-limit", safeLimit], role, adminAllowed);
}

export async function splitPane(sessionName, direction, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  const flag = direction === "v" ? "-v" : "-h";
  await execArgv(["/usr/bin/env", "tmux", "split-window", flag, "-t", safe], role, adminAllowed);
}

export async function newWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "new-window", "-t", safe], role, adminAllowed);
}

export async function nextWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "next-window", "-t", safe], role, adminAllowed);
}

export async function prevWindow(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "previous-window", "-t", safe], role, adminAllowed);
}

export async function killSession(sessionName, role, adminAllowed) {
  assertMutable(role);
  const safe = validateSessionName(sessionName);
  await execArgv(["/usr/bin/env", "tmux", "kill-session", "-t", safe], role, adminAllowed);
}

export async function captureScrollback(sessionName, lines = 50000, role = "user", adminAllowed = false) {
  const safe = validateSessionName(sessionName);
  const safeLines = String(Math.max(100, Math.min(100000, Number(lines) || 50000)));
  return execArgv(
    ["/usr/bin/env", "tmux", "capture-pane", "-p", "-S", `-${safeLines}`, "-t", safe],
    role,
    adminAllowed
  );
}
