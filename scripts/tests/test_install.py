"""Unit tests for the unified modular installer scripts/install.py."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
INSTALL_SCRIPT = REPO_ROOT / "scripts" / "install.py"


class TestUnifiedInstaller(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.plugins_dir = self.root / "plugins"
        self.fake_codex = self.root / ("codex.exe" if os.name == "nt" else "codex")
        self.fake_codex.write_text("stub\n", encoding="utf-8", newline="\n")
        if os.name != "nt":
            self.fake_codex.chmod(0o755)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _run(self, *cli_args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                sys.executable,
                str(INSTALL_SCRIPT),
                "--repo-root",
                str(REPO_ROOT),
                "--plugins-dir",
                str(self.plugins_dir),
                "--python-exe",
                sys.executable,
                "--codex-exe",
                str(self.fake_codex),
                *cli_args,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )

    def test_install_all_installs_both_plugins_and_adapts_node_command(self) -> None:
        res = self._run("--all", "--node-command", "node")
        self.assertEqual(res.returncode, 0, res.stderr)
        orch = self.plugins_dir / "codex-orchestrator"
        quota = self.plugins_dir / "tri-quota-monitor"
        self.assertTrue((orch / "plugin.json").is_file())
        self.assertTrue((orch / "mcp_config.json").is_file())
        self.assertTrue((orch / "server" / "codex_async_mcp.py").is_file())
        self.assertTrue((orch / "sidecars" / "codex_history" / "main.mjs").is_file())
        self.assertTrue((orch / "rules" / "AGENTS.md").is_file())
        self.assertTrue((orch / ".install-manifest.json").is_file())
        self.assertTrue((quota / "plugin.json").is_file())
        self.assertTrue((quota / "assets" / "logo.svg").is_file())
        self.assertTrue((quota / "sidecars" / "tri_quota" / "main.mjs").is_file())
        self.assertTrue((quota / ".install-manifest.json").is_file())

        orch_sc = json.loads((orch / "sidecars" / "codex_history" / "sidecar.json").read_text(encoding="utf-8"))
        quota_sc = json.loads((quota / "sidecars" / "tri_quota" / "sidecar.json").read_text(encoding="utf-8"))
        self.assertEqual(orch_sc["command"], "node")
        self.assertEqual(quota_sc["command"], "node")

        mcp = json.loads((orch / "mcp_config.json").read_text(encoding="utf-8"))
        srv = mcp["mcpServers"]["codex-orchestrator-bridge"]
        self.assertEqual(Path(srv["args"][1]).resolve(), (orch / "server" / "codex_async_mcp.py").resolve())

    def test_install_only_tri_quota_monitor(self) -> None:
        res = self._run("--only", "tri-quota-monitor")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertFalse((self.plugins_dir / "codex-orchestrator").exists())
        self.assertTrue((self.plugins_dir / "tri-quota-monitor" / "sidecars" / "tri_quota" / "sidecar.json").is_file())

    def test_without_history_ui_cleans_existing_history_sidecar(self) -> None:
        self.assertEqual(self._run("--only", "codex-orchestrator").returncode, 0)
        orch = self.plugins_dir / "codex-orchestrator"
        self.assertTrue((orch / "sidecars" / "codex_history" / "main.mjs").is_file())

        res = self._run("--only", "codex-orchestrator", "--without-history-ui")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue((orch / "server" / "codex_async_mcp.py").is_file())
        self.assertFalse((orch / "sidecars" / "codex_history").exists())
        self.assertFalse((self.plugins_dir / "tri-quota-monitor").exists())

    def test_rejects_invalid_workspace_flag_combinations(self) -> None:
        bad1 = self._run("--target", "workspace", "--only", "tri-quota-monitor", "--dry-run")
        self.assertNotEqual(bad1.returncode, 0)
        bad2 = self._run("--target", "workspace", "--without-history-ui", "--dry-run")
        self.assertNotEqual(bad2.returncode, 0)

    def test_uninstall_preserves_user_files_and_refuses_unowned_dir(self) -> None:
        dry = self._run("--all", "--dry-run")
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertFalse(self.plugins_dir.exists())

        self.assertEqual(self._run("--all").returncode, 0)
        quota_dir = self.plugins_dir / "tri-quota-monitor"
        user_note = quota_dir / "my-custom-notes.txt"
        user_note.write_text("keep me\n", encoding="utf-8", newline="\n")

        un1 = self._run("--uninstall", "tri-quota-monitor")
        self.assertEqual(un1.returncode, 0, un1.stderr)
        self.assertTrue(user_note.is_file())
        self.assertFalse((quota_dir / "plugin.json").exists())
        self.assertTrue((self.plugins_dir / "codex-orchestrator").exists())

        # Unowned directory without manifest must be refused
        foreign = self.plugins_dir / "tri-quota-monitor"
        un_foreign = self._run("--uninstall", "tri-quota-monitor")
        self.assertNotEqual(un_foreign.returncode, 0)
        self.assertTrue(user_note.is_file())

        un_orch = self._run("--uninstall", "codex-orchestrator")
        self.assertEqual(un_orch.returncode, 0, un_orch.stderr)
        self.assertFalse((self.plugins_dir / "codex-orchestrator").exists())


if __name__ == "__main__":
    unittest.main()
