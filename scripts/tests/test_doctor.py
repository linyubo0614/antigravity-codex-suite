from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[1]


class TestDoctor(unittest.TestCase):
    def test_installed_roi_manifest_and_safe_backup_repair(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            config = home / ".gemini" / "config"
            plugins = config / "plugins"
            plugin = plugins / "tri-quota-monitor"
            backups = config / "plugin-backups"
            duplicate = plugin.with_suffix(".bak")
            marker = "credential-content-must-stay-private"
            auth = home / ".codex" / "auth.json"
            auth.parent.mkdir()
            auth.write_text(marker, encoding="utf-8")
            env = {
                **os.environ, "HOME": str(home), "USERPROFILE": str(home),
                "CODEX_HOME": str(auth.parent), "CODEX_EXE_PATH": str(home / "absent-codex"),
            }

            def run(script: str, *args: str) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    [sys.executable, str(SCRIPTS / script), *args], env=env, capture_output=True,
                    encoding="utf-8", timeout=20,
                )

            install = run("install.py", "--only", "tri-quota-monitor")
            self.assertEqual(install.returncode, 0, install.stderr)
            manifest = json.loads((plugin / ".install-manifest.json").read_text(encoding="utf-8"))
            roi = "sidecars/tri_quota/roi_analytics.mjs"
            self.assertIn(roi, manifest["files"])
            self.assertTrue((plugin / roi).is_file())
            duplicate.mkdir()
            (duplicate / "plugin.json").write_bytes((plugin / "plugin.json").read_bytes())
            (duplicate / "user-note.txt").write_text("keep", encoding="utf-8")
            (backups / duplicate.name).mkdir(parents=True)
            (backups / duplicate.name / "older.txt").write_text("older", encoding="utf-8")

            def checks(*args: str) -> dict:
                report = run("doctor.py", "--json", *args)
                self.assertEqual(report.returncode, 1, report.stderr)
                self.assertNotIn(marker, report.stdout + report.stderr)
                parsed = json.loads(report.stdout)
                self.assertEqual(len(parsed["checks"]), 7)
                return {check["name"]: check for check in parsed["checks"]}

            initial = checks()
            self.assertTrue(initial["codex"]["auth_file_exists"])
            self.assertEqual(initial["plugins"]["status"], "warn")
            self.assertIn("同名冲突", initial["plugins"]["message"])
            self.assertTrue(duplicate.is_dir())

            fixed = checks("--fix")["plugins"]
            self.assertEqual(fixed["status"], "ok")
            self.assertEqual(len(fixed["fixes"]), 1)
            self.assertFalse(duplicate.exists())
            self.assertTrue((plugin / "plugin.json").is_file())
            self.assertTrue((backups / duplicate.name / "older.txt").is_file())
            self.assertEqual(len(list(backups.glob("*/user-note.txt"))), 1)

            delegated = run("install.py", "--doctor", "--fix", "--plugins-dir", str(plugins))
            self.assertEqual(delegated.returncode, 1, delegated.stderr)
            self.assertIn("[ok] plugins", delegated.stdout)
