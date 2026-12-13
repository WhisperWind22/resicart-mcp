"""Generic store import over the already-paired WB Native Messaging host."""
from __future__ import annotations
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import uuid
from .accounts.core import AccountError, LABEL, canonical
from .store_sessions import (HOSTS, IMPORT_ERRORS, MAX_BYTES, SnapshotImportError,
                             import_snapshot, normalize_snapshot, read_private)

RECEIVER = '''import json,sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from ozon_mcp.store_sessions import MAX_BYTES
from ozon_mcp.store_native import receive_snapshot
result=receive_snapshot(sys.stdin.buffer.read(MAX_BYTES+1),Path(sys.argv[2]))
print(json.dumps(result))
sys.exit(2 if 'error' in result else 0)
'''


def _json(raw):
    def unique(pairs):
        value={}
        for key,item in pairs:
            if key in value:raise ValueError
            value[key]=item
        return value
    return json.loads(raw,object_pairs_hook=unique,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))


def _identity(snapshot):
    if (not isinstance(snapshot,dict) or not isinstance(snapshot.get('store'),str)
            or snapshot['store'] not in HOSTS or snapshot.get('scope') not in ('catalog','account')
            or not isinstance(snapshot.get('context_id'),str) or not LABEL.fullmatch(snapshot['context_id'])):
        return {}
    return {key:snapshot[key] for key in ('store','scope','context_id')}


def receive_snapshot(raw, root):
    """Fixed receiver response: preserve known pre-write rejection, never guess after a save."""
    result={'imported':False,'live_verified':False,'authenticated_verified':False}
    dispatched=False
    request_id=None
    try:
        if len(raw)>MAX_BYTES:raise AccountError('SNAPSHOT_TOO_LARGE')
        snapshot=_json(raw)
        if isinstance(snapshot,dict) and ('snapshot' in snapshot or 'request_id' in snapshot):
            if (set(snapshot)!={'version','request_id','snapshot'}
                    or type(snapshot['version']) is not int or snapshot['version']!=1
                    or not isinstance(snapshot['request_id'],str)
                    or str(uuid.UUID(snapshot['request_id']))!=snapshot['request_id']
                    or not isinstance(snapshot['snapshot'],dict)):
                raise ValueError
            request_id=snapshot['request_id']
            snapshot=snapshot['snapshot']
        result.update(_identity(snapshot))
        dispatched=True
        result.update(import_snapshot(snapshot,root))
    except SnapshotImportError as exc:
        result['imported']=exc.imported
        result['error']=str(exc) if str(exc) in IMPORT_ERRORS else 'SESSION_SYNC_OUTCOME_UNKNOWN'
    except Exception as exc:
        # Even an unexpected exception from a future importer may follow a write.
        result['imported']=None if dispatched else False
        code=str(exc) if isinstance(exc,AccountError) else None
        result['error']=code if code in IMPORT_ERRORS else (
            'SESSION_SYNC_OUTCOME_UNKNOWN' if dispatched else 'SESSION_IMPORT_REJECTED')
    if request_id is not None:
        try:
            from .diagnostics import native_result
            native_result({'operation':'import_store','request_id':request_id,
                           'store':result.get('store')},result,root=root)
        except Exception:
            pass  # Metadata cannot change the known import/write outcome.
    return result


def trusted_target(data):
    fields={'version','transport','ssh_host','python','source_dir','config_dir','state_dir','run_as'}
    required={'version','transport','python','source_dir','config_dir','state_dir'}
    if not isinstance(data,dict) or set(data)-fields or not required<=set(data) or type(data['version']) is not int or data['version']!=1 or data['transport'] not in ('local','ssh'):
        raise AccountError('SESSION_TARGET_INVALID')
    for key in ('python','source_dir','config_dir','state_dir'):
        v=data[key]
        if not isinstance(v,str) or not v.startswith('/') or '..' in PurePosixPath(v).parts or any(ord(c)<32 for c in v):
            raise AccountError('SESSION_TARGET_INVALID')
    if data['transport']=='ssh':
        if not isinstance(data.get('ssh_host'),str) or not re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]{0,127}',data['ssh_host']):raise AccountError('SESSION_TARGET_INVALID')
    elif 'ssh_host' in data:raise AccountError('SESSION_TARGET_INVALID')
    if 'run_as' in data and (not isinstance(data['run_as'],str) or not re.fullmatch('[a-z_][a-z0-9_-]{0,31}',data['run_as'])):raise AccountError('SESSION_TARGET_INVALID')
    return data


def load_target(config_path=None, *, account=False):
    """Use an operator-owned account pairing when explicitly configured.

    Absence preserves older account-capable local installations. An existing
    unsafe account file never falls back to the catalogue credential.
    """
    try:
        path=Path(config_path) if config_path else Path(os.environ.get('XDG_CONFIG_HOME',str(Path.home()/'.config')))/'ozon-mcp/session-target.json'
        if any((p/'.git').exists() for p in path.absolute().parents):
            raise AccountError('SESSION_TARGET_INVALID')
        if account:
            candidate=path.with_name('account-session-target.json')
            try:candidate.lstat()
            except FileNotFoundError:pass
            else:path=candidate
        return trusted_target(read_private(path,32768))
    except (AccountError,OSError,ValueError):
        raise AccountError('SESSION_TARGET_INVALID') from None


def run_receiver(snapshot, target, receiver, runner=subprocess.run, *, include_state_dir=False, request_id=None):
    """Send bounded JSON on stdin to a fixed receiver at the paired destination."""
    t = trusted_target(target)
    if type(include_state_dir) is not bool:raise AccountError('SESSION_TARGET_INVALID')
    payload=snapshot
    if request_id is not None:
        if (receiver!=RECEIVER or not isinstance(request_id,str)
                or str(uuid.UUID(request_id))!=request_id):
            raise AccountError('NATIVE_REQUEST_INVALID')
        payload={'version':1,'request_id':request_id,'snapshot':snapshot}
    raw=canonical(payload).encode()
    if request_id is not None and len(raw)>MAX_BYTES:raise AccountError('SNAPSHOT_TOO_LARGE')
    command = [t['python'], '-c', receiver, t['source_dir'], t['config_dir']]
    if include_state_dir:command.append(t['state_dir'])
    if t.get('run_as'):
        command = ['runuser', '-u', t['run_as'], '--', *command]
    if t['transport'] == 'ssh':
        command = ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                   '-o', 'ConnectTimeout=10', t['ssh_host'], shlex.join(command)]
    env = dict(os.environ)
    for key in ('CONTROL_PLANE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY', 'ANTHROPIC_API_KEY'):
        env.pop(key, None)
    return runner(command, input=raw, stdout=subprocess.PIPE,
                  stderr=subprocess.DEVNULL, timeout=45, env=env, check=False)


def handle(message, *, target=None, config_path=None, runner=subprocess.run):
    result={'version':1,'imported':False,'live_verified':False,'authenticated_verified':False}
    try:
        if not isinstance(message,dict) or set(message)!={'version','operation','request_id','context_id','snapshot'} or type(message['version']) is not int or message['version']!=1 or message['operation']!='import_store':
            raise AccountError('NATIVE_REQUEST_INVALID')
        rid=message['request_id']
        if not isinstance(rid,str) or str(uuid.UUID(rid))!=rid:raise AccountError('NATIVE_REQUEST_INVALID')
        snapshot=message['snapshot']
        result.update(request_id=rid,**_identity(snapshot))
        value=normalize_snapshot(snapshot)
        if message['context_id']!=value['context_id']:raise AccountError('NATIVE_REQUEST_INVALID')
        if target is None:
            target=load_target(config_path,account=value['scope']=='account')
        trusted_target(target)
        result['imported']=None
        completed=run_receiver(snapshot,target,RECEIVER,runner,request_id=rid)
        if len(completed.stdout)>4096:raise AccountError('SESSION_SYNC_OUTCOME_UNKNOWN')
        receipt=_json(completed.stdout)
        keys={'imported','store','scope','context_id','live_verified','authenticated_verified'}
        if (not isinstance(receipt,dict) or not keys<=set(receipt)
                or receipt['imported'] is not None and type(receipt['imported']) is not bool
                or receipt['live_verified'] is not False or receipt['authenticated_verified'] is not False
                or any(receipt[k]!=result[k] for k in ('store','scope','context_id'))):
            raise AccountError('SESSION_SYNC_OUTCOME_UNKNOWN')
        if 'error' in receipt:
            if (completed.returncode!=2 or set(receipt)!=keys|{'error'}
                    or not isinstance(receipt['error'],str) or receipt['error'] not in IMPORT_ERRORS):
                raise AccountError('SESSION_SYNC_OUTCOME_UNKNOWN')
        elif (completed.returncode!=0 or set(receipt)!=keys|{'reload_strategy','address_verification_required'}
                or receipt['imported'] is not True
                or receipt['reload_strategy'] not in ('restart_required','new_account_reader_per_call','native_live_reload')
                or receipt['reload_strategy']=='native_live_reload' and receipt['scope']!='catalog'
                or type(receipt['address_verification_required']) is not bool):
            raise AccountError('SESSION_SYNC_OUTCOME_UNKNOWN')
        result.update(receipt)
    except Exception as exc:
        code=str(exc) if isinstance(exc,AccountError) else None
        result['error']=('SESSION_SYNC_OUTCOME_UNKNOWN' if result['imported'] is None else
                         code if code in IMPORT_ERRORS|{'SESSION_TARGET_INVALID'} else 'NATIVE_REQUEST_INVALID')
    return result
