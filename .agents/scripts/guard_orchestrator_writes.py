#!/usr/bin/env python3
"""Antigravity PreToolUse hook: optional strict guard for workspace code/config writes.

Default behavior (command-first mode):
  - Allows Antigravity/Gemini to read and write workspace files directly without blocking.

Optional strict mode (activated ONLY when env var `ENFORCE_ORCHESTRATOR_STRICT` is truthy
OR `<workspace_root>/.codex/strict_mode.lock` exists):
  - Allows writes to:
      * Files outside all active workspace roots (e.g. Antigravity brain/artifact/scratch)
      * Files inside `artifactDirectoryPath` from the hook payload
      * Whitelisted root docs/files: GEMINI.md, AGENTS.md, README.md, .gitignore
      * Whitelisted directories: docs/, .agents/, .codex/
      * Any Markdown planning/documentation file (*.md)
      * Any write when escape-hatch env var ALLOW_ORCHESTRATOR_DIRECT_WRITE is truthy
  - Denies all other in-workspace file writes (business code, tests, configs) with exit 0
    and Antigravity camelCase protojson: {"decision": "deny", "reason": "..."}.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any
from urllib.parse import unquote

BYPASS_ENV_VAR = "ALLOW_ORCHESTRATOR_DIRECT_WRITE"
STRICT_MODE_ENV_VAR = "ENFORCE_ORCHESTRATOR_STRICT"
STRICT_MODE_LOCK_PARTS = (".codex", "strict_mode.lock")
TRUTHY_VALUES = {"1", "true", "yes", "on"}

GUARDED_WRITE_TOOLS = frozenset(
    {
        "edit_file",
        "write_file",
        "write_to_file",
        "replace_file_content",
        "multi_replace_file_content",
    }
)

WHITELIST_ROOT_FILES = frozenset(
    {
        "gemini.md",
        "agents.md",
        "readme.md",
        ".gitignore",
    }
)

WHITELIST_DIRS = frozenset(
    {
        ".agents",
        ".codex",
        "docs",
    }
)

SINGLE_PATH_KEYS = (
    "path",
    "targetfile",
    "target_file",
    "filepath",
    "file_path",
    "absolutepath",
    "absolute_path",
    "file",
    "filename",
    "destination",
)

MULTI_PATH_KEYS = (
    "paths",
    "targetfiles",
    "target_files",
    "files",
)


def is_bypass_enabled(env: dict[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    val = str(source.get(BYPASS_ENV_VAR, "")).strip().lower()
    return val in TRUTHY_VALUES


def is_strict_env_enabled(env: dict[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    val = str(source.get(STRICT_MODE_ENV_VAR, "")).strip().lower()
    return val in TRUTHY_VALUES


def is_strict_lock_present(repo_root: str) -> bool:
    if not repo_root:
        return False
    lock_path = Path(repo_root).joinpath(*STRICT_MODE_LOCK_PARTS)
    try:
        return lock_path.exists()
    except OSError:
        return False


def extract_tool_name(payload: dict[str, Any]) -> str:
    tool_call = payload.get("toolCall")
    if isinstance(tool_call, dict):
        name = tool_call.get("name")
        if isinstance(name, str) and name.strip():
            return name.strip()

    for key in ("toolName", "tool_name", "name"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()

    return ""


def extract_tool_args(payload: dict[str, Any]) -> dict[str, Any]:
    candidates: list[Any] = []
    tool_call = payload.get("toolCall")
    if isinstance(tool_call, dict) and "args" in tool_call:
        candidates.append(tool_call.get("args"))

    for key in ("toolInput", "tool_input", "args", "arguments", "input"):
        if key in payload:
            candidates.append(payload.get(key))

    for candidate in candidates:
        if isinstance(candidate, dict):
            return candidate
        if isinstance(candidate, str) and candidate.strip():
            try:
                parsed = json.loads(candidate)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                continue

    return {}


def _clean_raw_path(raw: str) -> str:
    cleaned = raw.strip().strip('"').strip("'")
    if cleaned.lower().startswith("file:///"):
        rest = unquote(cleaned[8:])
        if os.name != "nt" and not rest.startswith("/"):
            rest = "/" + rest
        cleaned = rest
    elif cleaned.lower().startswith("file://"):
        cleaned = unquote(cleaned[7:])
    return cleaned


def extract_target_paths(args: dict[str, Any]) -> list[str]:
    if not isinstance(args, dict):
        return []

    lower_map: dict[str, Any] = {
        str(k).lower(): v for k, v in args.items() if isinstance(k, str)
    }

    found: list[str] = []
    for key in SINGLE_PATH_KEYS:
        val = lower_map.get(key)
        if isinstance(val, str) and val.strip():
            cleaned = _clean_raw_path(val)
            if cleaned and cleaned not in found:
                found.append(cleaned)

    for key in MULTI_PATH_KEYS:
        val = lower_map.get(key)
        if isinstance(val, list):
            for item in val:
                if isinstance(item, str) and item.strip():
                    cleaned = _clean_raw_path(item)
                    if cleaned and cleaned not in found:
                        found.append(cleaned)

    return found


def normalize_path(raw_path: str, base_dir: str | None = None) -> str:
    cleaned = _clean_raw_path(raw_path)
    # Normalize slashes so relative/absolute detection behaves uniformly on Windows.
    cleaned = cleaned.replace("/", os.sep)
    if not os.path.isabs(cleaned) and base_dir:
        cleaned = os.path.join(base_dir.replace("/", os.sep), cleaned)
    resolved = os.path.realpath(os.path.abspath(cleaned))
    return os.path.normcase(os.path.normpath(resolved))


def is_subpath(target_norm: str, root_norm: str) -> bool:
    try:
        return os.path.commonpath([target_norm, root_norm]) == root_norm
    except ValueError:
        # Different drives on Windows (e.g. C:\ vs D:\)
        return False


def is_whitelisted_relative_path(rel_path: str) -> bool:
    norm_rel = rel_path.replace("\\", "/").strip("/")
    if not norm_rel or norm_rel == ".":
        return False

    parts = [p.lower() for p in norm_rel.split("/") if p and p != "."]
    if not parts:
        return False

    if len(parts) == 1 and parts[0] in WHITELIST_ROOT_FILES:
        return True

    if parts[0] in WHITELIST_DIRS:
        return True

    if parts[-1].endswith(".md"):
        return True

    return False


def _default_repo_root() -> str:
    # <repo>/.agents/scripts/guard_orchestrator_writes.py -> <repo>
    return str(Path(__file__).resolve().parents[2])


def _extract_workspace_roots(
    payload: dict[str, Any], default_repo_root: str | None
) -> list[str]:
    roots: list[str] = []
    ws_paths = payload.get("workspacePaths")
    if isinstance(ws_paths, list):
        for item in ws_paths:
            if isinstance(item, str) and item.strip():
                roots.append(normalize_path(item))

    if not roots:
        cwd = payload.get("cwd")
        if isinstance(cwd, str) and cwd.strip():
            roots.append(normalize_path(cwd))

    if not roots:
        fallback = default_repo_root or _default_repo_root()
        roots.append(normalize_path(fallback))

    return roots


def _build_deny_reason(
    rel_path: str,
    tool_name: str,
    *,
    strict_by_env: bool = False,
    strict_by_lock: bool = False,
) -> str:
    rel_posix = rel_path.replace("\\", "/")
    triggers: list[str] = []
    if strict_by_env:
        triggers.append(f"环境变量 {STRICT_MODE_ENV_VAR}=1")
    if strict_by_lock:
        triggers.append(".codex/strict_mode.lock")
    trigger_desc = " / ".join(triggers) if triggers else "严格模式"
    return (
        f"严格模式硬拦截（触发源：{trigger_desc}）：禁止 Antigravity/Gemini 总控层直接通过 "
        f"`{tool_name or 'write_tool'}` 修改工作区代码/配置文件 `{rel_posix}`。"
        "请编译结构化任务书并调用 `codex_start`（新任务）或 `codex_resume`（返工）"
        "委派给 OpenAI Codex 执行。"
        "（严格模式下仅工作区外 artifact、GEMINI.md、AGENTS.md、README.md、.gitignore、"
        "docs/、.agents/、.codex/ 与 *.md 规划文档允许直接写入；"
        f"如需恢复默认放行模式，请取消 {STRICT_MODE_ENV_VAR} 并移除 .codex/strict_mode.lock，"
        f"或临时设置逃生阀 {BYPASS_ENV_VAR}=1。）"
    )


def evaluate_hook(
    payload: Any,
    env: dict[str, str] | None = None,
    default_repo_root: str | None = None,
) -> dict[str, str]:
    if is_bypass_enabled(env):
        return {
            "decision": "allow",
            "reason": f"Bypassed via {BYPASS_ENV_VAR} environment variable.",
        }

    if not isinstance(payload, dict):
        return {
            "decision": "allow",
            "reason": "Ignored non-object hook payload (fail-open).",
        }

    tool_name = extract_tool_name(payload)
    tool_name_lower = tool_name.lower()
    if tool_name_lower and tool_name_lower not in GUARDED_WRITE_TOOLS:
        return {"decision": "allow"}

    args = extract_tool_args(payload)
    target_paths = extract_target_paths(args)
    if not target_paths:
        return {
            "decision": "allow",
            "reason": "No target file path detected in hook payload (fail-open).",
        }

    workspace_roots = _extract_workspace_roots(payload, default_repo_root)
    cwd = payload.get("cwd")
    base_dir = (
        cwd.strip()
        if isinstance(cwd, str) and cwd.strip()
        else (workspace_roots[0] if workspace_roots else None)
    )

    artifact_dir_raw = payload.get("artifactDirectoryPath")
    artifact_dir_norm = (
        normalize_path(artifact_dir_raw)
        if isinstance(artifact_dir_raw, str) and artifact_dir_raw.strip()
        else None
    )

    strict_by_env = is_strict_env_enabled(env)

    for raw_path in target_paths:
        target_norm = normalize_path(raw_path, base_dir=base_dir)

        # Always allow writes to Antigravity artifact/brain/scratch directories.
        if artifact_dir_norm and is_subpath(target_norm, artifact_dir_norm):
            continue

        matched_root = None
        for root in workspace_roots:
            if is_subpath(target_norm, root):
                matched_root = root
                break

        if matched_root is None:
            # Outside workspace -> allowed.
            continue

        strict_by_lock = is_strict_lock_present(matched_root)
        if not (strict_by_env or strict_by_lock):
            # Default command-first mode: allow direct workspace writes.
            continue

        rel_path = os.path.relpath(target_norm, matched_root)
        if not is_whitelisted_relative_path(rel_path):
            return {
                "decision": "deny",
                "reason": _build_deny_reason(
                    rel_path,
                    tool_name,
                    strict_by_env=strict_by_env,
                    strict_by_lock=strict_by_lock,
                ),
            }

    return {"decision": "allow"}


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")

    raw = sys.stdin.read()
    if not raw or not raw.strip():
        result = {
            "decision": "allow",
            "reason": "Empty hook stdin payload (fail-open).",
        }
    else:
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as exc:
            sys.stderr.write(f"[guard_orchestrator_writes] Invalid JSON stdin: {exc}\n")
            result = {
                "decision": "allow",
                "reason": "Malformed JSON hook payload (fail-open).",
            }
        else:
            try:
                result = evaluate_hook(payload)
            except Exception as exc:  # pragma: no cover - defensive fail-open
                sys.stderr.write(f"[guard_orchestrator_writes] Unexpected error: {exc}\n")
                result = {
                    "decision": "allow",
                    "reason": "Unexpected hook evaluation error (fail-open).",
                }

    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
