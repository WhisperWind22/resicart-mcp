# Contributing to ResiCart

ResiCart is an experimental personal shopping MCP. User-facing documentation is in Russian; code, tests and issue descriptions may be in English or Russian. Start with [README](README.md), [architecture](docs/ARCHITECTURE.md) and [AGENTS.md](AGENTS.md).

## Development environment

Use Python 3.12 and Node.js 24. From the repository root:

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install -c constraints-dev.txt -e '.[dev,vision]'
bash scripts/check.sh
```

The command checks installed dependencies, offline Python tests, JavaScript tests and whitespace. Live tests are excluded. Optional dependencies and integration checks are described in [maintenance](docs/MAINTENANCE.ru.md). You do not need a store account, runtime key or browser profile for the offline suite.

Install Gitleaks 8.30.1 and run `bash scripts/check-secrets.sh --current-tree` before sharing changes. This scans current files only. Do not add cookies, session exports, real delivery addresses, account/order identifiers, HAR captures or raw diagnostic logs to a patch or issue. Use synthetic fixtures that exercise the same behavior. Report suspected credentials without quoting their values; see [SECURITY.md](SECURITY.md).

## A useful change

Describe the observable problem, affected store/mode and expected result. Reproduce a bug with the smallest relevant regression test; documentation edits do not need tests that repeat their wording. Keep unsupported data explicit instead of turning a failed request into an empty successful result. Preserve the distinction between configured, imported, authenticated, available and deliverable.

Update the corresponding guide when behavior changes. Run the affected tests first and `scripts/check.sh` before sending the change. In the pull request, state which checks ran and whether a real browser/store was tested. An offline parser test is not evidence of a live store integration. Do not enable new account permissions or repeat a write with an unknown outcome as a workaround.

Browser MCP and the Python server have different coverage. Review the [parity plan](docs/BROWSER-MCP-PARITY-PLAN.ru.md) before adding a browser tool, and keep the public support matrix accurate. The project does not promise live checkout, payment or a hosted multi-user service.

## Licensing

Keep upstream copyright notices. Most files are MIT; the optional Lightpanda patch is AGPL-3.0-or-later as explained in [NOTICE.md](NOTICE.md). New copied code must include its source and compatible licensing information. Do not copy code from a repository merely because it is publicly visible.
