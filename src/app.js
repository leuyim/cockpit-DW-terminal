import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";

import { THEMES, THEME_LIST, applyTheme } from "./themes.js";
import { LOCALES, LANGUAGE_LABELS, detectLanguage, makeTranslator } from "./i18n.js";
import { copyText, readClipboardText, attachOsc52Handler } from "./clipboard.js";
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

const STORAGE_KEY = "dw_terminal_prefs_v1";
const MAX_TABS = 16;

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

function loadPrefs() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_PREFS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

const el = (id) => document.getElementById(id);

const state = {
  prefs: loadPrefs(),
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
  state.toastTimer = setTimeout(() => node.classList.add("hidden"), 2200);
}

function openModal({ title, body, textarea = false, initialValue = "", confirmLabel }) {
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
      overlay.classList.add("hidden");
      btnOk.removeEventListener("click", onOk);
      btnCancel.removeEventListener("click", onCancel);
      overlay.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onEsc);
      resolve(result);
    };
    const onOk = () => cleanup(textarea ? { ok: true, value: ta.value } : { ok: true });
    const onCancel = () => cleanup({ ok: false, value: "" });
    const onBackdrop = (ev) => {
      if (ev.target === overlay) onCancel();
    };
    const onEsc = (ev) => {
      if (ev.key === "Escape") onCancel();
    };
    btnOk.addEventListener("click", onOk);
    btnCancel.addEventListener("click", onCancel);
    overlay.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onEsc);
    if (textarea) ta.focus();
    else btnOk.focus();
  });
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
  if (!tab) return false;
  if (tab.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return false;
  }
  if (!tab.channel || !tab.connected) return false;
  tab.channel.send(data);
  return true;
}

async function doPaste({ stripNewlines = false } = {}, tab = getActiveTab()) {
  if (!tab) return;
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
  let text = String(clip.text || "");
  if (!text) return;
  if (stripNewlines) {
    text = text.replace(/\r?\n/g, " ").trimEnd();
  } else if (/\r?\n/.test(text.trimEnd())) {
    const conf = await openModal({
      title: state.t("pasteConfirmTitle"),
      body: state.t("pasteConfirmBody"),
      confirmLabel: state.t("paste"),
    });
    if (!conf.ok) return;
  }
  if (tab.term.modes && tab.term.modes.bracketedPasteMode) {
    sendRaw(tab, `\x1b[200~${text}\x1b[201~`);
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
  const q = el("input-search").value;
  if (!tab || !q) return;
  const opts = {
    caseSensitive: el("chk-search-case").checked,
    regex: el("chk-search-regex").checked,
  };
  if (direction === "prev") tab.searchAddon.findPrevious(q, opts);
  else tab.searchAddon.findNext(q, opts);
}

// --- Context Menu ---
document.addEventListener("click", (ev) => {
  const menu = el("context-menu");
  if (!menu.contains(ev.target)) {
    menu.classList.add("hidden");
  }
});

function showContextMenu(x, y, tab) {
  if (!tab) return;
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
  a.download = `dw-terminal-${tab.sessionName}.log`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// --- Tab Resize ---
const container = el("terminal-container");

function fitAndResize(tab = getActiveTab()) {
  if (!tab || tab.id !== state.activeTabId) return;
  try {
    tab.fitAddon.fit();
  } catch {
    return;
  }
  if (tab.channel && tab.connected) {
    try {
      tab.channel.control({ window: { rows: tab.term.rows, cols: tab.term.cols } });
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

// --- Tab Channel Lifecycle ---
function disconnectTab(tab) {
  if (tab.channel) {
    try { tab.channel.close(); } catch {}
    tab.channel = null;
  }
  tab.connected = false;
}

async function connectTab(tab) {
  disconnectTab(tab);
  tab.term.reset();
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
    tab.term.writeln(`\r\n[DW Terminal] ${String(err && err.message ? err.message : err)}`);
    tab.connected = false;
    syncActiveUI();
    renderTabBar();
    return;
  }

  const chOpts = {
    payload: "stream",
    spawn,
    pty: true,
    window: { rows: tab.term.rows || 24, cols: tab.term.cols || 80 },
    environ: ["TERM=xterm-256color", "COLORTERM=truecolor"],
  };
  if (tab.role === "admin" && state.adminAllowed) {
    chOpts.superuser = "try";
  }

  const ch = cockpit.channel(chOpts);
  tab.channel = ch;
  tab.connected = true;

  ch.addEventListener("message", (_ev, data) => {
    tab.term.write(data);
    if (tab.id !== state.activeTabId && !tab.unread) {
      tab.unread = true;
      renderTabBar();
    }
  });
  ch.addEventListener("close", (_ev, options) => {
    if (tab.channel !== ch) return;
    tab.connected = false;
    const reason = options && options.problem ? ` (${options.problem})` : "";
    tab.term.writeln(`\r\n[DW Terminal] ${state.t("disconnected")}${reason}`);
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

function createTab({ sessionName, role = "user", activate = true }) {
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
  const webLinksAddon = new WebLinksAddon();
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
    // Multi-tab keyboard shortcuts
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
      if (term.hasSelection()) copySelection(tab);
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
    if (tab.role === "ro") return;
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
  connectTab(tab);
  persistTabs();
  return tab;
}

function openNewAutoTab() {
  return createTab({ sessionName: nextAutoSessionName(), role: "user", activate: true });
}

function openOrFocusSession(sessionName, role = "user") {
  let safeName;
  try {
    safeName = validateSessionName(sessionName);
  } catch {
    showToast(state.t("invalidSession"));
    return null;
  }
  const existing = state.tabs.find((t) => t.sessionName === safeName);
  if (existing) {
    switchTab(existing.id);
    if (!existing.connected) connectTab(existing);
    return existing;
  }
  return createTab({ sessionName: safeName, role, activate: true });
}

function switchTab(tabId) {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return;
  for (const t of state.tabs) {
    t.pane.classList.toggle("active", t.id === target.id);
  }
  state.activeTabId = target.id;
  target.unread = false;
  attachWebglTo(target);
  syncActiveUI();
  renderTabBar();
  persistTabs();
  fitAndResize(target);
  target.term.focus();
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
  // Closing a tab ONLY detaches its PTY channel; tmux session stays alive!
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
  el("banner-ro").classList.toggle("hidden", !ro);
  el("banner-ro").textContent = state.t("roBanner");
  el("btn-paste").disabled = ro;
  el("btn-mouse-mode").disabled = ro || state.backend !== "tmux";
  el("btn-split-h").disabled = ro || state.backend !== "tmux";
  el("btn-split-v").disabled = ro || state.backend !== "tmux";
  el("btn-new-win").disabled = ro || state.backend !== "tmux";
  el("btn-create-session").disabled = false;

  const roleSel = el("select-role");
  roleSel.value = tab.role;
  const adminOpt = roleSel.querySelector('option[value="admin"]');
  if (adminOpt) {
    adminOpt.disabled = !state.adminAllowed;
    adminOpt.title = state.adminAllowed ? "" : state.t("adminUnavailable");
  }
}

// --- Session Sidebar ---
async function refreshSessions() {
  const listEl = el("session-list");
  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
  const rows = await listSessions(state.backend, "user", state.adminAllowed);
  const seen = new Set(rows.map((r) => r.name));
  for (const t of state.tabs) {
    if (!seen.has(t.sessionName) && state.backend !== "shell") {
      seen.add(t.sessionName);
      rows.unshift({ name: t.sessionName, windows: 1, attached: t.connected, created: 0 });
    }
  }
  const active = getActiveTab();
  for (const s of rows) {
    const item = document.createElement("div");
    item.className = "dw-session-item" + (active && s.name === active.sessionName ? " active" : "");
    item.setAttribute("role", "listitem");

    const nameBtn = document.createElement("span");
    nameBtn.className = "dw-session-name";
    nameBtn.textContent = s.name;
    nameBtn.addEventListener("click", () => openOrFocusSession(s.name, "user"));

    const meta = document.createElement("span");
    meta.className = "dw-session-meta";
    meta.textContent = `${s.windows}${state.t("windows")}`;

    item.appendChild(nameBtn);
    item.appendChild(meta);

    if (state.backend === "tmux") {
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
          await killSession(s.name, "user", state.adminAllowed);
          for (const t of [...state.tabs]) {
            if (t.sessionName === s.name) {
              disconnectTab(t);
            }
          }
          renderTabBar();
          syncActiveUI();
          refreshSessions();
        } catch (err) {
          showToast(String(err));
        }
      });
      item.appendChild(killBtn);
    }
    listEl.appendChild(item);
  }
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
    tab.term.focus();
  } catch (err) {
    showToast(String(err && err.message ? err.message : err));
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

function applyTranslations() {
  const t = state.t;
  el("lbl-sessions").textContent = t("sessions");
  el("input-session-name").placeholder = t("sessionPlaceholder");
  el("btn-create-session").textContent = t("create");
  el("btn-new-tab").title = `${t("newTab")} (Alt+T)`;
  el("btn-pill-prev-tab").title = t("prevTab");
  el("btn-pill-next-tab").title = t("nextTab");
  el("btn-copy-sel").textContent = t("copy");
  el("btn-paste").textContent = t("paste");
  el("btn-search-toggle").textContent = t("search");
  el("btn-split-h").textContent = t("splitH");
  el("btn-split-v").textContent = t("splitV");
  el("btn-new-win").textContent = `+ ${t("newWin")}`;
  el("btn-export-log").textContent = t("exportLog");
  el("btn-settings").textContent = t("settings");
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
  el("lbl-cursor-style").textContent = t("cursorStyle");
  el("lbl-cursor-blink").textContent = t("cursorBlink");
  el("lbl-scrollback").textContent = t("scrollback");
  el("lbl-copy-on-select").textContent = t("copyOnSelect");
  el("lbl-right-click").textContent = t("rightClick");
  el("lbl-webgl").textContent = t("webgl");
  const roleSel = el("select-role");
  roleSel.querySelector('option[value="user"]').textContent = t("roleUser");
  roleSel.querySelector('option[value="ro"]').textContent = t("roleRo");
  roleSel.querySelector('option[value="admin"]').textContent = t("roleAdmin");
  const rcSel = el("select-right-click");
  rcSel.querySelector('option[value="menu"]').textContent = t("rcMenu");
  rcSel.querySelector('option[value="paste"]').textContent = t("rcPaste");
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
el("btn-export-log").addEventListener("click", () => exportScrollback(getActiveTab()));
el("btn-reconnect").addEventListener("click", () => {
  const tab = getActiveTab();
  if (tab) connectTab(tab);
});
el("btn-copy-tmux-cmd").addEventListener("click", async () => {
  const ok = await copyText(el("banner-tmux-cmd").textContent || "");
  showToast(state.t(ok ? "copied" : "copyFailed"));
});

el("form-new-session").addEventListener("submit", (ev) => {
  ev.preventDefault();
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
  state.prefs.theme = ev.target.value;
  savePrefs(state.prefs);
  applyTheme(state.prefs.theme, null);
  const xtermTheme = (THEMES[state.prefs.theme] || THEMES["dimworks-dark"]).xterm;
  for (const t of state.tabs) t.term.options.theme = xtermTheme;
});
el("select-lang").addEventListener("change", (ev) => {
  state.prefs.lang = ev.target.value;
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
  state.prefs.fontFamily = ev.target.value;
  savePrefs(state.prefs);
  for (const t of state.tabs) t.term.options.fontFamily = ev.target.value;
  fitAndResize(getActiveTab());
});
el("select-cursor-style").addEventListener("change", (ev) => {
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

// --- Global Shortcut Fallback when focus is outside xterm ---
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

  // Restore saved tabs (up to MAX_TABS)
  const saved = Array.isArray(state.prefs.openTabs) && state.prefs.openTabs.length > 0
    ? state.prefs.openTabs.slice(0, MAX_TABS)
    : [{ sessionName: state.prefs.lastSession || "main", role: "user" }];
  const desiredIdx = Math.max(0, Math.min(saved.length - 1, Number(state.prefs.activeTabIndex) || 0));

  for (let i = 0; i < saved.length; i += 1) {
    const entry = saved[i] || {};
    createTab({
      sessionName: entry.sessionName || `term-${i + 1}`,
      role: entry.role || "user",
      activate: i === desiredIdx,
    });
  }
}

bootstrap();
