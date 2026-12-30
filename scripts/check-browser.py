#!/usr/bin/env python3
"""Run the isolated Chromium fixtures in order."""
import os
from pathlib import Path
import subprocess
import sys


SCRIPTS = Path(__file__).resolve().parent
HARNESSES = (
    'check-browser-mcp-dom.py',
    'check-browser-mcp-ui.py',
    'check-browser-restart.py',
    'check-ozon-order.py',
    'check-ozon-fresh-cart.py',
    'check-aliexpress-order.py',
    'check-marketplace-edits.py',
    'check-browser-parity-dom.py',
    'check-browser-parity-ui.py',
    'check-browser-product-accuracy-dom.py',
    'check-grocery-ml-dom.py',
)


def main() -> int:
    python = os.environ.get('LOCALCART_PYTHON') or sys.executable
    for harness in HARNESSES:
        print(f'Browser fixture: {harness}', flush=True)
        try:
            result = subprocess.run([python, str(SCRIPTS / harness)], cwd=SCRIPTS.parent)
        except OSError:
            print('Python is unavailable. Check LOCALCART_PYTHON.', file=sys.stderr)
            return 1
        if result.returncode:
            return result.returncode if result.returncode > 0 else 128 - result.returncode
    print(f'All {len(HARNESSES)} offline browser harnesses passed; no live shop or permission-dialog check.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
