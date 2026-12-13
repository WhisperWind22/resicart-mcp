"""Atomic bounded JSON export/import. No raw HAR, SQL, credentials or truncated 'full' exports."""
import json
import os
from pathlib import Path
import tempfile
from .core import AccountError, HISTORY_SOURCES, canonical, private_directory, validate_history

MAX_EXPORT=32*1024*1024


def import_document(document,store):
    if isinstance(document,list):items=document
    elif isinstance(document,dict):
        if set(document)!={'version','store','complete','basis','items'} or type(document['version']) is not int or document['version']!=1 or document['complete'] is not False or document['basis'] not in ('received_only','all_statuses'):
            raise AccountError('HISTORY_EXPORT_SCHEMA_INVALID')
        if document['store']!=store:raise AccountError('HISTORY_STORE_MISMATCH')
        items=document['items']
    else:raise AccountError('HISTORY_EXPORT_SCHEMA_INVALID')
    if not isinstance(items,list) or len(items)>10000:raise AccountError('HISTORY_SIZE_LIMIT')
    rows=[];seen=set()
    for item in items:
        if not isinstance(item,dict):raise AccountError('HISTORY_SCHEMA_INVALID')
        value=dict(item)
        source=value.pop('source',None)
        if source is not None and (not isinstance(source,str) or source not in HISTORY_SOURCES):
            raise AccountError('HISTORY_SOURCE_INVALID')
        row=validate_history(value);key=row['order_id'],row['line_id']
        if key in seen:raise AccountError('DUPLICATE_HISTORY_LINE')
        seen.add(key);rows.append(row)
    return rows


def export_file(s,path,*,query='',include_uncertain=False,max_bytes=MAX_EXPORT):
    if (not isinstance(query,str) or len(query)>200 or type(include_uncertain) is not bool
            or type(max_bytes) is not int or not 1<=max_bytes<=MAX_EXPORT):raise AccountError('EXPORT_OPTIONS_INVALID')
    path=Path(path).absolute();private_directory(path.parent)
    if path.exists() or path.is_symlink():raise AccountError('EXPORT_ALREADY_EXISTS')
    fd,temp=tempfile.mkstemp(prefix='.history-export-',dir=path.parent)
    count=total=0
    try:
        with os.fdopen(fd,'wb') as f,s.db() as db:
            # One SQLite read transaction: unlike interactive pagination, this
            # export observes a consistent local view while streaming rows.
            db.execute('BEGIN')
            def write(raw):
                nonlocal total
                total+=len(raw)
                if total>max_bytes:raise AccountError('EXPORT_SIZE_LIMIT')
                f.write(raw)
            meta={'version':1,'store':s.store,'complete':False,'basis':'all_statuses' if include_uncertain else 'received_only'}
            write((canonical(meta)[:-1]+',"items":[').encode())
            sql='SELECT payload,source FROM history WHERE store=? AND account=? AND generation=? AND instr(title_fold,?)>0'
            if not include_uncertain:sql+=" AND status='received'"
            sql+=' ORDER BY rowid'
            for row in db.execute(sql,(s.store,s.account,s.history_generation,query.casefold())):
                if count>=10000:raise AccountError('EXPORT_ROW_LIMIT')
                if count:write(b',')
                write(canonical({**json.loads(row['payload']),'source':row['source']}).encode());count+=1
            write(b']}\n');f.flush();os.fsync(f.fileno())
        # Create-only publication prevents clobbering an existing file in a race.
        try:os.link(temp,path)
        except FileExistsError:raise AccountError('EXPORT_ALREADY_EXISTS') from None
    finally:
        try:os.unlink(temp)
        except FileNotFoundError:pass
    return {'exported':count,'complete':False,'local_export_complete':True,'format':'localcart_history_v1'}
