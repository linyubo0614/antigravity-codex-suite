"""Install the Codex Orchestrator plugin from a workspace checkout."""

import argparse
import ast
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile


PLUGIN = "codex-orchestrator"
BRIDGE = "codex-orchestrator-bridge"
SIDECAR = Path("sidecars", "codex_history")
RUNTIME_FILES = (
    "sidecar.json", "package.json", "jobs_reader.mjs", "main.mjs", "index.html", "app.js", "styles.css",
)
MANIFEST_KEYS = {
    "name", "description", "logo", "suggestedPrompts", "displayName", "version",
    "author", "homepage", "repository", "disabled",
}
NPM_CODEX = Path(
    "npm", "node_modules", "@openai", "codex", "node_modules", "@openai",
    "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe",
)
GLOBAL_RULES = """# Antigravity / Gemini 调度规则

## 任务路由与 Swarm 触发规则

- **审查请求优先匹配**：只在代码审查语境按 codex-orchestrator 技能处理。普通审查由 Gemini 只读检查，“让 GPT 看看”用只读 codex_review_diff，“双模型审查”独立复核，“严格审查”额外传 strict=true。“再检查一遍”按上次模式复查。审查不写文件。
- **审查后续**：“修复第一个问题 / 全部修复”先核对本会话最新报告、编号、仓库与 Diff 指纹，再按范围修复。不明确时先询问。“撤销刚才的修改”仅做回滚预检，确认后再执行。
- 用户明确提及 Swarm、团队或多个 Codex 并行分工时，尽量采用 `codex_swarm_create` 拆分子任务（如多模块并行或“编码 + 单测/审查”分工）在独立 Git Worktree + 共享留言板下协作。
- 用户明确要求交给 GPT 或 Codex（但未提 Swarm）时：小中型任务直接用单个 `codex_start`（默认不开 Swarm）；大型可并行任务先用 `ask_question` 询问使用「Codex Swarm 多人并行」还是「单个 Codex 执行」。
- 用户未指定执行者且任务复杂或重要时，用 `ask_question` 提供「Codex Swarm 团队并行（若可拆分）/ 单个 Codex 执行 / Gemini 直接完成」供用户选择，按拍板执行，绝不擅自私开 Swarm。
- 常规开发、问答和小中型修改默认由 Gemini 直接完成，默认不启用 Swarm。

## 派单与验收

- 按本次用户口令 > 面板或共享偏好 > Codex `config.toml` 选择模型和推理强度，使用 `codex_list_models` 查询并用 `codex_set_defaults` 设置共享默认值。

- 任务书写明目标、文件指针、允许改动范围和验收命令。纯问答使用 `read-only`，编码使用 `workspace-write`。
- 派发 Windows 任务时，要求含中文或其他非 ASCII 字符的命令输出使用 Python 直接写 UTF-8 字节或经确认输出 UTF-8 的命令，避免用 PowerShell 5.1 的 `Get-Content` 直接打印。
- 派单后告知用户任务编号与目标，用 `codex_wait` 跟进。有实质变化时简要说明进展。
- 先核对退出码、结构化报告和实际执行的验收命令，再阅读真实 diff 和新增文件。发现缺陷时，用 `codex_resume` 指明位置和重验要求。

## 交付讲解

严禁照抄 Codex 的 JSON、摘要或英文日志。先理解改动，再用自然中文讲清四件事：

1. 一句话交代完成了什么和当前结果。
2. 解释核心改动及其原理。
3. 说明实测结果和仍影响使用的边界。
4. 交代下一步及需要用户决定的事项。
"""


def read_text(file: Path) -> str:
    return file.read_text(encoding="utf-8")


def as_json(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def executable(value: str) -> Path | None:
    candidate = Path(value).expanduser()
    if candidate.is_file() and (os.name == "nt" or os.access(candidate, os.X_OK)):
        return Path(os.path.abspath(candidate))
    found = shutil.which(value)
    return Path(os.path.abspath(found)) if found else None


def detect_python(override: str | None) -> Path:
    found = executable(override or sys.executable)
    if found is None:
        raise ValueError("找不到 Python 可执行文件。请用 --python-exe 指定本机路径。")
    # Keep a virtual environment's launcher path even if it is a symlink.
    return found


def detect_codex(override: str | None) -> Path:
    if override:
        found = executable(override)
        if found is not None:
            return found
        raise ValueError(f"找不到 --codex-exe 指定的可执行文件 {override!r}。")
    configured = os.environ.get("CODEX_EXE_PATH", "").strip()
    if configured and (found := executable(configured)):
        return found
    appdata = os.environ.get("APPDATA")
    if os.name == "nt" and appdata and (found := executable(str(Path(appdata) / NPM_CODEX))):
        return found
    for name in ("codex.exe", "codex"):
        if found := shutil.which(name):
            return Path(os.path.abspath(found))
    raise ValueError("找不到 Codex 可执行文件。请安装 Codex 或用 --codex-exe 指定本机路径。")


def configure_mcp(file: Path, python: Path, codex: Path, cwd: Path, global_target: bool) -> str:
    config = {} if global_target or not file.exists() else json.loads(read_text(file))
    servers = config.setdefault("mcpServers", {})
    server = servers.setdefault(BRIDGE, {})
    server.update(command=str(python), args=["-u", str(file.parent / "server" / "codex_async_mcp.py")])
    env = server.setdefault("env", {})
    env.update(PYTHONUTF8="1", PYTHONIOENCODING="utf-8", CODEX_EXE_PATH=str(codex), CODEX_DEFAULT_CWD=str(cwd))
    if global_target:
        env["CODEX_JOBS_ROOT"] = str(Path.home() / ".codex" / "orchestrator_jobs")
    return as_json(config)


def portable_server(source: str) -> str:
    """Replace the legacy Windows fallback in the installed copy only."""
    for node in ast.parse(source).body:
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "DEFAULT_CODEX_EXE" for target in node.targets
        ):
            lines = source.splitlines(keepends=True)
            lines[node.lineno - 1:node.end_lineno] = ['DEFAULT_CODEX_EXE = "codex"\n']
            return "".join(lines)
    return source


def portable_skill(source: str) -> str:
    source = source.replace(
        "遵循 `GEMINI.md` 的", "遵循插件内 `rules/AGENTS.md` 的",
    )
    return re.sub(r"（例如 `[A-Za-z]:[^\x60]+`）", "", source)


def platform_node_command(override: str | None = None) -> str:
    if override and override.strip():
        return override.strip()
    return "node.exe" if os.name == "nt" else "node"


def adapt_sidecar_json(source: str, node_cmd: str) -> str:
    data = json.loads(source)
    if data.get("command") == node_cmd:
        return source
    data["command"] = node_cmd
    return as_json(data)


def assert_within_root(target: Path, root: Path) -> None:
    root_resolved = root.resolve()
    current = target.parent
    checked: list[Path] = []
    while True:
        checked.append(current)
        if current == root or current == current.parent:
            break
        current = current.parent
    for ancestor in reversed(checked):
        if ancestor.exists() and ancestor.is_symlink():
            raise ValueError(f"Refusing to traverse symlink inside install root: {ancestor}")
    if target.exists() and target.is_symlink():
        raise ValueError(f"Refusing to overwrite symlink target: {target}")
    resolved_parent = target.parent.resolve()
    try:
        resolved_parent.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f"Target escapes install root ({root_resolved}): {target}") from exc


def build_plan(args: argparse.Namespace, root: Path) -> dict[Path, str]:
    workspace = root / ".agents" / "plugins" / PLUGIN
    ui = root / "codex-history-ui"
    include_history_ui = not getattr(args, "without_history_ui", False)
    node_cmd = platform_node_command(getattr(args, "node_command", None))
    manifest = json.loads(read_text(workspace / "plugin.json"))
    manifest = {key: value for key, value in manifest.items() if key in MANIFEST_KEYS}
    manifest["logo"] = "assets/logo.svg"
    shared: dict[Path, str] = {
        Path("plugin.json"): as_json(manifest),
        Path("assets", "logo.svg"): read_text(ui / "assets" / "logo.svg"),
    }
    if include_history_ui:
        for file in RUNTIME_FILES:
            raw = read_text(ui / SIDECAR / file)
            if file == "sidecar.json":
                raw = adapt_sidecar_json(raw, node_cmd)
            shared[SIDECAR / file] = raw
    plan = {}
    workspace_mcp = workspace / "mcp_config.json"
    install_workspace = args.target in {"workspace", "all"}
    install_global = args.target in {"global", "all"}
    refresh_workspace = install_workspace and (args.refresh_mcp or not workspace_mcp.exists())
    if install_global or refresh_workspace:
        python = detect_python(args.python_exe)
        codex = detect_codex(args.codex_exe)
    if install_workspace:
        plan.update({workspace / file: text for file, text in shared.items()})
        if refresh_workspace:
            plan[workspace_mcp] = configure_mcp(workspace_mcp, python, codex, root, False)
    if install_global:
        default_dest = Path.home() / ".gemini" / "config" / "plugins" / PLUGIN
        dest = (args.dest or default_dest).expanduser().resolve()
        server = Path("server", "codex_async_mcp.py")
        schema = Path("server", "report_schema.json")
        skill = Path("skills", PLUGIN, "SKILL.md")
        plan.update({dest / file: text for file, text in shared.items()})
        plan[dest / server] = portable_server(read_text(workspace / server))
        swarm_board = Path("server", "swarm_board.py")
        if (workspace / swarm_board).is_file():
            plan[dest / swarm_board] = read_text(workspace / swarm_board)
        plan[dest / schema] = read_text(workspace / schema)
        plan[dest / skill] = portable_skill(read_text(workspace / skill))
        plan[dest / "rules" / "AGENTS.md"] = GLOBAL_RULES
        config = dest / "mcp_config.json"
        plan[config] = configure_mcp(config, python, codex, Path.home(), True)
    return plan


def write_atomic(file: Path, contents: str, *, root: Path | None = None) -> None:
    if root is not None:
        assert_within_root(file, root)
    file.parent.mkdir(parents=True, exist_ok=True)
    if root is not None:
        assert_within_root(file, root)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=file.parent, mode="w", encoding="utf-8", newline="\n", delete=False,
        ) as stream:
            temp = Path(stream.name)
            stream.write(contents)
        temp.replace(file)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("workspace", "global", "all"), default="workspace")
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--dest", type=Path, help="Destination plugin directory for --target global")
    parser.add_argument("--python-exe", metavar="PATH")
    parser.add_argument("--codex-exe", metavar="PATH")
    parser.add_argument("--refresh-mcp", action="store_true", help="Refresh the workspace MCP configuration")
    parser.add_argument("--dry-run", action="store_true", help="Preview changes without writing files")
    args = parser.parse_args()
    if args.dest and args.target != "global":
        parser.error("--dest requires --target global")
    try:
        root = args.repo_root.expanduser().resolve()
        plan = build_plan(args, root)
        for file, contents in plan.items():
            exists = file.exists()
            if exists and file.read_bytes() == contents.encode("utf-8"):
                continue
            action = "update" if exists else "create"
            if not args.dry_run:
                write_atomic(file, contents)
            print(f"{'would ' if args.dry_run else ''}{action} {file}")
    except (OSError, ValueError, SyntaxError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
