#!/usr/bin/env python3
"""Automated test suite for cockpit-DW-terminal (OWASP, manifest, Rollup bundle, tmux lifecycle, installer)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "dw-terminal"
SRC = ROOT / "src"


class TestCockpitDWTerminal(unittest.TestCase):
    def test_manifest_schema_and_strict_csp(self) -> None:
        manifest = json.loads((PLUGIN / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "dw-terminal")
        self.assertEqual(manifest["version"], "1.1.0")
        self.assertGreaterEqual(int(manifest["requires"]["cockpit"]), 180)
        csp = manifest["content-security-policy"]
        self.assertIn("default-src 'self'", csp)
        self.assertIn("script-src 'self'", csp)
        self.assertIn("object-src 'none'", csp)
        self.assertIn("base-uri 'none'", csp)
        self.assertNotIn("http://", csp)
        self.assertNotIn("https://", csp)
        self.assertNotIn("script-src 'self' 'unsafe-inline'", csp)
        self.assertNotIn("unsafe-eval", csp)

    def test_index_html_zero_cdn_and_no_inline_scripts(self) -> None:
        html = (PLUGIN / "index.html").read_text(encoding="utf-8")
        self.assertNotRegex(html, r'(?i)(href|src)=["\']https?://')
        # Every <script> tag must have a src attribute (no inline JS)
        for m in re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.S | re.I):
            attrs, body = m.group(1), m.group(2).strip()
            self.assertRegex(attrs, r'\bsrc=["\'][^"\']+["\']', "Inline <script> is forbidden by CSP")
            self.assertEqual(body, "", "Script tag with src must be empty")
        self.assertIn("dist/dw-terminal.min.js", html)
        self.assertIn("dist/xterm.css", html)
        self.assertIn("../base1/cockpit.js", html)
        self.assertIn('id="dw-tabbar"', html)
        self.assertIn('id="btn-new-tab"', html)
        self.assertIn('id="btn-pill-prev-tab"', html)
        self.assertIn('id="btn-pill-next-tab"', html)

    def test_rollup_bundle_contents_and_hygiene(self) -> None:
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
        for marker in (
            "Read-Only",
            "Solo lectura",
            "Somente leitura",
            "Lecture seule",
            "Nur lesen",
            "Sola lettura",
            "New tab",
            "Nueva pestaña",
            "Nova aba",
            "Nouvel onglet",
            "Neuer Tab",
            "Nuova scheda",
        ):
            self.assertIn(marker, js, f"Missing i18n marker {marker}")
        # Verify zero sh -c or eval in our authored source files
        for p in sorted(SRC.glob("*.js")):
            txt = p.read_text(encoding="utf-8")
            self.assertNotIn("innerHTML", txt, f"Avoid innerHTML in {p.name}")
            self.assertNotIn("eval(", txt, f"Avoid eval() in {p.name}")
            self.assertNotIn('"sh", "-c"', txt, f"Avoid sh -c in {p.name}")
            self.assertNotIn("'sh', '-c'", txt, f"Avoid sh -c in {p.name}")

    def test_owasp_session_name_validator_via_node(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node not available")
        script = r"""
import assert from 'node:assert/strict';
import { validateSessionName } from './src/tmux.js';
for (const ok of ['main', 'dev-1', 'prod_web.02', 'A', 'a'.repeat(48)]) {
  assert.equal(validateSessionName(ok), ok);
}
for (const bad of ['', '   ', '-L', '-S/tmp/x', '../etc', 'a;id', '$(id)', 'foo bar', 'a/b', 'a`id`', 'a'.repeat(49)]) {
  assert.throws(() => validateSessionName(bad), `Should reject ${JSON.stringify(bad)}`);
}
console.log('VALIDATOR_OK');
"""
        res = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("VALIDATOR_OK", res.stdout)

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

    def test_shell_syntax_and_user_install_uninstall(self) -> None:
        subprocess.run(["sh", "-n", str(ROOT / "install.sh")], check=True)
        subprocess.run(["sh", "-n", str(ROOT / "packaging" / "build-packages.sh")], check=True)
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ)
            env["XDG_DATA_HOME"] = tmp
            subprocess.run([str(ROOT / "install.sh"), "--user"], env=env, check=True, capture_output=True)
            target = Path(tmp) / "cockpit" / "dw-terminal"
            self.assertTrue((target / "manifest.json").is_file())
            self.assertTrue((target / "dist" / "dw-terminal.min.js").is_file())
            self.assertTrue((target / "dist" / "xterm.css").is_file())
            subprocess.run([str(ROOT / "install.sh"), "--uninstall", "--user"], env=env, check=True, capture_output=True)
            self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
