/**
 * Server-reboot session persistence & automatic resurrection for DW Terminal.
 *
 * Detects server reboots by comparing `/proc/sys/kernel/random/boot_id` against the last
 * saved snapshot in `~/.local/share/cockpit-dw-terminal/snapshot.json` (mode 0600).
 * OWASP A04 safe: restores sessions, windows, split layouts, verified cwds, and bounded
 * scrollback previews — NEVER auto-executes previous shell commands.
 */

import {
  validateSessionName,
  listSessions,
  inspectAllPanes,
  captureScrollback,
  restoreSessionFromSnapshot,
} from "./tmux.js";

const SNAPSHOT_MIRROR_KEY = "dw_terminal_snapshot_mirror_v1";
const MAX_SNAPSHOT_BYTES = 512 * 1024; // 512 KiB strict cap
const MAX_SCROLLBACK_PER_SESSION = 32 * 1024; // 32 KiB per session preview
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/(Authorization\s*:\s*(?:Bearer|Basic)\s+)\S+/gi, "$1[REDACTED]"],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GH_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GH_PAT]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/(\b(?:password|passwd|secret|api_key|apikey|access_token|auth_token|aws_secret_access_key)\s*[:=]\s*['"]?)[^\s'"`]{4,}/gi, "$1[REDACTED]"],
];

export function redactSecrets(text) {
  let out = String(text || "");
  for (const [re, repl] of SECRET_PATTERNS) {
    out = out.replace(re, repl);
  }
  return out;
}

export function safeJsonParse(raw) {
  return JSON.parse(String(raw), (key, value) => (FORBIDDEN_JSON_KEYS.has(key) ? undefined : value));
}

export async function readBootId() {
  try {
    if (typeof cockpit === "undefined" || !cockpit.file) return "";
    const txt = await cockpit.file("/proc/sys/kernel/random/boot_id").read();
    return String(txt || "").trim();
  } catch {
    return "";
  }
}

export async function getSnapshotPath() {
  if (typeof cockpit === "undefined" || !cockpit.user) return null;
  try {
    const user = await cockpit.user();
    const home = user && typeof user.home === "string" ? user.home.trim() : "";
    if (!home || !home.startsWith("/") || /[\x00-\x1f\x7f]/.test(home) || PATH_TRAVERSAL_RE.test(home)) return null;
    const dir = `${home}/.local/share/cockpit-dw-terminal`;
    return { dir, file: `${dir}/snapshot.json` };
  } catch {
    return null;
  }
}

function utf8ByteLength(str) {
  try {
    return new TextEncoder().encode(String(str || "")).length;
  } catch {
    return String(str || "").length;
  }
}

function trimUtf8Tail(str, maxBytes) {
  const s = String(str || "");
  if (utf8ByteLength(s) <= maxBytes) return s;
  let lo = Math.max(0, s.length - maxBytes);
  let tail = s.slice(lo);
  while (tail.length > 0 && utf8ByteLength(tail) > maxBytes) {
    tail = tail.slice(Math.max(1, Math.floor(tail.length * 0.1)));
  }
  return tail;
}

export async function captureSnapshot({ backend, tabs = [], adminAllowed = false, scrollbackLines = 400 }) {
  const bootId = await readBootId();
  const openTabs = [];
  for (const t of tabs.slice(0, 16)) {
    try {
      const safe = validateSessionName(t.sessionName);
      openTabs.push({
        sessionName: safe,
        role: t.role === "ro" || t.role === "admin" ? t.role : "user",
      });
    } catch {
      // skip invalid
    }
  }

  let sessions = [];
  const scrollbackBySession = {};
  if (backend === "tmux") {
    sessions = await inspectAllPanes("user", adminAllowed);
    for (const s of sessions.slice(0, 16)) {
      try {
        const cap = await captureScrollback(s.name, scrollbackLines, "user", adminAllowed);
        scrollbackBySession[s.name] = trimUtf8Tail(redactSecrets(cap), MAX_SCROLLBACK_PER_SESSION);
      } catch {
        scrollbackBySession[s.name] = "";
      }
    }
  }

  const snapshot = {
    version: 1,
    boot_id: bootId,
    saved_at: new Date().toISOString(),
    backend,
    openTabs,
    sessions,
    scrollbackBySession,
  };

  // Enforce strict UTF-8 byte cap: first shrink previews proportionally, then drop if still oversized
  if (utf8ByteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES) {
    for (const k of Object.keys(snapshot.scrollbackBySession)) {
      snapshot.scrollbackBySession[k] = trimUtf8Tail(snapshot.scrollbackBySession[k], 4096);
    }
  }
  if (utf8ByteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES) {
    snapshot.scrollbackBySession = {};
  }
  return snapshot;
}

export async function saveSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  // Lightweight mirror in localStorage (no large scrollback payloads)
  try {
    const mirror = {
      version: 1,
      boot_id: snapshot.boot_id || "",
      saved_at: snapshot.saved_at || "",
      backend: snapshot.backend || "tmux",
      openTabs: Array.isArray(snapshot.openTabs) ? snapshot.openTabs : [],
      sessions: Array.isArray(snapshot.sessions) ? snapshot.sessions : [],
    };
    window.localStorage.setItem(SNAPSHOT_MIRROR_KEY, JSON.stringify(mirror));
  } catch {
    // ignore storage errors
  }

  const paths = await getSnapshotPath();
  if (!paths) return false;
  try {
    await cockpit.spawn(["/usr/bin/env", "mkdir", "-p", "-m", "0700", "--", paths.dir], { err: "ignore" });
    // Enforce 0700 even if directory already existed (OWASP A01/A05)
    await cockpit.spawn(["/usr/bin/env", "chmod", "700", "--", paths.dir], { err: "ignore" }).catch(() => {});
    const f = cockpit.file(paths.file, { superuser: false });
    await f.replace(JSON.stringify(snapshot));
    f.close();
    await cockpit.spawn(["/usr/bin/env", "chmod", "600", "--", paths.file], { err: "ignore" }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export async function loadSnapshot() {
  const paths = await getSnapshotPath();
  if (paths) {
    try {
      const f = cockpit.file(paths.file, { superuser: false });
      const raw = await f.read();
      f.close();
      if (raw && utf8ByteLength(raw) <= MAX_SNAPSHOT_BYTES * 2) {
        const parsed = safeJsonParse(raw);
        if (parsed && typeof parsed === "object" && parsed.version === 1 && Array.isArray(parsed.sessions)) {
          return parsed;
        }
      }
    } catch {
      // fall through to localStorage mirror
    }
  }
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_MIRROR_KEY);
    if (!raw) return null;
    const parsed = safeJsonParse(raw);
    if (parsed && typeof parsed === "object" && parsed.version === 1 && Array.isArray(parsed.sessions)) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function detectAndResurrectAfterReboot({ backend, historyLimit = 25000, mouseOn = false, adminAllowed = false }) {
  if (backend !== "tmux") return null;
  const currentBootId = await readBootId();
  const snapshot = await loadSnapshot();
  if (!snapshot || !snapshot.boot_id || !currentBootId) return null;
  if (snapshot.boot_id === currentBootId) return null;

  const live = await listSessions("tmux", "user", adminAllowed);
  if (live.length > 0) return null; // Already restored (e.g. by systemd --user boot service)

  const savedSessions = Array.isArray(snapshot.sessions) ? snapshot.sessions.slice(0, 16) : [];
  if (savedSessions.length === 0) return null;

  let resurrectedCount = 0;
  const previousCommands = [];
  for (const s of savedSessions) {
    try {
      const ok = await restoreSessionFromSnapshot(s, historyLimit, mouseOn, "user", adminAllowed);
      if (ok) resurrectedCount += 1;
      for (const w of s.windows || []) {
        for (const p of w.panes || []) {
          if (p.command && !/^(bash|zsh|sh|dash|ash|fish)$/i.test(p.command)) {
            previousCommands.push(`${s.name}: ${p.command}`);
          }
        }
      }
    } catch {
      // skip invalid/corrupted session entry gracefully
    }
  }
  if (resurrectedCount === 0) return null;

  return {
    resurrectedCount,
    sessions: savedSessions,
    openTabs: Array.isArray(snapshot.openTabs) ? snapshot.openTabs : [],
    scrollbackBySession: snapshot.scrollbackBySession && typeof snapshot.scrollbackBySession === "object"
      ? snapshot.scrollbackBySession
      : {},
    previousCommands: previousCommands.slice(0, 12),
    previousBootId: snapshot.boot_id,
    savedAt: snapshot.saved_at || "",
  };
}
