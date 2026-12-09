import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
AGENTS_DIR = REPO_ROOT / ".agents"
HOOKS_JSON_PATH = AGENTS_DIR / "hooks.json"
GUARD_SCRIPT_PATH = AGENTS_DIR / "scripts" / "guard_orchestrator_writes.py"
PYTHON_EXE = Path(sys.executable)
VALID_PRETOOLUSE_OUTPUT_KEYS = {
    "decision",
    "reason",
    "permissionOverrides",
    "overwrite",
}


def run_hook_raw(
    raw_stdin: str,
    *,
    env_overrides: dict[str, str] | None = None,
    via_cmd_from_hooks_json: bool = False,
) -> tuple[int, str, str]:
    env = os.environ.copy()
    env.pop("ALLOW_ORCHESTRATOR_DIRECT_WRITE", None)
    env.pop("ENFORCE_ORCHESTRATOR_STRICT", None)
    if env_overrides:
        env.update(env_overrides)

    if via_cmd_from_hooks_json:
        hooks_cfg = json.loads(HOOKS_JSON_PATH.read_text(encoding="utf-8"))
        cmd_str = hooks_cfg["guard-orchestrator-writes"]["PreToolUse"][0]["hooks"][0][
            "command"
        ]
        proc = subprocess.run(
            ["cmd", "/c", cmd_str],
            input=raw_stdin.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(AGENTS_DIR),
            env=env,
            timeout=15,
            check=False,
        )
    else:
        proc = subprocess.run(
            [str(PYTHON_EXE), "-u", str(GUARD_SCRIPT_PATH)],
            input=raw_stdin.encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(AGENTS_DIR),
            env=env,
            timeout=15,
            check=False,
        )

    return (
        proc.returncode,
        proc.stdout.decode("utf-8", errors="replace"),
        proc.stderr.decode("utf-8", errors="replace"),
    )


def run_hook_json(
    payload: object,
    *,
    env_overrides: dict[str, str] | None = None,
    via_cmd_from_hooks_json: bool = False,
) -> tuple[int, dict, str]:
    code, stdout, stderr = run_hook_raw(
        json.dumps(payload, ensure_ascii=False),
        env_overrides=env_overrides,
        via_cmd_from_hooks_json=via_cmd_from_hooks_json,
    )
    data = json.loads(stdout)
    return code, data, stderr


def make_pretooluse_payload(
    tool_name: str,
    args: dict,
    *,
    workspace_paths: list[str] | None = None,
    cwd: str | None = None,
    artifact_dir: str | None = r"C:\Users\demo\.gemini\antigravity\brain\test-conv",
) -> dict:
    payload: dict = {
        "hookEventName": "PreToolUse",
        "conversationId": "test-conv",
        "workspacePaths": (
            [str(REPO_ROOT)] if workspace_paths is None else workspace_paths
        ),
        "cwd": str(REPO_ROOT) if cwd is None else cwd,
        "stepIdx": 1,
        "toolCall": {
            "id": "toolu_test",
            "name": tool_name,
            "args": args,
        },
    }
    if artifact_dir is not None:
        payload["artifactDirectoryPath"] = artifact_dir
    return payload


class TestGuardHookConfigAndExecution(unittest.TestCase):
    def test_hooks_json_structure_and_matcher(self) -> None:
        cfg = json.loads(HOOKS_JSON_PATH.read_text(encoding="utf-8"))
        self.assertIn("guard-orchestrator-writes", cfg)
        hook_spec = cfg["guard-orchestrator-writes"]
        self.assertTrue(hook_spec.get("enabled", True))
        groups = hook_spec["PreToolUse"]
        self.assertEqual(len(groups), 1)
        matcher = groups[0]["matcher"]
        pattern = re.compile(f"^(?:{matcher})$")

        for tool in (
            "edit_file",
            "write_file",
            "write_to_file",
            "replace_file_content",
            "multi_replace_file_content",
        ):
            self.assertIsNotNone(pattern.match(tool), f"matcher should match {tool}")

        for other in ("read_file", "run_command", "codex_start"):
            self.assertIsNone(pattern.match(other), f"matcher should not match {other}")

        handler = groups[0]["hooks"][0]
        self.assertEqual(handler["type"], "command")
        self.assertIn("python", handler["command"].lower())
        self.assertIn(r"scripts\guard_orchestrator_writes.py", handler["command"])

    def test_end_to_end_via_windows_cmd_c_default_and_strict(self) -> None:
        code_write_payload = make_pretooluse_payload(
            "write_file", {"Path": str(REPO_ROOT / "src" / "app.py")}
        )
        # Default command-first mode: allows workspace code writes directly.
        code, data, stderr = run_hook_json(
            code_write_payload, via_cmd_from_hooks_json=True
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "allow")
        self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))

        # Optional strict mode via env var: denies non-whitelisted code writes.
        code, data, stderr = run_hook_json(
            code_write_payload,
            env_overrides={"ENFORCE_ORCHESTRATOR_STRICT": "1"},
            via_cmd_from_hooks_json=True,
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "deny")
        self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))
        self.assertIn("codex_start", data["reason"])
        self.assertIn("codex_resume", data["reason"])
        self.assertIn("ENFORCE_ORCHESTRATOR_STRICT", data["reason"])

        # Whitelisted docs remain allowed even in strict mode.
        allow_payload = make_pretooluse_payload(
            "edit_file", {"Path": str(REPO_ROOT / "docs" / "plan.md")}
        )
        code, data, stderr = run_hook_json(
            allow_payload,
            env_overrides={"ENFORCE_ORCHESTRATOR_STRICT": "1"},
            via_cmd_from_hooks_json=True,
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "allow")
        self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))


class TestGuardDefaultAllowMode(unittest.TestCase):
    def test_default_mode_allows_direct_workspace_code_and_config_writes(self) -> None:
        cases = [
            ("write_file", {"Path": str(REPO_ROOT / "src" / "main.py")}),
            ("edit_file", {"Path": f"{REPO_ROOT.as_posix().upper()}/SRC/App.TSX"}),
            (
                "write_to_file",
                {"TargetFile": str(REPO_ROOT / "frontend" / "index.html")},
            ),
            (
                "replace_file_content",
                {"TargetFile": str(REPO_ROOT / "styles" / "theme.css")},
            ),
            (
                "multi_replace_file_content",
                {"TargetFile": str(REPO_ROOT / "package.json")},
            ),
            ("write_file", {"Path": str(REPO_ROOT / "tests" / "test_app.py")}),
            ("write_file", {"Path": r"src\service\worker.js"}),
            ("edit_file", {"Path": f"file:///{REPO_ROOT.as_posix()}/src/core.cpp"}),
            (
                "write_file",
                {"Path": str(REPO_ROOT / "docs" / ".." / "src" / "escape.py")},
            ),
        ]
        for tool_name, args in cases:
            with self.subTest(tool=tool_name, args=args):
                payload = make_pretooluse_payload(tool_name, args)
                code, data, stderr = run_hook_json(payload)
                self.assertEqual(code, 0, stderr)
                self.assertEqual(
                    data["decision"], "allow", f"Default mode must allow {args}"
                )
                self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))

    def test_strict_env_falsy_keeps_default_allow(self) -> None:
        payload = make_pretooluse_payload(
            "write_file", {"Path": str(REPO_ROOT / "src" / "app.py")}
        )
        for val in ("0", "false", "no", ""):
            with self.subTest(strict_env=val):
                code, data, stderr = run_hook_json(
                    payload, env_overrides={"ENFORCE_ORCHESTRATOR_STRICT": val}
                )
                self.assertEqual(code, 0, stderr)
                self.assertEqual(data["decision"], "allow")


class TestGuardStrictEnvMode(unittest.TestCase):
    STRICT_ENV = {"ENFORCE_ORCHESTRATOR_STRICT": "1"}

    def test_denies_business_code_and_configs_across_tools_and_formats(self) -> None:
        cases = [
            ("write_file", {"Path": str(REPO_ROOT / "src" / "main.py")}),
            ("edit_file", {"Path": f"{REPO_ROOT.as_posix().upper()}/SRC/App.TSX"}),
            (
                "write_to_file",
                {"TargetFile": str(REPO_ROOT / "frontend" / "index.html")},
            ),
            (
                "replace_file_content",
                {"TargetFile": str(REPO_ROOT / "styles" / "theme.css")},
            ),
            (
                "multi_replace_file_content",
                {"TargetFile": str(REPO_ROOT / "package.json")},
            ),
            ("write_file", {"Path": str(REPO_ROOT / "pyproject.toml")}),
            ("write_file", {"Path": str(REPO_ROOT / "cmd" / "server.go")}),
            ("write_file", {"Path": str(REPO_ROOT / "crates" / "lib.rs")}),
            ("write_file", {"Path": str(REPO_ROOT / "tests" / "test_app.py")}),
            # Relative path resolved against cwd
            ("write_file", {"Path": r"src\service\worker.js"}),
            # Forward-slash relative path
            ("edit_file", {"path": "app/Program.cs"}),
            # file:/// URI format
            ("edit_file", {"Path": f"file:///{REPO_ROOT.as_posix()}/src/core.cpp"}),
            # Path traversal escaping whitelisted docs/ directory
            (
                "write_file",
                {"Path": str(REPO_ROOT / "docs" / ".." / "src" / "escape.py")},
            ),
        ]

        for tool_name, args in cases:
            with self.subTest(tool=tool_name, args=args):
                payload = make_pretooluse_payload(tool_name, args)
                code, data, stderr = run_hook_json(
                    payload, env_overrides=self.STRICT_ENV
                )
                self.assertEqual(code, 0, stderr)
                self.assertEqual(data["decision"], "deny", f"Expected deny for {args}")
                self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))
                self.assertIn("codex_start", data["reason"])

    def test_denies_legacy_toolname_and_toolinput_schema(self) -> None:
        legacy_payloads = [
            {
                "toolName": "write_file",
                "toolInput": {"path": str(REPO_ROOT / "src" / "legacy.py")},
                "workspacePaths": [str(REPO_ROOT)],
            },
            {
                "tool_name": "replace_file_content",
                "tool_input": json.dumps(
                    {"TargetFile": str(REPO_ROOT / "src" / "Main.java")}
                ),
                "cwd": str(REPO_ROOT),
            },
        ]
        for payload in legacy_payloads:
            with self.subTest(payload=payload):
                code, data, stderr = run_hook_json(
                    payload, env_overrides=self.STRICT_ENV
                )
                self.assertEqual(code, 0, stderr)
                self.assertEqual(data["decision"], "deny")

    def test_allows_whitelisted_workspace_files_and_dirs_in_strict_mode(self) -> None:
        allowed_paths = [
            str(REPO_ROOT / "GEMINI.md"),
            str(REPO_ROOT / "gemini.md"),
            str(REPO_ROOT / "AGENTS.md"),
            str(REPO_ROOT / "README.md"),
            str(REPO_ROOT / ".gitignore"),
            str(REPO_ROOT / "docs" / "architecture.md"),
            str(REPO_ROOT / "docs" / "diagram.svg"),
            str(REPO_ROOT / ".agents" / "hooks.json"),
            str(REPO_ROOT / ".agents" / "scripts" / "guard_orchestrator_writes.py"),
            str(REPO_ROOT / ".agents" / "tests" / "test_guard_hook.py"),
            str(
                REPO_ROOT
                / ".agents"
                / "plugins"
                / "codex-orchestrator"
                / "skills"
                / "codex-orchestrator"
                / "SKILL.md"
            ),
            str(REPO_ROOT / ".codex" / "jobs" / "job-1" / "progress.md"),
            str(REPO_ROOT / "PLAN.md"),
            str(REPO_ROOT / "src" / "NOTES.md"),
            "docs/subdir/spec.txt",
        ]
        for target in allowed_paths:
            with self.subTest(target=target):
                payload = make_pretooluse_payload("write_file", {"Path": target})
                code, data, stderr = run_hook_json(
                    payload, env_overrides=self.STRICT_ENV
                )
                self.assertEqual(code, 0, stderr)
                self.assertEqual(
                    data["decision"], "allow", f"Expected allow for {target}"
                )
                self.assertTrue(set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS))

    def test_allows_outside_workspace_artifact_and_non_write_tools(self) -> None:
        external_paths = [
            r"C:\Users\demo\.gemini\antigravity\brain\test-conv\implementation_plan.md",
            r"C:\Users\demo\.gemini\antigravity\brain\test-conv\scratch\probe.py",
            r"C:\Temp\standalone_script.py",
        ]
        for target in external_paths:
            with self.subTest(target=target):
                payload = make_pretooluse_payload("write_file", {"Path": target})
                code, data, stderr = run_hook_json(
                    payload, env_overrides=self.STRICT_ENV
                )
                self.assertEqual(code, 0, stderr)
                self.assertEqual(data["decision"], "allow")

        in_ws_artifact = str(REPO_ROOT / ".gemini" / "antigravity" / "artifacts")
        artifact_payload = make_pretooluse_payload(
            "write_file",
            {"Path": str(Path(in_ws_artifact) / "scratch" / "temp.py")},
            artifact_dir=in_ws_artifact,
        )
        code, data, stderr = run_hook_json(
            artifact_payload, env_overrides=self.STRICT_ENV
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "allow")

        read_payload = make_pretooluse_payload(
            "read_file", {"Path": str(REPO_ROOT / "src" / "app.py")}
        )
        code, data, stderr = run_hook_json(read_payload, env_overrides=self.STRICT_ENV)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "allow")

    def test_escape_hatch_env_var_overrides_strict_env(self) -> None:
        payload = make_pretooluse_payload(
            "write_file", {"Path": str(REPO_ROOT / "src" / "app.py")}
        )
        code, data, stderr = run_hook_json(
            payload,
            env_overrides={
                "ENFORCE_ORCHESTRATOR_STRICT": "1",
                "ALLOW_ORCHESTRATOR_DIRECT_WRITE": "1",
            },
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "allow")

        code, data, stderr = run_hook_json(
            payload,
            env_overrides={
                "ENFORCE_ORCHESTRATOR_STRICT": "1",
                "ALLOW_ORCHESTRATOR_DIRECT_WRITE": "0",
            },
        )
        self.assertEqual(code, 0, stderr)
        self.assertEqual(data["decision"], "deny")


class TestGuardStrictLockFileMode(unittest.TestCase):
    def test_strict_mode_lock_file_enforces_whitelist_and_respects_bypass(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_repo = Path(tmpdir) / "repo"
            tmp_repo.mkdir(parents=True, exist_ok=True)
            lock_file = tmp_repo / ".codex" / "strict_mode.lock"

            code_payload = make_pretooluse_payload(
                "write_file",
                {"Path": str(tmp_repo / "src" / "service.py")},
                workspace_paths=[str(tmp_repo)],
                cwd=str(tmp_repo),
            )
            # Before lock file exists: default allow.
            code, data, stderr = run_hook_json(code_payload)
            self.assertEqual(code, 0, stderr)
            self.assertEqual(data["decision"], "allow")

            # Create .codex/strict_mode.lock -> strict mode activates for tmp_repo.
            lock_file.parent.mkdir(parents=True, exist_ok=True)
            lock_file.write_text("strict\n", encoding="utf-8", newline="\n")

            code, data, stderr = run_hook_json(code_payload)
            self.assertEqual(code, 0, stderr)
            self.assertEqual(data["decision"], "deny")
            self.assertIn(".codex/strict_mode.lock", data["reason"])
            self.assertIn("codex_start", data["reason"])
            self.assertIn("codex_resume", data["reason"])

            # Relative path under locked workspace is also denied.
            rel_payload = make_pretooluse_payload(
                "edit_file",
                {"Path": "src/worker.ts"},
                workspace_paths=[str(tmp_repo)],
                cwd=str(tmp_repo),
            )
            code, data, stderr = run_hook_json(rel_payload)
            self.assertEqual(code, 0, stderr)
            self.assertEqual(data["decision"], "deny")

            # Whitelisted paths remain allowed under lock file.
            for allowed in (
                str(tmp_repo / "GEMINI.md"),
                str(tmp_repo / "docs" / "design.txt"),
                str(tmp_repo / ".agents" / "hooks.json"),
                str(tmp_repo / ".codex" / "jobs" / "job-1" / "progress.md"),
                str(tmp_repo / "src" / "NOTES.md"),
            ):
                with self.subTest(allowed=allowed):
                    wl_payload = make_pretooluse_payload(
                        "write_file",
                        {"Path": allowed},
                        workspace_paths=[str(tmp_repo)],
                        cwd=str(tmp_repo),
                    )
                    code, data, stderr = run_hook_json(wl_payload)
                    self.assertEqual(code, 0, stderr)
                    self.assertEqual(data["decision"], "allow")

            # Escape hatch overrides lock file.
            code, data, stderr = run_hook_json(
                code_payload,
                env_overrides={"ALLOW_ORCHESTRATOR_DIRECT_WRITE": "1"},
            )
            self.assertEqual(code, 0, stderr)
            self.assertEqual(data["decision"], "allow")

            # Removing lock file restores default allow mode.
            lock_file.unlink()
            code, data, stderr = run_hook_json(code_payload)
            self.assertEqual(code, 0, stderr)
            self.assertEqual(data["decision"], "allow")


class TestGuardMalformedInputResilience(unittest.TestCase):
    def test_malformed_and_unexpected_inputs_fail_open_with_exit_zero(self) -> None:
        raw_inputs = [
            "",
            "   \n",
            "{invalid json",
            "[]",
            '"just a string"',
            "null",
            json.dumps({"hookEventName": "PreToolUse"}),
            json.dumps({"toolCall": {"name": "write_file", "args": {}}}),
            json.dumps({"toolCall": {"name": "write_file", "args": "not-json"}}),
        ]
        for env_overrides in (None, {"ENFORCE_ORCHESTRATOR_STRICT": "1"}):
            for raw in raw_inputs:
                with self.subTest(env=env_overrides, raw=raw):
                    code, stdout, stderr = run_hook_raw(
                        raw, env_overrides=env_overrides
                    )
                    self.assertEqual(code, 0, f"Should exit 0; stderr={stderr}")
                    self.assertNotIn("Traceback", stderr)
                    data = json.loads(stdout)
                    self.assertEqual(data["decision"], "allow")
                    self.assertTrue(
                        set(data.keys()).issubset(VALID_PRETOOLUSE_OUTPUT_KEYS)
                    )


class TestRuleAndSkillArtifacts(unittest.TestCase):
    def test_gemini_and_agents_rules_exist_and_within_budget(self) -> None:
        gemini_bytes = (REPO_ROOT / "GEMINI.md").read_bytes()
        self.assertLess(len(gemini_bytes), 24_000)
        self.assertFalse(gemini_bytes.startswith(b"\xef\xbb\xbf"))
        self.assertNotIn(b"\r\n", gemini_bytes)
        gemini_text = gemini_bytes.decode("utf-8")
        for token in (
            "has_new_progress",
            "90",
            "ask_question",
            "git_diff_excerpt",
            "untracked_files",
            "ENFORCE_ORCHESTRATOR_STRICT",
            "strict_mode.lock",
        ):
            self.assertIn(token, gemini_text)

        agents_text = (REPO_ROOT / "AGENTS.md").read_text(encoding="utf-8")
        self.assertIn("不限制 Antigravity / Gemini 总控层", agents_text)
        self.assertIn("needs_clarification", agents_text)

    def test_skill_frontmatter_required_fields(self) -> None:
        skill_path = (
            REPO_ROOT
            / ".agents"
            / "plugins"
            / "codex-orchestrator"
            / "skills"
            / "codex-orchestrator"
            / "SKILL.md"
        )
        skill_bytes = skill_path.read_bytes()
        self.assertFalse(skill_bytes.startswith(b"\xef\xbb\xbf"))
        self.assertNotIn(b"\r\n", skill_bytes)
        text = skill_bytes.decode("utf-8")
        self.assertTrue(text.startswith("---\n"))
        for token in (
            "name: codex-orchestrator",
            "description:",
            "helper_unknown_error",
            "ask_question",
            "git_diff_excerpt",
            "untracked_files",
            "strict_mode.lock",
        ):
            self.assertIn(token, text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
