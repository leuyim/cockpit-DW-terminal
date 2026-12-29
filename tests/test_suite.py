#!/usr/bin/env python3
"""Comprehensive 15-cycle hardened test suite for cockpit-DW-terminal v1.2.0.

Covers:
- manifest.json schema & strict CSP
- index.html zero-CDN, zero inline JS & required DOM IDs
- Rollup bundle contents & OWASP static hygiene (JS + Python)
- 100% 6-language i18n key parity (en, es, pt, fr, de, it)
- OWASP validators (session name, safe path, layout, window name, safe web URL)
- Real isolated tmux lifecycle (create, list, mouse, history, split, capture, kill)
- Real isolated SERVER-REBOOT RESURRECTION E2E test (save -> kill-server -> restore -> verify!)
- Hostile/tampered snapshot safety test (malicious session names, missing dirs, bad layouts)
- Shell syntax + isolated install.sh (--user, --enable-boot-persist, --uninstall)
"""

from __future__ import annotations

import ast
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "dw-terminal"
SRC = ROOT / "src"
RESURRECT = ROOT / "scripts" / "dw-terminal-resurrect.py"


class TestCockpitDWTerminal(unittest.TestCase):
    def test_manifest_schema_and_strict_csp(self) -> None:
        manifest = json.loads((PLUGIN / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "dw-terminal")
        self.assertEqual(manifest["version"], "1.2.0")
        self.assertGreaterEqual(int(manifest["requires"]["cockpit"]), 180)
        csp = manifest["content-security-policy"]
        for req in ("default-src 'self'", "script-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"):
            self.assertIn(req, csp)
        self.assertNotIn("http://", csp)
        self.assertNotIn("https://", csp)
        self.assertNotIn("script-src 'self' 'unsafe-inline'", csp)
        self.assertNotIn("unsafe-eval", csp)

    def test_index_html_zero_cdn_no_inline_scripts_and_dom_ids(self) -> None:
        html = (PLUGIN / "index.html").read_text(encoding="utf-8")
        self.assertNotRegex(html, r'(?i)(href|src)=["\']https?://')
        for m in re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.S | re.I):
            attrs, body = m.group(1), m.group(2).strip()
            self.assertRegex(attrs, r'\bsrc=["\'][^"\']+["\']', "Inline <script> is forbidden by CSP")
            self.assertEqual(body, "", "Script tag with src must be empty")
        for needle in (
            "dist/dw-terminal.min.js",
            "dist/xterm.css",
            "../base1/cockpit.js",
            'id="dw-tabbar"',
            'id="btn-new-tab"',
            'id="btn-pill-prev-tab"',
            'id="btn-pill-next-tab"',
            'id="btn-save-snapshot"',
            'id="banner-reboot"',
            'id="opt-font-system"',
            'id="opt-cursor-block"',
            'id="opt-cursor-bar"',
            'id="opt-cursor-underline"',
        ):
            self.assertIn(needle, html, f"Missing expected markup: {needle}")

    def test_rollup_bundle_contents_and_owasp_hygiene(self) -> None:
        bundle = PLUGIN / "dist" / "dw-terminal.min.js"
        css = PLUGIN / "dist" / "xterm.css"
        self.assertTrue(bundle.exists(), "Rollup bundle missing")
        self.assertTrue(css.exists(), "xterm.css missing")
        js = bundle.read_text(encoding="utf-8")
        self.assertGreater(len(js), 100_000, "Bundle unexpectedly small")
        for theme_id in (
            "dimworks-dark",
            "tokyo-night",
            "catppuccin-mocha",
            "dracula",
            "gruvbox-dark",
            "solarized-dark",
            "solarized-light",
            "matrix-hc",
        ):
            self.assertIn(theme_id, js, f"Missing theme {theme_id}")
        for p in sorted(SRC.glob("*.js")):
            txt = p.read_text(encoding="utf-8")
            self.assertNotIn("innerHTML", txt, f"Avoid innerHTML in {p.name}")
            self.assertNotIn("outerHTML", txt, f"Avoid outerHTML in {p.name}")
            self.assertNotIn("document.write(", txt, f"Avoid document.write in {p.name}")
            self.assertNotIn("eval(", txt, f"Avoid eval() in {p.name}")
            self.assertNotIn("new Function(", txt, f"Avoid new Function() in {p.name}")
            self.assertNotIn('"sh", "-c"', txt, f"Avoid sh -c in {p.name}")
            self.assertNotIn("'sh', '-c'", txt, f"Avoid sh -c in {p.name}")
        # AST-based OWASP audit of Python resurrector (avoids false positives on docstrings)
        py_txt = RESURRECT.read_text(encoding="utf-8")
        tree = ast.parse(py_txt, filename=str(RESURRECT))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                for kw in node.keywords:
                    if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                        self.fail("Forbidden shell=True call detected in dw-terminal-resurrect.py")
                if isinstance(node.func, ast.Name) and node.func.id in ("eval", "exec"):
                    self.fail(f"Forbidden {node.func.id}() call detected in dw-terminal-resurrect.py")
                if isinstance(node.func, ast.Attribute) and node.func.attr in ("system", "popen"):
                    self.fail(f"Forbidden os.{node.func.attr}() call detected in dw-terminal-resurrect.py")

    def test_i18n_100pct_key_parity_across_6_languages(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node not available")
        script = r"""
import assert from 'node:assert/strict';
import { LOCALES, LANGUAGE_LABELS, makeTranslator } from './src/i18n.js';
const langs = Object.keys(LOCALES).sort();
assert.deepEqual(langs, ['de', 'en', 'es', 'fr', 'it', 'pt']);
const refKeys = Object.keys(LOCALES.en).sort();
assert.ok(refKeys.length >= 60, `Expected >=60 keys, got ${refKeys.length}`);
for (const lang of langs) {
  assert.ok(LANGUAGE_LABELS[lang], `Missing LANGUAGE_LABELS[${lang}]`);
  const keys = Object.keys(LOCALES[lang]).sort();
  assert.deepEqual(keys, refKeys, `Key mismatch in locale '${lang}'`);
  const t = makeTranslator(lang);
  for (const k of keys) {
    const v = LOCALES[lang][k];
    assert.equal(typeof v, 'string');
    assert.ok(v.trim().length > 0, `Empty translation ${lang}.${k}`);
    assert.equal(t(k), v);
  }
}
console.log(`I18N_PARITY_OK langs=${langs.length} keys=${refKeys.length}`);
"""
        res = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("I18N_PARITY_OK", res.stdout)

    def test_owasp_validators_via_node(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node not available")
        script = r"""
import assert from 'node:assert/strict';
import { validateSessionName, validateSafePath, validateLayout, validateWindowName } from './src/tmux.js';
import { isSafeWebUrl } from './src/clipboard.js';

for (const ok of ['main', 'dev-1', 'prod_web.02', 'A', 'a'.repeat(48)]) {
  assert.equal(validateSessionName(ok), ok);
}
for (const bad of ['', '   ', '-L', '-S/tmp/x', '../etc', 'a;id', '$(id)', 'foo bar', 'a/b', 'a`id`', 'a'.repeat(49)]) {
  assert.throws(() => validateSessionName(bad), `Should reject ${JSON.stringify(bad)}`);
}
assert.equal(validateSafePath('/home/user'), '/home/user');
assert.equal(validateSafePath('relative/path'), null);
assert.equal(validateSafePath('/tmp/bad\npath'), null);
assert.equal(validateSafePath('/tmp/bad\x00path'), null);
assert.equal(validateLayout('b25d,80x24,0,0,0'), 'b25d,80x24,0,0,0');
assert.equal(validateLayout('b25d;id'), null);
assert.equal(validateWindowName('logs 1'), 'logs 1');
assert.equal(validateWindowName('-flag'), null);
assert.equal(validateWindowName('bad\nwin'), null);
assert.equal(isSafeWebUrl('https://www.dimworks.org'), true);
assert.equal(isSafeWebUrl('http://127.0.0.1:8080/ok'), true);
assert.equal(isSafeWebUrl('javascript:alert(1)'), false);
assert.equal(isSafeWebUrl('vbscript:msgbox(1)'), false);
assert.equal(isSafeWebUrl('data:text/html,<script>alert(1)</script>'), false);
assert.equal(isSafeWebUrl('file:///etc/passwd'), false);
assert.equal(isSafeWebUrl('//evil.example/x'), false);
assert.equal(isSafeWebUrl('not-a-url'), false);
console.log('VALIDATORS_OK');
"""
        res = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("VALIDATORS_OK", res.stdout)

    def test_real_tmux_isolated_lifecycle(self) -> None:
        tmux = shutil.which("tmux")
        if not tmux:
            self.skipTest("tmux not installed on host")
        sock = f"dw_terminal_test_{os.getpid()}"
        sess = "ci-smoke"
        try:
            subprocess.run([tmux, "-L", sock, "new-session", "-d", "-s", sess], check=True)
            out = subprocess.run(
                [tmux, "-L", sock, "list-sessions", "-F", "#{session_name}\t#{session_windows}"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertIn(f"{sess}\t1", out)
            subprocess.run([tmux, "-L", sock, "set-option", "-t", sess, "mouse", "on"], check=True)
            subprocess.run([tmux, "-L", sock, "set-option", "-t", sess, "mouse", "off"], check=True)
            subprocess.run([tmux, "-L", sock, "set-option", "-t", sess, "history-limit", "10000"], check=True)
            subprocess.run([tmux, "-L", sock, "set-option", "-s", "set-clipboard", "on"], check=True)
            subprocess.run([tmux, "-L", sock, "split-window", "-h", "-t", sess], check=True)
            cap = subprocess.run(
                [tmux, "-L", sock, "capture-pane", "-p", "-S", "-500", "-t", sess],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(cap.returncode, 0)
            subprocess.run([tmux, "-L", sock, "kill-session", "-t", sess], check=True)
        finally:
            subprocess.run([tmux, "-L", sock, "kill-server"], capture_output=True)

    def test_reboot_resurrection_e2e_and_hostile_snapshot(self) -> None:
        tmux = shutil.which("tmux")
        if not tmux:
            self.skipTest("tmux not installed on host")
        sock = f"dw_reboot_test_{os.getpid()}"
        with tempfile.TemporaryDirectory() as tmp:
            snap = Path(tmp) / "snapshot.json"
            workdir = Path(tmp) / "work"
            workdir.mkdir()
            try:
                # 1. Create 2 sessions, 2 windows (BOTH split into 2 panes!), custom cwd
                subprocess.run([tmux, "-L", sock, "new-session", "-d", "-s", "alpha", "-n", "editor", "-c", str(workdir)], check=True)
                subprocess.run([tmux, "-L", sock, "split-window", "-h", "-t", "alpha", "-c", "/tmp"], check=True)
                win1_id = subprocess.run(
                    [tmux, "-L", sock, "new-window", "-d", "-P", "-F", "#{window_id}", "-t", "alpha", "-n", "logs", "-c", "/tmp"],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()
                subprocess.run([tmux, "-L", sock, "split-window", "-v", "-t", win1_id, "-c", str(workdir)], check=True)
                subprocess.run([tmux, "-L", sock, "new-session", "-d", "-s", "beta", "-c", str(workdir)], check=True)

                # 2. Save snapshot
                s_res = subprocess.run(
                    ["python3", str(RESURRECT), "--socket", sock, "--snapshot", str(snap), "--save"],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertIn("SAVED 2 session(s)", s_res.stdout)
                self.assertTrue(snap.is_file())
                mode = stat.S_IMODE(snap.stat().st_mode)
                self.assertEqual(mode, 0o600, f"Snapshot must be 0600, got {oct(mode)}")
                data = json.loads(snap.read_text(encoding="utf-8"))
                self.assertEqual(len(data["sessions"]), 2)
                self.assertTrue(data["boot_id"])

                # 3. Simulate FULL SERVER REBOOT (destroy tmux server completely!)
                subprocess.run([tmux, "-L", sock, "kill-server"], check=True)
                ls_after_kill = subprocess.run([tmux, "-L", sock, "list-sessions"], capture_output=True)
                self.assertNotEqual(ls_after_kill.returncode, 0)

                # 4. Restore from snapshot
                r_res = subprocess.run(
                    ["python3", str(RESURRECT), "--socket", sock, "--snapshot", str(snap), "--restore"],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertIn("RESTORED 2 session(s)", r_res.stdout)

                # 5. Verify both sessions, window count, split panes & cwds restored!
                out = subprocess.run(
                    [tmux, "-L", sock, "list-sessions", "-F", "#{session_name}\t#{session_windows}"],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
                self.assertIn("alpha\t2", out)
                self.assertIn("beta\t1", out)
                panes_w0 = subprocess.run(
                    [tmux, "-L", sock, "list-panes", "-t", "alpha:0", "-F", "#{pane_current_path}"],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.splitlines()
                panes_w1 = subprocess.run(
                    [tmux, "-L", sock, "list-panes", "-t", "alpha:1", "-F", "#{pane_current_path}"],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.splitlines()
                self.assertEqual(len(panes_w0), 2, f"Expected 2 panes in alpha:0, got {panes_w0}")
                self.assertEqual(len(panes_w1), 2, f"Expected 2 panes in alpha:1, got {panes_w1}")
                self.assertIn(str(workdir), panes_w0)
                self.assertIn(str(workdir), panes_w1)

                # 5b. Symlink hijack rejection check (OWASP A01/A05)
                evil_link = Path(tmp) / "link.json"
                evil_link.symlink_to(snap)
                link_res = subprocess.run(
                    ["python3", str(RESURRECT), "--socket", sock, "--snapshot", str(evil_link), "--restore"],
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(link_res.returncode, 0, "Symlink snapshot path must be rejected!")

                # 6. Hostile/tampered snapshot safety check (must skip evil entries, never execute!)
                marker = Path(tmp) / "pwned"
                evil_snap = Path(tmp) / "evil.json"
                evil_snap.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "boot_id": "fake",
                            "sessions": [
                                {"name": f"bad;touch {marker}", "windows": []},
                                {"name": "-Lhack", "windows": []},
                                {
                                    "name": "safe-fallback",
                                    "windows": [
                                        {
                                            "name": "ok\nname",
                                            "layout": "invalid;id",
                                            "panes": [{"cwd": "/nonexistent/dir/xyz", "command": "rm -rf /"}],
                                        }
                                    ],
                                },
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                evil_res = subprocess.run(
                    ["python3", str(RESURRECT), "--socket", sock, "--snapshot", str(evil_snap), "--restore"],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertIn("RESTORED 1 session(s)", evil_res.stdout)
                self.assertFalse(marker.exists(), "Command injection executed!")
            finally:
                subprocess.run([tmux, "-L", sock, "kill-server"], capture_output=True)

    def test_shell_syntax_and_user_install_uninstall(self) -> None:
        subprocess.run(["sh", "-n", str(ROOT / "install.sh")], check=True)
        subprocess.run(["sh", "-n", str(ROOT / "packaging" / "build-packages.sh")], check=True)
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = f"{tmp}/data"
            env["XDG_CONFIG_HOME"] = f"{tmp}/config"
            subprocess.run(
                [str(ROOT / "install.sh"), "--user", "--enable-boot-persist"],
                env=env,
                check=True,
                capture_output=True,
            )
            target = Path(tmp) / "data" / "cockpit" / "dw-terminal"
            self.assertTrue((target / "manifest.json").is_file())
            self.assertTrue((target / "dist" / "dw-terminal.min.js").is_file())
            self.assertTrue((target / "dist" / "xterm.css").is_file())
            self.assertTrue((target / "bin" / "dw-terminal-resurrect.py").is_file())
            sd_dir = Path(tmp) / "config" / "systemd" / "user"
            self.assertTrue((sd_dir / "dw-terminal-resurrect.service").is_file())
            self.assertTrue((sd_dir / "dw-terminal-snapshot.timer").is_file())
            subprocess.run(
                [str(ROOT / "install.sh"), "--uninstall", "--user"],
                env=env,
                check=True,
                capture_output=True,
            )
            self.assertFalse(target.exists())
            self.assertFalse((sd_dir / "dw-terminal-resurrect.service").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
