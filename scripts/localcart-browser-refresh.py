#!/usr/bin/env python3
"""Explicit local CLI for the optional browser session-bootstrap helper."""
import argparse
import json
from pathlib import Path
import sys
import uuid
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from ozon_mcp.browser_refresh import handle,validate_request,RefreshError
from ozon_mcp.store_sessions import HOSTS


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stores',required=True,help='Comma-separated stores; all = all catalogue stores except the Fresh alias')
    parser.add_argument('--scope',choices=('catalog','account'),default='catalog')
    parser.add_argument('--context',default='home')
    parser.add_argument('--account-consent',action='store_true')
    parser.add_argument('--yandex-sso-consent',action='store_true')
    parser.add_argument('--target-config',type=Path)
    args=parser.parse_args()
    stores=[s for s in HOSTS if s!='ozon_fresh'] if args.stores=='all' else args.stores.split(',')
    q=dict(version=1,operation='browser_refresh',request_id=str(uuid.uuid4()),jobs=[dict(store=s,
      scope=args.scope,context_id=args.context,account_consent=args.account_consent,
      yandex_sso_consent=args.yandex_sso_consent and s=='lavka') for s in stores])
    try:
        r=handle(validate_request(q),config_path=args.target_config)
        print(json.dumps(r,ensure_ascii=False))
        return 0 if all(x['imported'] is True for x in r['results']) else 2
    except RefreshError:
        print(json.dumps({'error':'BROWSER_REQUEST_INVALID'}));return 2


if __name__=='__main__':raise SystemExit(main())
