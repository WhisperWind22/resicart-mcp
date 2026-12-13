"""Value-free session readiness layered over existing source status; no retailer request."""
from __future__ import annotations
import time
from . import wb_session
from .grocery import StoreError


def status(store: str, context: str = 'home') -> dict:
    from . import fashion
    result = fashion.status(store, context)
    if store != 'wildberries':
        return result
    result.update(auth_context_valid=False, ready_for_authenticated_request=False,
                  refresh_required=True, expires_in_seconds=None, live_verified=False,
                  expiry_policy='local_snapshot_max_1h; JWT_exp_only_shortens',
                  recovery='local_capture_import_then_recreate_container')
    try:
        _, base = fashion.profile(store, context)
        jar = fashion.cookies(store, context, base)
        auth = wb_session.load(base, context, getattr(jar, 'source_sha256', None))
        if auth is None:
            result['session_error'] = 'WB_AUTH_CONTEXT_MISSING'
        else:
            until = min(auth.valid_until, getattr(jar, 'valid_until', auth.valid_until))
            remaining = max(0, int(until - time.time()))
            if remaining <= 0:
                result['session_error'] = 'WB_SESSION_EXPIRED'
            else:
                result.update(auth_context_valid=True, expires_in_seconds=remaining,
                              refresh_required=False, session_error=None,
                              ready_for_authenticated_request=not result.get('gate', {}).get('blocked', False))
    except StoreError as exc:
        import re
        code = str(exc).split(':', 1)[0]
        result['session_error'] = code if re.fullmatch(r'[A-Z][A-Z0-9_]{2,80}', code) else 'SESSION_INVALID'
    return result
