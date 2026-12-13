"""Trusted local reader advisory; absence retains the legacy bind-mount restart."""
from pathlib import Path
import stat
from .accounts.core import AccountError


def reload_strategy(root):
    from .store_sessions import read_private
    path=Path(root)/'catalog-reader-policy.json'
    if not path.exists() and not path.is_symlink():return 'restart_required'
    try:
        info=path.lstat()
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode)!=0o600:raise ValueError
        value=read_private(path,1024)
        if (not isinstance(value,dict) or set(value)!={'version','mode'}
                or type(value['version']) is not int or value['version']!=1
                or value['mode']!='native_live_reload'):
            raise ValueError
    except (AccountError,OSError,ValueError):
        raise AccountError('CATALOG_RELOAD_POLICY_INVALID') from None
    return 'native_live_reload'
