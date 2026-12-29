import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";

import { THEMES, THEME_LIST, applyTheme } from "./themes.js";
import { LOCALES, LANGUAGE_LABELS, detectLanguage, makeTranslator } from "./i18n.js";
import { copyText, readClipboardText, attachOsc52Handler, isSafeWebUrl } from "./clipboard.js";
import {
  validateSessionName,
  detectBackend,
  detectDistroHint,
  listSessions,
  buildAttachSpawn,
  setMouseMode,
  setHistoryLimit,
  splitPane,
  newWindow,
  nextWindow,
  prevWindow,
  killSession,
  captureScrollback,
} from "./tmux.js";
import {
  captureSnapshot,
  saveSnapshot,
  detectAndResurrectAfterReboot,
  safeJsonParse,
} from "./persistence.js";

const STORAGE_KEY = "dw_terminal_prefs_v1";
const MAX_TABS = 16;
const MAX_PASTE_BYTES = 1024 * 1024; // 1 MiB safety cap
const MAX_SEARCH_LEN = 256;
const RECONNECT_DELAYS_MS = [1500, 3000, 6000];
const AUTO_SNAPSHOT_MS = 30000;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const UNSAFE_REGEX_RE = /(\([^)]*[+*][^)]*\))[+*?{]|[+*]{2,}/;

function formatSafeError(err) {
  return String(err && err.message ? err.message : err || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 160);
}

const SCROLLBACK_PRESETS = [5000, 10000, 25000, 50000, 100000];
const ESC_SEQ_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-B0-2]|.)/g;
const CTRL_STRIP_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function sanitizePreviewLine(line) {
  return String(line || "").replace(ESC_SEQ_RE, "").replace(CTRL_STRIP_RE, "");
}

function snapScrollbackPreset(val) {
  const n = Math.max(5000, Math.min(100000, Number(val) || 25000));
  let best = 25000;
  let bestDiff = Infinity;
  for (const p of SCROLLBACK_PRESETS) {
    const d = Math.abs(p - n);
    if (d < bestDiff) {
      bestDiff = d;
      best = p;
    }
  }
  return best;
}

const VALID_CURSORS = new Set(["block", "bar", "underline"]);
const VALID_FONTS = new Set([
  "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
  "'DejaVu Sans Mono', 'Liberation Mono', monospace",
  "'Fira Code', 'JetBrains Mono', ui-monospace, monospace",
  "'Courier New', monospace",
]);

const DEFAULT_PREFS = {
  theme: "dimworks-dark",
  fontSize: 14,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 25000,
  mouseOn: false,
  copyOnSelect: false,
  rightClick: "menu",
  webgl: true,
  sidebarCollapsed: false,
  rolledUp: false,
  lang: detectLanguage(),
  lastSession: "main",
  openTabs: [{ sessionName: "main", role: "user" }],
  activeTabIndex: 0,
};

function sanitizePrefs(raw) {
  const base = { ...DEFAULT_PREFS };
  if (!raw || typeof raw !== "object") return base;
  base.theme = hasOwn(THEMES, raw.theme) ? raw.theme : base.theme;
  base.fontSize = Math.max(11, Math.min(24, Number(raw.fontSize) || 14));
  base.fontFamily = VALID_FONTS.has(raw.fontFamily) ? raw.fontFamily : base.fontFamily;
  base.cursorStyle = VALID_CURSORS.has(raw.cursorStyle) ? raw.cursorStyle : base.cursorStyle;
  base.cursorBlink = Boolean(raw.cursorBlink ?? base.cursorBlink);
  base.scrollback = snapScrollbackPreset(raw.scrollback);
  base.mouseOn = Boolean(raw.mouseOn);
  base.copyOnSelect = Boolean(raw.copyOnSelect);
  base.rightClick = raw.rightClick === "paste" ? "paste" : "menu";
  base.webgl = raw.webgl === undefined ? true : Boolean(raw.webgl);
  base.sidebarCollapsed = Boolean(raw.sidebarCollapsed);
  base.rolledUp = Boolean(raw.rolledUp);
  base.lang = hasOwn(LOCALES, raw.lang) ? raw.lang : detectLanguage();
  base.lastSession = safeSessionName(raw.lastSession, "main");
  if (Array.isArray(raw.openTabs) && raw.openTabs.length > 0) {
    const clean = [];
    for (const item of raw.openTabs.slice(0, MAX_TABS)) {
      if (!item || typeof item !== "object") continue;
      try {
        const s = validateSessionName(item.sessionName);
        const r = item.role === "ro" || item.role === "admin" ? item.role : "user";
        clean.push({ sessionName: s, role: r });
      } catch {
        // skip invalid entry
      }
    }
    base.openTabs = clean.length > 0 ? clean : [{ sessionName: base.lastSession, role: "user" }];
  }
  base.activeTabIndex = Math.max(0, Math.min(base.openTabs.length - 1, Number(raw.activeTabIndex) || 0));
  return base;
}

function loadPrefs() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { prefs: sanitizePrefs(null), hasSavedTabs: false };
    const parsed = safeJsonParse(raw);
    const hasSavedTabs = Boolean(parsed && Array.isArray(parsed.openTabs) && parsed.openTabs.length > 0);
    return { prefs: sanitizePrefs(parsed), hasSavedTabs };
  } catch {
    return { prefs: sanitizePrefs(null), hasSavedTabs: false };
  }
}

function savePrefs(prefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore quota errors
  }
}

const el = (id) => document.getElementById(id);

const loadedPrefs = loadPrefs();
const state = {
  prefs: loadedPrefs.prefs,
  hasSavedTabs: loadedPrefs.hasSavedTabs,
  backend: "tmux",
  distroHint: "",
  adminAllowed: false,
  tabs: [],
  activeTabId: null,
  nextTabSeq: 1,
  webglAddon: null,
  webglOwnerId: null,
  resizeTimer: null,
  toastTimer: null,
  snapshotTimer: null,
  snapshotBusy: false,
  activeModalCleanup: null,
  refreshSeq: 0,
  rebootInfo: null,
  t: makeTranslator("en"),
};
state.t = makeTranslator(state.prefs.lang);

function getActiveTab() {
  return state.tabs.find((t) => t.id === state.activeTabId) || null;
}

function safeSessionName(name, fallback = "main") {
  try {
    return validateSessionName(name);
  } catch {
    return fallback;
  }
}

function sanitizeRole(role) {
  if (role === "ro") return "ro";
  if (role === "admin" && state.adminAllowed) return "admin";
  return "user";
}

function persistTabs() {
  const activeIdx = Math.max(0, state.tabs.findIndex((t) => t.id === state.activeTabId));
  state.prefs.openTabs = state.tabs.map((t) => ({ sessionName: t.sessionName, role: t.role }));
  state.prefs.activeTabIndex = activeIdx;
  if (state.tabs[activeIdx]) {
    state.prefs.lastSession = state.tabs[activeIdx].sessionName;
  }
  savePrefs(state.prefs);
}

function showToast(msg) {
  const node = el("toast");
  node.textContent = String(msg);
  node.classList.remove("hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => node.classList.add("hidden"), 2400);
}

function openModal({ title, body, textarea = false, initialValue = "", confirmLabel }) {
  if (typeof state.activeModalCleanup === "function") {
    state.activeModalCleanup({ ok: false, value: "" });
  }
  return new Promise((resolve) => {
    const overlay = el("modal-overlay");
    const ta = el("modal-textarea");
    const btnOk = el("modal-confirm");
    const btnCancel = el("modal-cancel");
    el("modal-title").textContent = title;
    el("modal-body").textContent = body;
    btnOk.textContent = confirmLabel || state.t("confirm");
    btnCancel.textContent = state.t("cancel");
    if (textarea) {
      ta.classList.remove("hidden");
      ta.value = initialValue;
    } else {
      ta.classList.add("hidden");
      ta.value = "";
    }
    overlay.classList.remove("hidden");
    const cleanup = (result) => {
      if (state.activeModalCleanup === cleanup) state.activeModalCleanup = null;
      overlay.classList.add("hidden");
      btnOk.removeEventListener("click", onOk);
      btnCancel.removeEventListener("click", onCancel);
      overlay.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      resolve(result);
    };
    state.activeModalCleanup = cleanup;
    const onOk = () => cleanup(textarea ? { ok: true, value: ta.value } : { ok: true });
    const onCancel = () => cleanup({ ok: false, value: "" });
    const onBackdrop = (ev) => {
      if (ev.target === overlay) onCancel();
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") onCancel();
      if (textarea && ev.ctrlKey && ev.key === "Enter") {
        ev.preventDefault();
        onOk();
      }
    };
    btnOk.addEventListener("click", onOk);
    btnCancel.addEventListener("click", onCancel);
    overlay.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
    if (textarea) ta.focus();
    else btnOk.focus();
  });
}

// --- Reboot Snapshot Helper ---
async function triggerSnapshot({ manual = false } = {}) {
  if (state.backend !== "tmux" || state.snapshotBusy) return false;
  // OWASP A01: never write snapshots when only Read-Only tabs are connected
  if (!state.tabs.some((t) => t.connected && t.role !== "ro")) return false;
  state.snapshotBusy = true;
  try {
    const snap = await captureSnapshot({
      backend: state.backend,
      tabs: state.tabs,
      adminAllowed: state.adminAllowed,
      scrollbackLines: 400,
    });
    const ok = await saveSnapshot(snap);
    if (manual) showToast(state.t(ok ? "snapshotSaved" : "snapshotFailed"));
    return ok;
  } catch {
    if (manual) showToast(state.t("snapshotFailed"));
    return false;
  } finally {
    state.snapshotBusy = false;
  }
}

// --- Single-Active-WebGL Context Pool ---
function detachWebgl() {
  if (state.webglAddon) {
    try { state.webglAddon.dispose(); } catch {}
    state.webglAddon = null;
    state.webglOwnerId = null;
  }
}

function attachWebglTo(tab) {
  const badge = el("renderer-badge");
  if (!state.prefs.webgl || !tab) {
    detachWebgl();
    badge.textContent = "canvas";
    return;
  }
  if (state.webglOwnerId === tab.id && state.webglAddon) {
    badge.textContent = "webgl";
    return;
  }
  detachWebgl();
  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      if (state.webglAddon === addon) {
        detachWebgl();
        badge.textContent = "canvas";
      }
    });
    tab.term.loadAddon(addon);
    state.webglAddon = addon;
    state.webglOwnerId = tab.id;
    badge.textContent = "webgl";
  } catch {
    detachWebgl();
    badge.textContent = "canvas";
  }
}

// --- Copy / Paste Helpers ---
async function copySelection(tab = getActiveTab()) {
  if (!tab) return false;
  const sel = tab.term.getSelection();
  if (!sel) return false;
  const ok = await copyText(sel);
  showToast(state.t(ok ? "copied" : "copyFailed"));
  return ok;
}

function sendRaw(tab, data) {
  if (!tab || tab.disposed) return false;
  if (tab.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return false;
  }
  if (!tab.channel || !tab.connected) return false;
  tab.channel.send(data);
  return true;
}

async function doPaste({ stripNewlines = false } = {}, tab = getActiveTab()) {
  if (!tab || tab.disposed) return;
  if (tab.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  let clip = await readClipboardText();
  if (!clip.ok) {
    const res = await openModal({
      title: state.t("paste"),
      body: state.t("pasteHintHttp"),
      textarea: true,
      confirmLabel: state.t("paste"),
    });
    if (!res.ok || !res.value) return;
    clip = { ok: true, text: res.value };
  }
  let text = String(clip.text || "").replace(/\x00/g, "");
  if (!text) return;
  try {
    if (new TextEncoder().encode(text).length > MAX_PASTE_BYTES) {
      showToast(state.t("pasteTooLarge"));
      return;
    }
  } catch {
    if (text.length > MAX_PASTE_BYTES) {
      showToast(state.t("pasteTooLarge"));
      return;
    }
  }
  if (stripNewlines) {
    text = text.replace(/[\r\n]+/g, " ").trimEnd();
  } else if (/[\r\n]/.test(text.replace(/[\r\n]+$/, ""))) {
    const conf = await openModal({
      title: state.t("pasteConfirmTitle"),
      body: `${state.t("pasteConfirmBody")} ${state.t("pasteSafeHint")}`,
      confirmLabel: state.t("paste"),
    });
    if (!conf.ok) return;
  }
  if (tab.term.modes && tab.term.modes.bracketedPasteMode) {
    // OWASP A03: strip embedded bracketed-paste CSI and C1 terminators before wrapping
    const safePaste = text.replace(/(?:\x1b\[|\x9b)20[01]~/g, "");
    sendRaw(tab, `\x1b[200~${safePaste}\x1b[201~`);
  } else {
    sendRaw(tab, text);
  }
  tab.term.focus();
}

// --- Search Bar ---
function openSearch() {
  const bar = el("search-bar");
  bar.classList.remove("hidden");
  el("input-search").focus();
  el("input-search").select();
  fitAndResize(getActiveTab());
}

function closeSearch() {
  el("search-bar").classList.add("hidden");
  const tab = getActiveTab();
  if (tab) {
    tab.term.focus();
    fitAndResize(tab);
  }
}

function doSearch(direction) {
  const tab = getActiveTab();
  const q = el("input-search").value.slice(0, MAX_SEARCH_LEN);
  if (!tab || !q) return;
  const opts = {
    caseSensitive: el("chk-search-case").checked,
    regex: el("chk-search-regex").checked,
  };
  if (opts.regex && UNSAFE_REGEX_RE.test(q)) {
    showToast(state.t("invalidRegex"));
    return;
  }
  try {
    if (direction === "prev") tab.searchAddon.findPrevious(q, opts);
    else tab.searchAddon.findNext(q, opts);
  } catch {
    showToast(state.t("invalidRegex"));
  }
}

// --- Context Menu ---
document.addEventListener("click", (ev) => {
  const menu = el("context-menu");
  if (!menu.contains(ev.target)) {
    menu.classList.add("hidden");
  }
});
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") el("context-menu").classList.add("hidden");
});
window.addEventListener("blur", () => {
  el("context-menu").classList.add("hidden");
});

function showContextMenu(x, y, tab) {
  if (!tab || tab.disposed) return;
  const menu = el("context-menu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const t = state.t;
  const ro = tab.role === "ro";
  const isTmux = state.backend === "tmux";

  const addItem = (label, handler, disabled = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dw-ctx-item";
    b.textContent = label;
    b.disabled = disabled;
    b.addEventListener("click", () => {
      menu.classList.add("hidden");
      handler();
    });
    menu.appendChild(b);
  };
  const addSep = () => {
    const s = document.createElement("div");
    s.className = "dw-ctx-sep";
    menu.appendChild(s);
  };

  addItem(t("copy"), () => copySelection(tab), !tab.term.hasSelection());
  addItem(t("paste"), () => doPaste({}, tab), ro);
  addItem(t("safePaste"), () => doPaste({ stripNewlines: true }, tab), ro);
  addSep();
  addItem(t("newTab"), () => openNewAutoTab());
  addItem(t("closeTab"), () => closeTab(tab.id));
  addSep();
  addItem(t("search"), () => openSearch());
  addItem(state.prefs.mouseOn ? t("mouseSmart") : t("mouseApp"), () => toggleMouseMode(), !isTmux || ro);
  addSep();
  addItem(t("splitH"), () => runTmuxAction(() => splitPane(tab.sessionName, "h", tab.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("splitV"), () => runTmuxAction(() => splitPane(tab.sessionName, "v", tab.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("newWin"), () => runTmuxAction(() => newWindow(tab.sessionName, tab.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("prevWin"), () => runTmuxAction(() => prevWindow(tab.sessionName, tab.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("nextWin"), () => runTmuxAction(() => nextWindow(tab.sessionName, tab.role, state.adminAllowed)), !isTmux || ro);
  addSep();
  addItem(t("saveSnapshot"), () => triggerSnapshot({ manual: true }), !isTmux || ro);
  addItem(t("exportLog"), () => exportScrollback(tab));
  addItem(t("clear"), () => tab.term.clear());

  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  const clampedX = Math.min(x, window.innerWidth - rect.width - 8);
  const clampedY = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(4, clampedX)}px`;
  menu.style.top = `${Math.max(4, clampedY)}px`;
}

// --- Scrollback Export ---
async function exportScrollback(tab = getActiveTab()) {
  if (!tab) return;
  let content = "";
  if (state.backend === "tmux") {
    try {
      content = await captureScrollback(tab.sessionName, state.prefs.scrollback, tab.role, state.adminAllowed);
    } catch {
      content = "";
    }
  }
  if (!content) {
    const buf = tab.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i += 1) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    content = lines.join("\n");
  }
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `dw-terminal-${safeSessionName(tab.sessionName, "session")}.log`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Tab Resize (guarded against hidden/zero-size panes) ---
const container = el("terminal-container");

function fitAndResize(tab = getActiveTab()) {
  if (!tab || tab.disposed || tab.id !== state.activeTabId) return;
  if (tab.pane.offsetWidth < 20 || tab.pane.offsetHeight < 20) return;
  try {
    tab.fitAddon.fit();
  } catch {
    return;
  }
  const rows = Math.max(2, Number(tab.term.rows) || 24);
  const cols = Math.max(10, Number(tab.term.cols) || 80);
  if (tab.channel && tab.connected) {
    try {
      tab.channel.control({ window: { rows, cols } });
    } catch {
      // ignore closed channel
    }
  }
}

const roObserver = new ResizeObserver(() => {
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(() => fitAndResize(getActiveTab()), 60);
});
roObserver.observe(container);

// --- Tab Channel Lifecycle (race-free + bounded auto-reconnect) ---
function clearReconnectTimer(tab) {
  if (tab.reconnectTimer) {
    clearTimeout(tab.reconnectTimer);
    tab.reconnectTimer = null;
  }
  if (tab.stableTimer) {
    clearTimeout(tab.stableTimer);
    tab.stableTimer = null;
  }
}

function disconnectTab(tab) {
  clearReconnectTimer(tab);
  tab.connectSeq += 1;
  if (tab.channel) {
    const ch = tab.channel;
    tab.channel = null;
    try { ch.close(); } catch {}
  }
  tab.connected = false;
}

async function connectTab(tab, { isAutoReconnect = false, restoredPreview = "" } = {}) {
  if (!tab || tab.disposed) return;
  if (!isAutoReconnect) tab.reconnectAttempt = 0;
  disconnectTab(tab);
  const seq = tab.connectSeq;

  if (!isAutoReconnect) {
    tab.term.reset();
    if (restoredPreview) {
      tab.term.writeln(`\x1b[36m[DW Terminal] --- ${state.t("rebootRestored")} ---\x1b[0m`);
      for (const line of String(restoredPreview).split(/\r?\n/).slice(-120)) {
        // OWASP A03: strip ANSI/OSC control sequences from restored snapshot preview
        tab.term.writeln(sanitizePreviewLine(line));
      }
      tab.term.writeln("\x1b[36m[DW Terminal] ----------------------------------------\x1b[0m");
    }
  }

  if (tab.id === state.activeTabId) {
    fitAndResize(tab);
  }

  let spawn;
  try {
    spawn = await buildAttachSpawn(
      state.backend,
      tab.sessionName,
      tab.role,
      state.adminAllowed,
      state.prefs.scrollback,
      state.prefs.mouseOn
    );
  } catch (err) {
    if (tab.disposed || tab.connectSeq !== seq) return;
    if (err && err.code === "SESSION_NOT_FOUND") {
      tab.term.writeln(`\r\n[DW Terminal] ${state.t("roMissingSession")}`);
    } else {
      tab.term.writeln(`\r\n[DW Terminal] ${String(err && err.message ? err.message : err)}`);
    }
    tab.connected = false;
    syncActiveUI();
    renderTabBar();
    return;
  }

  // Guard against race: user switched/closed/reconnected while awaiting spawn
  if (tab.disposed || tab.connectSeq !== seq) return;

  const chOpts = {
    payload: "stream",
    spawn,
    pty: true,
    window: {
      rows: Math.max(2, Number(tab.term.rows) || 24),
      cols: Math.max(10, Number(tab.term.cols) || 80),
    },
    environ: ["TERM=xterm-256color", "COLORTERM=truecolor"],
  };
  if (tab.role === "admin" && state.adminAllowed) {
    chOpts.superuser = "try";
  }

  const ch = cockpit.channel(chOpts);
  tab.channel = ch;
  tab.connected = true;
  // Reset reconnect counter ONLY after the channel stays alive for 5s (prevents infinite tight loops)
  tab.stableTimer = setTimeout(() => {
    tab.stableTimer = null;
    if (!tab.disposed && tab.channel === ch && tab.connected) {
      tab.reconnectAttempt = 0;
      if (state.backend === "tmux") triggerSnapshot();
    }
  }, 5000);

  ch.addEventListener("message", (_ev, data) => {
    if (tab.disposed || tab.channel !== ch) return;
    tab.term.write(data);
    if (tab.id !== state.activeTabId && !tab.unread) {
      tab.unread = true;
      renderTabBar();
    }
  });
  ch.addEventListener("close", (_ev, options) => {
    if (tab.disposed || tab.channel !== ch) return;
    if (tab.stableTimer) {
      clearTimeout(tab.stableTimer);
      tab.stableTimer = null;
    }
    tab.channel = null;
    tab.connected = false;
    const problem = options && options.problem ? String(options.problem) : "";
    const exitStatus = options && typeof options["exit-status"] === "number" ? options["exit-status"] : null;
    const normalExit = !problem && exitStatus === 0;
    if (normalExit) {
      tab.term.writeln(`\r\n[DW Terminal] ${state.t("normalExit")}`);
    } else {
      const reason = problem ? ` (${problem})` : "";
      tab.term.writeln(`\r\n[DW Terminal] ${state.t("disconnected")}${reason}`);
      // Bounded auto-reconnect on unexpected transport drops when using tmux/screen
      if (state.backend !== "shell" && tab.reconnectAttempt < RECONNECT_DELAYS_MS.length) {
        const delay = RECONNECT_DELAYS_MS[tab.reconnectAttempt];
        tab.reconnectAttempt += 1;
        tab.term.writeln(`[DW Terminal] ${state.t("reconnecting")} (${tab.reconnectAttempt}/${RECONNECT_DELAYS_MS.length})`);
        tab.reconnectTimer = setTimeout(() => {
          tab.reconnectTimer = null;
          if (!tab.disposed && !tab.connected) {
            connectTab(tab, { isAutoReconnect: true });
          }
        }, delay);
      }
    }
    syncActiveUI();
    renderTabBar();
  });

  if (tab.id === state.activeTabId) {
    tab.term.focus();
  }
  syncActiveUI();
  renderTabBar();
  refreshSessions();
}

// --- Multi-Tab Management ---
function nextAutoSessionName() {
  const used = new Set(state.tabs.map((t) => t.sessionName));
  if (!used.has("main")) return "main";
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `term-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `term-${Date.now() % 10000}`;
}

function createTab({ sessionName, role = "user", activate = true, restoredPreview = "" }) {
  if (state.tabs.length >= MAX_TABS) {
    showToast(state.t("tabLimitReached"));
    return null;
  }
  const safeName = safeSessionName(sessionName, nextAutoSessionName());
  const safeRole = sanitizeRole(role);
  const id = `tab-${state.nextTabSeq++}`;

  const pane = document.createElement("div");
  pane.className = "dw-term-pane";
  pane.dataset.tabId = id;
  container.appendChild(pane);

  const term = new Terminal({
    allowProposedApi: true,
    fontSize: Number(state.prefs.fontSize) || 14,
    fontFamily: state.prefs.fontFamily,
    cursorStyle: state.prefs.cursorStyle,
    cursorBlink: Boolean(state.prefs.cursorBlink),
    scrollback: Number(state.prefs.scrollback) || 25000,
    rightClickSelectsWord: false,
    macOptionIsMeta: true,
    convertEol: false,
    theme: (THEMES[state.prefs.theme] || THEMES["dimworks-dark"]).xterm,
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  // OWASP XSS guard: only open strictly http/https links with noopener/noreferrer
  const webLinksAddon = new WebLinksAddon((_ev, uri) => {
    if (isSafeWebUrl(uri)) {
      window.open(uri, "_blank", "noopener,noreferrer");
    }
  });
  term.loadAddon(fitAddon);
  term.loadAddon(searchAddon);
  term.loadAddon(webLinksAddon);
  term.open(pane);

  const tab = {
    id,
    sessionName: safeName,
    role: safeRole,
    pane,
    term,
    fitAddon,
    searchAddon,
    channel: null,
    connected: false,
    unread: false,
    disposed: false,
    connectSeq: 0,
    reconnectAttempt: 0,
    reconnectTimer: null,
    stableTimer: null,
  };

  attachOsc52Handler(term, () => showToast(state.t("copied")));

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== "keydown") return true;
    const key = ev.key.toLowerCase();
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && key === "c") {
      if (term.hasSelection()) {
        copySelection(tab);
        return false;
      }
      return true;
    }
    if (ev.ctrlKey && ev.shiftKey && key === "c") {
      copySelection(tab);
      return false;
    }
    if (ev.ctrlKey && ev.shiftKey && key === "v") {
      doPaste({}, tab);
      return false;
    }
    if (ev.ctrlKey && !ev.altKey && key === "f") {
      openSearch();
      return false;
    }
    if (ev.key === "F11") {
      ev.preventDefault();
      toggleRollup();
      return false;
    }
    if (ev.altKey && !ev.ctrlKey && key === "t") {
      ev.preventDefault();
      openNewAutoTab();
      return false;
    }
    if (ev.altKey && !ev.ctrlKey && key === "w") {
      ev.preventDefault();
      closeTab(tab.id);
      return false;
    }
    if (ev.altKey && !ev.ctrlKey && ev.key === "[") {
      ev.preventDefault();
      cycleTab(-1);
      return false;
    }
    if (ev.altKey && !ev.ctrlKey && ev.key === "]") {
      ev.preventDefault();
      cycleTab(1);
      return false;
    }
    if (ev.altKey && !ev.ctrlKey && ev.key >= "1" && ev.key <= "9") {
      const idx = Number(ev.key) - 1;
      if (state.tabs[idx]) {
        ev.preventDefault();
        switchTab(state.tabs[idx].id);
        return false;
      }
    }
    return true;
  });

  pane.addEventListener("mouseup", () => {
    if (!state.prefs.copyOnSelect) return;
    setTimeout(() => {
      if (!tab.disposed && term.hasSelection()) copySelection(tab);
    }, 15);
  });

  pane.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    if (state.prefs.rightClick === "paste") {
      doPaste({}, tab);
      return;
    }
    showContextMenu(ev.clientX, ev.clientY, tab);
  });

  term.onData((data) => {
    if (tab.disposed || tab.role === "ro") return;
    if (tab.channel && tab.connected) {
      tab.channel.send(data);
    }
  });

  state.tabs.push(tab);
  if (activate) {
    switchTab(tab.id);
  } else {
    renderTabBar();
  }
  connectTab(tab, { restoredPreview });
  persistTabs();
  return tab;
}

function openNewAutoTab() {
  return createTab({ sessionName: nextAutoSessionName(), role: "user", activate: true });
}

function isAdminScope(role) {
  return role === "admin" && state.adminAllowed;
}

function openOrFocusSession(sessionName, role = "user") {
  let safeName;
  try {
    safeName = validateSessionName(sessionName);
  } catch {
    showToast(state.t("invalidSession"));
    return null;
  }
  const wantAdmin = isAdminScope(role);
  const existing = state.tabs.find(
    (t) => t.sessionName === safeName && isAdminScope(t.role) === wantAdmin
  );
  if (existing) {
    switchTab(existing.id);
    if (!existing.connected) connectTab(existing);
    return existing;
  }
  return createTab({ sessionName: safeName, role, activate: true });
}

function switchTab(tabId) {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target || target.disposed) return;
  for (const t of state.tabs) {
    t.pane.classList.toggle("active", t.id === target.id);
  }
  state.activeTabId = target.id;
  target.unread = false;
  syncActiveUI();
  renderTabBar();
  persistTabs();
  // Defer WebGL swap + fit + full repaint until browser commits visibility of the tab pane
  window.requestAnimationFrame(() => {
    if (target.disposed || state.activeTabId !== target.id) return;
    attachWebglTo(target);
    fitAndResize(target);
    try {
      target.term.refresh(0, Math.max(0, target.term.rows - 1));
    } catch {}
    target.term.focus();
  });
}

function cycleTab(delta) {
  if (state.tabs.length <= 1) return;
  const idx = state.tabs.findIndex((t) => t.id === state.activeTabId);
  const nextIdx = (idx + delta + state.tabs.length) % state.tabs.length;
  switchTab(state.tabs[nextIdx].id);
}

function closeTab(tabId) {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const tab = state.tabs[idx];
  tab.disposed = true;
  disconnectTab(tab);
  if (state.webglOwnerId === tab.id) {
    detachWebgl();
  }
  try { tab.term.dispose(); } catch {}
  tab.pane.remove();
  state.tabs.splice(idx, 1);

  if (state.tabs.length === 0) {
    state.activeTabId = null;
    openNewAutoTab();
    return;
  }
  if (state.activeTabId === tabId) {
    const next = state.tabs[Math.min(idx, state.tabs.length - 1)];
    switchTab(next.id);
  } else {
    renderTabBar();
    syncActiveUI();
    persistTabs();
  }
  if (state.backend === "tmux") {
    showToast(state.t("detachTabHint"));
  }
}

function renderTabBar() {
  const strip = el("tab-strip");
  while (strip.firstChild) strip.removeChild(strip.firstChild);

  for (const tab of state.tabs) {
    const btn = document.createElement("div");
    btn.className = "dw-tab" + (tab.id === state.activeTabId ? " active" : "");
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", tab.id === state.activeTabId ? "true" : "false");
    btn.title = `${tab.sessionName} (${tab.role.toUpperCase()})`;

    const dot = document.createElement("span");
    dot.className = "dw-tab-dot " + (tab.connected ? "ok" : "err");
    btn.appendChild(dot);

    const lbl = document.createElement("span");
    lbl.className = "dw-tab-label";
    lbl.textContent = tab.sessionName;
    btn.appendChild(lbl);

    if (tab.unread) {
      const u = document.createElement("span");
      u.className = "dw-tab-unread";
      btn.appendChild(u);
    }

    if (tab.role === "ro" || tab.role === "admin") {
      const rBadge = document.createElement("span");
      rBadge.className = `dw-tab-role ${tab.role}`;
      rBadge.textContent = tab.role === "ro" ? "RO" : "ADM";
      btn.appendChild(rBadge);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "dw-tab-close";
    closeBtn.title = state.t("closeTab");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeTab(tab.id);
    });
    btn.appendChild(closeBtn);

    btn.addEventListener("click", () => switchTab(tab.id));
    strip.appendChild(btn);
  }
  el("btn-new-tab").disabled = state.tabs.length >= MAX_TABS;
}

// --- Sync Active Tab UI ---
function syncActiveUI() {
  const tab = getActiveTab();
  if (!tab) return;
  const idx = state.tabs.findIndex((t) => t.id === tab.id) + 1;
  el("active-session-label").textContent = tab.sessionName;
  el("pill-session").textContent = tab.sessionName;
  el("pill-tab-count").textContent = `${idx}/${state.tabs.length}`;
  el("pill-role").textContent = tab.role.toUpperCase();

  const dot = el("conn-dot");
  dot.classList.toggle("ok", tab.connected);
  dot.classList.toggle("err", !tab.connected);
  dot.title = tab.connected ? state.t("connected") : state.t("disconnected");
  el("banner-disconnect").classList.toggle("hidden", tab.connected);

  const ro = tab.role === "ro";
  const isTmux = state.backend === "tmux";
  el("banner-ro").classList.toggle("hidden", !ro);
  el("banner-ro").textContent = state.t("roBanner");
  el("btn-paste").disabled = ro;
  el("btn-mouse-mode").disabled = ro || !isTmux;
  el("btn-split-h").disabled = ro || !isTmux;
  el("btn-split-v").disabled = ro || !isTmux;
  el("btn-new-win").disabled = ro || !isTmux;
  el("btn-save-snapshot").disabled = ro || !isTmux;
  el("btn-create-session").disabled = ro;

  const roleSel = el("select-role");
  roleSel.value = tab.role;
  const adminOpt = roleSel.querySelector('option[value="admin"]');
  if (adminOpt) {
    adminOpt.disabled = !state.adminAllowed;
    adminOpt.title = state.adminAllowed ? "" : state.t("adminUnavailable");
  }
}

// --- Session Sidebar (role-aware, race-free, flicker-free) ---
async function refreshSessions() {
  const mySeq = ++state.refreshSeq;
  const active = getActiveTab();
  const queryRole = active && active.role === "admin" && state.adminAllowed ? "admin" : "user";
  const rows = await listSessions(state.backend, queryRole, state.adminAllowed);
  if (mySeq !== state.refreshSeq) return; // Discard stale response

  const listEl = el("session-list");
  const wantAdminScope = queryRole === "admin";
  const seen = new Set(rows.map((r) => r.name));
  for (const t of state.tabs) {
    if (!seen.has(t.sessionName) && state.backend !== "shell" && isAdminScope(t.role) === wantAdminScope) {
      seen.add(t.sessionName);
      rows.unshift({ name: t.sessionName, windows: 1, attached: t.connected, created: 0, command: "" });
    }
  }
  const latestActive = getActiveTab();
  const ro = latestActive && latestActive.role === "ro";
  const frag = document.createDocumentFragment();
  for (const s of rows) {
    const item = document.createElement("div");
    item.className = "dw-session-item" + (latestActive && s.name === latestActive.sessionName ? " active" : "");
    item.setAttribute("role", "listitem");

    const metaText = `${s.windows}${state.t("windows")}${s.command ? ` · ${s.command}` : ""}`;
    item.title = `${s.name} (${metaText})`;

    const nameBtn = document.createElement("span");
    nameBtn.className = "dw-session-name";
    nameBtn.textContent = s.name;
    nameBtn.addEventListener("click", () => openOrFocusSession(s.name, ro ? "ro" : queryRole));

    const meta = document.createElement("span");
    meta.className = "dw-session-meta";
    meta.textContent = metaText;

    item.appendChild(nameBtn);
    item.appendChild(meta);

    if (state.backend === "tmux" && !ro) {
      const killBtn = document.createElement("button");
      killBtn.type = "button";
      killBtn.className = "dw-session-kill";
      killBtn.title = state.t("kill");
      killBtn.textContent = "×";
      killBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const conf = await openModal({
          title: state.t("kill"),
          body: `${state.t("confirmKill")} (${s.name})`,
          confirmLabel: state.t("kill"),
        });
        if (!conf.ok) return;
        try {
          await killSession(s.name, queryRole, state.adminAllowed);
          for (const t of [...state.tabs]) {
            if (t.sessionName === s.name && isAdminScope(t.role) === wantAdminScope) {
              disconnectTab(t);
            }
          }
          renderTabBar();
          syncActiveUI();
          refreshSessions();
          triggerSnapshot();
        } catch (err) {
          showToast(formatSafeError(err));
        }
      });
      item.appendChild(killBtn);
    }
    frag.appendChild(item);
  }
  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
  listEl.appendChild(frag);
}

async function runTmuxAction(fn) {
  const tab = getActiveTab();
  if (state.backend !== "tmux" || !tab) return;
  if (tab.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  try {
    await fn();
    refreshSessions();
    triggerSnapshot();
    tab.term.focus();
  } catch (err) {
    showToast(formatSafeError(err));
  }
}

async function toggleMouseMode() {
  const tab = getActiveTab();
  if (!tab || tab.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  state.prefs.mouseOn = !state.prefs.mouseOn;
  savePrefs(state.prefs);
  updateMouseButton();
  if (state.backend === "tmux") {
    for (const t of state.tabs) {
      if (t.role !== "ro") {
        setMouseMode(t.sessionName, state.prefs.mouseOn, t.role, state.adminAllowed).catch(() => {});
      }
    }
  }
  tab.term.focus();
}

function updateMouseButton() {
  const btn = el("btn-mouse-mode");
  btn.textContent = state.prefs.mouseOn ? state.t("mouseApp") : state.t("mouseSmart");
  btn.classList.toggle("dw-btn-active", state.prefs.mouseOn);
}

function toggleRollup() {
  state.prefs.rolledUp = !state.prefs.rolledUp;
  savePrefs(state.prefs);
  applyLayoutState();
  fitAndResize(getActiveTab());
}

function applyLayoutState() {
  const rolled = Boolean(state.prefs.rolledUp);
  el("dw-toolbar").classList.toggle("hidden", rolled);
  el("dw-tabbar").classList.toggle("hidden", rolled);
  el("dw-rollup-pill").classList.toggle("hidden", !rolled);
  el("dw-sidebar").classList.toggle("collapsed", rolled || Boolean(state.prefs.sidebarCollapsed));
}

function applyRebootBannerText() {
  if (!state.rebootInfo) return;
  el("banner-reboot-text").textContent = `${state.t("rebootRestored")} (${state.rebootInfo.resurrectedCount})`;
  el("banner-reboot-cmds").textContent = state.rebootInfo.previousCommands.length > 0
    ? `${state.t("prevCommandsHint")} ${state.rebootInfo.previousCommands.join(" · ")}`
    : "";
}

function applyTranslations() {
  const t = state.t;
  document.documentElement.lang = state.prefs.lang;
  el("dw-sidebar").setAttribute("aria-label", t("sessions"));
  el("dw-tabbar").setAttribute("aria-label", t("sessions"));
  el("settings-drawer").setAttribute("aria-label", t("settings"));
  el("select-role").setAttribute("aria-label", t("role"));
  el("input-session-name").setAttribute("aria-label", t("newSession"));
  el("input-search").setAttribute("aria-label", t("search"));
  el("lbl-sessions").textContent = t("sessions");
  el("btn-refresh-sessions").title = t("refresh");
  el("btn-toggle-sidebar").title = t("sidebarToggle");
  el("input-session-name").placeholder = t("sessionPlaceholder");
  el("btn-create-session").textContent = t("create");
  el("btn-new-tab").title = `${t("newTab")} (Alt+T)`;
  el("btn-pill-prev-tab").title = t("prevTab");
  el("btn-pill-next-tab").title = t("nextTab");
  el("btn-copy-sel").textContent = t("copy");
  el("btn-paste").textContent = t("paste");
  el("btn-search-toggle").textContent = t("search");
  el("btn-search-prev").title = t("searchPrev");
  el("btn-search-next").title = t("searchNext");
  el("chk-search-case").parentElement.title = t("searchCase");
  el("chk-search-regex").parentElement.title = t("searchRegex");
  el("btn-search-close").title = t("close");
  el("btn-split-h").textContent = t("splitH");
  el("btn-split-v").textContent = t("splitV");
  el("btn-new-win").textContent = `+ ${t("newWin")}`;
  el("btn-save-snapshot").textContent = t("saveSnapshot");
  el("btn-save-snapshot").title = t("snapshotSaved");
  el("btn-reboot-dismiss").title = t("close");
  el("btn-export-log").textContent = t("exportLog");
  el("btn-settings").textContent = t("settings");
  el("btn-settings-close").title = t("close");
  el("btn-rollup").title = t("rollup");
  el("btn-expand").textContent = `▼ ${t("expand")}`;
  el("btn-reconnect").textContent = t("reconnect");
  el("banner-disconnect-text").textContent = t("disconnected");
  el("banner-tmux-text").textContent = t("noTmuxHint");
  el("btn-copy-tmux-cmd").textContent = t("copy");
  el("input-search").placeholder = t("searchPlaceholder");
  el("lbl-settings").textContent = t("settings");
  el("lbl-theme").textContent = t("theme");
  el("lbl-lang").textContent = t("language");
  el("lbl-font-size").textContent = t("fontSize");
  el("lbl-font-family").textContent = t("fontFamily");
  el("opt-font-system").textContent = t("fontSystem");
  el("lbl-cursor-style").textContent = t("cursorStyle");
  el("opt-cursor-block").textContent = t("cursorBlock");
  el("opt-cursor-bar").textContent = t("cursorBar");
  el("opt-cursor-underline").textContent = t("cursorUnderline");
  el("lbl-cursor-blink").textContent = t("cursorBlink");
  el("lbl-scrollback").textContent = t("scrollback");
  el("lbl-copy-on-select").textContent = t("copyOnSelect");
  el("lbl-right-click").textContent = t("rightClick");
  el("lbl-webgl").textContent = t("webgl");
  el("brand-credit-sidebar").textContent = t("developedBy");
  el("brand-credit-drawer").textContent = t("developedBy");
  const roleSel = el("select-role");
  roleSel.querySelector('option[value="user"]').textContent = t("roleUser");
  roleSel.querySelector('option[value="ro"]').textContent = t("roleRo");
  roleSel.querySelector('option[value="admin"]').textContent = t("roleAdmin");
  const rcSel = el("select-right-click");
  rcSel.querySelector('option[value="menu"]').textContent = t("rcMenu");
  rcSel.querySelector('option[value="paste"]').textContent = t("rcPaste");
  applyRebootBannerText();
  updateMouseButton();
  syncActiveUI();
  renderTabBar();
}

function populateSelects() {
  const tSel = el("select-theme");
  while (tSel.firstChild) tSel.removeChild(tSel.firstChild);
  for (const th of THEME_LIST) {
    const o = document.createElement("option");
    o.value = th.id;
    o.textContent = th.label;
    tSel.appendChild(o);
  }
  tSel.value = state.prefs.theme;

  const lSel = el("select-lang");
  while (lSel.firstChild) lSel.removeChild(lSel.firstChild);
  for (const code of Object.keys(LOCALES)) {
    const o = document.createElement("option");
    o.value = code;
    o.textContent = LANGUAGE_LABELS[code] || code;
    lSel.appendChild(o);
  }
  lSel.value = state.prefs.lang;

  el("input-font-size").value = String(state.prefs.fontSize);
  el("select-font-family").value = state.prefs.fontFamily;
  el("select-cursor-style").value = state.prefs.cursorStyle;
  el("chk-cursor-blink").checked = Boolean(state.prefs.cursorBlink);
  el("select-scrollback").value = String(state.prefs.scrollback);
  el("chk-copy-on-select").checked = Boolean(state.prefs.copyOnSelect);
  el("select-right-click").value = state.prefs.rightClick;
  el("chk-webgl").checked = Boolean(state.prefs.webgl);
}

// --- Bind UI Events ---
el("btn-toggle-sidebar").addEventListener("click", () => {
  state.prefs.sidebarCollapsed = !state.prefs.sidebarCollapsed;
  savePrefs(state.prefs);
  applyLayoutState();
  setTimeout(() => fitAndResize(getActiveTab()), 180);
});
el("btn-rollup").addEventListener("click", toggleRollup);
el("btn-expand").addEventListener("click", toggleRollup);
el("btn-new-tab").addEventListener("click", openNewAutoTab);
el("btn-pill-prev-tab").addEventListener("click", () => cycleTab(-1));
el("btn-pill-next-tab").addEventListener("click", () => cycleTab(1));
el("btn-refresh-sessions").addEventListener("click", refreshSessions);
el("btn-mouse-mode").addEventListener("click", toggleMouseMode);
el("btn-copy-sel").addEventListener("click", () => copySelection(getActiveTab()));
el("btn-paste").addEventListener("click", () => doPaste({}, getActiveTab()));
el("btn-search-toggle").addEventListener("click", () => {
  el("search-bar").classList.contains("hidden") ? openSearch() : closeSearch();
});
el("btn-search-close").addEventListener("click", closeSearch);
el("btn-search-next").addEventListener("click", () => doSearch("next"));
el("btn-search-prev").addEventListener("click", () => doSearch("prev"));
el("input-search").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") doSearch(ev.shiftKey ? "prev" : "next");
  if (ev.key === "Escape") closeSearch();
});
el("btn-split-h").addEventListener("click", () => {
  const tab = getActiveTab();
  if (tab) runTmuxAction(() => splitPane(tab.sessionName, "h", tab.role, state.adminAllowed));
});
el("btn-split-v").addEventListener("click", () => {
  const tab = getActiveTab();
  if (tab) runTmuxAction(() => splitPane(tab.sessionName, "v", tab.role, state.adminAllowed));
});
el("btn-new-win").addEventListener("click", () => {
  const tab = getActiveTab();
  if (tab) runTmuxAction(() => newWindow(tab.sessionName, tab.role, state.adminAllowed));
});
el("btn-save-snapshot").addEventListener("click", () => triggerSnapshot({ manual: true }));
el("btn-export-log").addEventListener("click", () => exportScrollback(getActiveTab()));
el("btn-reconnect").addEventListener("click", () => {
  const tab = getActiveTab();
  if (tab) connectTab(tab);
});
el("btn-reboot-dismiss").addEventListener("click", () => el("banner-reboot").classList.add("hidden"));
el("btn-copy-tmux-cmd").addEventListener("click", async () => {
  const ok = await copyText(el("banner-tmux-cmd").textContent || "");
  showToast(state.t(ok ? "copied" : "copyFailed"));
});

el("form-new-session").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const active = getActiveTab();
  if (active && active.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  const input = el("input-session-name");
  const raw = input.value.trim();
  if (!raw) return;
  try {
    const safe = validateSessionName(raw);
    input.value = "";
    openOrFocusSession(safe, "user");
  } catch {
    showToast(state.t("invalidSession"));
  }
});

el("select-role").addEventListener("change", (ev) => {
  const tab = getActiveTab();
  if (!tab) return;
  const next = ev.target.value;
  if (next === "admin" && !state.adminAllowed) {
    ev.target.value = tab.role;
    showToast(state.t("adminUnavailable"));
    return;
  }
  tab.role = next;
  syncActiveUI();
  renderTabBar();
  persistTabs();
  connectTab(tab);
});

el("btn-settings").addEventListener("click", () => el("settings-drawer").classList.toggle("hidden"));
el("btn-settings-close").addEventListener("click", () => el("settings-drawer").classList.add("hidden"));

el("select-theme").addEventListener("change", (ev) => {
  state.prefs.theme = hasOwn(THEMES, ev.target.value) ? ev.target.value : "dimworks-dark";
  savePrefs(state.prefs);
  applyTheme(state.prefs.theme, null);
  const xtermTheme = (hasOwn(THEMES, state.prefs.theme) ? THEMES[state.prefs.theme] : THEMES["dimworks-dark"]).xterm;
  for (const t of state.tabs) t.term.options.theme = xtermTheme;
});
el("select-lang").addEventListener("change", (ev) => {
  state.prefs.lang = hasOwn(LOCALES, ev.target.value) ? ev.target.value : "en";
  state.t = makeTranslator(state.prefs.lang);
  try { window.localStorage.setItem("dw_term_lang", state.prefs.lang); } catch {}
  savePrefs(state.prefs);
  applyTranslations();
});
el("input-font-size").addEventListener("change", (ev) => {
  const v = Math.max(11, Math.min(24, Number(ev.target.value) || 14));
  state.prefs.fontSize = v;
  ev.target.value = String(v);
  savePrefs(state.prefs);
  for (const t of state.tabs) t.term.options.fontSize = v;
  fitAndResize(getActiveTab());
});
el("select-font-family").addEventListener("change", (ev) => {
  if (!VALID_FONTS.has(ev.target.value)) return;
  state.prefs.fontFamily = ev.target.value;
  savePrefs(state.prefs);
  for (const t of state.tabs) t.term.options.fontFamily = ev.target.value;
  fitAndResize(getActiveTab());
});
el("select-cursor-style").addEventListener("change", (ev) => {
  if (!VALID_CURSORS.has(ev.target.value)) return;
  state.prefs.cursorStyle = ev.target.value;
  savePrefs(state.prefs);
  for (const t of state.tabs) t.term.options.cursorStyle = ev.target.value;
});
el("chk-cursor-blink").addEventListener("change", (ev) => {
  state.prefs.cursorBlink = Boolean(ev.target.checked);
  savePrefs(state.prefs);
  for (const t of state.tabs) t.term.options.cursorBlink = state.prefs.cursorBlink;
});
el("select-scrollback").addEventListener("change", (ev) => {
  const v = Math.max(2000, Math.min(100000, Number(ev.target.value) || 25000));
  state.prefs.scrollback = v;
  savePrefs(state.prefs);
  for (const t of state.tabs) {
    t.term.options.scrollback = v;
    if (state.backend === "tmux" && t.role !== "ro") {
      setHistoryLimit(t.sessionName, v, t.role, state.adminAllowed).catch(() => {});
    }
  }
});
el("chk-copy-on-select").addEventListener("change", (ev) => {
  state.prefs.copyOnSelect = Boolean(ev.target.checked);
  savePrefs(state.prefs);
});
el("select-right-click").addEventListener("change", (ev) => {
  state.prefs.rightClick = ev.target.value === "paste" ? "paste" : "menu";
  savePrefs(state.prefs);
});
el("chk-webgl").addEventListener("change", (ev) => {
  state.prefs.webgl = Boolean(ev.target.checked);
  savePrefs(state.prefs);
  attachWebglTo(getActiveTab());
  fitAndResize(getActiveTab());
});

// Clean detach on page unload (never kills tmux sessions on server!)
window.addEventListener("beforeunload", () => {
  clearInterval(state.snapshotTimer);
  for (const tab of state.tabs) {
    tab.disposed = true;
    disconnectTab(tab);
  }
});

// Global F11 fallback when focus is outside xterm
document.addEventListener("keydown", (ev) => {
  if (ev.key === "F11") {
    ev.preventDefault();
    toggleRollup();
  }
});

// --- Bootstrap ---
async function bootstrap() {
  populateSelects();
  applyTheme(state.prefs.theme, null);
  applyTranslations();
  applyLayoutState();

  if (typeof cockpit !== "undefined" && cockpit.permission) {
    const perm = cockpit.permission({ admin: true });
    const updatePerm = () => {
      state.adminAllowed = Boolean(perm.allowed);
      for (const t of state.tabs) {
        if (t.role === "admin" && !state.adminAllowed) {
          t.role = "user";
        }
      }
      syncActiveUI();
      renderTabBar();
    };
    perm.addEventListener("changed", updatePerm);
    updatePerm();
  }

  state.backend = await detectBackend("user", state.adminAllowed);
  el("backend-badge").textContent = state.backend;
  el("pill-backend").textContent = state.backend;

  const isTmux = state.backend === "tmux";
  for (const node of document.querySelectorAll(".dw-tmux-only")) {
    node.classList.toggle("hidden", !isTmux);
  }
  if (!isTmux) {
    state.distroHint = await detectDistroHint("user", state.adminAllowed);
    el("banner-tmux-cmd").textContent = state.distroHint;
    el("banner-tmux").classList.remove("hidden");
  }

  // Automatic server-reboot detection & safe tmux resurrection!
  let scrollbackBySession = {};
  if (isTmux) {
    const resurrected = await detectAndResurrectAfterReboot({
      backend: state.backend,
      historyLimit: state.prefs.scrollback,
      mouseOn: state.prefs.mouseOn,
      adminAllowed: state.adminAllowed,
    });
    if (resurrected && resurrected.resurrectedCount > 0) {
      state.rebootInfo = resurrected;
      scrollbackBySession = resurrected.scrollbackBySession || {};
      applyRebootBannerText();
      el("banner-reboot").classList.remove("hidden");
      showToast(state.t("resurrectedToast"));
      if (resurrected.openTabs.length > 0) {
        state.prefs.openTabs = resurrected.openTabs.slice(0, MAX_TABS);
      }
    }
  }

  // First-load smart attach: reuse existing live tmux session instead of creating a duplicate 'main'
  if (isTmux && !state.hasSavedTabs && !state.rebootInfo) {
    const existingLive = await listSessions("tmux", "user", state.adminAllowed);
    if (existingLive.length > 0) {
      state.prefs.openTabs = [{ sessionName: existingLive[0].name, role: "user" }];
      state.prefs.lastSession = existingLive[0].name;
      state.prefs.activeTabIndex = 0;
    }
  }

  const saved = Array.isArray(state.prefs.openTabs) && state.prefs.openTabs.length > 0
    ? state.prefs.openTabs.slice(0, MAX_TABS)
    : [{ sessionName: state.prefs.lastSession || "main", role: "user" }];
  const desiredIdx = Math.max(0, Math.min(saved.length - 1, Number(state.prefs.activeTabIndex) || 0));

  for (let i = 0; i < saved.length; i += 1) {
    const entry = saved[i] || {};
    const sName = safeSessionName(entry.sessionName, `term-${i + 1}`);
    createTab({
      sessionName: sName,
      role: entry.role || "user",
      activate: i === desiredIdx,
      restoredPreview: scrollbackBySession[sName] || "",
    });
  }

  // Periodic reboot snapshot every 30s (only when tmux is live)
  if (isTmux) {
    clearInterval(state.snapshotTimer);
    state.snapshotTimer = setInterval(() => {
      triggerSnapshot();
    }, AUTO_SNAPSHOT_MS);
    setTimeout(() => triggerSnapshot(), 4000);
  }
}

bootstrap();
