"""Actionable session failures in existing tools; no diagnostic MCP tool."""
from __future__ import annotations

_MESSAGES = {
    'SESSION_REAUTH_REQUIRED': 'Lamoda отклонила запрос с текущей сессией. Создайте новый снимок в браузере и импортируйте его локально; не отправляйте cookies в чат.',
    'WB_TOKEN_EXPIRED': 'Истёк срок Bearer по полю exp. Обновите WB-сессию через расширение и импортируйте её локально; токен в чат не отправляйте.',
    'WB_SESSION_EXPIRED': 'Истёк срок локального снимка WB-сессии. Создайте новый снимок в расширении и импортируйте его на хосте MCP.',
    'SESSION_EXPIRED': 'Истёк срок снимка cookies WB. Создайте и импортируйте новый согласованный снимок сессии.',
    'SESSION_EXPIRED_OR_WRONG_CONTEXT': 'Снимок WB истёк либо принадлежит другому контексту. Проверьте контекст и импортируйте новый снимок через расширение.',
    'WB_SESSION_COOKIE_MISMATCH': 'Cookies и заголовки WB взяты из разных снимков. Импортируйте их вместе из одного успешного запроса.',
    'WB_AUTH_CONTEXT_MISSING': 'Нет контекста авторизации WB. Импортируйте согласованный снимок cookies и заголовков через расширение.',
}


def explain(store: str, error: Exception) -> str:
    """Keep machine-readable codes and distinguish expiry from upstream blocking."""
    code = str(error).split(':', 1)[0]
    if store == 'wildberries' and code in _MESSAGES:
        return f'{code}: {_MESSAGES[code]}'
    return str(error)
