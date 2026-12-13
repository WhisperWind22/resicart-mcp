"""Authorized cookie sessions retain browser expiry semantics; fixtures only."""
import json
import time
from http.cookiejar import CookieJar
from types import SimpleNamespace

import pytest

from ozon_mcp import addressed_catalog, fashion
from ozon_mcp.grocery import StoreError
from ozon_mcp.store_sessions import import_snapshot, read_private


def test_lavka_imported_authorized_session_cookie_keeps_session_expiry(tmp_path):
    captured = time.time()
    snapshot = {
        "version": 1, "store": "lavka", "context_id": "home", "scope": "catalog",
        "incognito": True, "captured_at": captured, "account_consent": False,
        "yandex_sso_consent": False, "user_agent": "Fixture Browser",
        "cookies": [{"domain": ".lavka.yandex.ru", "name": "session_fixture", "value": "synthetic",
                     "path": "/", "secure": True, "hostOnly": False, "httpOnly": True,
                     "sameSite": "lax", "session": True, "expires": None}],
    }
    import_snapshot(snapshot, tmp_path / "private")
    stored = read_private(tmp_path / "private/contexts/home/lavka-cookies.json")
    ctx = SimpleNamespace(store="lavka", session=stored)
    jar = CookieJar()

    addressed_catalog.cookie_jar(ctx, jar)

    [cookie] = list(jar)
    assert cookie.expires is None
    assert cookie.discard is True
    assert cookie.secure is True
    assert cookie.domain == ".lavka.yandex.ru"


def test_lavka_persistent_cookie_is_capped_by_snapshot_deadline():
    until = time.time() + 1800
    ctx = SimpleNamespace(store="lavka", session={"valid_until": until, "cookies": [
        {"domain": ".lavka.yandex.ru", "name": "persistent_fixture", "value": "synthetic",
         "path": "/", "secure": False, "session": False, "expires": until + 86400},
    ]})
    jar = CookieJar()

    addressed_catalog.cookie_jar(ctx, jar)

    [cookie] = list(jar)
    assert cookie.expires == int(until)
    assert cookie.discard is False
    assert cookie.secure is False


def test_lavka_session_cookie_with_invented_expiry_is_rejected():
    ctx = SimpleNamespace(store="lavka", session={"valid_until": time.time() + 1800, "cookies": [
        {"domain": ".lavka.yandex.ru", "name": "session_fixture", "value": "synthetic",
         "path": "/", "secure": True, "session": True, "expires": time.time() + 600},
    ]})

    with pytest.raises(StoreError, match="SESSION_INVALID"):
        addressed_catalog.cookie_jar(ctx, CookieJar())


def test_lamoda_reader_accepts_only_its_imported_session_cookies(tmp_path):
    path = tmp_path / "contexts/home/lamoda-cookies.json"
    path.parent.mkdir(parents=True)
    envelope = {
        "version": 2, "store": "lamoda", "context_id": "home",
        "captured_at": time.time(), "valid_until": time.time() + 1800,
        "cookies": [{"domain": ".lamoda.ru", "name": "session_fixture", "value": "synthetic",
                     "path": "/", "secure": True, "hostOnly": False, "httpOnly": True,
                     "session": True, "expires": None}],
    }
    path.write_text(json.dumps(envelope), encoding="utf-8")
    path.chmod(0o600)
    created = []

    class Fake:
        def __init__(self):
            self.cookies = SimpleNamespace(jar=CookieJar())
            self.closed = False
            created.append(self)

        def close(self):
            self.closed = True

    reader = fashion.Reader("lamoda", "home", root=tmp_path, factory=Fake)
    try:
        [cookie] = list(created[0].cookies.jar)
        assert cookie.value == "synthetic"
        assert cookie.expires is None
        assert cookie.discard is True
        status = fashion.status("lamoda", "home", root=tmp_path)
        assert status["cookies_present"] is True
        assert status["authenticated_verified"] is False
    finally:
        reader.close()
    assert created[0].closed


def test_lamoda_search_reports_cookie_use_without_claiming_authentication(tmp_path, monkeypatch):
    path = tmp_path / "contexts/home/lamoda-cookies.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({
        "version": 2, "store": "lamoda", "context_id": "home",
        "captured_at": time.time(), "valid_until": time.time() + 1800,
        "cookies": [{"domain": ".lamoda.ru", "name": "session_fixture", "value": "synthetic",
                     "path": "/", "secure": True, "hostOnly": False, "httpOnly": True,
                     "session": True, "expires": None}],
    }), encoding="utf-8")
    path.chmod(0o600)
    monkeypatch.setattr(fashion.time, "sleep", lambda _: None)
    fashion._LAST_REQUEST.pop("lamoda", None)

    class Fake:
        def __init__(self):
            self.cookies = SimpleNamespace(jar=CookieJar())
            self.closed = False

        def request(self, _method, _url, **kwargs):
            html = ('<article><a href="/p/mp002xm12345/clothes-example/">'
                    '<img alt="Пальто" src="https://a.lmcdn.ru/p.jpg"></a></article>').encode()
            kwargs["content_callback"](html)
            return SimpleNamespace(status_code=200, headers={"content-type": "text/html"})

        def close(self):
            self.closed = True

    fake = Fake()
    result = fashion.search("lamoda", "пальто", root=tmp_path, factory=lambda: fake)

    assert result["session_cookies_applied"] is True
    assert result["authenticated_verified"] is False
    assert fake.closed


def test_lamoda_401_requests_local_session_refresh_without_retry(tmp_path, monkeypatch):
    path = tmp_path / "contexts/home/lamoda-cookies.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({
        "version": 2, "store": "lamoda", "context_id": "home",
        "captured_at": time.time(), "valid_until": time.time() + 1800,
        "cookies": [{"domain": ".lamoda.ru", "name": "session_fixture", "value": "synthetic",
                     "path": "/", "secure": True, "hostOnly": False, "httpOnly": True,
                     "session": True, "expires": None}],
    }), encoding="utf-8")
    path.chmod(0o600)
    monkeypatch.setattr(fashion.time, "sleep", lambda _: None)
    fashion._LAST_REQUEST.pop("lamoda", None)

    class Rejected:
        def __init__(self):
            self.cookies = SimpleNamespace(jar=CookieJar())
            self.calls = 0
            self.closed = False

        def request(self, _method, _url, **kwargs):
            self.calls += 1
            return SimpleNamespace(status_code=401, headers={})

        def close(self):
            self.closed = True

    fake = Rejected()
    with pytest.raises(StoreError, match="^SESSION_REAUTH_REQUIRED$"):
        fashion.search("lamoda", "пальто", root=tmp_path, factory=lambda: fake)

    assert fake.calls == 1 and fake.closed
