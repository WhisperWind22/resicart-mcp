"""Fresh-context URL construction and redirect boundaries; no live requests."""
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, quote, urlencode, urlsplit

import pytest
from test_http import FakeSession, ok, redirect

from ozon_mcp import http_transport as h
from ozon_mcp.client import OzonClient, OzonError


def api(path, params, *, predicted=False):
    inner = dict(params)
    if predicted:
        inner.update(category_was_predicted="true", deny_category_prediction="true")
    return h.API + quote(path + "?" + urlencode(inner), safe="") + ("&page_changed=true" if predicted else "")


def source(**changes):
    return api(h.FRESH_SEARCH_PATH, {"text": "milk", "miniapp": "supermarket", **changes})


def destination(**changes):
    return api("/category/supermarket-molochnye-produkty-i-yaytsa-9276000/",
               {"text": "milk", "miniapp": "supermarket", **changes}, predicted=True)


def test_fresh_client_uses_fixed_native_search_context_and_preserves_filters():
    client = OzonClient.__new__(OzonClient)
    paths = []
    client.page = lambda path: (paths.append(path) or (200, {"widgetStates": {}}))
    client.fresh_search("молоко", page=2, sort="price_asc", price_min=50, price_max=200,
                        selected_filters={"delivery": ["1"], "brand": ["137859288"]})
    path = urlsplit(paths[0])
    assert path.path == h.FRESH_SEARCH_PATH
    assert parse_qs(path.query) == {
        "text": ["молоко"], "miniapp": ["supermarket"], "page": ["2"],
        "sorting": ["price"], "currency_price": ["50.000;200.000"],
        "delivery": ["1"], "brand": ["137859288"],
    }
    h.validate_url(h.API + quote(paths[0], safe=""), "GET")


def test_legacy_search_query_shape_is_unchanged():
    client = OzonClient.__new__(OzonClient)
    paths = []
    client.page = lambda path: (paths.append(path) or (200, {"widgetStates": {}}))
    client.search("milk", 1, "popular", None, None, True)
    assert paths == ["/search/?text=milk&from_global=true"]
    with pytest.raises(OzonError, match="INVALID_FRESH_CONTEXT"):
        client.search("milk", 1, "popular", None, None, True, fresh=1)
    assert len(paths) == 1


def test_fixed_fresh_root_and_predicted_category_are_allowed():
    for url in (source(), destination(),
                api(h.FRESH_SEARCH_PATH, {"miniapp": "supermarket"}),
                source(page=2, sorting="rating", delivery="1", currency_price="50.000;200.000")):
        h.validate_url(url, "GET")
    assert h._redirect_target(source(), destination(), 302) == destination()


@pytest.mark.parametrize("miniapp", ["fresh", "marketplace", "", "supermarket,marketplace", "../supermarket"])
def test_other_miniapps_are_not_permitted(miniapp):
    with pytest.raises(h.BrowserError):
        h.validate_url(source(miniapp=miniapp), "GET")


@pytest.mark.parametrize("path", ["/", "/product/123/", "/modal/aspectsNew"])
def test_fresh_context_is_not_accepted_on_other_endpoints(path):
    with pytest.raises(h.BrowserError):
        h.validate_url(api(path, {"miniapp": "supermarket"}), "GET")


def test_unmarked_other_categories_and_extra_query_parameters_stay_denied():
    urls = [api("/category/moloko-9283/", {"miniapp": "supermarket", "text": "milk"}),
            api(h.FRESH_SEARCH_PATH, {"text": "milk"}),
            source(changeAddress="1"), source(extra="value"), source(__rr="12")]
    for url in urls:
        with pytest.raises(h.BrowserError):
            h.validate_url(url, "GET")
    with pytest.raises(h.BrowserError):
        h.validate_url(source(), "POST")


@pytest.mark.parametrize("changed", [
    {"miniapp": ""}, {"miniapp": "marketplace"}, {"text": "tea"},
    {"currency_price": "1.000;999.000"}, {"delivery": "2"}, {"brand": "123"},
])
def test_redirect_must_preserve_every_requested_filter(changed):
    original = source(currency_price="50.000;200.000", delivery="1", brand="137859288")
    params = {"text": "milk", "miniapp": "supermarket", "currency_price": "50.000;200.000",
              "delivery": "1", "brand": "137859288", **changed}
    target = api("/category/supermarket-molochnye-produkty-i-yaytsa-9276000/", params, predicted=True)
    assert h._redirect_target(original, target, 302) is None


def test_redirect_cannot_drop_fresh_context_or_leave_the_reviewed_api():
    dropped = api("/category/supermarket-molochnye-produkty-i-yaytsa-9276000/", {"text": "milk"}, predicted=True)
    targets = [dropped, destination().replace("www.ozon.ru", "evil.example"),
               "https://www.ozon.ru/my/orderlist/", h.ADDRESSBOOK_URL,
               destination().replace("supermarket-molochnye-produkty-i-yaytsa-9276000", "not-a-category")]
    for target in targets:
        assert h._redirect_target(source(), target, 302) is None
    assert h._redirect_target(source().replace("www.ozon.ru", "evil.example"), destination(), 302) is None
    assert h._redirect_target(source(text=""), destination(text=""), 302) is None


def test_fresh_rr_redirect_preserves_context_and_parameters():
    original = source(delivery="1")
    assert h._redirect_target(original, original + "&__rr=1", 307) == original + "&__rr=1"
    assert h._redirect_target(original, source(delivery="2") + "&__rr=1", 307) is None


def test_transport_follows_the_single_observed_fresh_category_hop():
    fake = FakeSession([redirect(destination(), 302), ok({"widgetStates": {}})])
    with patch.dict("os.environ", {"OZON_EXPECT_CITY": "Санкт-Петербург", "OZON_COOKIE_FILE": ""}), \
            patch.object(h.time, "sleep"):
        browser = h.Browser(Path("/unused"))
        browser._session = fake
        assert browser._raw(source()).status == 200
        assert [call[1] for call in fake.calls] == [source(), destination()]
        browser.close()
