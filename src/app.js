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
  activeSession: "main",
  role: "user",
  adminAllowed: false,
  channel: null,
  connected: false,
  webglAddon: null,
  resizeTimer: null,
  toastTimer: null,
  t: makeTranslator("en"),
};
state.activeSession = safeInitialSession(state.prefs.lastSession);
state.t = makeTranslator(state.prefs.lang);

function safeInitialSession(name) {
  try {
    return validateSessionName(name);
  } catch {
    return "main";
  }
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

// --- Initialize xterm.js ---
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

const container = el("terminal-container");
term.open(container);
applyTheme(state.prefs.theme, term);

function setWebglEnabled(enabled) {
  const badge = el("renderer-badge");
  if (!enabled) {
    if (state.webglAddon) {
      try { state.webglAddon.dispose(); } catch {}
      state.webglAddon = null;
    }
    badge.textContent = "canvas";
    return;
  }
  if (state.webglAddon) {
    badge.textContent = "webgl";
    return;
  }
  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      addon.dispose();
      state.webglAddon = null;
      badge.textContent = "canvas";
    });
    term.loadAddon(addon);
    state.webglAddon = addon;
    badge.textContent = "webgl";
  } catch {
    state.webglAddon = null;
    badge.textContent = "canvas";
  }
}

setWebglEnabled(Boolean(state.prefs.webgl));
attachOsc52Handler(term, () => showToast(state.t("copied")));

// --- Copy / Paste Helpers ---
async function copySelection() {
  const sel = term.getSelection();
  if (!sel) return false;
  const ok = await copyText(sel);
  showToast(state.t(ok ? "copied" : "copyFailed"));
  return ok;
}

function sendRaw(data) {
  if (state.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return false;
  }
  if (!state.channel || !state.connected) return false;
  state.channel.send(data);
  return true;
}

async function doPaste({ stripNewlines = false } = {}) {
  if (state.role === "ro") {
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
  // Bracketed paste mode when supported keeps shells safe
  if (term.modes && term.modes.bracketedPasteMode) {
    sendRaw(`\x1b[200~${text}\x1b[201~`);
  } else {
    sendRaw(text);
  }
  term.focus();
}

// --- Smart Keyboard Handling ---
term.attachCustomKeyEventHandler((ev) => {
  if (ev.type !== "keydown") return true;
  const key = ev.key.toLowerCase();

  // Smart Ctrl+C: copy if selection active, else send SIGINT
  if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && key === "c") {
    if (term.hasSelection()) {
      copySelection();
      return false;
    }
    return true;
  }
  // Ctrl+Shift+C: always copy
  if (ev.ctrlKey && ev.shiftKey && key === "c") {
    copySelection();
    return false;
  }
  // Ctrl+Shift+V: paste with multi-line guard
  if (ev.ctrlKey && ev.shiftKey && key === "v") {
    doPaste();
    return false;
  }
  // Ctrl+F / Ctrl+Shift+F: inline search
  if (ev.ctrlKey && !ev.altKey && key === "f") {
    openSearch();
    return false;
  }
  // F11: roll-up / zen mode
  if (ev.key === "F11") {
    ev.preventDefault();
    toggleRollup();
    return false;
  }
  return true;
});

// Copy-on-select (PuTTY style)
container.addEventListener("mouseup", () => {
  if (!state.prefs.copyOnSelect) return;
  setTimeout(() => {
    if (term.hasSelection()) {
      copySelection();
    }
  }, 15);
});

// Right-click menu or direct paste
container.addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  if (state.prefs.rightClick === "paste") {
    doPaste();
    return;
  }
  showContextMenu(ev.clientX, ev.clientY);
});

document.addEventListener("click", (ev) => {
  const menu = el("context-menu");
  if (!menu.contains(ev.target)) {
    menu.classList.add("hidden");
  }
});

function showContextMenu(x, y) {
  const menu = el("context-menu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const t = state.t;
  const ro = state.role === "ro";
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

  addItem(t("copy"), () => copySelection(), !term.hasSelection());
  addItem(t("paste"), () => doPaste(), ro);
  addItem(t("safePaste"), () => doPaste({ stripNewlines: true }), ro);
  addSep();
  addItem(t("search"), () => openSearch());
  addItem(state.prefs.mouseOn ? t("mouseSmart") : t("mouseApp"), () => toggleMouseMode(), !isTmux || ro);
  addSep();
  addItem(t("splitH"), () => runTmuxAction(() => splitPane(state.activeSession, "h", state.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("splitV"), () => runTmuxAction(() => splitPane(state.activeSession, "v", state.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("newWin"), () => runTmuxAction(() => newWindow(state.activeSession, state.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("prevWin"), () => runTmuxAction(() => prevWindow(state.activeSession, state.role, state.adminAllowed)), !isTmux || ro);
  addItem(t("nextWin"), () => runTmuxAction(() => nextWindow(state.activeSession, state.role, state.adminAllowed)), !isTmux || ro);
  addSep();
  addItem(t("exportLog"), () => exportScrollback());
  addItem(t("clear"), () => term.clear());

  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  const clampedX = Math.min(x, window.innerWidth - rect.width - 8);
  const clampedY = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.max(4, clampedX)}px`;
  menu.style.top = `${Math.max(4, clampedY)}px`;
}

// --- Search Bar ---
function openSearch() {
  const bar = el("search-bar");
  bar.classList.remove("hidden");
  el("input-search").focus();
  el("input-search").select();
  fitAndResize();
}

function closeSearch() {
  el("search-bar").classList.add("hidden");
  term.focus();
  fitAndResize();
}

function doSearch(direction) {
  const q = el("input-search").value;
  if (!q) return;
  const opts = {
    caseSensitive: el("chk-search-case").checked,
    regex: el("chk-search-regex").checked,
  };
  if (direction === "prev") searchAddon.findPrevious(q, opts);
  else searchAddon.findNext(q, opts);
}

// --- Scrollback Export ---
async function exportScrollback() {
  let content = "";
  if (state.backend === "tmux") {
    try {
      content = await captureScrollback(state.activeSession, state.prefs.scrollback, state.role, state.adminAllowed);
    } catch {
      content = "";
    }
  }
  if (!content) {
    const buf = term.buffer.active;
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
  a.download = `dw-terminal-${state.activeSession}.log`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// --- PTY Channel Connection ---
function fitAndResize() {
  try {
    fitAddon.fit();
  } catch {
    return;
  }
  if (state.channel && state.connected) {
    try {
      state.channel.control({ window: { rows: term.rows, cols: term.cols } });
    } catch {
      // ignore closed channel
    }
  }
}

const roObserver = new ResizeObserver(() => {
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(fitAndResize, 60);
});
roObserver.observe(container);

function setConnStatus(ok) {
  state.connected = ok;
  const dot = el("conn-dot");
  dot.classList.toggle("ok", ok);
  dot.classList.toggle("err", !ok);
  dot.title = ok ? state.t("connected") : state.t("disconnected");
  el("banner-disconnect").classList.toggle("hidden", ok);
}

function disconnectChannel() {
  if (state.channel) {
    try { state.channel.close(); } catch {}
    state.channel = null;
  }
}

async function connectSession(sessionName) {
  let safeName = "main";
  try {
    safeName = validateSessionName(sessionName);
  } catch {
    showToast(state.t("invalidSession"));
    return;
  }
  state.activeSession = safeName;
  state.prefs.lastSession = safeName;
  savePrefs(state.prefs);
  el("active-session-label").textContent = safeName;
  el("pill-session").textContent = safeName;

  disconnectChannel();
  term.reset();
  fitAndResize();

  let spawn;
  try {
    spawn = await buildAttachSpawn(
      state.backend,
      safeName,
      state.role,
      state.adminAllowed,
      state.prefs.scrollback,
      state.prefs.mouseOn
    );
  } catch (err) {
    term.writeln(`\r\n[DW Terminal] ${String(err && err.message ? err.message : err)}`);
    setConnStatus(false);
    return;
  }

  const chOpts = {
    payload: "stream",
    spawn,
    pty: true,
    window: { rows: term.rows || 24, cols: term.cols || 80 },
    environ: ["TERM=xterm-256color", "COLORTERM=truecolor"],
  };
  if (state.role === "admin" && state.adminAllowed) {
    chOpts.superuser = "try";
  }

  const ch = cockpit.channel(chOpts);
  state.channel = ch;
  setConnStatus(true);

  ch.addEventListener("message", (_ev, data) => {
    term.write(data);
  });
  ch.addEventListener("close", (_ev, options) => {
    if (state.channel !== ch) return;
    setConnStatus(false);
    const reason = options && options.problem ? ` (${options.problem})` : "";
    term.writeln(`\r\n[DW Terminal] ${state.t("disconnected")}${reason}`);
  });

  term.focus();
  refreshSessions();
}

term.onData((data) => {
  if (state.role === "ro") {
    return;
  }
  if (state.channel && state.connected) {
    state.channel.send(data);
  }
});

// --- Session List ---
async function refreshSessions() {
  const listEl = el("session-list");
  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
  const rows = await listSessions(state.backend, state.role, state.adminAllowed);
  const seen = new Set(rows.map((r) => r.name));
  if (!seen.has(state.activeSession) && state.backend !== "shell") {
    rows.unshift({ name: state.activeSession, windows: 1, attached: state.connected, created: 0 });
  }
  for (const s of rows) {
    const item = document.createElement("div");
    item.className = "dw-session-item" + (s.name === state.activeSession ? " active" : "");
    item.setAttribute("role", "listitem");

    const nameBtn = document.createElement("span");
    nameBtn.className = "dw-session-name";
    nameBtn.textContent = s.name;
    nameBtn.addEventListener("click", () => {
      if (s.name !== state.activeSession || !state.connected) {
        connectSession(s.name);
      }
    });

    const meta = document.createElement("span");
    meta.className = "dw-session-meta";
    meta.textContent = `${s.windows}${state.t("windows")}`;

    item.appendChild(nameBtn);
    item.appendChild(meta);

    if (state.backend === "tmux" && state.role !== "ro") {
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
          await killSession(s.name, state.role, state.adminAllowed);
          if (s.name === state.activeSession) {
            disconnectChannel();
            setConnStatus(false);
          }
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
  if (state.backend !== "tmux") return;
  if (state.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  try {
    await fn();
    refreshSessions();
    term.focus();
  } catch (err) {
    showToast(String(err && err.message ? err.message : err));
  }
}

async function toggleMouseMode() {
  if (state.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  state.prefs.mouseOn = !state.prefs.mouseOn;
  savePrefs(state.prefs);
  updateMouseButton();
  if (state.backend === "tmux") {
    await setMouseMode(state.activeSession, state.prefs.mouseOn, state.role, state.adminAllowed).catch(() => {});
  }
  term.focus();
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
  fitAndResize();
}

function applyLayoutState() {
  const rolled = Boolean(state.prefs.rolledUp);
  el("dw-toolbar").classList.toggle("hidden", rolled);
  el("dw-rollup-pill").classList.toggle("hidden", !rolled);
  el("dw-sidebar").classList.toggle("collapsed", rolled || Boolean(state.prefs.sidebarCollapsed));
}

function applyRoleUI() {
  const ro = state.role === "ro";
  el("banner-ro").classList.toggle("hidden", !ro);
  el("banner-ro").textContent = state.t("roBanner");
  el("btn-paste").disabled = ro;
  el("btn-mouse-mode").disabled = ro || state.backend !== "tmux";
  el("btn-split-h").disabled = ro || state.backend !== "tmux";
  el("btn-split-v").disabled = ro || state.backend !== "tmux";
  el("btn-new-win").disabled = ro || state.backend !== "tmux";
  el("btn-create-session").disabled = ro;
  el("pill-role").textContent = state.role.toUpperCase();
  el("select-role").value = state.role;
  const adminOpt = el("select-role").querySelector('option[value="admin"]');
  if (adminOpt) {
    adminOpt.disabled = !state.adminAllowed;
    adminOpt.title = state.adminAllowed ? "" : state.t("adminUnavailable");
  }
}

function applyTranslations() {
  const t = state.t;
  el("lbl-sessions").textContent = t("sessions");
  el("input-session-name").placeholder = t("sessionPlaceholder");
  el("btn-create-session").textContent = t("create");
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
  applyRoleUI();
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
  setTimeout(fitAndResize, 180);
});
el("btn-rollup").addEventListener("click", toggleRollup);
el("btn-expand").addEventListener("click", toggleRollup);
el("btn-refresh-sessions").addEventListener("click", refreshSessions);
el("btn-mouse-mode").addEventListener("click", toggleMouseMode);
el("btn-copy-sel").addEventListener("click", copySelection);
el("btn-paste").addEventListener("click", () => doPaste());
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
el("btn-split-h").addEventListener("click", () => runTmuxAction(() => splitPane(state.activeSession, "h", state.role, state.adminAllowed)));
el("btn-split-v").addEventListener("click", () => runTmuxAction(() => splitPane(state.activeSession, "v", state.role, state.adminAllowed)));
el("btn-new-win").addEventListener("click", () => runTmuxAction(() => newWindow(state.activeSession, state.role, state.adminAllowed)));
el("btn-export-log").addEventListener("click", exportScrollback);
el("btn-reconnect").addEventListener("click", () => connectSession(state.activeSession));
el("btn-copy-tmux-cmd").addEventListener("click", async () => {
  const ok = await copyText(el("banner-tmux-cmd").textContent || "");
  showToast(state.t(ok ? "copied" : "copyFailed"));
});

el("form-new-session").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if (state.role === "ro") {
    showToast(state.t("pasteBlockedRo"));
    return;
  }
  const input = el("input-session-name");
  const raw = input.value.trim();
  if (!raw) return;
  try {
    const safe = validateSessionName(raw);
    input.value = "";
    connectSession(safe);
  } catch {
    showToast(state.t("invalidSession"));
  }
});

el("select-role").addEventListener("change", (ev) => {
  const next = ev.target.value;
  if (next === "admin" && !state.adminAllowed) {
    ev.target.value = state.role;
    showToast(state.t("adminUnavailable"));
    return;
  }
  state.role = next;
  applyRoleUI();
  connectSession(state.activeSession);
});

el("btn-settings").addEventListener("click", () => el("settings-drawer").classList.toggle("hidden"));
el("btn-settings-close").addEventListener("click", () => el("settings-drawer").classList.add("hidden"));

el("select-theme").addEventListener("change", (ev) => {
  state.prefs.theme = ev.target.value;
  savePrefs(state.prefs);
  applyTheme(state.prefs.theme, term);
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
  term.options.fontSize = v;
  fitAndResize();
});
el("select-font-family").addEventListener("change", (ev) => {
  state.prefs.fontFamily = ev.target.value;
  savePrefs(state.prefs);
  term.options.fontFamily = ev.target.value;
  fitAndResize();
});
el("select-cursor-style").addEventListener("change", (ev) => {
  state.prefs.cursorStyle = ev.target.value;
  savePrefs(state.prefs);
  term.options.cursorStyle = ev.target.value;
});
el("chk-cursor-blink").addEventListener("change", (ev) => {
  state.prefs.cursorBlink = Boolean(ev.target.checked);
  savePrefs(state.prefs);
  term.options.cursorBlink = state.prefs.cursorBlink;
});
el("select-scrollback").addEventListener("change", (ev) => {
  const v = Math.max(2000, Math.min(100000, Number(ev.target.value) || 25000));
  state.prefs.scrollback = v;
  savePrefs(state.prefs);
  term.options.scrollback = v;
  if (state.backend === "tmux" && state.role !== "ro") {
    setHistoryLimit(state.activeSession, v, state.role, state.adminAllowed).catch(() => {});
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
  setWebglEnabled(state.prefs.webgl);
  fitAndResize();
});

// --- Bootstrap ---
async function bootstrap() {
  populateSelects();
  applyTranslations();
  applyLayoutState();

  // Cockpit admin permission listener
  if (typeof cockpit !== "undefined" && cockpit.permission) {
    const perm = cockpit.permission({ admin: true });
    const updatePerm = () => {
      state.adminAllowed = Boolean(perm.allowed);
      if (state.role === "admin" && !state.adminAllowed) {
        state.role = "user";
      }
      applyRoleUI();
    };
    perm.addEventListener("changed", updatePerm);
    updatePerm();
  }

  state.backend = await detectBackend(state.role, state.adminAllowed);
  el("backend-badge").textContent = state.backend;
  el("pill-backend").textContent = state.backend;

  const isTmux = state.backend === "tmux";
  for (const node of document.querySelectorAll(".dw-tmux-only")) {
    node.classList.toggle("hidden", !isTmux);
  }
  if (!isTmux) {
    state.distroHint = await detectDistroHint(state.role, state.adminAllowed);
    el("banner-tmux-cmd").textContent = state.distroHint;
    el("banner-tmux").classList.remove("hidden");
  }

  applyRoleUI();
  await connectSession(state.activeSession);
}

bootstrap();
