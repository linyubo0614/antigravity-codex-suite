"""Unified modular installer for antigravity-codex-suite.

Supports installing both Antigravity plugins together (`--all`) or selectively
(`--only codex-orchestrator`, `--only tri-quota-monitor`), cross-platform
Sidecar node command adaptation (`node.exe` on Windows / `node` on POSIX),
symlink-safe root containment checks, dry-run preview, and manifest-scoped
clean uninstall that preserves user-added files.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import install_codex_orchestrator as orch_installer  # noqa: E402

AVAILABLE_PLUGINS = ("codex-orchestrator", "tri-quota-monitor")
QUOTA_PLUGIN = "tri-quota-monitor"
SUITE_VERSION = "1.2.0"
INSTALL_MANIFEST_FILE = ".install-manifest.json"
QUOTA_RUNTIME_FILES = (
    "plugin.json",
    "README.md",
    "assets/logo.svg",
    "sidecars/tri_quota/sidecar.json",
    "sidecars/tri_quota/package.json",
    "sidecars/tri_quota/main.mjs",
    "sidecars/tri_quota/agy_quota.mjs",
    "sidecars/tri_quota/codex_quota.mjs",
    "sidecars/tri_quota/roi_analytics.mjs",
    "sidecars/tri_quota/index.html",
    "sidecars/tri_quota/app.js",
    "sidecars/tri_quota/styles.css",
)


def _manifest_payload(plugin_name: str, plugin_dir: Path, files: list[Path]) -> str:
    rel_files = sorted(
        file_path.relative_to(plugin_dir).as_posix()
        for file_path in files
        if file_path.name != INSTALL_MANIFEST_FILE
    )
    return orch_installer.as_json(
        {
            "installer": "antigravity-codex-suite",
            "schemaVersion": 1,
            "suiteVersion": SUITE_VERSION,
            "plugin": plugin_name,
            "files": rel_files,
        }
    )


def _read_manifest_files(plugin_dir: Path) -> list[str] | None:
    manifest_path = plugin_dir / INSTALL_MANIFEST_FILE
    if not manifest_path.is_file() or manifest_path.is_symlink():
        return None
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or data.get("installer") != "antigravity-codex-suite":
        return None
    files = data.get("files")
    if not isinstance(files, list) or not all(isinstance(x, str) for x in files):
        return None
    return files


def _build_orchestrator_global_plan(
    *,
    repo_root: Path,
    plugins_dir: Path,
    python_exe: str | None,
    codex_exe: str | None,
    node_command: str | None,
    without_history_ui: bool,
) -> tuple[dict[Path, str], list[Path]]:
    dest = plugins_dir / orch_installer.PLUGIN
    ns = argparse.Namespace(
        target="global",
        repo_root=repo_root,
        dest=dest,
        python_exe=python_exe,
        codex_exe=codex_exe,
        node_command=node_command,
        without_history_ui=without_history_ui,
        refresh_mcp=False,
        dry_run=False,
    )
    plan = orch_installer.build_plan(ns, repo_root)
    plan[dest / INSTALL_MANIFEST_FILE] = _manifest_payload(
        orch_installer.PLUGIN, dest, list(plan.keys())
    )

    removals: list[Path] = []
    if without_history_ui:
        prev_files = _read_manifest_files(dest) or []
        sidecar_rel_prefix = orch_installer.SIDECAR.as_posix() + "/"
        for rel in prev_files:
            if rel.startswith(sidecar_rel_prefix):
                candidate = dest / Path(rel)
                if candidate.exists() or candidate.is_symlink():
                    removals.append(candidate)
    return plan, removals


def _build_quota_global_plan(
    *, repo_root: Path, plugins_dir: Path, node_command: str | None
) -> dict[Path, str]:
    src_root = repo_root / "plugins" / QUOTA_PLUGIN
    dest = plugins_dir / QUOTA_PLUGIN
    node_cmd = orch_installer.platform_node_command(node_command)
    plan: dict[Path, str] = {}
    for rel in QUOTA_RUNTIME_FILES:
        src = src_root / rel
        if not src.is_file():
            raise FileNotFoundError(f"Missing plugin asset: {src}")
        raw = src.read_text(encoding="utf-8")
        if rel.endswith("sidecar.json"):
            raw = orch_installer.adapt_sidecar_json(raw, node_cmd)
        plan[dest / rel] = raw
    plan[dest / INSTALL_MANIFEST_FILE] = _manifest_payload(
        QUOTA_PLUGIN, dest, list(plan.keys())
    )
    return plan


def _prune_empty_dirs(start_dir: Path, stop_at: Path) -> None:
    current = start_dir
    stop_resolved = stop_at.resolve()
    while True:
        try:
            current.resolve().relative_to(stop_resolved)
        except ValueError:
            break
        if not current.exists() or current.is_symlink():
            break
        try:
            next(current.iterdir())
            break
        except StopIteration:
            current.rmdir()
        if current.resolve() == stop_resolved:
            break
        current = current.parent


def _apply_removals(
    removals: list[Path], *, root: Path, dry_run: bool
) -> list[str]:
    actions: list[str] = []
    for file_path in removals:
        orch_installer.assert_within_root(file_path, root)
        if not file_path.exists():
            continue
        if not dry_run:
            file_path.unlink()
            _prune_empty_dirs(file_path.parent, root)
        line = f"{'would ' if dry_run else ''}remove {file_path}"
        actions.append(line)
        print(line)
    return actions


def _apply_plan(
    plan: dict[Path, str], *, root: Path, dry_run: bool
) -> list[str]:
    actions: list[str] = []
    for file_path, contents in plan.items():
        orch_installer.assert_within_root(file_path, root)
        exists = file_path.exists()
        if exists and file_path.read_bytes() == contents.encode("utf-8"):
            continue
        verb = "update" if exists else "create"
        if not dry_run:
            orch_installer.write_atomic(file_path, contents, root=root)
        line = f"{'would ' if dry_run else ''}{verb} {file_path}"
        actions.append(line)
        print(line)
    return actions


def _uninstall_plugins(names: list[str], *, plugins_dir: Path, dry_run: bool) -> int:
    targets = list(AVAILABLE_PLUGINS) if "all" in names else list(dict.fromkeys(names))
    for name in targets:
        target_dir = plugins_dir / name
        if not target_dir.exists():
            print(f"skip (not installed) {target_dir}")
            continue
        if target_dir.is_symlink():
            raise ValueError(f"Refusing to uninstall symlink directory: {target_dir}")
        owned = _read_manifest_files(target_dir)
        if owned is None:
            raise ValueError(
                f"Refusing to delete {target_dir}: missing {INSTALL_MANIFEST_FILE} ownership manifest "
                "(directory may not have been installed by antigravity-codex-suite)."
            )
        to_remove = [target_dir / Path(rel) for rel in owned]
        to_remove.append(target_dir / INSTALL_MANIFEST_FILE)
        _apply_removals(to_remove, root=target_dir, dry_run=dry_run)
        if not dry_run and target_dir.exists():
            _prune_empty_dirs(target_dir, target_dir)
            if target_dir.exists():
                print(f"preserved user files in {target_dir}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Install antigravity-codex-suite plugins for Google Antigravity "
            "(all-in-one with --all, or selectively with --only)."
        )
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--all",
        action="store_true",
        help="Install both plugins globally (codex-orchestrator + tri-quota-monitor).",
    )
    mode.add_argument(
        "--only",
        nargs="+",
        choices=AVAILABLE_PLUGINS,
        metavar="PLUGIN",
        help="Install specific plugin(s) globally: codex-orchestrator and/or tri-quota-monitor.",
    )
    mode.add_argument(
        "--uninstall",
        nargs="+",
        choices=(*AVAILABLE_PLUGINS, "all"),
        metavar="PLUGIN",
        help="Safely uninstall installer-owned files for specific plugin(s) or 'all'.",
    )
    mode.add_argument("--versions", action="store_true", help="Compare installed versions and check managed files.")
    parser.add_argument("--preflight", action="store_true", help="Check dependencies and preview the plan without writing.")
    parser.add_argument("--require-version", help="Abort before writes unless the installer version matches.")
    parser.add_argument("--version", action="version", version=SUITE_VERSION)
    mode.add_argument("--doctor", action="store_true", help="Check the runtime and global plugins.")
    parser.add_argument("--fix", action="store_true", help="Run doctor and move duplicate plugin backups.")
    parser.add_argument(
        "--target",
        choices=("global", "workspace"),
        default="global",
        help="Install globally into ~/.gemini/config/plugins (default) or sync workspace plugin.",
    )
    parser.add_argument(
        "--without-history-ui",
        action="store_true",
        help="When installing codex-orchestrator globally, omit (or remove previously installed) Codex conversation replay Sidecar UI.",
    )
    parser.add_argument(
        "--plugins-dir",
        type=Path,
        default=None,
        help="Override global plugins root (defaults to ~/.gemini/config/plugins).",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory.",
    )
    parser.add_argument("--python-exe", metavar="PATH", help="Override detected Python executable path.")
    parser.add_argument("--codex-exe", metavar="PATH", help="Override detected Codex CLI executable path.")
    parser.add_argument(
        "--node-command",
        metavar="CMD",
        help="Override Node command written to sidecar.json (defaults to 'node.exe' on Windows, 'node' on macOS/Linux).",
    )
    parser.add_argument(
        "--refresh-mcp",
        action="store_true",
        help="With --target workspace, rewrite workspace mcp_config.json with detected local paths.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview planned file operations without writing or deleting anything.",
    )
    return parser


def versions(root: Path, names: list[str]) -> int:
    failed = False
    print(f"Suite {SUITE_VERSION}")
    for name in names:
        folder = root / name
        if folder.is_symlink():
            raise ValueError(f"Refusing linked plugin directory: {name}")
        if not folder.exists():
            print(f"{name}: not installed")
            continue
        files = _read_manifest_files(folder)
        if not files:
            print(f"{name}: missing or invalid manifest")
            failed = True
            continue
        manifest = json.loads((folder / INSTALL_MANIFEST_FILE).read_text(encoding="utf-8"))
        version = manifest.get("suiteVersion", "legacy")
        missing = []
        for rel in files:
            target = folder / rel
            orch_installer.assert_within_root(target, folder)
            if not target.is_file():
                missing.append(rel)
        print(f"{name}: {version} | {len(missing)} missing | "
              + ("current" if version == SUITE_VERSION else "different version"))
        for rel in missing:
            print(f"  missing: {rel}")
        failed |= bool(missing)
    return int(failed)


def preflight(args, selected: list[str]) -> bool:
    from doctor import check_git, check_codex, version_check
    checks = [version_check("python", (3, 10, 0), "Install Python 3.10+", args.python_exe or sys.executable)]
    if "tri-quota-monitor" in selected or not args.without_history_ui:
        checks.append(version_check("node", (18, 0, 0), "Install Node.js 18+", args.node_command))
    if "codex-orchestrator" in selected:
        checks.extend([check_git(), check_codex(args.codex_exe)])
    for check in checks:
        line = f"[{check['status']}] {check['name']} {check['message']} {check['suggestion']}"
        sys.stdout.buffer.write((line.rstrip() + "\n").encode("utf-8"))
    return all(c["status"] != "fail" for c in checks)


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.require_version and args.require_version != SUITE_VERSION:
        parser.error(f"Expected suite {args.require_version}, found {SUITE_VERSION}. Check out the requested revision first.")
    if args.preflight and (args.uninstall or args.fix or args.doctor or args.versions):
        parser.error("--preflight is for installation only")
    if args.versions and args.fix:
        parser.error("--versions cannot be used with --fix")
    if args.doctor or args.fix:
        if args.all or args.only or args.uninstall:
            parser.error("--fix cannot be combined with an install or uninstall mode")
        if args.fix and args.dry_run:
            parser.error("--fix cannot be combined with --dry-run")
        from doctor import run_doctor

        return run_doctor(fix=args.fix, plugins_dir=args.plugins_dir, codex_exe=args.codex_exe)
    if args.target == "workspace":
        if args.versions:
            parser.error("--versions applies to global installations only")
        if args.uninstall:
            parser.error("--uninstall only applies to --target global")
        if args.only and set(args.only) != {"codex-orchestrator"}:
            parser.error("--target workspace only supports codex-orchestrator (tri-quota-monitor is global-only)")
        if args.without_history_ui:
            parser.error("--without-history-ui is only supported with --target global")

    repo_root = args.repo_root.expanduser().resolve()
    plugins_dir = (
        args.plugins_dir.expanduser().resolve()
        if args.plugins_dir is not None
        else (Path.home() / ".gemini" / "config" / "plugins").resolve()
    )

    try:
        if args.versions:
            return versions(plugins_dir, list(AVAILABLE_PLUGINS))
        if args.uninstall:
            return _uninstall_plugins(args.uninstall, plugins_dir=plugins_dir, dry_run=args.dry_run)

        selected = list(AVAILABLE_PLUGINS) if (args.all or not args.only) else list(dict.fromkeys(args.only))
        if args.preflight:
            args.dry_run = True
            if not preflight(args, selected):
                return 1

        if args.target == "workspace":
            ns = argparse.Namespace(
                target="workspace",
                repo_root=repo_root,
                dest=None,
                python_exe=args.python_exe,
                codex_exe=args.codex_exe,
                node_command=args.node_command,
                without_history_ui=False,
                refresh_mcp=args.refresh_mcp,
                dry_run=args.dry_run,
            )
            plan = orch_installer.build_plan(ns, repo_root)
            workspace_root = repo_root / ".agents" / "plugins" / orch_installer.PLUGIN
            actions = _apply_plan(plan, root=workspace_root, dry_run=args.dry_run)
            if not actions:
                print("up-to-date (workspace codex-orchestrator)")
            return 0

        if not args.dry_run:
            plugins_dir.mkdir(parents=True, exist_ok=True)
        total_changes = 0
        if "codex-orchestrator" in selected:
            orch_plan, orch_removals = _build_orchestrator_global_plan(
                repo_root=repo_root,
                plugins_dir=plugins_dir,
                python_exe=args.python_exe,
                codex_exe=args.codex_exe,
                node_command=args.node_command,
                without_history_ui=args.without_history_ui,
            )
            orch_root = plugins_dir / orch_installer.PLUGIN
            total_changes += len(_apply_plan(orch_plan, root=orch_root, dry_run=args.dry_run))
            total_changes += len(_apply_removals(orch_removals, root=orch_root, dry_run=args.dry_run))
        if "tri-quota-monitor" in selected:
            quota_plan = _build_quota_global_plan(
                repo_root=repo_root,
                plugins_dir=plugins_dir,
                node_command=args.node_command,
            )
            quota_root = plugins_dir / QUOTA_PLUGIN
            total_changes += len(_apply_plan(quota_plan, root=quota_root, dry_run=args.dry_run))

        summary = {
            "plugins_dir": str(plugins_dir),
            "suite_version": SUITE_VERSION,
            "installed": selected,
            "without_history_ui": bool(args.without_history_ui),
            "dry_run": bool(args.dry_run),
            "changes": total_changes,
        }
        if not args.dry_run and versions(plugins_dir, selected):
            print("Files written but verification failed. Run install.py --versions.", file=sys.stderr)
            return 1
        print(json.dumps(summary, ensure_ascii=False))
        return 0
    except (OSError, ValueError, SyntaxError) as exc:
        parser.exit(1, f"{parser.prog}: {exc}\n")


if __name__ == "__main__":
    sys.exit(main())
