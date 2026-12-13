#!/usr/bin/env python3
"""Local, explicit WB capture import. No network and no browser profile access."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from ozon_mcp.wb_capture import main

if __name__ == '__main__':
    main()
