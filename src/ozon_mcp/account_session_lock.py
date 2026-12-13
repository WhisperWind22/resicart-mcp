"""One account import mutex shared by readers and the fixed session receiver."""
import hashlib
import os
from pathlib import Path

from .accounts.core import AccountError, LABEL, STORES, private_directory


def account_lock_path(config_root, store, account):
    if (not isinstance(store,str) or store not in STORES or not isinstance(account,str)
            or not LABEL.fullmatch(account)):
        raise AccountError('PRIVATE_PATH_UNSAFE')
    config_root=Path(config_root).absolute()
    if '..' in config_root.parts:raise AccountError('PRIVATE_PATH_UNSAFE')
    if 'LOCALCART_ACCOUNT_LOCK_ROOT' not in os.environ:
        return config_root/'accounts'/store/account/'.session.json.import-lock'
    root=Path(os.environ['LOCALCART_ACCOUNT_LOCK_ROOT'])
    # The operator provisions this existing owner-private root. Never fall back
    # to another mutex when opt-in is malformed or inaccessible.
    if not root.is_absolute() or not root.exists():raise AccountError('PRIVATE_PATH_UNSAFE')
    try:
        root=private_directory(root)
        identity=hashlib.sha256(str(config_root).encode()).hexdigest()
        for part in (identity,store,account):root=private_directory(root/part)
    except OSError:
        raise AccountError('PRIVATE_DIRECTORY_PERMISSIONS') from None
    return root/'.session.json.import-lock'
