"""Pure renewal navigation classification; transient errors are not CAPTCHA proof."""
from __future__ import annotations


def navigation_failure(status: int | None) -> str | None:
    """Return an existing renewal-policy code, without reading response bodies.

    A rate limit uses the normal cooldown, not a permanent authentication latch.
    Absence of a response is a transport failure, not evidence of a logged-out user.
    """
    if type(status) is not int:
        return 'BROWSER_FAILED'
    if status == 200:
        return None
    if status == 401:
        return 'REAUTH_REQUIRED'
    if status == 429:
        return 'COOLDOWN'
    if status in (403, 498):
        return 'INTERACTIVE_AUTH_REQUIRED'
    return 'BROWSER_FAILED'
