import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[2]
INSTALLER = REPO / "scripts" / "install_codex_orchestrator.py"
PLUGIN = Path(".agents", "plugins", "codex-orchestrator")
SIDECAR = Path("sidecars", "codex_history")
BRIDGE = "codex-orchestrator-bridge"
SCHEMA_KEYS = {
    "name", "description", "logo", "suggestedPrompts", "displayName",
    "version", "author", "homepage", "repository", "disabled",
}


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


class TestInstallCodexOrchestrator(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.scratch = Path(self.temp.name)
        self.checkout = self.scratch / "isolated checkout"
        self.plugin = self.checkout / PLUGIN
        shutil.copytree(REPO / "codex-history-ui", self.checkout / "codex-history-ui")
        for file in (
            Path("plugin.json"), Path("mcp_config.json"), Path("server", "codex_async_mcp.py"),
            Path("server", "swarm_board.py"), Path("server", "report_schema.json"),
            Path("skills", "codex-orchestrator", "SKILL.md"),
        ):
            target = self.plugin / file
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / PLUGIN / file, target)
        self.dest = self.scratch / "installed plugin"
        self.env = {**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"}
        # Supply a real executable for path detection without requiring Codex on the test machine.
        self.env["CODEX_EXE_PATH"] = sys.executable

    def run_installer(self, *args: str, check: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(INSTALLER), "--repo-root", str(self.checkout), *args],
            cwd=self.scratch, capture_output=True, text=True, encoding="utf-8",
            env=self.env, timeout=15, check=check,
        )

    def assert_manifest(self, dest: Path) -> None:
        manifest = read_json(dest / "plugin.json")
        self.assertTrue(set(manifest).issubset(SCHEMA_KEYS))
        self.assertEqual(manifest["name"], "codex-orchestrator")
        self.assertIsInstance(manifest["description"], str)
        self.assertGreater(len(manifest["description"]), 10)
        self.assertLessEqual(len(manifest.get("suggestedPrompts", [])), 3)
        self.assertEqual(manifest["logo"], "assets/logo.svg")

    def test_dry_run_writes_nothing(self) -> None:
        before = {f: f.read_bytes() for f in self.checkout.rglob("*") if f.is_file()}
        workspace = self.run_installer("--dry-run")
        global_run = self.run_installer("--target", "global", "--dest", str(self.dest), "--dry-run")
        after = {f: f.read_bytes() for f in self.checkout.rglob("*") if f.is_file()}
        self.assertEqual(before, after)
        self.assertFalse(self.dest.exists())
        self.assertIn("would create", workspace.stdout)
        self.assertIn("mcp_config.json", global_run.stdout)

    def test_workspace_sync_keeps_existing_mcp_and_validates_manifest(self) -> None:
        config = self.plugin / "mcp_config.json"
        original_config = config.read_bytes()
        original_manifest = read_json(self.plugin / "plugin.json")
        self.run_installer()
        self.assert_manifest(self.plugin)
        self.assertEqual(read_json(self.plugin / "plugin.json"), {**original_manifest, "logo": "assets/logo.svg"})
        self.assertEqual(config.read_bytes(), original_config)
        self.assertEqual(
            (self.plugin / "assets" / "logo.svg").read_bytes(),
            (self.checkout / "codex-history-ui" / "assets" / "logo.svg").read_bytes(),
        )
        for installed in (self.plugin / SIDECAR).iterdir():
            self.assertEqual(installed.read_bytes(), (self.checkout / "codex-history-ui" / SIDECAR / installed.name).read_bytes())
        self.assertTrue((self.plugin / SIDECAR / "main.mjs").is_file())
        self.assertFalse((self.plugin / SIDECAR / "tests").exists())
        self.assertEqual(self.run_installer().stdout, "")

    def test_workspace_refresh_and_missing_mcp_use_local_paths(self) -> None:
        config = self.plugin / "mcp_config.json"
        current = read_json(config)
        current["mcpServers"]["other-server"] = {"command": "example"}
        config.write_text(json.dumps(current), encoding="utf-8", newline="\n")
        self.run_installer("--refresh-mcp", "--python-exe", sys.executable)
        refreshed = read_json(config)["mcpServers"]
        self.assertEqual(refreshed["other-server"], {"command": "example"})
        self.assertEqual(Path(refreshed[BRIDGE]["env"]["CODEX_DEFAULT_CWD"]), self.checkout)
        self.assertEqual(Path(refreshed[BRIDGE]["args"][1]), self.plugin / "server" / "codex_async_mcp.py")
        config.unlink()
        self.run_installer()
        self.assertEqual(Path(read_json(config)["mcpServers"][BRIDGE]["env"]["CODEX_EXE_PATH"]), Path(sys.executable))

    def test_global_is_self_contained_and_server_starts_outside_checkout(self) -> None:
        self.run_installer("--target", "global", "--dest", str(self.dest), "--codex-exe", sys.executable)
        self.assert_manifest(self.dest)
        config = read_json(self.dest / "mcp_config.json")["mcpServers"][BRIDGE]
        server = self.dest / "server" / "codex_async_mcp.py"
        self.assertEqual(Path(config["command"]), Path(sys.executable))
        self.assertEqual(config["args"], ["-u", str(server)])
        self.assertEqual(Path(config["env"]["CODEX_EXE_PATH"]), Path(sys.executable))
        self.assertEqual(Path(config["env"]["CODEX_DEFAULT_CWD"]), Path.home())
        self.assertEqual(Path(config["env"]["CODEX_JOBS_ROOT"]), Path.home() / ".codex" / "orchestrator_jobs")
        files = (
            "assets/logo.svg", "sidecars/codex_history/main.mjs", "server/codex_async_mcp.py",
            "server/swarm_board.py", "server/report_schema.json", "rules/AGENTS.md",
            "skills/codex-orchestrator/SKILL.md",
        )
        for name in files:
            self.assertTrue((self.dest / name).is_file(), name)
        for file in self.dest.rglob("*"):
            if file.is_file():
                contents = file.read_text(encoding="utf-8").lower()
                self.assertNotIn(str(self.checkout).lower(), contents)
                if file != self.dest / "mcp_config.json":
                    self.assertNotIn(r"\appdata\roaming\npm\node_modules\@openai", contents)
        rules = (self.dest / "rules" / "AGENTS.md").read_text(encoding="utf-8")
        for keyword in ("ask_question", "read-only", "workspace-write", "严禁照抄"):
            self.assertIn(keyword, rules)
        result = subprocess.run(
            [config["command"], *config["args"]],
            cwd=self.scratch, input='{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
            encoding="utf-8", capture_output=True, env={**self.env, **config["env"]},
            timeout=10, check=True,
        )
        response = json.loads(result.stdout)
        self.assertIn("codex_start", [tool["name"] for tool in response["result"]["tools"]])

    def test_rejects_dest_for_workspace_and_invalid_executable_without_writing(self) -> None:
        self.assertEqual(self.run_installer("--dest", str(self.dest), check=False).returncode, 2)
        result = self.run_installer(
            "--target", "global", "--dest", str(self.dest), "--codex-exe", str(self.scratch / "missing"),
            check=False,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("--codex-exe", result.stderr)
        self.assertFalse(self.dest.exists())

    def test_all_installs_workspace_and_default_global_targets(self) -> None:
        home = self.scratch / "isolated home"
        self.env.update(HOME=str(home), USERPROFILE=str(home))
        self.run_installer("--target", "all")
        self.assert_manifest(self.plugin)
        global_dir = home / ".gemini" / "config" / "plugins" / "codex-orchestrator"
        self.assert_manifest(global_dir)
        config = read_json(global_dir / "mcp_config.json")["mcpServers"][BRIDGE]
        self.assertEqual(Path(config["env"]["CODEX_DEFAULT_CWD"]), home)


if __name__ == "__main__":
    unittest.main()
