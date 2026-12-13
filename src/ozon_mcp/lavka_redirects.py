"""Allow only bounded, first-party Lavka read redirects; never replay a write.

This is URL policy, not a new authentication flow. The caller retains the same
session, method/body, request budget and response limits on every hop.
"""
from __future__ import annotations

import re
from urllib.parse import urljoin, urlsplit, urlunsplit

ORIGIN = 'https://lavka.yandex.ru'
MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_LOGIN_HOSTS = frozenset({'passport.yandex.ru', 'passport.yandex.com', 'id.yandex.ru'})
_CATEGORY = r'[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*'
_LANDING_PATH = re.compile(
    r'/(?:[0-9]+/?|(?:[0-9]+/)?(?:supermarket(?:/catalog/grocery(?:/category/'
    + _CATEGORY + r')?)?|catalog/grocery(?:/category/' + _CATEGORY
    + r')?|category/' + _CATEGORY + r'|search)/?)?'
)


class RedirectError(ValueError):
    """Value-free code: Location may contain private tokens and is never exposed."""


def _next_url(current: str, location: str | None, status: int, *, method: str,
             bootstrap: bool, read_only: bool, seen: set[str]) -> str:
    """Validate a single hop. API redirects may only canonicalize the same path.

GET bootstrap can move between first-party storefront landing pages. Read-only
POSTs require 307/308; changing POST to GET or redirecting to another API is not
an equivalent request. Query parameters on API calls must remain unchanged.
"""
    if status not in _REDIRECT_STATUSES:
        raise RedirectError('LAVKA_REDIRECT_UNSUPPORTED')
    if not isinstance(location, str) or not location:
        raise RedirectError('LAVKA_REDIRECT_MISSING_LOCATION')
    if (len(location) > 4096 or '\\' in location
            or any(not 33 <= ord(c) <= 126 for c in location)):
        raise RedirectError('LAVKA_REDIRECT_DENIED')
    try:
        source = urlsplit(current)
        target = urlsplit(urljoin(current, location))
        if (source.scheme != 'https' or source.netloc != 'lavka.yandex.ru'
                or target.scheme != 'https' or target.username is not None
                or target.password is not None or target.port not in (None, 443)
                or target.fragment):
            raise ValueError
    except ValueError:
        raise RedirectError('LAVKA_REDIRECT_DENIED') from None
    # Recognize interactive destinations without following them or forwarding
    # any cookies, CSRF tokens, request bodies or other account headers.
    if target.hostname in _LOGIN_HOSTS:
        raise RedirectError('SESSION_REAUTH_REQUIRED')
    if target.hostname == 'smartcaptcha.yandexcloud.net':
        raise RedirectError('CHALLENGE_REQUIRED')
    if target.hostname != 'lavka.yandex.ru':
        raise RedirectError('LAVKA_REDIRECT_DENIED')
    path = target.path or '/'
    first = path.strip('/').split('/', 1)[0].casefold()
    if first in {'showcaptcha', 'checkcaptcha', 'captcha', 'smartcaptcha'}:
        raise RedirectError('CHALLENGE_REQUIRED')
    if first in {'auth', 'login', 'authorize', 'passport'}:
        raise RedirectError('SESSION_REAUTH_REQUIRED')
    if not read_only:
        raise RedirectError('LAVKA_REDIRECT_WRITE_DENIED')
    if bootstrap:
        if method != 'GET' or not _LANDING_PATH.fullmatch(path):
            raise RedirectError('LAVKA_REDIRECT_DENIED')
    elif (method not in {'GET', 'POST'} or (method == 'POST' and status not in {307, 308})
          or path.rstrip('/') != source.path.rstrip('/') or target.query != source.query
          or not path.startswith('/api/') or '%' in path or '\\' in path
          or any(part in {'.', '..', ''} for part in path.strip('/').split('/'))):
        raise RedirectError('LAVKA_REDIRECT_DENIED')
    # Canonical origin also makes an explicit :443 or upper-case host unable to
    # evade loop detection. Neither query strings nor target URLs are logged.
    url = urlunsplit(('https', 'lavka.yandex.ru', path, target.query, ''))
    if url in seen:
        raise RedirectError('LAVKA_REDIRECT_LOOP')
    if len(seen) > MAX_REDIRECTS:
        raise RedirectError('LAVKA_REDIRECT_LIMIT')
    return url


def next_url(current: str, location: str | None, status: int, *, method: str,
             bootstrap: bool, read_only: bool, seen: set[str]) -> str:
    """Apply policy unchanged, and record a redacted decision for incident diagnosis."""
    from .diagnostics import record, safe_url
    code = 'UNKNOWN'
    try:
        result = _next_url(current, location, status, method=method, bootstrap=bootstrap,
                         read_only=read_only, seen=seen)
        code = 'FOLLOW'
        return result
    except RedirectError as error:
        code = str(error)
        raise
    finally:
        # Diagnostics must not change the outcome of a request.
        try:
            record('redirect', component='lavka_redirect', store='lavka', status=status,
                   method=method, source=safe_url(current), target=safe_url(location, current),
                   hop=len(seen), code=code)
        except Exception:
            pass
