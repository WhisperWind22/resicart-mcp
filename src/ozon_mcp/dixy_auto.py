"""Opt-in local due check and one new-guest renewal; never retry an unknown POST."""
from contextlib import contextmanager
import argparse
import fcntl
import json
import math
import os
import stat
import time

from . import dixy_native as native, dixy_refresh as renew, dixy_control, diagnostics
from .accounts.core import private_directory
from .grocery import StoreError, private_json

RENEW_BEFORE = 1800
_CODES = {'DIXY_AUTO_BUSY','DIXY_AUTO_POLICY_INVALID','DIXY_AUTO_SESSION_INVALID',
          'DIXY_REFRESH_BUSY','SESSION_IMPORT_BUSY','DIXY_CONTROL_BUSY',
          'DIXY_CONTROL_INVALID','DIXY_CONTROL_RECOVERY_REQUIRED',
          'DIXY_RECOVERY_REQUIRED','DIXY_REFRESH_UNFINISHED','DIXY_REFRESH_OUTCOME_UNKNOWN',
          'DIXY_REFRESH_ACTIVE_CONTEXT_CHANGED','DIXY_REFRESH_POLICY_CHANGED',
          'DIXY_REFRESH_POLICY_INVALID','DIXY_REFRESH_ADDRESS_NOT_APPROVED',
          'DIXY_REFRESH_STATE_INVALID','DIXY_REFRESH_IDENTITY_MISMATCH','DIXY_REFRESH_NOT_VERIFIED','DIXY_REFRESH_FAILED',
          'SESSION_CHANGED_RECONNECT_CONTEXT','SESSION_EXPIRED'} | renew._ERRORS


@contextmanager
def _locked(root):
    folder=private_directory(root/'address-state')
    fd=os.open(folder/'dixy-auto.lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    try:
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode&0o077 or info.st_nlink!=1:
            raise StoreError('DIXY_AUTO_POLICY_INVALID')
        try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise StoreError('DIXY_AUTO_BUSY') from None
        yield
    finally:os.close(fd)


def _tick(context, root, session_factory):
    folder=native._folder(context,root)
    path=folder/'dixy-auto.json'
    if not path.exists() and not path.is_symlink():return {'status':'disabled'}
    policy=private_json(path,4096)
    if (set(policy)!={'version','enabled','context_id'} or type(policy['version']) is not int
            or policy['version']!=1 or type(policy['enabled']) is not bool or policy['context_id']!=context):
        raise StoreError('DIXY_AUTO_POLICY_INVALID')
    if not policy['enabled']:return {'status':'disabled'}
    with _locked(folder.parents[1]):
        control=dixy_control.status(root=folder.parents[1])
        if control['status']!='idle':
            return {'status':'deferred' if control.get('busy') is True else 'requires_action',
                    'code':'DIXY_CONTROL_BUSY' if control.get('busy') is True else 'DIXY_RECOVERY_REQUIRED',
                    'control_status':control['status'],'control_reason':control.get('reason'),
                    'op_id':control.get('op_id')}
        attempt=renew._read(folder/'dixy-refresh'/'attempt.json')
        if attempt and attempt.get('status')!='published':
            if attempt.get('status') in ('verified','publishing'):
                # Complete only the exact local candidate, never a replacement POST.
                return renew.publish(attempt['request_id'],context,root=root)
            return {'status':'requires_action','code':'DIXY_REFRESH_UNFINISHED',
                    'request_id':attempt.get('request_id')}
        _,snapshot,_=renew._policy(folder,context)
        created,until=snapshot.get('captured_at'),snapshot.get('valid_until')
        now=time.time()
        if (type(created) not in (int,float) or type(until) not in (int,float)
                or not math.isfinite(created) or not math.isfinite(until)
                or not 0<created<until<=created+3600 or created>now+30):
            raise StoreError('DIXY_AUTO_SESSION_INVALID')
        remaining=until-now
        if remaining>RENEW_BEFORE:
            return {'status':'not_due','renew_in_seconds':math.ceil(remaining-RENEW_BEFORE)}
        staged=renew.refresh(context,root=root,session_factory=session_factory)
        if staged.get('status')!='verified':return staged
        return renew.publish(staged['request_id'],context,root=root)


def tick(context='home', *, root=None, session_factory=None):
    try:result=_tick(context,root,session_factory)
    except Exception as exc:
        code=str(exc).split(':',1)[0] if isinstance(exc,StoreError) else ''
        result={'status':'deferred' if code in {'DIXY_AUTO_BUSY','DIXY_REFRESH_BUSY','SESSION_IMPORT_BUSY','DIXY_CONTROL_BUSY'}
                else 'requires_action','code':code if code in _CODES else 'DIXY_AUTO_FAILED'}
    if result.get('status') not in ('disabled','not_due'):
        # A local busy/recovery refusal is not a new upstream request failure.
        # Retain its fixed reason without copying private state or raw errors.
        code=result.get('code')
        outcome=result.get('status') if result.get('status') in ('published','deferred') else 'requires_action'
        diagnostics.record('control_result',root=root,component='runtime_control',store='dixy',
                           operation='dixy_refresh_tick',outcome=outcome,
                           code='SUCCESS' if result.get('status')=='published' else code if code in _CODES else 'DIXY_AUTO_FAILED',
                           ok=result.get('status')=='published')
    return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--context',default='home')
    parser.add_argument('--scheduled',action='store_true',
                        help='An existing valid recovery latch is an observed pause, not a new failed operation.')
    args=parser.parse_args()
    result=tick(args.context)
    print(json.dumps(result,allow_nan=False))
    if (args.scheduled and result.get('status')=='requires_action'
            and result.get('code')=='DIXY_RECOVERY_REQUIRED'
            and result.get('control_status')=='recovery_required'
            and result.get('control_reason') in {'OUTCOME_UNKNOWN','UPSTREAM_REFUSAL'}):
        return 0  # Keep the latch and requires_action result; no recovery or retry.
    return 1 if result.get('status')=='requires_action' else 0


if __name__=='__main__':raise SystemExit(main())
