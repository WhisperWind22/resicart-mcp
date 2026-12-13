#!/usr/bin/env python3
"""Register the installed optional Browser MCP vault for the current user."""

import sys

try:
    from ozon_mcp.browser_vault import installer_main
except Exception:
    print("VAULT_UNAVAILABLE", file=sys.stderr)
    raise SystemExit(1) from None


if __name__ == "__main__":
    raise SystemExit(installer_main())
