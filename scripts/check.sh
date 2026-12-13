#!/usr/bin/env bash
# One offline verification entry point for humans, agents and CI.
set -euo pipefail
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
python_bin="${LOCALCART_PYTHON:-$repo_root/.venv/bin/python}"
[[ -x "$python_bin" ]] || {
  echo 'Create .venv and install -c constraints-dev.txt -e ".[dev,vision]", or set LOCALCART_PYTHON.' >&2
  exit 2
}
command -v node >/dev/null || { echo 'Node.js 24 is required for extension tests.' >&2; exit 2; }
export PYTHONPATH="$repo_root/src:$repo_root"
"$python_bin" -m pip check
"$python_bin" -m pytest -q -p no:cacheprovider
node --test tests/*.mjs
git diff --check
