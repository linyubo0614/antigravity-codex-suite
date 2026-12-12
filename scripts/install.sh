#!/usr/bin/env bash
set -euo pipefail

for command in git python3; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Install %s and add it to PATH, then retry.\n' "$command" >&2
    exit 1
  fi
done
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else "Python 3.10 or newer is required.")'

remote=https://github.com/linyubo0614/antigravity-codex-suite.git
checkout="$HOME/.antigravity-codex-suite"
if [[ ! -e "$checkout" && ! -L "$checkout" ]]; then
  git clone --branch main --single-branch "$remote" "$checkout"
elif [[ -d "$checkout/.git" && "$(git -C "$checkout" remote get-url origin)" == "$remote" &&
        "$(git -C "$checkout" branch --show-current)" == main ]]; then
  git -C "$checkout" pull --ff-only origin main
else
  printf 'Expected the suite checkout on branch main at %s. Move the existing path aside before retrying.\n' "$checkout" >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  set -- --all
fi
for arg in "$@"; do
  case "$arg" in
    --dry-run|--preflight|--versions|--version|--doctor|--fix|--uninstall|--help|-h)
      exec python3 "$checkout/scripts/install.py" "$@" ;;
  esac
done
python3 "$checkout/scripts/install.py" --preflight "$@"
python3 "$checkout/scripts/install.py" "$@"
printf 'Restart Antigravity to load the plugins. Run scripts/doctor.py for full diagnostics.\n'
