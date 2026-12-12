"""Offline integration tests for rollback, Swarm, and quota handoff."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from test_codex_async_mcp import FAKE_CODEX_SCRIPT, McpStdioClient


class TestWorkspaceTools(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.cwd = self.directory / "repo"
        self.cwd.mkdir()
        self.home = self.directory / "home"
        self.home.mkdir()
        self.runner = self.directory / "fake_codex.py"
        self.runner.write_text(FAKE_CODEX_SCRIPT, encoding="utf-8", newline="\n")
        self.jobs = self.directory / "jobs"
        self.git("init", "--quiet")
        self.git("config", "user.name", "Workspace Tools Test")
        self.git("config", "user.email", "workspace@example.test")
        self.git("config", "core.autocrlf", "false")
        self.tracked = self.cwd / "tracked.py"
        self.original = "def calculate(amount):\n    return amount\n"
        self.tracked.write_text(self.original, encoding="utf-8", newline="\n")
        self.personal = self.cwd / "personal.txt"
        self.personal.write_bytes(b"Baseline\n")
        self.git("add", "tracked.py", "personal.txt")
        head = self.git("commit-tree", self.git("write-tree"), "-m", "Fixture")
        self.git("update-ref", "HEAD", head)

    def git(self, *args: str, cwd: Path | None = None) -> str:
        return subprocess.run(["git", *args], cwd=cwd or self.cwd, capture_output=True, check=True,
                              encoding="utf-8").stdout.strip()

    def client(self, mode: str = "normal") -> McpStdioClient:
        client = McpStdioClient({
            "CODEX_EXE_PATH": str(self.runner), "CODEX_RUNNER_CMD": "", "CODEX_HOME": str(self.home),
            "CODEX_DEFAULT_CWD": str(self.cwd), "CODEX_JOBS_ROOT": str(self.jobs), "FAKE_CODEX_MODE": mode,
        })
        self.addCleanup(client.close)
        return client

    def call(self, client: McpStdioClient, name: str, **args) -> dict:
        result, error = client.call_tool(f"codex_{name}", args)
        self.assertFalse(error, result)
        return result

    def test_review_diff_scope_and_fingerprint(self) -> None:
        client = self.client()
        root = str(self.cwd)
        (self.cwd / "notes.txt").write_bytes(b"private")
        self.assertFalse(self.call(client, "review_diff", cwd=root)["has_changes"])
        self.personal.write_bytes(b"staged")
        self.git("add", "personal.txt")
        job = self.call(client, "review_diff", cwd=root)
        self.assertTrue(job["has_changes"])
        self.call(client, "wait", job_id=job["job_id"], wait_seconds=10)
        meta = json.loads((Path(job["job_dir"]) / "meta.json").read_text(encoding="utf-8"))
        self.assertEqual(meta["sandbox"], "read-only")
        self.assertEqual(self.personal.read_bytes(), b"staged")
        self.personal.write_bytes(b"edited")
        check = self.call(client, "review_diff", cwd=root, check_only=True)
        self.assertNotIn("job_id", check)
        self.assertNotEqual(job["diff_sha256"], check["diff_sha256"])

    def test_snapshot_refuses_changed_untracked_file_then_reverses_owned_changes(self) -> None:
        client = self.client("git_changes")
        unrelated = self.cwd / "local-notes.txt"
        unrelated.write_text("existing workspace file\n", encoding="utf-8", newline="\n")
        self.personal.write_bytes(b"Previous user edit\n")
        job = self.call(client, "start", prompt="Create fixture changes", cwd=str(self.cwd))
        job_id = job["job_id"]
        self.assertEqual(self.call(client, "wait", job_id=job_id, wait_seconds=10)["status"], "completed")
        directory = Path(job["job_dir"])
        patch = (directory / "diff.patch").read_text(encoding="utf-8")
        stats = json.loads((directory / "diff_stat.json").read_text(encoding="utf-8"))
        self.assertIn("+# 中文注释", patch)
        self.assertIn("local-notes.txt", stats["untracked_files"])
        self.assertNotIn("local-notes.txt", stats["new_untracked_files"])
        new = self.cwd / "src" / "新建模块.py"
        original = new.read_bytes()
        new.write_bytes(original + b"# later edit\n")
        outcome = self.call(client, "rollback", job_id=job_id, dry_run=False)
        self.assertEqual(outcome["conflicts"], ["src/新建模块.py"])
        self.assertTrue(new.read_bytes().endswith(b"# later edit\n"))
        self.assertFalse((directory / "pre_rollback_backup.patch").exists())
        new.write_bytes(original)
        self.assertTrue(self.call(client, "rollback", job_id=job_id)["can_rollback"])
        self.assertTrue(self.call(client, "rollback", job_id=job_id, dry_run=False)["ok"])
        self.assertEqual(self.tracked.read_text(encoding="utf-8"), self.original)
        self.assertFalse(new.exists())
        self.assertTrue(unrelated.exists())
        self.assertEqual(self.personal.read_bytes(), b"Previous user edit\n")
        self.assertIn("local-notes.txt", (directory / "pre_rollback_backup.patch").read_text(encoding="utf-8"))

    def test_swarm_board_and_cumulative_merge_preflight(self) -> None:
        client = self.client()
        first = client.request("tools/list")["result"]
        names = {tool["name"] for tool in first["tools"]}
        self.assertIn("codex_rollback", names)
        self.assertEqual(len({name for name in names if name.startswith("codex_swarm_")}), 6)
        state = self.call(client, "swarm_create", goal="协调实施", cwd=str(self.cwd), workers=[
            {"name": name, "role": "developer", "prompt": "Run fixture"} for name in ("alpha", "beta")
        ])
        swarm_id = state["swarm_id"]
        board_script = Path(__file__).resolve().parent.parent / "server" / "swarm_board.py"
        if not board_script.exists():
            board_script = Path(__file__).with_name("swarm_board.py")
        board_cli = [sys.executable, str(board_script)]
        subprocess.run([*board_cli, "post", "--board", state["board_dir"], "--from", "alpha",
                        "--kind", "contract", "--text", "共享协议 @beta"], capture_output=True, check=True)
        self.call(client, "swarm_post", swarm_id=swarm_id, text="请确认", to="alpha")
        result = self.call(client, "swarm_wait", swarm_id=swarm_id, wait_seconds=0)
        self.assertEqual([item["seq"] for item in result["new_board_messages"]], [1, 2])
        self.assertEqual(result["pending_mentions"], [{"worker": "beta", "seq": 1}, {"worker": "alpha", "seq": 2}])
        read = subprocess.check_output([*board_cli, "--board", state["board_dir"], "read", "--since", "1"])
        self.assertEqual(json.loads(read)[0]["text"], "请确认")
        writers = [
            subprocess.Popen([*board_cli, "post", "--board", state["board_dir"], "--from", name,
                              "--text", "并行更新"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            for name in ("alpha", "beta")
        ]
        sequences = []
        for writer in writers:
            stdout, stderr = writer.communicate(timeout=10)
            self.assertEqual(writer.returncode, 0, stderr.decode("utf-8", errors="replace"))
            sequences.append(json.loads(stdout)["seq"])
        self.assertEqual(sorted(sequences), [3, 4])
        for worker in state["workers"]:
            job_id = worker["job_id"]
            self.call(client, "wait", job_id=job_id, wait_seconds=10)
            worktree = Path(worker["worktree_path"])
            (worktree / "tracked.py").write_text(worker["name"] + "\n", encoding="utf-8", newline="\n")
            self.git("add", "tracked.py", cwd=worktree)
            tree = self.git("write-tree", cwd=worktree)
            head = self.git("commit-tree", tree, "-p", state["base_head"], "-m", worker["name"], cwd=worktree)
            self.git("update-ref", "HEAD", head, cwd=worktree)
        woken = self.call(client, "swarm_post", swarm_id=swarm_id, text="处理留言", to="alpha", wake_target=True)
        self.assertEqual(woken["woken"][0]["worker"], "alpha")
        self.call(client, "wait", job_id=woken["woken"][0]["job_id"], wait_seconds=10)
        plan = self.call(client, "swarm_merge", swarm_id=swarm_id)
        self.assertEqual(plan["workers"][1]["conflicts"], ["tracked.py"])
        self.assertFalse(self.call(client, "swarm_merge", swarm_id=swarm_id, dry_run=False)["ok"])
        self.assertEqual(self.git("rev-parse", "HEAD"), state["base_head"])
        self.assertTrue(self.call(client, "swarm_merge", swarm_id=swarm_id, workers=["alpha"], dry_run=False)["ok"])
        self.assertEqual(len(self.git("rev-list", "--parents", "-1", "HEAD").split()), 3)
        self.assertEqual(self.tracked.read_text(encoding="utf-8"), "alpha\n")
        self.assertTrue(self.call(client, "swarm_cancel", swarm_id=swarm_id)["ok"])

    def test_quota_downgrade_lock_and_terminal_handoff(self) -> None:
        (self.home / "config.toml").write_text('model_reasoning_effort = "high"\n', encoding="utf-8", newline="\n")
        sessions = self.home / "sessions" / "2026"
        sessions.mkdir(parents=True)
        (sessions / "recent.jsonl").write_text(json.dumps({"payload": {"rate_limits": {
            "primary": {"used_percent": 90, "window_minutes": 300},
            "secondary": {"used_percent": 40, "window_minutes": 10080},
        }}}) + "\n", encoding="utf-8", newline="\n")
        self.runner.write_text(
            'import sys\nsys.stdin.buffer.read()\n'
            'print(\'{"type":"turn.failed","error":{"message":"429 quota exceeded"}}\')\n'
            'sys.exit(1)\n', encoding="utf-8", newline="\n",
        )
        client = self.client()
        prefs = self.call(client, "set_defaults", auto_downgrade=True)
        self.assertTrue(prefs["prefs"]["auto_downgrade"])
        self.assertEqual(self.call(client, "list_models")["quota_advisory"]["remaining_5h"], 10)
        (self.home / "quota_snapshot.json").write_text(
            '{"five_hour_remaining_percent": 50, "weekly_remaining_percent": 8}\n', encoding="utf-8", newline="\n",
        )
        started = self.call(client, "start", prompt="Run with defaults", cwd=str(self.cwd))
        self.assertEqual(started["quota_advisory"]["remaining_week"], 8)
        self.assertEqual((started["reasoning_effort"], started["downgraded_from"]), ("medium", "high"))
        waited = self.call(client, "wait", job_id=started["job_id"], wait_seconds=10)
        self.assertTrue(waited["rate_limited"])
        self.assertTrue(self.call(client, "status", job_id=started["job_id"])["handoff_recommended"])
        locked = self.call(client, "start", prompt="Run with explicit effort", cwd=str(self.cwd), reasoning_effort="high")
        self.assertEqual(locked["reasoning_effort"], "high")
        self.assertNotIn("downgraded_from", locked)
