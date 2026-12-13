#!/usr/bin/env python3
"""Run the optional headless renewer ON the Linux MCP host, without a browser extension."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'src'))
from ozon_mcp import server_refresh as refresh
from ozon_mcp.store_sessions import read_private


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',type=Path,default=Path.home()/'.config/ozon-mcp/server-refresh.json')
    parser.add_argument('--check',action='store_true',help='Validate seeds/resources without launching a browser or writing a session')
    parser.add_argument('--refresh-now',action='store_true',help='Capture now; preserve cooldown, unknown-outcome and identity guards')
    parser.add_argument('--reload-catalogue-unit',help='Explicit local systemd USER unit, e.g. localcart-catalogue.service; never an account/checkout unit')
    args=parser.parse_args()
    if args.check and args.refresh_now:
        parser.error('--check and --refresh-now are mutually exclusive')
    if args.reload_catalogue_unit and not re.fullmatch(r'localcart-catalogue(?:-[a-z0-9-]{1,48})?\.service',args.reload_catalogue_unit):
        parser.error('Expected a localcart-catalogue[-NAME].service user unit')
    os.umask(0o077)
    try:
        if not sys.platform.startswith('linux'):raise refresh.ServerRefreshError('POLICY_DENIED')
        c=refresh.validate_config(read_private(args.config,65536))
        if args.check:
            rows=[]
            for j in c['jobs']:
                try:
                    seed=refresh.load_seed(c,j)
                    row={k:j[k] for k in ('store','scope','context_id')}
                    row.update(seed_valid=True,due=seed['due'])
                except Exception as exc:
                    code=str(exc) if isinstance(exc,refresh.ServerRefreshError) and str(exc) in refresh.CODES else 'SEED_INVALID'
                    row=refresh.receipt(j,code)
                rows.append(row)
            report={'version':1,'check_only':True,'effective_available_mb':refresh.available_memory_mb(),
                    'minimum_mb':c['min_available_mb'],'browser':c['browser'],'results':rows}
        else:
            if os.geteuid()==0:raise refresh.ServerRefreshError('ROOT_DENIED')
            report=refresh.run(c,refresh_now=args.refresh_now)
            if args.reload_catalogue_unit and any(r['imported'] is True and r['reload_required'] for r in report['results']):
                # Fixed executable/argv, no shell. This is opt-in operator deployment policy.
                try:
                    done=subprocess.run(['systemctl','--user','try-restart',args.reload_catalogue_unit],
                        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=False)
                    report['catalogue_reload']='requested' if done.returncode==0 else 'failed'
                except (OSError,subprocess.TimeoutExpired):report['catalogue_reload']='failed'
        print(json.dumps(report,ensure_ascii=False,allow_nan=False))
        return 0  # Individual failures are structured; the timer never storms on a shop refusal.
    except Exception as exc:
        code=str(exc) if isinstance(exc,refresh.ServerRefreshError) and str(exc) in refresh.CODES else 'CONFIG_INVALID'
        print(json.dumps({'version':1,'error':code}))
        return 2


if __name__=='__main__':raise SystemExit(main())
