#!/usr/bin/env bash
# Optional offline Chromium checks. No production profiles or credentials.
set -euo pipefail
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
python_bin="${LOCALCART_PYTHON:-$repo_root/.venv/bin/python}"
if [[ ! -x "$python_bin" ]]; then
  printf '%s\n' 'Python is unavailable. Create .venv or set LOCALCART_PYTHON to an executable Python 3.12 path.' >&2
  exit 1
fi
for harness in \
  check-browser-mcp-dom.py \
  check-browser-mcp-ui.py \
  check-browser-parity-dom.py \
  check-browser-parity-ui.py \
  check-browser-product-accuracy-dom.py; do
  printf 'Browser fixture: %s\n' "$harness"
  "$python_bin" "$repo_root/scripts/$harness"
done
printf '%s\n' 'All five offline browser harnesses passed; no live shop or permission-dialog check.'
