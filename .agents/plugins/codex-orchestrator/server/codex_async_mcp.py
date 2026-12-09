#!/usr/bin/env python3
"""Zero-dependency Python 3.12 Async Stdio MCP Bridge for OpenAI Codex CLI (0.174.0+).

Exposes non-blocking orchestration tools over MCP stdio JSON-RPC 2.0:
  - codex_start
  - codex_wait
  - codex_resume
  - codex_status
  - codex_list_jobs
  - codex_cancel
  - codex_list_models
  - codex_set_defaults

Design highlights:
  - Pure Python 3.12 standard library (zero pip dependencies).
  - Never writes logs to stdout (all diagnostics go to stderr).
  - Supports both LF newline-delimited JSON (MCP stdio spec) and Content-Length framing.
  - Passes prompts via UTF-8 prompt.txt + stdin pipe ('-') with immediate stdin.close()
    to eliminate Windows CP936 mojibake and non-TTY stdin hangs.
  - Uses CREATE_NO_WINDOW on Windows and cleans up child process trees with
    `taskkill /PID <pid> /T /F` on cancel or MCP stdin EOF.
  - Incremental JSONL offset cursor prevents duplicate progress notifications and tracks
    `silent_seconds` for stall detection.
"""

from __future__ import annotations

import atexit
import ctypes
import dataclasses
import datetime
import json
import logging
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import uuid
from pathlib import Path
from typing import Any

# Configure logging strictly to stderr so stdout stays 100% pure JSON-RPC.
logging.basicConfig(
    stream=sys.stderr,
    level=os.environ.get("CODEX_MCP_LOG_LEVEL", "INFO").upper(),
    format="[codex-async-mcp %(asctime)s %(levelname)s] %(message)s",
)
LOGGER = logging.getLogger("codex-async-mcp")

SERVER_NAME = "codex-orchestrator-bridge"
SERVER_VERSION = "1.0.0"
DEFAULT_PROTOCOL_VERSION = "2025-03-26"

DEFAULT_CODEX_EXE = "codex"
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
VALID_SANDBOX_MODES = frozenset({"read-only", "workspace-write", "danger-full-access"})
GIT_DIFF_EXCERPT_MAX_CHARS = 8000
MODEL_SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
STANDARD_EFFORTS = frozenset({"minimal", "low", "medium", "high", "xhigh", "max", "ultra"})

NOISE_EVENT_TYPES = frozenset(
    {
        "ping",
        "heartbeat",
        "keepalive",
        "turn.started",
        "response.in_progress",
        "response.created",
        "token_count",
        "usage",
        "rate_limits",
        "thread.status.changed",
        "item.delta",
        "agent_message_delta",
        "reasoning_delta",
    }
)


def _now_iso() -> str:
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def _codex_home() -> Path:
    return Path(os.environ.get("CODEX_HOME", "").strip() or "~/.codex").expanduser().resolve()


def _read_text(file: Path, *, follow_link: bool = False) -> str | None:
    try:
        if follow_link:
            file = file.resolve(strict=True)
            if file.name.lower() == "auth.json":
                return None
        entry = file.lstat()
        if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(file, flags), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not os.path.samestat(info, entry):
                return None
            return stream.read().decode("utf-8")
    except (OSError, RuntimeError, UnicodeError):
        return None


def _invalid_json_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def _read_json_object(file: Path, *, follow_link: bool = False) -> dict[str, Any]:
    try:
        value = json.loads(_read_text(file, follow_link=follow_link) or "", parse_constant=_invalid_json_constant)
    except (ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def _string(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _model_state() -> tuple[dict[str, Any], dict[str, list[str]]]:
    home = _codex_home()
    config_text = _read_text(home / "config.toml", follow_link=True)
    try:
        config = tomllib.loads(config_text) if config_text is not None else None
    except (ValueError, RecursionError):
        config = None
    catalog = _read_json_object(home / "models_cache.json", follow_link=True).get("models")
    catalog_available = isinstance(catalog, list) and bool(catalog) and all(
        isinstance(entry, dict) and MODEL_SLUG.fullmatch(_string(entry.get("slug"))) for entry in catalog
    )
    cache_available = config is not None and catalog_available
    models = []
    known = {}
    if catalog_available:
        for entry in catalog:
            slug = entry["slug"]
            levels = entry.get("supported_reasoning_levels")
            efforts = [
                level["effort"] for level in levels
                if isinstance(level, dict) and _string(level.get("effort"))
            ] if isinstance(levels, list) else []
            known[slug] = efforts
            if cache_available and entry.get("visibility") == "list":
                models.append({
                    "slug": slug,
                    "display_name": _string(entry.get("display_name")) or slug,
                    "default_reasoning_level": _string(entry.get("default_reasoning_level")),
                    "efforts": efforts,
                })
    prefs_file = home / "orchestrator_prefs.json"
    raw = _read_json_object(prefs_file)
    prefs = {key: _string(raw.get(key)) for key in ("model", "reasoning_effort", "updated_at")}
    config = config or {}
    defaults = {"model": _string(config.get("model")), "reasoning_effort": _string(config.get("model_reasoning_effort"))}
    effective = {key: prefs[key] or defaults[key] for key in defaults}
    return {
        "models": models, "config_defaults": defaults, "prefs": prefs, "effective": effective,
        "cache_available": cache_available, "prefs_file": str(prefs_file),
    }, known


def _supported_efforts(known: dict[str, list[str]], model: str) -> list[str] | frozenset[str]:
    return known.get(model, []) if known else STANDARD_EFFORTS


def _save_model_prefs(input: dict[str, Any]) -> dict[str, Any]:
    info, known = _model_state()
    file = Path(info["prefs_file"])
    prefs = info["prefs"]
    model = input.get("model", prefs["model"])
    has_effort = "reasoning_effort" in input
    effort = input.get("reasoning_effort", prefs["reasoning_effort"])
    if not isinstance(model, str) or (model and not MODEL_SLUG.fullmatch(model)):
        raise ValueError("Invalid model slug")
    if model and known and model not in known:
        raise ValueError(f"Unknown model: {model}")
    supported = _supported_efforts(known, model or info["config_defaults"]["model"])
    if effort and not has_effort and model != prefs["model"] and effort not in supported:
        effort = ""
    if has_effort and (not isinstance(effort, str) or (effort and effort not in supported)):
        raise ValueError("Unsupported reasoning_effort for the selected model")

    def reject_link() -> None:
        if file.is_symlink() or file.is_junction():
            raise ValueError("orchestrator_prefs.json cannot be a symbolic link")

    updated = {
        "model": model, "reasoning_effort": effort,
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    }
    reject_link()
    file.parent.mkdir(parents=True, exist_ok=True)
    stream = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", newline="\n", dir=file.parent, prefix=file.name + ".", suffix=".tmp", delete=False,
    )
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(json.dumps(updated, ensure_ascii=False, indent=2) + "\n")
        reject_link()
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)
    return _model_state()[0]


@dataclasses.dataclass(frozen=True)
class ModelSelection:
    model: str
    reasoning_effort: str
    model_source: str
    cli_model: str
    cli_effort: str

    def metadata(self) -> dict[str, str]:
        return {
            "model": self.model,
            "reasoning_effort": self.reasoning_effort,
            "model_source": self.model_source,
        }


def _select_job_model(model: str, effort: str, extra_config: list[str]) -> ModelSelection:
    info, known = _model_state()
    prefs = info["prefs"]
    defaults = info["config_defaults"]
    extra = {}
    for cfg in extra_config:
        key, _, raw = cfg.partition("=")
        key = key.strip().strip("'\"")
        if key in ("model", "model_reasoning_effort"):
            try:
                extra[key] = _string(tomllib.loads(cfg).get(key))
            except ValueError:
                extra[key] = raw.strip()
    extra_model = extra.get("model", "")
    extra_effort = extra.get("model_reasoning_effort", "")
    selected_model = model or extra_model or prefs["model"] or defaults["model"]
    source = "override" if model or extra_model else "prefs" if prefs["model"] else "codex_default"
    preferred_effort = prefs["reasoning_effort"]
    if not effort and not extra_effort and preferred_effort not in _supported_efforts(known, selected_model):
        preferred_effort = ""
    cli_effort = effort or preferred_effort
    return ModelSelection(
        selected_model, extra_effort or cli_effort or defaults["reasoning_effort"], source,
        model or ("" if extra_model else prefs["model"]), "" if extra_effort else cli_effort,
    )


def _now_hms() -> str:
    return datetime.datetime.now().strftime("%H:%M:%S")


def _truncate(text: str, limit: int = 240) -> str:
    cleaned = " ".join(text.strip().split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1] + "…"


def _subprocess_creationflags() -> int:
    return CREATE_NO_WINDOW if os.name == "nt" else 0


def _build_child_env() -> dict[str, str]:
    env = os.environ.copy()
    if env.get("CODEX_HOME", "").strip():
        env["CODEX_HOME"] = str(_codex_home())
    else:
        env.pop("CODEX_HOME", None)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_COLOR"] = "1"
    env["CLICOLOR"] = "0"
    return env


def _win32_kill_process_tree(root_pid: int) -> None:
    """Fallback Win32 Toolhelp32 + TerminateProcess tree killer (works even when taskkill is blocked)."""
    import ctypes.wintypes as wt

    TH32CS_SNAPPROCESS = 0x00000002
    PROCESS_TERMINATE = 0x0001
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wt.DWORD),
            ("cntUsage", wt.DWORD),
            ("th32ProcessID", wt.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wt.DWORD),
            ("cntThreads", wt.DWORD),
            ("th32ParentProcessID", wt.DWORD),
            ("pcPriClassBase", wt.LONG),
            ("dwFlags", wt.DWORD),
            ("szExeFile", wt.WCHAR * 260),
        ]

    k32 = ctypes.windll.kernel32
    children_map: dict[int, list[int]] = {}
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap and snap != INVALID_HANDLE_VALUE:
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(entry)
            if k32.Process32FirstW(snap, ctypes.byref(entry)):
                while True:
                    children_map.setdefault(int(entry.th32ParentProcessID), []).append(
                        int(entry.th32ProcessID)
                    )
                    if not k32.Process32NextW(snap, ctypes.byref(entry)):
                        break
        finally:
            k32.CloseHandle(snap)

    # Collect descendants bottom-up so children are terminated alongside parent.
    to_kill: list[int] = []
    stack = [root_pid]
    seen: set[int] = set()
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        to_kill.append(current)
        for child in children_map.get(current, []):
            if child not in seen:
                stack.append(child)

    for target_pid in reversed(to_kill):
        handle = k32.OpenProcess(PROCESS_TERMINATE, False, target_pid)
        if handle:
            try:
                k32.TerminateProcess(handle, 1)
            finally:
                k32.CloseHandle(handle)


def _kill_process_tree(pid: int) -> None:
    """Terminate a process and all its descendants reliably on Windows & POSIX."""
    if pid <= 0:
        return
    if os.name == "nt":
        killed_by_taskkill = False
        try:
            res = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2.5,
                creationflags=_subprocess_creationflags(),
                check=False,
            )
            killed_by_taskkill = res.returncode == 0
        except Exception as exc:
            LOGGER.warning("taskkill did not complete cleanly for PID %s (%s); using Win32 fallback", pid, exc)
        if not killed_by_taskkill:
            try:
                _win32_kill_process_tree(pid)
            except Exception as exc:  # pragma: no cover - defensive fallback
                LOGGER.warning("Win32 fallback tree kill failed for PID %s: %s", pid, exc)
    else:  # pragma: no cover - non-Windows fallback
        try:
            pgid = os.getpgid(pid)
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            return
        except Exception:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                return
            except Exception as exc:
                LOGGER.warning("SIGTERM failed for PID %s: %s", pid, exc)
                return
        time.sleep(0.3)
        try:
            pgid = os.getpgid(pid)
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            return
        except Exception:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                return
            except Exception as exc:
                LOGGER.warning("SIGKILL failed for PID %s: %s", pid, exc)


def _resolve_base_command() -> list[str]:
    """Resolve the command prefix used to invoke codex.exe (or a test runner script)."""
    runner_cmd_json = os.environ.get("CODEX_RUNNER_CMD", "").strip()
    if runner_cmd_json:
        parsed = json.loads(runner_cmd_json)
        if not isinstance(parsed, list) or not parsed or not all(isinstance(x, str) for x in parsed):
            raise ValueError("CODEX_RUNNER_CMD must be a non-empty JSON string array")
        return parsed

    configured = os.environ.get("CODEX_EXE_PATH", "").strip()
    candidate = configured or DEFAULT_CODEX_EXE
    if not Path(candidate).exists():
        appdata = os.environ.get("APPDATA", "").strip()
        win_npm_codex = (
            Path(appdata)
            / "npm"
            / "node_modules"
            / "@openai"
            / "codex"
            / "node_modules"
            / "@openai"
            / "codex-win32-x64"
            / "vendor"
            / "x86_64-pc-windows-msvc"
            / "bin"
            / "codex.exe"
            if os.name == "nt" and appdata
            else None
        )
        if win_npm_codex and win_npm_codex.exists():
            candidate = str(win_npm_codex)
        else:
            found = shutil.which(candidate) or shutil.which("codex.exe") or shutil.which("codex")
            if found:
                candidate = found
            else:
                raise FileNotFoundError(
                    f"Codex executable not found at '{candidate}'. Set CODEX_EXE_PATH to codex.exe."
                )

    if candidate.lower().endswith(".py"):
        return [sys.executable, "-u", candidate]
    return [candidate]


def _extract_text_from_item(item: dict[str, Any]) -> str:
    for key in ("text", "message", "summary", "content"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            return val
        if isinstance(val, list):
            parts: list[str] = []
            for block in val:
                if isinstance(block, str) and block.strip():
                    parts.append(block)
                elif isinstance(block, dict):
                    txt = block.get("text") or block.get("content") or block.get("summary")
                    if isinstance(txt, str) and txt.strip():
                        parts.append(txt)
            if parts:
                return " ".join(parts)
    return ""


def _parse_codex_event(raw_line: str) -> tuple[str | None, dict[str, str] | None]:
    """Parse one JSONL line from `codex exec --json`.

    Returns:
      (discovered_session_id, substantive_event_dict_or_None)
    """
    stripped = raw_line.strip()
    if not stripped:
        return None, None

    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError:
        # Ignore non-JSON preamble/warnings unless they look like fatal errors.
        lower = stripped.lower()
        if "error:" in lower or "fatal" in lower or "traceback" in lower:
            return None, {
                "timestamp": _now_hms(),
                "type": "raw_error",
                "summary": f"[错误输出] {_truncate(stripped)}",
            }
        return None, None

    if not isinstance(payload, dict):
        return None, None

    event_type = str(payload.get("type") or "").strip()
    session_id: str | None = None
    for sid_key in ("thread_id", "session_id", "threadId", "sessionId"):
        val = payload.get(sid_key)
        if isinstance(val, str) and val.strip():
            session_id = val.strip()
            break
    if session_id is None and isinstance(payload.get("thread"), dict):
        tid = payload["thread"].get("id")
        if isinstance(tid, str) and tid.strip():
            session_id = tid.strip()

    if event_type in NOISE_EVENT_TYPES:
        return session_id, None

    if event_type in {"thread.started", "session.configured", "session.started"}:
        if session_id:
            return session_id, {
                "timestamp": _now_hms(),
                "type": event_type,
                "summary": f"[会话启动] session_id={session_id}",
            }
        return None, None

    if event_type in {"error", "turn.failed", "thread.failed"}:
        err_obj = payload.get("error")
        if isinstance(err_obj, dict):
            msg = str(err_obj.get("message") or err_obj)
        else:
            msg = str(payload.get("message") or err_obj or payload)
        return session_id, {
            "timestamp": _now_hms(),
            "type": event_type,
            "summary": f"[错误] {_truncate(msg)}",
        }

    if event_type == "turn.completed":
        usage = payload.get("usage")
        if isinstance(usage, dict):
            in_tok = usage.get("input_tokens")
            out_tok = usage.get("output_tokens")
            if in_tok is not None or out_tok is not None:
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": event_type,
                    "summary": f"[轮次完成] tokens(in={in_tok}, out={out_tok})",
                }
        return session_id, {
            "timestamp": _now_hms(),
            "type": event_type,
            "summary": "[轮次完成]",
        }

    # Nested item.* events (standard codex exec --json schema)
    if event_type in {"item.started", "item.updated", "item.completed"} and isinstance(payload.get("item"), dict):
        item = payload["item"]
        item_type = str(item.get("type") or "").strip().lower()
        phase = event_type.split(".", 1)[1]

        if item_type in {"agent_message", "message", "assistant_message"}:
            if phase == "updated":
                return session_id, None
            text = _extract_text_from_item(item)
            if not text:
                return session_id, None
            return session_id, {
                "timestamp": _now_hms(),
                "type": f"{event_type}:{item_type}",
                "summary": f"[Codex消息] {_truncate(text)}",
            }

        if item_type in {"reasoning", "plan"}:
            if phase != "completed":
                return session_id, None
            text = _extract_text_from_item(item)
            if not text:
                return session_id, None
            return session_id, {
                "timestamp": _now_hms(),
                "type": f"{event_type}:{item_type}",
                "summary": f"[计划/推理] {_truncate(text)}",
            }

        if item_type in {"command_execution", "exec_command", "shell_call", "local_shell_call"}:
            command = str(item.get("command") or item.get("cmd") or "").strip()
            exit_code = item.get("exit_code")
            if phase == "started" and command:
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": f"{event_type}:{item_type}",
                    "summary": f"[执行命令] {_truncate(command, 180)}",
                }
            if phase == "completed":
                status_str = f"exit_code={exit_code}" if exit_code is not None else str(item.get("status") or "done")
                extra = ""
                if exit_code not in (None, 0):
                    out = str(item.get("aggregated_output") or item.get("stderr") or "").strip()
                    if out:
                        extra = f" | {_truncate(out, 120)}"
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": f"{event_type}:{item_type}",
                    "summary": f"[命令完成] {_truncate(command or '(command)', 140)} ({status_str}){extra}",
                }
            return session_id, None

        if item_type in {"file_change", "patch_apply", "apply_patch"}:
            changes = item.get("changes")
            if isinstance(changes, list) and changes:
                rendered: list[str] = []
                for ch in changes[:6]:
                    if isinstance(ch, dict):
                        kind = ch.get("kind") or ch.get("action") or "edit"
                        path = ch.get("path") or ch.get("file") or ""
                        rendered.append(f"{kind}:{path}")
                    elif isinstance(ch, str):
                        rendered.append(ch)
                suffix = f" (+{len(changes) - 6})" if len(changes) > 6 else ""
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": f"{event_type}:{item_type}",
                    "summary": f"[文件变更] {', '.join(rendered)}{suffix}",
                }
            single_path = item.get("path") or item.get("file")
            if single_path:
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": f"{event_type}:{item_type}",
                    "summary": f"[文件变更] {single_path}",
                }
            return session_id, None

        if item_type in {"mcp_tool_call", "tool_call", "web_search"}:
            if phase == "updated":
                return session_id, None
            name = item.get("tool") or item.get("name") or item.get("query") or item_type
            status = item.get("status") or phase
            return session_id, {
                "timestamp": _now_hms(),
                "type": f"{event_type}:{item_type}",
                "summary": f"[工具调用] {_truncate(str(name), 160)} ({status})",
            }

        if item_type in {"todo_list", "plan_update"}:
            items = item.get("items")
            if isinstance(items, list) and items:
                done_cnt = sum(1 for x in items if isinstance(x, dict) and x.get("completed"))
                return session_id, {
                    "timestamp": _now_hms(),
                    "type": f"{event_type}:{item_type}",
                    "summary": f"[任务清单] {done_cnt}/{len(items)} 已完成",
                }
            return session_id, None

        if item_type == "error":
            msg = str(item.get("message") or _extract_text_from_item(item) or item)
            return session_id, {
                "timestamp": _now_hms(),
                "type": f"{event_type}:error",
                "summary": f"[错误] {_truncate(msg)}",
            }

        return session_id, None

    # Flat / simplified JSONL event fallbacks
    if event_type in {"agent_message", "progress", "status_update"}:
        text = _extract_text_from_item(payload)
        if text:
            return session_id, {
                "timestamp": _now_hms(),
                "type": event_type,
                "summary": f"[进展] {_truncate(text)}",
            }
    elif event_type == "file_change":
        path = payload.get("path") or payload.get("file") or ""
        kind = payload.get("kind") or "update"
        if path:
            return session_id, {
                "timestamp": _now_hms(),
                "type": event_type,
                "summary": f"[文件变更] {kind}:{path}",
            }
    elif event_type == "command_execution":
        command = str(payload.get("command") or "").strip()
        exit_code = payload.get("exit_code")
        if command:
            suffix = f" (exit_code={exit_code})" if exit_code is not None else ""
            return session_id, {
                "timestamp": _now_hms(),
                "type": event_type,
                "summary": f"[命令] {_truncate(command, 160)}{suffix}",
            }

    return session_id, None


def _read_tail(path: Path, max_bytes: int = 4096, max_lines: int = 40) -> str:
    if not path.exists():
        return ""
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
            raw = fh.read()
        text = raw.decode("utf-8", errors="replace")
        lines = text.splitlines()
        if len(lines) > max_lines:
            lines = lines[-max_lines:]
        return "\n".join(lines).strip()
    except OSError as exc:
        return f"<failed to read {path.name}: {exc}>"


def _parse_untracked_files(status_output: str) -> list[str]:
    """Extract untracked (new, unstaged) file paths from `git status --short` output."""
    untracked: list[str] = []
    for line in status_output.splitlines():
        if line.startswith("?? "):
            path_str = line[3:].strip()
            if len(path_str) >= 2 and path_str.startswith('"') and path_str.endswith('"'):
                path_str = path_str[1:-1]
            if path_str:
                untracked.append(path_str)
    return untracked


def _get_git_head(cwd: Path) -> str | None:
    git_exe = shutil.which("git")
    if not git_exe:
        return None
    try:
        res = subprocess.run(
            [git_exe, "rev-parse", "--verify", "HEAD"],
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=3,
            env=_build_child_env(),
            creationflags=_subprocess_creationflags(),
            check=False,
        )
        if res.returncode == 0:
            head = res.stdout.decode("utf-8", errors="replace").strip()
            return head or None
    except Exception:
        return None
    return None


def _collect_git_context(
    cwd: Path,
    max_excerpt_chars: int = GIT_DIFF_EXCERPT_MAX_CHARS,
    base_head: str | None = None,
) -> dict[str, Any]:
    """Collect git status, diff --stat, truncated diff excerpt, and untracked files."""

    def _unavailable(err: str) -> dict[str, Any]:
        return {
            "git_diff_stat": {
                "available": False,
                "status_short": "",
                "diff_stat": "",
                "error": err,
            },
            "git_diff_excerpt": "",
            "git_diff_truncated": False,
            "untracked_files": [],
        }

    git_exe = shutil.which("git")
    if not git_exe:
        return _unavailable("git not found")

    env = _build_child_env()
    flags = _subprocess_creationflags()
    try:
        check = subprocess.run(
            [git_exe, "rev-parse", "--is-inside-work-tree"],
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            env=env,
            creationflags=flags,
            check=False,
        )
        if check.returncode != 0:
            return _unavailable("cwd is not a git repository")

        status_res = subprocess.run(
            [git_exe, "-c", "core.quotepath=false", "status", "--short"],
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            env=env,
            creationflags=flags,
            check=False,
        )
        diff_ref = base_head or _get_git_head(cwd)
        diff_stat_cmd = [git_exe, "-c", "core.quotepath=false", "diff", "--stat"]
        diff_excerpt_cmd = [git_exe, "-c", "core.quotepath=false", "diff", "--no-color"]
        if diff_ref:
            diff_stat_cmd.append(diff_ref)
            diff_excerpt_cmd.append(diff_ref)

        diff_res = subprocess.run(
            diff_stat_cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            env=env,
            creationflags=flags,
            check=False,
        )
        diff_excerpt_res = subprocess.run(
            diff_excerpt_cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
            env=env,
            creationflags=flags,
            check=False,
        )

        status_raw = status_res.stdout.decode("utf-8", errors="replace")
        diff_stat_text = diff_res.stdout.decode("utf-8", errors="replace").strip()
        diff_raw = diff_excerpt_res.stdout.decode("utf-8", errors="replace")
        err_parts = [
            res.stderr.decode("utf-8", errors="replace").strip()
            for res in (status_res, diff_res, diff_excerpt_res)
            if res.returncode != 0
        ]
        err_msg = "; ".join(p for p in err_parts if p) or None

        if len(diff_raw) > max_excerpt_chars:
            git_diff_excerpt = diff_raw[:max_excerpt_chars]
            git_diff_truncated = True
        else:
            git_diff_excerpt = diff_raw
            git_diff_truncated = False

        untracked_files = _parse_untracked_files(status_raw)
        return {
            "git_diff_stat": {
                "available": status_res.returncode == 0,
                "status_short": status_raw.strip(),
                "diff_stat": diff_stat_text,
                "error": err_msg,
            },
            "git_diff_excerpt": git_diff_excerpt,
            "git_diff_truncated": git_diff_truncated,
            "untracked_files": untracked_files,
        }
    except Exception as exc:
        return _unavailable(str(exc))


def _collect_git_diff_stat(cwd: Path) -> dict[str, Any]:
    """Collect lightweight git status & diff --stat summary; degrades gracefully outside git."""
    return _collect_git_context(cwd)["git_diff_stat"]


@dataclasses.dataclass
class JobState:
    job_id: str
    mode: str  # "exec" | "resume"
    cwd: Path
    job_dir: Path
    prompt_file: Path
    events_file: Path
    stderr_file: Path
    progress_file: Path
    report_file: Path
    meta_file: Path
    command: list[str]
    selection: ModelSelection
    process: subprocess.Popen[bytes]
    events_fh: Any
    stderr_fh: Any
    started_at: str
    started_monotonic: float
    last_progress_monotonic: float
    status: str = "running"  # running | completed | failed | cancelled
    session_id: str | None = None
    exit_code: int | None = None
    finished_at: str | None = None
    finished_monotonic: float | None = None
    events_offset: int = 0
    total_events: int = 0
    completion_logged: bool = False
    cached_git_diff_stat: dict[str, Any] | None = None
    cached_git_context: dict[str, Any] | None = None
    base_head: str | None = None

    def elapsed_seconds(self) -> float:
        end = self.finished_monotonic if self.finished_monotonic is not None else time.monotonic()
        return round(max(0.0, end - self.started_monotonic), 2)

    def silent_seconds(self) -> float:
        end = self.finished_monotonic if self.finished_monotonic is not None else time.monotonic()
        return round(max(0.0, end - self.last_progress_monotonic), 2)

    def close_handles(self) -> None:
        for attr in ("events_fh", "stderr_fh"):
            fh = getattr(self, attr, None)
            if fh is not None:
                try:
                    fh.close()
                except OSError:
                    pass
                setattr(self, attr, None)

    def write_meta(self) -> None:
        meta = {
            "job_id": self.job_id,
            "mode": self.mode,
            "status": self.status,
            "cwd": str(self.cwd),
            "pid": self.process.pid,
            "session_id": self.session_id,
            "exit_code": self.exit_code,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "command": self.command,
            **self.selection.metadata(),
            "progress_file": str(self.progress_file),
            "report_file": str(self.report_file),
            "events_file": str(self.events_file),
            "stderr_file": str(self.stderr_file),
        }
        try:
            self.meta_file.write_text(
                json.dumps(meta, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
                newline="\n",
            )
        except OSError as exc:
            LOGGER.warning("Failed to write meta.json for %s: %s", self.job_id, exc)


class CodexJobManager:
    """Manages asynchronous Codex CLI subprocess jobs and incremental progress parsing."""

    def __init__(self, schema_path: Path | None = None) -> None:
        self.schema_path = schema_path or (Path(__file__).resolve().parent / "report_schema.json")
        self._jobs: dict[str, JobState] = {}
        self._lock = threading.RLock()

    def _resolve_cwd(self, cwd: str) -> Path:
        raw = (cwd or "").strip() or os.environ.get("CODEX_DEFAULT_CWD", "").strip() or os.getcwd()
        path = Path(raw).expanduser().resolve()
        if not path.exists() or not path.is_dir():
            raise ValueError(f"cwd does not exist or is not a directory: {path}")
        return path

    def _is_git_repo(self, cwd_path: Path) -> bool:
        for candidate in (cwd_path, *cwd_path.parents):
            if (candidate / ".git").exists():
                return True
        return False

    def _create_job_dir(self, cwd_path: Path) -> tuple[str, Path]:
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        job_id = f"{stamp}-{uuid.uuid4().hex[:6]}"
        jobs_root_raw = os.environ.get("CODEX_JOBS_ROOT", "").strip()
        if jobs_root_raw:
            job_dir = Path(jobs_root_raw).expanduser().resolve() / job_id
        else:
            job_dir = cwd_path / ".codex" / "jobs" / job_id
        job_dir.mkdir(parents=True, exist_ok=True)
        return job_id, job_dir

    def _spawn_job(
        self,
        *,
        mode: str,
        cwd_path: Path,
        prompt: str,
        cmd: list[str],
        job_id: str,
        job_dir: Path,
        report_file: Path,
        selection: ModelSelection,
        initial_session_id: str | None = None,
        sandbox_label: str = "",
    ) -> JobState:
        prompt_file = job_dir / "prompt.txt"
        events_file = job_dir / "events.jsonl"
        stderr_file = job_dir / "stderr.log"
        progress_file = job_dir / "progress.md"
        meta_file = job_dir / "meta.json"

        prompt_file.write_text(prompt, encoding="utf-8", newline="\n")
        started_at = _now_iso()
        header_lines = [
            f"# Codex Job `{job_id}`",
            "",
            f"- **Mode**: `{mode}`",
            f"- **Started**: `{started_at}`",
            f"- **CWD**: `{cwd_path}`",
            f"- **Model**: `{selection.model}`",
            f"- **Reasoning effort**: `{selection.reasoning_effort}`",
            f"- **Model source**: `{selection.model_source}`",
        ]
        if sandbox_label:
            header_lines.append(f"- **Sandbox**: `{sandbox_label}`")
        if initial_session_id:
            header_lines.append(f"- **Resumed Session**: `{initial_session_id}`")
        header_lines.extend(["", "## Progress", ""])
        progress_file.write_text("\n".join(header_lines), encoding="utf-8", newline="\n")

        base_head = _get_git_head(cwd_path)
        events_fh = events_file.open("wb")
        stderr_fh = stderr_file.open("wb")
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(cwd_path),
                stdin=subprocess.PIPE,
                stdout=events_fh,
                stderr=stderr_fh,
                env=_build_child_env(),
                creationflags=_subprocess_creationflags(),
                start_new_session=(os.name != "nt"),
            )
        except Exception:
            events_fh.close()
            stderr_fh.close()
            raise

        # Feed UTF-8 prompt bytes via stdin ('-') and close immediately to prevent non-TTY hangs.
        prompt_bytes = prompt.encode("utf-8")

        def _feed_and_close_stdin() -> None:
            if proc.stdin is None:
                return
            try:
                proc.stdin.write(prompt_bytes)
                proc.stdin.flush()
            except (BrokenPipeError, OSError):
                pass
            finally:
                try:
                    proc.stdin.close()
                except OSError:
                    pass

        if len(prompt_bytes) <= 16384:
            _feed_and_close_stdin()
        else:
            writer = threading.Thread(target=_feed_and_close_stdin, daemon=True)
            writer.start()
            writer.join(timeout=0.25)

        now_mono = time.monotonic()
        job = JobState(
            job_id=job_id,
            mode=mode,
            cwd=cwd_path,
            job_dir=job_dir,
            prompt_file=prompt_file,
            events_file=events_file,
            stderr_file=stderr_file,
            progress_file=progress_file,
            report_file=report_file,
            meta_file=meta_file,
            command=cmd,
            selection=selection,
            process=proc,
            events_fh=events_fh,
            stderr_fh=stderr_fh,
            started_at=started_at,
            started_monotonic=now_mono,
            last_progress_monotonic=now_mono,
            session_id=initial_session_id,
            base_head=base_head,
        )
        job.write_meta()
        with self._lock:
            self._jobs[job_id] = job
        LOGGER.info("Started job %s (mode=%s, pid=%s, cwd=%s)", job_id, mode, proc.pid, cwd_path)
        return job

    def start_job(
        self,
        *,
        prompt: str,
        cwd: str = "",
        sandbox: str = "workspace-write",
        approval_policy: str = "never",
        model: str = "",
        reasoning_effort: str = "",
        worktree: bool = False,
        ephemeral: bool = False,
        skip_git_repo_check: bool = False,
        extra_config: list[str] | None = None,
    ) -> dict[str, Any]:
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        if sandbox not in VALID_SANDBOX_MODES:
            raise ValueError(f"sandbox must be one of {sorted(VALID_SANDBOX_MODES)}, got '{sandbox}'")
        if not self.schema_path.exists():
            raise FileNotFoundError(f"report_schema.json not found at {self.schema_path}")

        configs = [cfg.strip() for cfg in extra_config or [] if isinstance(cfg, str) and cfg.strip()]
        selection = _select_job_model(model, reasoning_effort, configs)
        cwd_path = self._resolve_cwd(cwd)
        base_cmd = _resolve_base_command()
        job_id, job_dir = self._create_job_dir(cwd_path)
        report_file = job_dir / "report.json"

        cmd: list[str] = [
            *base_cmd,
            "exec",
            "-C",
            str(cwd_path),
            "-s",
            sandbox,
            "--color",
            "never",
            "--json",
            "--output-schema",
            str(self.schema_path),
            "-o",
            str(report_file),
        ]
        if approval_policy:
            cmd.extend(["-c", f'approval_policy="{approval_policy}"'])
        if selection.cli_model:
            cmd.extend(["-m", selection.cli_model])
        if selection.cli_effort:
            cmd.extend(["-c", f"model_reasoning_effort={json.dumps(selection.cli_effort)}"])
        if worktree:
            cmd.append("--worktree")
        if ephemeral:
            cmd.append("--ephemeral")
        if skip_git_repo_check or not self._is_git_repo(cwd_path):
            cmd.append("--skip-git-repo-check")
        for cfg in configs:
            cmd.extend(["-c", cfg])
        cmd.append("-")

        job = self._spawn_job(
            mode="exec",
            cwd_path=cwd_path,
            prompt=prompt,
            cmd=cmd,
            job_id=job_id,
            job_dir=job_dir,
            report_file=report_file,
            selection=selection,
            sandbox_label=sandbox,
        )
        return {
            "job_id": job.job_id,
            "status": job.status,
            **selection.metadata(),
            "job_dir": str(job.job_dir),
            "progress_file": str(job.progress_file),
            "report_file": str(job.report_file),
            "events_file": str(job.events_file),
            "stderr_file": str(job.stderr_file),
            "pid": job.process.pid,
        }

    def resume_job(
        self,
        *,
        session_id: str,
        prompt: str,
        cwd: str = "",
        approval_policy: str = "never",
        model: str = "",
        reasoning_effort: str = "",
        skip_git_repo_check: bool = False,
        extra_config: list[str] | None = None,
    ) -> dict[str, Any]:
        if not isinstance(session_id, str) or not session_id.strip():
            raise ValueError("session_id must be a non-empty string")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("prompt must be a non-empty string")
        if not self.schema_path.exists():
            raise FileNotFoundError(f"report_schema.json not found at {self.schema_path}")

        configs = [cfg.strip() for cfg in extra_config or [] if isinstance(cfg, str) and cfg.strip()]
        selection = _select_job_model(model, reasoning_effort, configs)
        cwd_path = self._resolve_cwd(cwd)
        base_cmd = _resolve_base_command()
        job_id, job_dir = self._create_job_dir(cwd_path)
        report_file = job_dir / "report.json"
        sid = session_id.strip()

        # IMPORTANT: codex 0.174.0 `exec resume` does NOT accept -s/--sandbox,
        # -C/--cd, --approve-for-me, or --color. Working directory is passed via Popen(cwd=...).
        cmd: list[str] = [
            *base_cmd,
            "exec",
            "resume",
            "--json",
            "--output-schema",
            str(self.schema_path),
            "-o",
            str(report_file),
        ]
        if approval_policy:
            cmd.extend(["-c", f'approval_policy="{approval_policy}"'])
        if selection.cli_model:
            cmd.extend(["-m", selection.cli_model])
        if selection.cli_effort:
            cmd.extend(["-c", f"model_reasoning_effort={json.dumps(selection.cli_effort)}"])
        if skip_git_repo_check or not self._is_git_repo(cwd_path):
            cmd.append("--skip-git-repo-check")
        for cfg in configs:
            cmd.extend(["-c", cfg])
        cmd.extend([sid, "-"])

        job = self._spawn_job(
            mode="resume",
            cwd_path=cwd_path,
            prompt=prompt,
            cmd=cmd,
            job_id=job_id,
            job_dir=job_dir,
            report_file=report_file,
            selection=selection,
            initial_session_id=sid,
        )
        return {
            "job_id": job.job_id,
            "status": job.status,
            **selection.metadata(),
            "session_id": job.session_id,
            "job_dir": str(job.job_dir),
            "progress_file": str(job.progress_file),
            "report_file": str(job.report_file),
            "events_file": str(job.events_file),
            "stderr_file": str(job.stderr_file),
            "pid": job.process.pid,
        }

    def _get_job(self, job_id: str) -> JobState:
        with self._lock:
            job = self._jobs.get(job_id)
        if job is None:
            raise KeyError(f"Unknown job_id: {job_id}")
        return job

    def _append_progress_lines(self, job: JobState, lines: list[str]) -> None:
        if not lines:
            return
        try:
            with job.progress_file.open("a", encoding="utf-8", newline="\n") as fh:
                for line in lines:
                    fh.write(line + "\n")
        except OSError as exc:
            LOGGER.warning("Failed to append progress.md for %s: %s", job.job_id, exc)

    def _refresh_process_state(self, job: JobState) -> bool:
        """Check whether the subprocess has exited and finalize metadata. Returns True if finished."""
        if job.status != "running":
            return True
        rc = job.process.poll()
        if rc is None:
            return False
        job.exit_code = rc
        job.status = "completed" if rc == 0 else "failed"
        job.finished_at = _now_iso()
        job.finished_monotonic = time.monotonic()
        job.close_handles()
        if not job.completion_logged:
            self._append_progress_lines(
                job,
                [f"- [{_now_hms()}] [结束] status={job.status}, exit_code={rc}"],
            )
            job.completion_logged = True
        job.write_meta()
        return True

    def _drain_events(self, job: JobState, *, include_partial_tail: bool = False) -> list[dict[str, str]]:
        """Read only newly written JSONL lines since `job.events_offset`."""
        if not job.events_file.exists():
            return []
        try:
            with job.events_file.open("rb") as fh:
                fh.seek(job.events_offset)
                chunk = fh.read()
        except OSError:
            return []

        if not chunk:
            return []

        if include_partial_tail:
            consumed_bytes = len(chunk)
            complete_chunk = chunk
        else:
            last_nl = chunk.rfind(b"\n")
            if last_nl == -1:
                return []
            consumed_bytes = last_nl + 1
            complete_chunk = chunk[:consumed_bytes]

        job.events_offset += consumed_bytes
        text = complete_chunk.decode("utf-8", errors="replace")

        new_events: list[dict[str, str]] = []
        progress_lines: list[str] = []
        for raw_line in text.splitlines():
            sid, evt = _parse_codex_event(raw_line)
            if sid and not job.session_id:
                job.session_id = sid
                job.write_meta()
            if evt is not None:
                new_events.append(evt)
                progress_lines.append(f"- [{evt['timestamp']}] {evt['summary']}")

        if new_events:
            job.total_events += len(new_events)
            job.last_progress_monotonic = time.monotonic()
            self._append_progress_lines(job, progress_lines)

        return new_events

    def _load_report(self, job: JobState) -> dict[str, Any]:
        """Parse report.json; on failure include raw content and stderr tail."""
        stderr_tail = _read_tail(job.stderr_file)
        if not job.report_file.exists():
            return {
                "report": None,
                "report_parse_error": "report.json was not generated",
                "report_raw": "",
                "stderr_tail": stderr_tail,
            }

        try:
            raw_text = job.report_file.read_text(encoding="utf-8", errors="replace").strip()
        except OSError as exc:
            return {
                "report": None,
                "report_parse_error": f"Failed to read report.json: {exc}",
                "report_raw": "",
                "stderr_tail": stderr_tail,
            }

        if not raw_text:
            return {
                "report": None,
                "report_parse_error": "report.json is empty",
                "report_raw": "",
                "stderr_tail": stderr_tail,
            }

        try:
            parsed = json.loads(raw_text)
            result: dict[str, Any] = {"report": parsed}
            if job.exit_code not in (None, 0) and stderr_tail:
                result["stderr_tail"] = stderr_tail
            return result
        except json.JSONDecodeError as exc:
            return {
                "report": None,
                "report_parse_error": f"Invalid JSON in report.json: {exc}",
                "report_raw": raw_text[:4000],
                "stderr_tail": stderr_tail,
            }

    def _get_git_context(self, job: JobState) -> dict[str, Any]:
        if job.cached_git_context is None:
            job.cached_git_context = _collect_git_context(job.cwd, base_head=job.base_head)
            job.cached_git_diff_stat = job.cached_git_context["git_diff_stat"]
        return job.cached_git_context

    def wait_job(
        self,
        *,
        job_id: str,
        wait_seconds: float = 20.0,
        return_on_new_event: bool = True,
    ) -> dict[str, Any]:
        job = self._get_job(job_id)

        try:
            clamped_wait = max(1.0, min(25.0, float(wait_seconds)))
        except (TypeError, ValueError) as exc:
            raise ValueError(f"wait_seconds must be a number: {exc}") from exc

        coalesce_sec = float(os.environ.get("CODEX_COALESCE_SECONDS", "1.2"))
        coalesce_sec = max(0.0, min(5.0, coalesce_sec))
        poll_interval = 0.15

        deadline = time.monotonic() + clamped_wait
        collected_events: list[dict[str, str]] = []
        coalesce_deadline: float | None = None

        while True:
            finished = self._refresh_process_state(job)
            batch = self._drain_events(job, include_partial_tail=finished)
            if batch:
                collected_events.extend(batch)
                if return_on_new_event and coalesce_deadline is None and not finished:
                    coalesce_deadline = min(deadline, time.monotonic() + coalesce_sec)

            if finished:
                break

            now = time.monotonic()
            if coalesce_deadline is not None and now >= coalesce_deadline:
                break
            if now >= deadline:
                break

            target = min(deadline, coalesce_deadline) if coalesce_deadline is not None else deadline
            time.sleep(min(poll_interval, max(0.01, target - now)))

        payload: dict[str, Any] = {
            "job_id": job.job_id,
            "status": job.status,
            "has_new_progress": len(collected_events) > 0,
            "new_events": collected_events,
            "elapsed_seconds": job.elapsed_seconds(),
            "silent_seconds": job.silent_seconds(),
            "session_id": job.session_id,
            "progress_file": str(job.progress_file),
            "report_file": str(job.report_file),
        }

        if job.status != "running":
            payload["exit_code"] = job.exit_code
            payload.update(self._load_report(job))
            git_ctx = self._get_git_context(job)
            payload["git_diff_stat"] = git_ctx["git_diff_stat"]
            payload["git_diff_excerpt"] = git_ctx["git_diff_excerpt"]
            payload["git_diff_truncated"] = git_ctx["git_diff_truncated"]
            payload["untracked_files"] = git_ctx["untracked_files"]

        return payload

    def status_job(self, *, job_id: str) -> dict[str, Any]:
        """Non-blocking snapshot of job state without consuming codex_wait's event cursor."""
        job = self._get_job(job_id)
        self._refresh_process_state(job)
        unread_bytes = 0
        if job.events_file.exists():
            try:
                unread_bytes = max(0, job.events_file.stat().st_size - job.events_offset)
            except OSError:
                unread_bytes = 0
        result: dict[str, Any] = {
            "job_id": job.job_id,
            "mode": job.mode,
            "status": job.status,
            "pid": job.process.pid,
            "cwd": str(job.cwd),
            "session_id": job.session_id,
            "elapsed_seconds": job.elapsed_seconds(),
            "silent_seconds": job.silent_seconds(),
            "total_events_seen": job.total_events,
            "unread_event_bytes": unread_bytes,
            "progress_file": str(job.progress_file),
            "report_file": str(job.report_file),
            "started_at": job.started_at,
        }
        if job.status != "running":
            result["exit_code"] = job.exit_code
            result["finished_at"] = job.finished_at
            git_ctx = self._get_git_context(job)
            result["git_diff_stat"] = git_ctx["git_diff_stat"]
            result["git_diff_excerpt"] = git_ctx["git_diff_excerpt"]
            result["git_diff_truncated"] = git_ctx["git_diff_truncated"]
            result["untracked_files"] = git_ctx["untracked_files"]
        return result

    def list_jobs(self) -> dict[str, Any]:
        with self._lock:
            jobs = list(self._jobs.values())
        jobs.sort(key=lambda j: j.started_monotonic, reverse=True)
        items: list[dict[str, Any]] = []
        for job in jobs:
            self._refresh_process_state(job)
            items.append(
                {
                    "job_id": job.job_id,
                    "mode": job.mode,
                    "status": job.status,
                    "cwd": str(job.cwd),
                    "session_id": job.session_id,
                    "elapsed_seconds": job.elapsed_seconds(),
                    "silent_seconds": job.silent_seconds(),
                    "started_at": job.started_at,
                    "exit_code": job.exit_code,
                    "progress_file": str(job.progress_file),
                }
            )
        return {"jobs": items, "count": len(items)}

    def cancel_job(self, *, job_id: str) -> dict[str, Any]:
        job = self._get_job(job_id)
        was_running = not self._refresh_process_state(job)
        killed_pid: int | None = None
        if was_running:
            killed_pid = job.process.pid
            _kill_process_tree(job.process.pid)
            try:
                job.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try:
                    job.process.kill()
                    job.process.wait(timeout=2)
                except Exception:
                    pass
            job.exit_code = job.process.poll()
            job.status = "cancelled"
            job.finished_at = _now_iso()
            job.finished_monotonic = time.monotonic()
            job.close_handles()
            if not job.completion_logged:
                self._append_progress_lines(
                    job,
                    [f"- [{_now_hms()}] [已取消] killed_pid={killed_pid}"],
                )
                job.completion_logged = True
            job.write_meta()
            LOGGER.info("Cancelled job %s (pid=%s)", job.job_id, killed_pid)

        return {
            "job_id": job.job_id,
            "status": job.status,
            "was_running": was_running,
            "killed_pid": killed_pid,
            "exit_code": job.exit_code,
            "progress_file": str(job.progress_file),
        }

    def cleanup_all(self) -> None:
        """Kill all running Codex child process trees on MCP server shutdown / stdin EOF."""
        with self._lock:
            jobs = list(self._jobs.values())
        for job in jobs:
            try:
                if job.status == "running" and job.process.poll() is None:
                    LOGGER.info("Cleaning up running job %s (pid=%s) on shutdown", job.job_id, job.process.pid)
                    self.cancel_job(job_id=job.job_id)
                else:
                    job.close_handles()
            except Exception as exc:
                LOGGER.warning("Cleanup error for job %s: %s", job.job_id, exc)


TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "name": "codex_start",
        "description": (
            "Start an asynchronous OpenAI Codex CLI task (`codex.exe exec`) in the background and return a job_id immediately. "
            "Prompt is passed via UTF-8 prompt.txt + stdin ('-') to preserve Chinese/Unicode safely on Windows."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "Structured task brief for Codex (goals, file pointers, constraints, verification commands).",
                },
                "cwd": {
                    "type": "string",
                    "description": "Absolute working directory path for the task (defaults to CODEX_DEFAULT_CWD).",
                },
                "sandbox": {
                    "type": "string",
                    "enum": ["read-only", "workspace-write", "danger-full-access"],
                    "default": "workspace-write",
                    "description": "Codex sandbox mode. Defaults to 'workspace-write'.",
                },
                "approval_policy": {
                    "type": "string",
                    "default": "never",
                    "description": "Passed as `-c approval_policy=\"<val>\"`. Defaults to 'never' so headless exec does not silently reject approvals.",
                },
                "model": {
                    "type": "string",
                    "default": "",
                    "description": "Optional Codex model override (-m).",
                },
                "reasoning_effort": {
                    "type": "string",
                    "default": "",
                    "description": "Optional reasoning effort override (-c model_reasoning_effort=\"<val>\").",
                },
                "worktree": {
                    "type": "boolean",
                    "default": False,
                    "description": "Run in a new managed Git worktree (--worktree) for parallel isolation.",
                },
                "ephemeral": {
                    "type": "boolean",
                    "default": False,
                    "description": "Run without persisting session files to disk (--ephemeral).",
                },
                "skip_git_repo_check": {
                    "type": "boolean",
                    "default": False,
                    "description": "Allow running outside a Git repository (--skip-git-repo-check).",
                },
                "extra_config": {
                    "type": "array",
                    "items": {"type": "string"},
                    "default": [],
                    "description": "Optional extra `-c key=value` overrides.",
                },
            },
            "required": ["prompt", "cwd"],
        },
    },
    {
        "name": "codex_wait",
        "description": (
            "Wait up to 1..25 seconds for incremental progress or completion of a Codex job. "
            "Reads only new JSONL events since the previous poll, updates progress.md, and reports `has_new_progress` and `silent_seconds`. "
            "On terminal states, also returns `git_diff_stat`, `git_diff_excerpt` (up to 8,000 chars), `git_diff_truncated`, and `untracked_files`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Job ID returned by codex_start or codex_resume.",
                },
                "wait_seconds": {
                    "type": "number",
                    "default": 20,
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Max seconds to wait (clamped to 1..25 to stay safely below MCP timeouts).",
                },
                "return_on_new_event": {
                    "type": "boolean",
                    "default": True,
                    "description": "If true, return early after a short coalescing window (~1.2s) once substantive new progress arrives.",
                },
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "codex_resume",
        "description": (
            "Resume a previous Codex session (`codex.exe exec resume`) asynchronously for follow-up fixes or review feedback. "
            "Compatible with Codex 0.174.0 (switches cwd via subprocess, omits unsupported -s/-C/--approve-for-me/--color flags)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "session_id": {
                    "type": "string",
                    "description": "Session / thread ID returned by an earlier Codex job.",
                },
                "prompt": {
                    "type": "string",
                    "description": "Follow-up or rework instructions for Codex.",
                },
                "cwd": {
                    "type": "string",
                    "description": "Absolute working directory path (passed via subprocess cwd).",
                },
                "approval_policy": {
                    "type": "string",
                    "default": "never",
                    "description": "Passed as `-c approval_policy=\"<val>\"`. Defaults to 'never'.",
                },
                "model": {
                    "type": "string",
                    "default": "",
                    "description": "Optional model override (-m).",
                },
                "reasoning_effort": {
                    "type": "string",
                    "default": "",
                    "description": "Optional reasoning effort override (-c model_reasoning_effort=\"<val>\").",
                },
                "skip_git_repo_check": {
                    "type": "boolean",
                    "default": False,
                    "description": "Pass --skip-git-repo-check if needed.",
                },
                "extra_config": {
                    "type": "array",
                    "items": {"type": "string"},
                    "default": [],
                    "description": "Optional extra `-c key=value` overrides.",
                },
            },
            "required": ["session_id", "prompt", "cwd"],
        },
    },
    {
        "name": "codex_status",
        "description": (
            "Return a non-blocking status snapshot of a Codex job without advancing codex_wait's event cursor. "
            "On terminal states, also includes `git_diff_stat`, `git_diff_excerpt`, `git_diff_truncated`, and `untracked_files`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Job ID to inspect.",
                }
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "codex_list_jobs",
        "description": "List all Codex jobs created in this MCP server session (newest first).",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
    {
        "name": "codex_cancel",
        "description": "Cancel a running Codex job and terminate its entire process tree cleanly (Windows taskkill /T /F).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Job ID to cancel.",
                }
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "codex_list_models",
        "description": "Read the model catalog, Codex config defaults, orchestrator preferences and effective values.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "codex_set_defaults",
        "description": (
            "Update shared orchestrator preferences. Use an empty string to follow Codex config "
            "for that field, or omit both fields to reset both."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "model": {"type": "string", "default": "", "description": "Model slug."},
                "reasoning_effort": {"type": "string", "default": "", "description": "Supported reasoning effort."},
            },
        },
    },
]


class StdioMcpServer:
    """Zero-dependency MCP JSON-RPC 2.0 server over stdio."""

    def __init__(self, manager: CodexJobManager) -> None:
        self.manager = manager
        self.framing = "jsonl"  # auto-switches to "content-length" if client sends LSP headers

    def _read_message(self, stdin_buf: Any) -> tuple[dict[str, Any] | None, bool]:
        """Read one JSON-RPC message from stdin_buf.

        Returns:
          (parsed_dict_or_None, is_eof)
        """
        while True:
            raw_line = stdin_buf.readline()
            if not raw_line:
                return None, True
            stripped = raw_line.strip()
            if not stripped:
                continue

            if stripped.startswith(b"{") or stripped.startswith(b"["):
                self.framing = "jsonl"
                try:
                    return json.loads(stripped.decode("utf-8")), False
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    return {"__parse_error__": str(exc)}, False

            # Content-Length header framing fallback
            headers: dict[str, str] = {}
            header_line = raw_line.decode("ascii", errors="replace").strip()
            if ":" in header_line:
                k, v = header_line.split(":", 1)
                headers[k.strip().lower()] = v.strip()

            while True:
                next_line = stdin_buf.readline()
                if not next_line:
                    return None, True
                if next_line in (b"\r\n", b"\n"):
                    break
                decoded = next_line.decode("ascii", errors="replace").strip()
                if ":" in decoded:
                    k, v = decoded.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            if "content-length" not in headers:
                return {"__parse_error__": f"Unsupported header without Content-Length: {headers}"}, False

            try:
                length = int(headers["content-length"])
            except ValueError as exc:
                return {"__parse_error__": f"Invalid Content-Length: {exc}"}, False
            if length <= 0 or length > 16 * 1024 * 1024:
                return {"__parse_error__": f"Content-Length out of bounds: {length}"}, False

            body = stdin_buf.read(length)
            if len(body) < length:
                return None, True
            self.framing = "content-length"
            try:
                parsed_body = json.loads(body.decode("utf-8"))
                if not isinstance(parsed_body, dict):
                    return {"__invalid_request__": "JSON-RPC message must be an object"}, False
                return parsed_body, False
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                return {"__parse_error__": str(exc)}, False

    def _write_message(self, stdout_buf: Any, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if self.framing == "content-length":
            header = f"Content-Length: {len(data)}\r\n\r\n".encode("ascii")
            stdout_buf.write(header)
            stdout_buf.write(data)
        else:
            stdout_buf.write(data)
            stdout_buf.write(b"\n")
        stdout_buf.flush()

    def _dispatch_tool(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "codex_list_models":
            return _model_state()[0]
        if name == "codex_set_defaults":
            return _save_model_prefs(args or {"model": "", "reasoning_effort": ""})
        if name == "codex_start":
            return self.manager.start_job(
                prompt=args.get("prompt", ""),
                cwd=args.get("cwd", ""),
                sandbox=args.get("sandbox", "workspace-write"),
                approval_policy=args.get("approval_policy", "never"),
                model=args.get("model", ""),
                reasoning_effort=args.get("reasoning_effort", ""),
                worktree=bool(args.get("worktree", False)),
                ephemeral=bool(args.get("ephemeral", False)),
                skip_git_repo_check=bool(args.get("skip_git_repo_check", False)),
                extra_config=args.get("extra_config") or [],
            )
        if name == "codex_wait":
            return self.manager.wait_job(
                job_id=args.get("job_id", ""),
                wait_seconds=args.get("wait_seconds", 20),
                return_on_new_event=bool(args.get("return_on_new_event", True)),
            )
        if name == "codex_resume":
            return self.manager.resume_job(
                session_id=args.get("session_id", ""),
                prompt=args.get("prompt", ""),
                cwd=args.get("cwd", ""),
                approval_policy=args.get("approval_policy", "never"),
                model=args.get("model", ""),
                reasoning_effort=args.get("reasoning_effort", ""),
                skip_git_repo_check=bool(args.get("skip_git_repo_check", False)),
                extra_config=args.get("extra_config") or [],
            )
        if name == "codex_status":
            return self.manager.status_job(job_id=args.get("job_id", ""))
        if name == "codex_list_jobs":
            return self.manager.list_jobs()
        if name == "codex_cancel":
            return self.manager.cancel_job(job_id=args.get("job_id", ""))
        raise LookupError(f"Unknown tool: {name}")

    def handle_request(self, msg: Any) -> dict[str, Any] | None:
        if not isinstance(msg, dict):
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32600, "message": "Invalid Request: JSON-RPC message must be an object"},
            }
        if "__parse_error__" in msg:
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {msg['__parse_error__']}"},
            }
        if "__invalid_request__" in msg:
            return {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32600, "message": f"Invalid Request: {msg['__invalid_request__']}"},
            }

        method = msg.get("method")
        req_id = msg.get("id")
        is_notification = "id" not in msg
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}

        if not isinstance(method, str):
            if is_notification:
                return None
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32600, "message": "Invalid Request: missing method"},
            }

        if method == "notifications/initialized" or method.startswith("notifications/"):
            return None

        if method == "initialize":
            client_version = params.get("protocolVersion")
            negotiated = (
                client_version
                if isinstance(client_version, str) and client_version.strip()
                else DEFAULT_PROTOCOL_VERSION
            )
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": negotiated,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
                },
            }

        if method == "ping":
            return {"jsonrpc": "2.0", "id": req_id, "result": {}}

        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOL_DEFINITIONS}}

        if method == "resources/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}

        if method == "prompts/list":
            return {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": []}}

        if method == "tools/call":
            tool_name = params.get("name")
            arguments = params.get("arguments")
            if not isinstance(tool_name, str) or not tool_name:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Invalid params: missing tool name"},
                }
            if arguments is None:
                arguments = {}
            if not isinstance(arguments, dict):
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Invalid params: arguments must be an object"},
                }
            try:
                result = self._dispatch_tool(tool_name, arguments)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(result, ensure_ascii=False, indent=2),
                            }
                        ],
                        "isError": False,
                    },
                }
            except LookupError as exc:
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": str(exc)},
                }
            except Exception as exc:
                LOGGER.warning("Tool '%s' failed: %s", tool_name, exc)
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps({"error": str(exc)}, ensure_ascii=False),
                            }
                        ],
                        "isError": True,
                    },
                }

        if is_notification:
            return None
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }

    def serve_forever(self) -> None:
        stdin_buf = sys.stdin.buffer
        stdout_buf = sys.stdout.buffer
        LOGGER.info("%s v%s ready on stdio", SERVER_NAME, SERVER_VERSION)
        try:
            while True:
                msg, is_eof = self._read_message(stdin_buf)
                if is_eof:
                    LOGGER.info("stdin EOF received; shutting down")
                    break
                if msg is None:
                    continue
                try:
                    response = self.handle_request(msg)
                except Exception as exc:  # pragma: no cover - defensive boundary
                    LOGGER.warning("Unhandled request error: %s", exc)
                    response = {
                        "jsonrpc": "2.0",
                        "id": msg.get("id") if isinstance(msg, dict) else None,
                        "error": {"code": -32603, "message": f"Internal error: {exc}"},
                    }
                if response is not None:
                    self._write_message(stdout_buf, response)
        except KeyboardInterrupt:
            LOGGER.info("Interrupted; shutting down")
        finally:
            self.manager.cleanup_all()


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    manager = CodexJobManager()
    atexit.register(manager.cleanup_all)

    def _handle_signal(signum: int, _frame: Any) -> None:
        LOGGER.info("Signal %s received; cleaning up jobs", signum)
        manager.cleanup_all()
        raise SystemExit(0)

    for sig_name in ("SIGTERM", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _handle_signal)
            except (OSError, ValueError):
                pass

    server = StdioMcpServer(manager)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
