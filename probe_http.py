#!/usr/bin/env python3
"""Run one small region/search probe. No retries, cookie values or raw responses."""
import json
from ozon_mcp.client import OzonClient, OzonError

client = OzonClient()
try:
    data = client.search("мороженое", 1, "popular", None, None, False)
    print(json.dumps({"ok": True, "region": client.region(),
                      "widget_count": len(data.get("widgetStates", {})),
                      "note": "Search connectivity only. Exact pickup point and price equality are not verified."},
                     ensure_ascii=False, indent=2))
except OzonError as exc:
    print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2))
    raise SystemExit(2)
finally:
    client._thread.stop()
