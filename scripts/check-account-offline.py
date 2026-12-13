#!/usr/bin/env python3
"""Run the account-only offline regression suite and synthetic four-shop smoke flow."""
from pathlib import Path
import os
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]


def main():
    tests=sorted(str(p.relative_to(ROOT)) for p in (ROOT/'tests').glob('test_account*.py'))
    tests+=['tests/test_store_sessions.py','tests/test_store_native.py','tests/test_store_batch_native.py']
    required=['tests/test_account_offline_core.py','tests/test_account_http_replay.py','tests/test_account_review_ui.py']
    if any(not (ROOT/p).is_file() for p in required):
        raise SystemExit('Apply the complete patch before running offline checks.')
    env=dict(os.environ);env['PYTHONPATH']=os.pathsep.join([str(ROOT/'src'),str(ROOT/'tests')])
    # These tests inject fake HTTP clients; the demo also installs a socket tripwire.
    # This runner is not an OS network sandbox and does not claim to be one.
    commands=[
      [sys.executable,'-m','pytest','-q','-p','no:cacheprovider',*tests],
      ['node','--test','tests/test_unified_session_extension.mjs','tests/test_store_session_state.mjs','tests/test_batch_sessions.mjs','tests/test_batch_wb.mjs'],
      ['node','--check','extensions/wb-session-capture/stores-ui.mjs'],
      ['node','--check','extensions/wb-session-capture/batch-ui.mjs'],
      ['node','--check','extensions/wb-session-capture/batch.mjs'],
      ['node','--check','extensions/wb-session-capture/batch-wb.mjs'],
      [sys.executable,'scripts/localcart-offline-demo.py'],
      [sys.executable,'scripts/localcart-cart-demo.py']]
    for command in commands:
        print('+ '+' '.join(command),flush=True)
        completed=subprocess.run(command,cwd=ROOT,env=env,check=False)
        if completed.returncode:return completed.returncode
    return 0


if __name__=='__main__':raise SystemExit(main())
