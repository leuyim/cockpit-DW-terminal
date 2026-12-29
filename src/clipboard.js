/**
 * Bulletproof clipboard, OSC 52, and safe web-link validator for DW Terminal.
 * Works on HTTPS (Async Clipboard API) and plain HTTP LAN Cockpit servers (execCommand fallback).
 */

const MAX_OSC52_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap against DoS
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export function isSafeWebUrl(uri) {
  try {
    const u = new URL(String(uri || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    // OWASP A03/A04: reject credential-bearing phishing URLs (https://trusted@evil.com)
    if (u.username || u.password) return false;
    return true;
  } catch {
    return false;
  }
}

export async function copyText(text) {
  const str = String(text ?? "");
  if (!str) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

export async function readClipboardText() {
  if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.readText) {
    try {
      const txt = await navigator.clipboard.readText();
      return { ok: true, text: txt };
    } catch {
      return { ok: false, text: "" };
    }
  }
  return { ok: false, text: "" };
}

function decodeBase64Utf8(b64) {
  const clean = b64.replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0 || !BASE64_RE.test(clean)) return null;
  const approxBytes = Math.floor((clean.length * 3) / 4);
  if (approxBytes > MAX_OSC52_BYTES) return null;
  try {
    const bin = atob(clean);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

export function attachOsc52Handler(term, onCopied) {
  if (!term || !term.parser || typeof term.parser.registerOscHandler !== "function") {
    return;
  }
  term.parser.registerOscHandler(52, (data) => {
    const idx = data.indexOf(";");
    if (idx === -1) return true;
    const target = data.slice(0, idx);
    if (!/^[cps0-7]*$/.test(target)) return true;
    const payload = data.slice(idx + 1);
    if (!payload || payload === "?") return true;
    const decoded = decodeBase64Utf8(payload);
    if (decoded === null) return true;
    copyText(decoded).then((ok) => {
      if (ok && typeof onCopied === "function") onCopied(decoded.length);
    });
    return true;
  });
}
