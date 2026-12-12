"""检查 Antigravity Codex Suite 的运行环境与全局插件。"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from uuid import uuid4


SIDECARS = {
    "codex-orchestrator": "sidecars/codex_history/sidecar.json",
    "tri-quota-monitor": "sidecars/tri_quota/sidecar.json",
}
VERSION = re.compile(r"(?<![\w.])v?(\d+\.\d+(?:\.\d+)?)(?![\w.])")


def result(name: str, status: str, message: str, suggestion: str = "") -> dict:
    return {"name": name, "status": status, "message": message, "suggestion": suggestion}


def run_command(executable: str, *args: str) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            [executable, *args], capture_output=True, encoding="utf-8", errors="replace",
            env={**os.environ, "LC_ALL": "C"}, timeout=5, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None


def version_check(
    name: str, minimum: tuple[int, int, int], suggestion: str, executable: str | None = None,
) -> dict:
    executable = shutil.which(executable or name)
    if not executable:
        return result(name, "fail", f"找不到 {name} 可执行文件。", suggestion)
    probe = run_command(executable, "--version")
    match = VERSION.search(probe.stdout + "\n" + probe.stderr) if probe and probe.returncode == 0 else None
    if not match:
        return result(name, "fail", f"{name} --version 执行失败或未返回可识别的版本。", suggestion)
    version = tuple(map(int, match[1].split("."))) + (0,)
    if version[:3] < minimum:
        required = ".".join(map(str, minimum))
        return result(name, "fail", f"{name} {match[1]}，要求 >= {required}。", suggestion)
    return result(name, "ok", f"{name} {match[1]}。")


def check_git() -> dict:
    suggestion = "安装或更新 Git，并将 git 加入 PATH。运行 git worktree list 验证。"
    git = shutil.which("git")
    if not git:
        return result("git", "fail", "找不到 git 可执行文件。", suggestion)
    version = run_command(git, "--version")
    worktree = run_command(git, "worktree", "-h")
    if not version or version.returncode or not worktree or "usage: git worktree" not in (
        worktree.stdout + worktree.stderr
    ).lower():
        return result("git", "fail", "Git 无法运行或当前版本缺少 git worktree 支持。", suggestion)
    return result("git", "ok", f"{version.stdout.strip()}，支持 git worktree。")


def check_codex(override: str | None) -> dict:
    executable = override or os.environ.get("CODEX_EXE_PATH", "").strip() or None
    if not executable and os.name == "nt" and (appdata := os.environ.get("APPDATA")):
        npm_launcher = Path(appdata) / "npm" / "codex.cmd"
        if npm_launcher.is_file():
            executable = str(npm_launcher)
    check = version_check(
        "codex", (0, 154, 0),
        "运行 npm install -g @openai/codex@latest，并将 codex 加入 PATH。", executable,
    )
    codex_home = Path(os.environ.get("CODEX_HOME", "").strip() or "~/.codex").expanduser()
    try:
        auth_exists = (codex_home / "auth.json").exists()
    except OSError:
        auth_exists = False
    check["auth_file_exists"] = auth_exists
    if auth_exists:
        check["message"] += "检测到登录文件。"
    else:
        if check["status"] == "ok":
            check["status"] = "warn"
        check["message"] += f"未检测到登录文件 {codex_home / 'auth.json'}。"
        check["suggestion"] = (check["suggestion"] + " 如使用 ChatGPT 订阅，运行 codex login。").strip()
    return check


def is_link(info: os.stat_result) -> bool:
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def directory_info(directory: Path) -> os.stat_result:
    for parent in (*reversed(directory.parents), directory):
        info = parent.lstat()
        if is_link(info) or not stat.S_ISDIR(info.st_mode):
            raise OSError(f"目录路径含链接或非目录项 {parent}")
    return info


def read_config(file: Path) -> dict:
    directory_info(file.parent)
    info = file.lstat()
    if is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise OSError(f"配置路径含链接或非普通文件 {file}")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(file, flags), encoding="utf-8") as stream:
        opened = os.fstat(stream.fileno())
        if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or not os.path.samestat(info, opened):
            raise OSError(f"配置文件在扫描时发生变化 {file}")
        directory_info(file.parent)
        data = json.load(stream)
    if not isinstance(data, dict):
        raise ValueError(f"{file} 应包含 JSON 对象")
    return data


def move_backup(source: Path, backups: Path, name: str, keeper: Path) -> Path:
    directory_info(source)
    for directory in (source, keeper):
        declared = read_config(directory / "plugin.json").get("name")
        if not isinstance(declared, str) or declared.strip() != name:
            raise OSError("插件名称已变化，请重新运行体检")
    directory_info(backups.parent)
    backups.mkdir(exist_ok=True)
    directory_info(backups)
    destination = backups / source.name
    if os.path.lexists(destination):
        destination = backups / f"{source.name}-{uuid4().hex}"
    # Both directories share the same config parent. Rename keeps a failed move intact.
    return source.rename(destination)


def check_plugins(plugins_dir: Path, fix: bool) -> dict:
    reinstall = "运行 python scripts/install.py --all 生成平台配置和安装清单。"
    try:
        directory_info(plugins_dir)
        entries = sorted(plugins_dir.iterdir())
    except FileNotFoundError:
        return result("plugins", "warn", f"全局插件目录不存在 {plugins_dir}。", reinstall)
    except OSError as exc:
        return result("plugins", "fail", f"无法扫描全局插件目录。{exc}。", f"检查 {plugins_dir} 的路径和权限。")

    groups: dict[str, list[Path]] = {}
    warnings = []
    errors = []
    fixes = []
    for entry in entries:
        try:
            info = entry.lstat()
            if is_link(info):
                warnings.append(f"插件目录含链接或重解析点 {entry.name}")
                continue
            if not stat.S_ISDIR(info.st_mode):
                continue
            name = read_config(entry / "plugin.json").get("name")
            if isinstance(name, str) and name.strip():
                groups.setdefault(name.strip(), []).append(entry)
            else:
                warnings.append(f"{entry.name}/plugin.json 缺少有效的 name")
        except FileNotFoundError:
            if entry.name in SIDECARS:
                warnings.append(f"{entry.name} 缺少 plugin.json")
        except (OSError, UnicodeError, ValueError):
            warnings.append(f"无法读取 {entry.name}/plugin.json，请检查文件类型和 JSON 格式")

    for name, directories in groups.items():
        if len(directories) < 2:
            continue
        canonical = next((item for item in directories if item.name == name), None)
        unmarked = [item for item in directories if ".bak" not in item.name.lower()]
        keeper = canonical or (unmarked[0] if len(unmarked) == 1 else None)
        backups = [
            item for item in directories if item != keeper
            and ((canonical and name in SIDECARS) or item not in unmarked)
        ]
        remaining = list(directories)
        if fix and keeper:
            for source in backups:
                try:
                    target = move_backup(source, plugins_dir.parent / "plugin-backups", name, keeper)
                    fixes.append(f"已移出 {source} 到 {target}")
                    remaining.remove(source)
                except (OSError, ValueError) as exc:
                    errors.append(f"无法移出 {source.name}。{exc}")
        groups[name] = remaining
        if len(remaining) > 1:
            warnings.append(f"插件 {name} 同名冲突（{', '.join(item.name for item in remaining)}）")

    expected_command = "node.exe" if os.name == "nt" else "node"
    for name, sidecar in SIDECARS.items():
        directories = groups.get(name, [])
        if not directories:
            continue
        plugin = next((item for item in directories if item.name == name), directories[0])
        files = None
        try:
            manifest = read_config(plugin / ".install-manifest.json")
            listed = manifest.get("files")
            if manifest.get("plugin") != name or not isinstance(listed, list) or not all(
                isinstance(item, str) for item in listed
            ):
                raise ValueError("插件名称或文件列表无效")
            files = listed
        except FileNotFoundError:
            warnings.append(f"{name} 缺少 .install-manifest.json")
        except (OSError, ValueError) as exc:
            errors.append(f"{name} 的安装清单无效。{exc}")

        try:
            if read_config(plugin / sidecar).get("command") != expected_command:
                errors.append(f"{name} 的 sidecar.json command 应为 {expected_command}")
            if files is not None and sidecar not in files:
                warnings.append(f"{name} 的安装清单未列出 {sidecar}")
        except FileNotFoundError:
            if name == "tri-quota-monitor" or files is None or sidecar in files:
                errors.append(f"{name} 缺少 {sidecar}")
        except (OSError, ValueError) as exc:
            errors.append(f"{name} 的 sidecar.json 无效。{exc}")

    if not any(name in groups for name in SIDECARS):
        warnings.append("未检测到本套件插件")
    details = errors + warnings + fixes
    status = "fail" if errors else "warn" if warnings else "ok"
    suggestion = ""
    if errors or warnings:
        suggestion = (
            "运行 python scripts/doctor.py --fix 移出可识别的重复副本。"
            "如仍有冲突，确认要保留的插件目录后，将其余副本移到同级 plugin-backups。"
            "如安装文件缺失或配置不匹配，" + reinstall
        )
    check = result("plugins", status, "。".join(details) + "。" if details else "全局插件目录健康。", suggestion)
    check["fixes"] = fixes
    return check


def run_doctor(
    *, json_output: bool = False, fix: bool = False, summary: bool = False,
    plugins_dir: Path | None = None, codex_exe: str | None = None,
) -> int:
    python = (
        result("python", "ok", f"Python {sys.version.split()[0]}。")
        if sys.version_info >= (3, 10)
        else result("python", "fail", "需要 Python >= 3.10。", "安装 Python 3.10 或更新版本。")
    )
    agy = (
        result("agy", "ok", "检测到 agy CLI。")
        if shutil.which("agy")
        else result("agy", "warn", "找不到 agy CLI，无法查询 Antigravity 自带额度。",
                    "从 Antigravity 安装 agy CLI 并加入 PATH。")
    )
    if os.name != "nt":
        terminal = result("terminal_encoding", "ok", "当前系统可直接使用 UTF-8 输出。")
    elif shutil.which("pwsh"):
        terminal = result("terminal_encoding", "ok", "检测到 pwsh，可使用 PowerShell 7 的 UTF-8 输出。")
    else:
        terminal = result("terminal_encoding", "warn", "未检测到 pwsh，Windows PowerShell 可能使用 CP936。",
                          "运行 winget install Microsoft.PowerShell，然后使用 pwsh。")
    root = (plugins_dir or Path.home() / ".gemini" / "config" / "plugins").expanduser().absolute()
    checks = [
        python,
        version_check("node", (18, 0, 0), "安装 Node.js 18 或更新版本，并将 node 加入 PATH。"),
        check_git(), check_codex(codex_exe), agy, terminal, check_plugins(root, fix),
    ]
    statuses = {check["status"] for check in checks}
    status = "fail" if "fail" in statuses else "warn" if "warn" in statuses else "ok"
    if summary:
        output = json.dumps({"platform": sys.platform, "python": sys.version.split()[0],
                             "status": status, "checks": {c["name"]: c["status"] for c in checks}})
    elif json_output:
        output = json.dumps({"status": status, "checks": checks}, ensure_ascii=False, indent=2)
    else:
        lines = []
        for check in checks:
            lines.append(f"[{check['status']}] {check['name']}  {check['message']}")
            if check["suggestion"]:
                lines.append(f"  {check['suggestion']}")
        output = "\n".join(lines)
    sys.stdout.buffer.write((output + "\n").encode("utf-8"))
    return int(status == "fail")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary", action="store_true", help="Shareable status only, no paths or command output.")
    parser.add_argument("--json", action="store_true", help="输出 JSON。")
    parser.add_argument("--fix", action="store_true", help="将安全识别的同名副本移到 plugin-backups。")
    args = parser.parse_args(argv)
    return run_doctor(json_output=args.json, fix=args.fix, summary=args.summary)


if __name__ == "__main__":
    sys.exit(main())
