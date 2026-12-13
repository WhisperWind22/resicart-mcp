#!/usr/bin/env bash
# Redacted current-tree scan. History is inspected only with explicit --history.
set -euo pipefail
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
mode="${1:---current-tree}"
if [[ $# -gt 1 || ( "$mode" != --current-tree && "$mode" != --history ) ]]; then
  echo 'Usage: check-secrets.sh [--current-tree|--history]' >&2
  exit 2
fi
command -v gitleaks >/dev/null || {
  echo 'Install Gitleaks 8.30.1; see docs/MAINTENANCE.ru.md.' >&2
  exit 2
}
gitleaks dir . --config .gitleaks.toml --redact=100 --no-banner
[[ "$mode" == --history ]] || exit 0
if [[ "$(git rev-parse --is-shallow-repository)" == true ]]; then
  echo 'Full history scan requires a complete clone. Run git fetch --unshallow, then retry.' >&2
  exit 2
fi
gitleaks git . --config .gitleaks.toml --log-opts='--all --full-history' --redact=100 --no-banner
