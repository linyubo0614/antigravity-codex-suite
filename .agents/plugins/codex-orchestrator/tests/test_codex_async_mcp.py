#!/usr/bin/env python3
"""Offline automated tests for the codex-orchestrator plugin and async stdio MCP bridge."""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from typing import Any

PLUGIN_DIR = Path(__file__).resolve().parent.parent
SERVER_SCRIPT = PLUGIN_DIR / "server" / "codex_async_mcp.py"
SCHEMA_FILE = PLUGIN_DIR / "server" / "report_schema.json"
PLUGIN_JSON = PLUGIN_DIR / "plugin.json"
MCP_CONFIG_JSON = PLUGIN_DIR / "mcp_config.json"

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)


FAKE_CODEX_SCRIPT = textwrap.dedent(
    r'''
    import json
    import os
    import sys
    import time
    from pathlib import Path

    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    argv = sys.argv[1:]
    prompt_text = sys.stdin.read()

    # Extract -o report path from argv
    report_path = None
    for i, arg in enumerate(argv):
        if arg in ("-o", "--output-last-message") and i + 1 < len(argv):
            report_path = Path(argv[i + 1])

    # Record invocation metadata into cwd/.fake_codex_invocations.jsonl for assertions
    inv_file = Path(os.getcwd()) / ".fake_codex_invocations.jsonl"
    with inv_file.open("a", encoding="utf-8", newline="\n") as fh:
        fh.write(
            json.dumps(
                {
                    "argv": argv,
                    "cwd": os.getcwd(),
                    "prompt": prompt_text,
                    "pid": os.getpid(),
                    "pythonutf8": os.environ.get("PYTHONUTF8"),
                },
                ensure_ascii=False,
            )
            + "\n"
        )

    def emit(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    mode = os.environ.get("FAKE_CODEX_MODE", "normal")

    if mode == "incremental":
        # Phase 1: emit thread.started + first agent_message + noise heartbeat
        emit({"type": "thread.started", "thread_id": "sess-cn-001"})
        emit({"type": "turn.started"})
        emit({"type": "heartbeat"})
        emit({
            "type": "item.completed",
            "item": {
                "type": "agent_message",
                "text": "收到中文任务：正在修改模块并准备运行测试",
            },
        })
        # Phase 2: silent thinking window (only noise heartbeats)
        time.sleep(2.2)
        emit({"type": "ping"})
        time.sleep(1.0)
        # Phase 3: substantive command + file change + completion
        emit({
            "type": "item.completed",
            "item": {
                "type": "file_change",
                "changes": [{"kind": "update", "path": "src/示例模块.py"}],
            },
        })
        emit({
            "type": "item.completed",
            "item": {
                "type": "command_execution",
                "command": "python -m unittest",
                "exit_code": 0,
            },
        })
        emit({"type": "turn.completed", "usage": {"input_tokens": 120, "output_tokens": 45}})
        if report_path:
            report_path.write_text(
                json.dumps(
                    {
                        "status": "completed",
                        "summary": f"已完成中文任务：{prompt_text.strip()}",
                        "changed_files": ["src/示例模块.py"],
                        "commands_run": ["python -m unittest"],
                        "test_passed": True,
                        "blockers": [],
                        "questions_for_user": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
                newline="\n",
            )
        sys.exit(0)

    elif mode == "bad_report":
        emit({"type": "thread.started", "thread_id": "sess-bad-002"})
        sys.stderr.write("模拟 stderr 告警：模型未按 Schema 输出\n")
        sys.stderr.flush()
        if report_path:
            report_path.write_text("NOT_VALID_JSON {{{", encoding="utf-8", newline="\n")
        sys.exit(1)

    elif mode == "sleep":
        emit({"type": "thread.started", "thread_id": "sess-sleep-003"})
        # Spawn a grandchild python sleeper to verify process tree kill
        child = None
        if os.environ.get("FAKE_SPAWN_CHILD") == "1":
            import subprocess
            child_pid_file = Path(os.getcwd()) / ".grandchild.pid"
            child = subprocess.Popen(
                [sys.executable, "-c", "import time; time.sleep(60)"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            child_pid_file.write_text(str(child.pid), encoding="utf-8")
        time.sleep(60)
        if child:
            child.terminate()
        sys.exit(0)

    elif mode == "git_changes":
        emit({"type": "thread.started", "thread_id": "sess-git-004"})
        tracked = Path(os.getcwd()) / "tracked.py"
        tracked.write_text(
            "# 中文注释：价格校验\ndef compute_price(amount: int) -> int:\n    return max(0, amount * 2)\n",
            encoding="utf-8",
            newline="\n",
        )
        new_mod = Path(os.getcwd()) / "src" / "新建模块.py"
        new_mod.parent.mkdir(parents=True, exist_ok=True)
        new_mod.write_text("VALUE = '你好世界'\n", encoding="utf-8", newline="\n")
        (Path(os.getcwd()) / "notes_untracked.txt").write_text(
            "untracked note\n", encoding="utf-8", newline="\n"
        )
        if report_path:
            report_path.write_text(
                json.dumps(
                    {
                        "status": "completed",
                        "summary": "修改了 tracked.py 并新增未暂存文件",
                        "changed_files": ["tracked.py", "src/新建模块.py", "notes_untracked.txt"],
                        "commands_run": ["python -m unittest"],
                        "test_passed": True,
                        "blockers": [],
                        "questions_for_user": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
                newline="\n",
            )
        sys.exit(0)

    elif mode == "git_large_diff":
        emit({"type": "thread.started", "thread_id": "sess-git-005"})
        tracked = Path(os.getcwd()) / "tracked.py"
        big_lines = [f"LINE_{i:04d} = 'payload_chunk_中文内容_{i:04d}'" for i in range(400)]
        tracked.write_text("\n".join(big_lines) + "\n", encoding="utf-8", newline="\n")
        if report_path:
            report_path.write_text(
                json.dumps(
                    {
                        "status": "completed",
                        "summary": "写入超长 diff 用于验证 8000 字符截断",
                        "changed_files": ["tracked.py"],
                        "commands_run": [],
                        "test_passed": True,
                        "blockers": [],
                        "questions_for_user": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
                newline="\n",
            )
        sys.exit(0)

    else:
        # Fast normal / resume completion
        sid = "sess-resume-ok" if ("resume" in argv) else "sess-fast-001"
        emit({"type": "thread.started", "thread_id": sid})
        emit({
            "type": "item.completed",
            "item": {"type": "agent_message", "text": f"Echo: {prompt_text.strip()}"},
        })
        if report_path:
            report_path.write_text(
                json.dumps(
                    {
                        "status": "completed",
                        "summary": f"执行完成: {prompt_text.strip()}",
                        "changed_files": [],
                        "commands_run": [],
                        "test_passed": True,
                        "blockers": [],
                        "questions_for_user": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
                newline="\n",
            )
        sys.exit(0)
    '''
)


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        k32 = ctypes.windll.kernel32
        handle = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if not k32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            k32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class McpStdioClient:
    """Minimal stdio JSON-RPC 2.0 client for end-to-end testing of codex_async_mcp.py."""

    def __init__(self, env_overrides: dict[str, str], framing: str = "jsonl") -> None:
        self.framing = framing
        self._next_id = 1
        env = os.environ.copy()
        env["PYTHONUTF8"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env.update(env_overrides)
        self.proc = subprocess.Popen(
            [sys.executable, "-u", str(SERVER_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0,
        )

    def _send(self, payload: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        if self.framing == "content-length":
            header = f"Content-Length: {len(raw)}\r\n\r\n".encode("ascii")
            self.proc.stdin.write(header + raw)
        else:
            self.proc.stdin.write(raw + b"\n")
        self.proc.stdin.flush()

    def _recv(self) -> dict[str, Any]:
        assert self.proc.stdout is not None
        if self.framing == "content-length":
            headers: dict[str, str] = {}
            while True:
                line = self.proc.stdout.readline()
                if not line:
                    raise EOFError("MCP server stdout closed unexpectedly")
                if line in (b"\r\n", b"\n"):
                    break
                k, v = line.decode("ascii").strip().split(":", 1)
                headers[k.strip().lower()] = v.strip()
            length = int(headers["content-length"])
            body = self.proc.stdout.read(length)
            return json.loads(body.decode("utf-8"))

        line = self.proc.stdout.readline()
        if not line:
            raise EOFError("MCP server stdout closed unexpectedly")
        return json.loads(line.decode("utf-8"))

    def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        msg: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)
        resp = self._recv()
        assert resp.get("id") == req_id, f"Mismatched response id: {resp}"
        return resp

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        msg: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self._send(msg)

    def call_tool(self, name: str, arguments: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        resp = self.request("tools/call", {"name": name, "arguments": arguments})
        assert "result" in resp, f"Expected tool result, got: {resp}"
        res = resp["result"]
        is_error = bool(res.get("isError", False))
        text = res["content"][0]["text"]
        return json.loads(text), is_error

    def close(self) -> int:
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            rc = self.proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            rc = self.proc.wait(timeout=3)
        if self.proc.stdout:
            self.proc.stdout.close()
        if self.proc.stderr:
            self.proc.stderr.close()
        return rc


class TestPluginManifestAndConfigs(unittest.TestCase):
    def test_plugin_json_strict_schema(self) -> None:
        data = json.loads(PLUGIN_JSON.read_text(encoding="utf-8"))
        allowed_keys = {
            "name",
            "description",
            "logo",
            "suggestedPrompts",
            "displayName",
            "version",
            "author",
            "homepage",
            "repository",
            "disabled",
        }
        self.assertTrue(set(data.keys()).issubset(allowed_keys))
        self.assertEqual(data["name"], "codex-orchestrator")
        self.assertTrue(isinstance(data["description"], str) and len(data["description"]) > 10)
        self.assertLessEqual(len(data.get("suggestedPrompts", [])), 3)

    def test_mcp_config_json_valid(self) -> None:
        data = json.loads(MCP_CONFIG_JSON.read_text(encoding="utf-8"))
        self.assertIn("mcpServers", data)
        server_cfg = data["mcpServers"]["codex-orchestrator-bridge"]
        cmd_name = Path(server_cfg["command"]).name.lower()
        self.assertIn(cmd_name, {"python", "python.exe", "python3", "python3.exe"})
        self.assertEqual(server_cfg["args"][0], "-u")
        arg_script = Path(server_cfg["args"][1])
        if not arg_script.is_absolute():
            arg_script = (Path(__file__).resolve().parents[4] / arg_script).resolve()
        self.assertEqual(arg_script.resolve(), SERVER_SCRIPT.resolve())
        self.assertIn("CODEX_EXE_PATH", server_cfg["env"])
        self.assertIn("codex", server_cfg["env"]["CODEX_EXE_PATH"].lower())

    def test_report_schema_openai_structured_outputs(self) -> None:
        schema = json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
        self.assertEqual(schema["type"], "object")
        self.assertIs(schema["additionalProperties"], False)
        expected_fields = {
            "status",
            "summary",
            "changed_files",
            "commands_run",
            "test_passed",
            "blockers",
            "questions_for_user",
        }
        self.assertEqual(set(schema["properties"].keys()), expected_fields)
        self.assertEqual(set(schema["required"]), expected_fields)
        self.assertEqual(
            schema["properties"]["status"]["enum"],
            ["completed", "blocked", "needs_clarification"],
        )


class TestCodexAsyncMcpServer(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.work_dir = Path(self.tmp.name) / "workspace"
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.fake_codex = Path(self.tmp.name) / "fake_codex.py"
        self.fake_codex.write_text(FAKE_CODEX_SCRIPT, encoding="utf-8", newline="\n")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _start_client(
        self,
        mode: str = "normal",
        framing: str = "jsonl",
        extra_env: dict[str, str] | None = None,
    ) -> McpStdioClient:
        env = {
            "CODEX_EXE_PATH": str(self.fake_codex),
            "CODEX_DEFAULT_CWD": str(self.work_dir),
            "CODEX_COALESCE_SECONDS": "0.3",
            "FAKE_CODEX_MODE": mode,
        }
        if extra_env:
            env.update(extra_env)
        client = McpStdioClient(env, framing=framing)
        init_resp = client.request(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "unittest", "version": "1.0"},
            },
        )
        self.assertEqual(init_resp["result"]["serverInfo"]["name"], "codex-orchestrator-bridge")
        self.assertEqual(init_resp["result"]["protocolVersion"], "2025-03-26")
        client.notify("notifications/initialized")
        return client

    def test_mcp_protocol_tools_list_ping_and_content_length_framing(self) -> None:
        for framing in ("jsonl", "content-length"):
            client = self._start_client(mode="normal", framing=framing)
            try:
                ping_resp = client.request("ping")
                self.assertEqual(ping_resp["result"], {})

                list_resp = client.request("tools/list")
                names = {t["name"] for t in list_resp["result"]["tools"]}
                self.assertEqual(
                    names,
                    {
                        "codex_start",
                        "codex_wait",
                        "codex_resume",
                        "codex_status",
                        "codex_list_jobs",
                        "codex_cancel",
                    },
                )
            finally:
                rc = client.close()
                self.assertEqual(rc, 0)

    def test_chinese_utf8_prompt_fast_start_and_exec_flags(self) -> None:
        client = self._start_client(mode="normal")
        try:
            prompt = "请实现中文模块：校验价格计算与边界条件（含符号：¥、℃、🚀）"
            t0 = time.monotonic()
            started, is_err = client.call_tool(
                "codex_start",
                {
                    "prompt": prompt,
                    "cwd": str(self.work_dir),
                    "sandbox": "workspace-write",
                    "approval_policy": "never",
                    "model": "gpt-5.4",
                    "reasoning_effort": "high",
                    "worktree": True,
                    "ephemeral": True,
                    "skip_git_repo_check": True,
                    "extra_config": ["foo=bar"],
                },
            )
            dt = time.monotonic() - t0
            self.assertFalse(is_err)
            self.assertLess(dt, 3.0, "codex_start must return immediately")
            self.assertEqual(started["status"], "running")
            for key in ("job_id", "job_dir", "progress_file", "report_file"):
                self.assertIn(key, started)

            # Verify prompt.txt saved in exact UTF-8
            prompt_file = Path(started["job_dir"]) / "prompt.txt"
            self.assertEqual(prompt_file.read_text(encoding="utf-8"), prompt)

            # Wait for completion
            waited, is_err = client.call_tool("codex_wait", {"job_id": started["job_id"], "wait_seconds": 10})
            self.assertFalse(is_err)
            self.assertEqual(waited["status"], "completed")
            self.assertEqual(waited["exit_code"], 0)
            self.assertEqual(waited["session_id"], "sess-fast-001")
            self.assertIn("请实现中文模块", waited["report"]["summary"])
            self.assertIn("🚀", waited["report"]["summary"])
            self.assertIn("git_diff_stat", waited)
            self.assertFalse(waited["git_diff_stat"]["available"])
            self.assertEqual(waited["git_diff_excerpt"], "")
            self.assertIs(waited["git_diff_truncated"], False)
            self.assertEqual(waited["untracked_files"], [])

            st_done, is_err = client.call_tool("codex_status", {"job_id": started["job_id"]})
            self.assertFalse(is_err)
            self.assertEqual(st_done["status"], "completed")
            self.assertIn("git_diff_stat", st_done)
            self.assertEqual(st_done["git_diff_excerpt"], "")
            self.assertIs(st_done["git_diff_truncated"], False)
            self.assertEqual(st_done["untracked_files"], [])

            # Inspect exact CLI args received by fake codex
            inv_lines = (self.work_dir / ".fake_codex_invocations.jsonl").read_text(encoding="utf-8").splitlines()
            inv = json.loads(inv_lines[-1])
            argv = inv["argv"]
            self.assertEqual(inv["prompt"], prompt)
            self.assertEqual(inv["pythonutf8"], "1")
            self.assertEqual(argv[0], "exec")
            self.assertIn("-s", argv)
            self.assertEqual(argv[argv.index("-s") + 1], "workspace-write")
            self.assertIn("-C", argv)
            self.assertIn("--color", argv)
            self.assertEqual(argv[argv.index("--color") + 1], "never")
            self.assertIn("--json", argv)
            self.assertIn("--output-schema", argv)
            self.assertIn("-o", argv)
            self.assertIn('approval_policy="never"', argv)
            self.assertIn('model_reasoning_effort="high"', argv)
            self.assertIn("foo=bar", argv)
            self.assertIn("--worktree", argv)
            self.assertIn("--ephemeral", argv)
            self.assertIn("--skip-git-repo-check", argv)
            self.assertEqual(argv[-1], "-")
        finally:
            client.close()

    def test_incremental_wait_cursor_dedup_silent_seconds_and_progress_md(self) -> None:
        client = self._start_client(mode="incremental")
        try:
            started, is_err = client.call_tool(
                "codex_start",
                {
                    "prompt": "实现增量进度测试任务",
                    "cwd": str(self.work_dir),
                    "skip_git_repo_check": True,
                },
            )
            self.assertFalse(is_err)
            job_id = started["job_id"]

            # Poll 1: should return early on Phase 1 substantive events (thread.started + agent_message)
            poll1, is_err = client.call_tool(
                "codex_wait",
                {"job_id": job_id, "wait_seconds": 10, "return_on_new_event": True},
            )
            self.assertFalse(is_err)
            self.assertEqual(poll1["status"], "running")
            self.assertTrue(poll1["has_new_progress"])
            self.assertEqual(poll1["session_id"], "sess-cn-001")
            summaries1 = [e["summary"] for e in poll1["new_events"]]
            self.assertTrue(any("收到中文任务" in s for s in summaries1))

            # Status check must NOT consume unread events cursor
            st, is_err = client.call_tool("codex_status", {"job_id": job_id})
            self.assertFalse(is_err)
            self.assertEqual(st["status"], "running")
            self.assertEqual(st["session_id"], "sess-cn-001")

            # Poll 2 (1s silent window during fake_codex's 2.2s sleep): NO new progress, silent_seconds grows
            poll2, is_err = client.call_tool(
                "codex_wait",
                {"job_id": job_id, "wait_seconds": 1, "return_on_new_event": True},
            )
            self.assertFalse(is_err)
            self.assertEqual(poll2["status"], "running")
            self.assertFalse(poll2["has_new_progress"])
            self.assertEqual(poll2["new_events"], [])
            self.assertGreaterEqual(poll2["silent_seconds"], 0.9)

            # Poll 3: waits until Phase 3 events + completion; must NOT repeat Phase 1 events
            poll3, is_err = client.call_tool(
                "codex_wait",
                {"job_id": job_id, "wait_seconds": 10, "return_on_new_event": False},
            )
            self.assertFalse(is_err)
            self.assertEqual(poll3["status"], "completed")
            self.assertTrue(poll3["has_new_progress"])
            summaries3 = [e["summary"] for e in poll3["new_events"]]
            self.assertFalse(any("收到中文任务" in s for s in summaries3), "Phase 1 events must not repeat")
            self.assertTrue(any("src/示例模块.py" in s for s in summaries3))
            self.assertTrue(any("python -m unittest" in s for s in summaries3))
            self.assertEqual(poll3["exit_code"], 0)
            self.assertTrue(poll3["report"]["test_passed"])

            # Poll 4 on already-completed job: immediate return, has_new_progress=False
            t0 = time.monotonic()
            poll4, is_err = client.call_tool("codex_wait", {"job_id": job_id, "wait_seconds": 10})
            self.assertFalse(is_err)
            self.assertLess(time.monotonic() - t0, 1.0)
            self.assertEqual(poll4["status"], "completed")
            self.assertFalse(poll4["has_new_progress"])
            self.assertEqual(poll4["new_events"], [])

            # Verify progress.md recorded timestamped Chinese progress + completion
            progress_text = Path(started["progress_file"]).read_text(encoding="utf-8")
            self.assertIn("收到中文任务", progress_text)
            self.assertIn("src/示例模块.py", progress_text)
            self.assertIn("[结束] status=completed, exit_code=0", progress_text)
        finally:
            client.close()

    def test_codex_resume_omits_unsupported_0_174_flags(self) -> None:
        client = self._start_client(mode="normal")
        try:
            prompt = "请修复边界条件单测并重新执行验证"
            resumed, is_err = client.call_tool(
                "codex_resume",
                {
                    "session_id": "019c1234-5678-7abc-9def-0123456789ab",
                    "prompt": prompt,
                    "cwd": str(self.work_dir),
                    "approval_policy": "never",
                    "model": "gpt-5.4",
                    "reasoning_effort": "medium",
                    "skip_git_repo_check": True,
                    "extra_config": ["bar=baz"],
                },
            )
            self.assertFalse(is_err)
            self.assertEqual(resumed["status"], "running")
            self.assertEqual(resumed["session_id"], "019c1234-5678-7abc-9def-0123456789ab")

            waited, is_err = client.call_tool("codex_wait", {"job_id": resumed["job_id"], "wait_seconds": 10})
            self.assertFalse(is_err)
            self.assertEqual(waited["status"], "completed")
            self.assertEqual(waited["exit_code"], 0)

            inv_lines = (self.work_dir / ".fake_codex_invocations.jsonl").read_text(encoding="utf-8").splitlines()
            inv = json.loads(inv_lines[-1])
            argv = inv["argv"]

            self.assertEqual(argv[:2], ["exec", "resume"])
            self.assertEqual(Path(inv["cwd"]).resolve(), self.work_dir.resolve())
            self.assertEqual(inv["prompt"], prompt)

            # Strictly forbidden in codex 0.174.0 `exec resume`:
            for forbidden in ("-s", "--sandbox", "-C", "--cd", "--approve-for-me", "--color"):
                self.assertNotIn(forbidden, argv, f"exec resume must not pass {forbidden}")

            # Required resume arguments:
            self.assertIn("--json", argv)
            self.assertIn("--output-schema", argv)
            self.assertIn("-o", argv)
            self.assertIn('approval_policy="never"', argv)
            self.assertIn('model_reasoning_effort="medium"', argv)
            self.assertIn("-m", argv)
            self.assertIn("--skip-git-repo-check", argv)
            self.assertIn("bar=baz", argv)
            self.assertEqual(argv[-2:], ["019c1234-5678-7abc-9def-0123456789ab", "-"])
        finally:
            client.close()

    def test_bad_report_returns_raw_text_and_stderr_tail(self) -> None:
        client = self._start_client(mode="bad_report")
        try:
            started, is_err = client.call_tool(
                "codex_start",
                {"prompt": "触发坏报告测试", "cwd": str(self.work_dir), "skip_git_repo_check": True},
            )
            self.assertFalse(is_err)
            waited, is_err = client.call_tool("codex_wait", {"job_id": started["job_id"], "wait_seconds": 10})
            self.assertFalse(is_err)
            self.assertEqual(waited["status"], "failed")
            self.assertEqual(waited["exit_code"], 1)
            self.assertIsNone(waited["report"])
            self.assertIn("NOT_VALID_JSON", waited["report_raw"])
            self.assertIn("模拟 stderr 告警", waited["stderr_tail"])
        finally:
            client.close()

    def test_codex_cancel_and_list_jobs_kills_process_tree(self) -> None:
        client = self._start_client(mode="sleep", extra_env={"FAKE_SPAWN_CHILD": "1"})
        try:
            started, is_err = client.call_tool(
                "codex_start",
                {"prompt": "长时间休眠用于测试取消", "cwd": str(self.work_dir), "skip_git_repo_check": True},
            )
            self.assertFalse(is_err)
            job_id = started["job_id"]
            pid = started["pid"]

            # Wait briefly for grandchild PID file to appear
            child_pid_file = self.work_dir / ".grandchild.pid"
            deadline = time.monotonic() + 5.0
            while not child_pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertTrue(child_pid_file.exists(), "Grandchild process did not start")
            grandchild_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
            self.assertTrue(_pid_is_alive(pid))
            self.assertTrue(_pid_is_alive(grandchild_pid))

            listed, is_err = client.call_tool("codex_list_jobs", {})
            self.assertFalse(is_err)
            self.assertEqual(listed["count"], 1)
            self.assertEqual(listed["jobs"][0]["job_id"], job_id)
            self.assertEqual(listed["jobs"][0]["status"], "running")

            cancelled, is_err = client.call_tool("codex_cancel", {"job_id": job_id})
            self.assertFalse(is_err)
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertTrue(cancelled["was_running"])
            self.assertEqual(cancelled["killed_pid"], pid)

            time.sleep(0.3)
            self.assertFalse(_pid_is_alive(pid), "Parent fake codex should be dead after cancel")
            self.assertFalse(_pid_is_alive(grandchild_pid), "Grandchild should be dead after process tree kill")
        finally:
            client.close()

    def _init_temp_git_repo(self) -> None:
        def _git(*args: str) -> None:
            res = subprocess.run(
                ["git", *args],
                cwd=str(self.work_dir),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0,
                check=False,
            )
            self.assertEqual(
                res.returncode,
                0,
                f"git {' '.join(args)} failed: {res.stderr.decode('utf-8', errors='replace')}",
            )

        _git("init")
        _git("config", "user.name", "Test Bot")
        _git("config", "user.email", "test@example.com")
        (self.work_dir / ".gitignore").write_text(
            ".codex/\n.fake_codex_invocations.jsonl\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.work_dir / "tracked.py").write_text(
            "def compute_price(amount: int) -> int:\n    return amount\n",
            encoding="utf-8",
            newline="\n",
        )
        (self.work_dir / "src").mkdir(parents=True, exist_ok=True)
        (self.work_dir / "src" / "existing.py").write_text(
            "EXISTING = True\n", encoding="utf-8", newline="\n"
        )
        _git("add", ".gitignore", "tracked.py", "src/existing.py")
        _git("commit", "-m", "initial commit")

    def test_git_diff_excerpt_and_untracked_files_in_wait_and_status(self) -> None:
        self._init_temp_git_repo()
        client = self._start_client(mode="git_changes")
        try:
            started, is_err = client.call_tool(
                "codex_start",
                {"prompt": "测试真实 diff 与新建未暂存文件提取", "cwd": str(self.work_dir)},
            )
            self.assertFalse(is_err)
            waited, is_err = client.call_tool(
                "codex_wait", {"job_id": started["job_id"], "wait_seconds": 10}
            )
            self.assertFalse(is_err)
            self.assertEqual(waited["status"], "completed")
            self.assertTrue(waited["git_diff_stat"]["available"])
            self.assertIn("tracked.py", waited["git_diff_stat"]["diff_stat"])
            self.assertIs(waited["git_diff_truncated"], False)
            self.assertIn("+# 中文注释：价格校验", waited["git_diff_excerpt"])
            self.assertIn("-    return amount", waited["git_diff_excerpt"])
            self.assertIn("+    return max(0, amount * 2)", waited["git_diff_excerpt"])
            self.assertNotIn("\x1b[", waited["git_diff_excerpt"])
            self.assertIn("notes_untracked.txt", waited["untracked_files"])
            self.assertIn("src/新建模块.py", waited["untracked_files"])

            st, is_err = client.call_tool("codex_status", {"job_id": started["job_id"]})
            self.assertFalse(is_err)
            self.assertEqual(st["status"], "completed")
            self.assertEqual(st["git_diff_excerpt"], waited["git_diff_excerpt"])
            self.assertIs(st["git_diff_truncated"], False)
            self.assertEqual(st["untracked_files"], waited["untracked_files"])
            self.assertEqual(st["git_diff_stat"], waited["git_diff_stat"])
        finally:
            client.close()

    def test_git_diff_excerpt_truncation_at_8000_chars(self) -> None:
        self._init_temp_git_repo()
        client = self._start_client(mode="git_large_diff")
        try:
            started, is_err = client.call_tool(
                "codex_start",
                {"prompt": "测试超长 diff 截断", "cwd": str(self.work_dir)},
            )
            self.assertFalse(is_err)
            waited, is_err = client.call_tool(
                "codex_wait", {"job_id": started["job_id"], "wait_seconds": 10}
            )
            self.assertFalse(is_err)
            self.assertEqual(waited["status"], "completed")
            self.assertTrue(waited["git_diff_stat"]["available"])
            self.assertIs(waited["git_diff_truncated"], True)
            self.assertEqual(len(waited["git_diff_excerpt"]), 8000)
            self.assertIn("diff --git", waited["git_diff_excerpt"])
            self.assertEqual(waited["untracked_files"], [])

            st, is_err = client.call_tool("codex_status", {"job_id": started["job_id"]})
            self.assertFalse(is_err)
            self.assertIs(st["git_diff_truncated"], True)
            self.assertEqual(len(st["git_diff_excerpt"]), 8000)
        finally:
            client.close()

    def test_stdin_eof_cleans_up_running_jobs(self) -> None:
        client = self._start_client(mode="sleep")
        started, is_err = client.call_tool(
            "codex_start",
            {"prompt": "测试 MCP EOF 自动清理子进程", "cwd": str(self.work_dir), "skip_git_repo_check": True},
        )
        self.assertFalse(is_err)
        pid = started["pid"]
        self.assertTrue(_pid_is_alive(pid))

        # Closing client stdin sends EOF to MCP server; server must kill child before exiting
        rc = client.close()
        self.assertEqual(rc, 0)
        time.sleep(0.3)
        self.assertFalse(_pid_is_alive(pid), "Running Codex subprocess must be killed on MCP stdin EOF")


if __name__ == "__main__":
    unittest.main(verbosity=2)
