from copy import deepcopy

import pytest

from ozon_mcp.lightpanda_partition import FirstPartyPartitionJar, PARTITION
from ozon_mcp.server_refresh import ServerRefreshError

NOW = 1800000000
JOB = dict(store="ozon", scope="catalog", context_id="home",
           account_consent=False, yandex_sso_consent=False)


def cookie(name="fixture_partition", *, partitioned=True, **changes):
    result = dict(name=name, value="seeded", domain=".ozon.ru", path="/", secure=True,
                  httpOnly=True, hostOnly=False, sameSite="no_restriction",
                  session=False, expires=NOW + 3600)
    if partitioned:
        result["partitionKey"] = deepcopy(PARTITION)
    return result | changes


def jar(*rows):
    return FirstPartyPartitionJar(JOB, list(rows) or [cookie()], now=NOW)


def response(value):
    return [{"name": "Set-Cookie", "value": value}]


def set_cookie(value="rotated", **options):
    attrs = dict(Domain=".ozon.ru", Path="/", Secure=None, HttpOnly=None,
                 SameSite="None", Partitioned=None)
    attrs.update(options)
    return "fixture_partition=" + value + "; " + "; ".join(
        key if val is None else key + "=" + val for key, val in attrs.items()
    )


def assert_denied(fn, code=None):
    with pytest.raises(ServerRefreshError) as error:
        fn()
    if code:
        assert str(error.value) == code


def test_seed_stays_outside_browser_and_merge_preserves_all_attributes():
    seed = cookie()
    ordinary = cookie("fixture_ordinary", partitioned=False)
    bridge = jar(seed, ordinary)
    assert bridge.browser_seed() == [ordinary]
    assert bridge.merge_browser([ordinary], now=NOW) == [ordinary, seed]
    copy = bridge.browser_seed()
    copy[0]["value"] = "changed"
    seed["partitionKey"]["topLevelSite"] = "https://example.test"
    assert bridge.merge_browser([ordinary], now=NOW)[1]["partitionKey"] == PARTITION
    assert bridge.browser_seed()[0]["value"] == "seeded"


@pytest.mark.parametrize("changes", [
    {"httpOnly": False}, {"secure": False}, {"sameSite": "lax"},
    {"partitionKey": {"topLevelSite": "https://example.test", "hasCrossSiteAncestor": False}},
    {"partitionKey": {"topLevelSite": "https://ozon.ru", "hasCrossSiteAncestor": True}},
    {"partitionKey": {"topLevelSite": "https://ozon.ru"}},
])
def test_unsupported_partition_seed_is_rejected(changes):
    assert_denied(lambda: jar(cookie(**changes)))


@pytest.mark.parametrize("changes", [
    {"store": "lavka"}, {"scope": "account"}, {"context_id": "other"},
    {"account_consent": True}, {"yandex_sso_consent": True},
])
def test_jar_cannot_be_reused_for_other_targets(changes):
    assert_denied(lambda: FirstPartyPartitionJar(JOB | changes, [cookie()], now=NOW))


def test_headers_preserve_ordinary_fields_and_send_exact_partition_value():
    bridge = jar()
    headers = {"User-Agent": "ResiCart fixture", "cookie": "fixture_ordinary=ordinary"}
    out = bridge.request_headers(headers, "https://www.ozon.ru/catalog/", now=NOW)
    assert out == [{"name": "User-Agent", "value": "ResiCart fixture"},
                   {"name": "cookie", "value": "fixture_ordinary=ordinary; fixture_partition=seeded"}]
    assert headers["cookie"] == "fixture_ordinary=ordinary"


@pytest.mark.parametrize("url", [
    "http://www.ozon.ru/", "https://example.test/", "https://ozon.ru.example.test/",
    "https://sub.ozon.ru/", "https://user@www.ozon.ru/", "https://www.ozon.ru:444/",
])
def test_partition_header_is_never_added_outside_pinned_first_party(url):
    assert jar().request_headers({"Accept": "text/html"}, url, now=NOW) == [
        {"name": "Accept", "value": "text/html"}
    ]


def test_host_only_and_cookie_path_boundary_are_enforced():
    bridge = jar(cookie(domain="www.ozon.ru", hostOnly=True, path="/catalog"))
    assert bridge.request_headers({}, "https://ozon.ru/catalog/", now=NOW) == []
    assert bridge.request_headers({}, "https://www.ozon.ru/catalogue", now=NOW) == []
    assert bridge.request_headers({}, "https://www.ozon.ru/catalog", now=NOW) == [
        {"name": "Cookie", "value": "fixture_partition=seeded"}
    ]
    assert bridge.request_headers({}, "https://www.ozon.ru/catalog/page", now=NOW)


def test_expired_external_cookie_is_not_sent_or_resurrected():
    ordinary = cookie("fixture_ordinary", partitioned=False, session=True, expires=None)
    bridge = jar(cookie(expires=NOW + 1), ordinary)
    assert bridge.request_headers({}, "https://www.ozon.ru/", now=NOW + 2) == []
    assert bridge.merge_browser([ordinary], now=NOW + 2) == [ordinary]


@pytest.mark.parametrize("headers", [
    {"Cookie": "fixture_partition=forged"},
    {"Cookie": "other=one", "cookie": "more=two"},
    {"Cookie": "other=one; other=two"},
    {"Cookie": "not-a-cookie"}, {"X-Test": "one\r\nCookie: leaked"},
    {"bad header": "value"},
])
def test_malformed_or_colliding_request_headers_stop_before_dispatch(headers):
    assert_denied(lambda: jar().request_headers(headers, "https://www.ozon.ru/", now=NOW),
                  "POLICY_DENIED")


def test_browser_cookie_cannot_replace_or_impersonate_external_partition():
    bridge = jar()
    assert_denied(lambda: bridge.merge_browser([cookie(partitioned=False)], now=NOW))
    assert_denied(lambda: bridge.merge_browser([cookie()], now=NOW))
    assert bridge.merge_browser([], now=NOW) == [cookie()]


def test_http_rotation_preserves_partition_and_scope():
    bridge = jar()
    bridge.observe_response(response(set_cookie(**{"Max-Age": "1800"})),
                            "https://www.ozon.ru/", now=NOW + 10)
    row = bridge.merge_browser([], now=NOW + 10)[0]
    assert row == cookie(value="rotated", expires=NOW + 1810)
    assert bridge.request_headers({}, "https://www.ozon.ru/", now=NOW + 10) == [
        {"name": "Cookie", "value": "fixture_partition=rotated"}
    ]


def test_explicit_deletion_removes_only_the_matching_external_cookie():
    ordinary = cookie("fixture_ordinary", partitioned=False)
    bridge = jar(cookie(), ordinary)
    bridge.observe_response(response(set_cookie("", **{"Max-Age": "0"})),
                            "https://www.ozon.ru/", now=NOW)
    assert bridge.merge_browser([ordinary], now=NOW) == [ordinary]
    assert bridge.request_headers({}, "https://www.ozon.ru/", now=NOW) == []


def test_nonpartitioned_headers_remain_the_browser_responsibility():
    bridge = jar()
    bridge.observe_response(response("fixture_partition=not-ours; HttpOnly; Secure"),
                            "https://www.ozon.ru/", now=NOW)
    assert bridge.merge_browser([], now=NOW) == [cookie()]


def test_new_session_cookie_uses_rfc_default_path_and_host_only_domain():
    bridge = jar()
    bridge.observe_response(response(
        "fixture_new=rotated; Secure; HttpOnly; SameSite=None; Partitioned"
    ), "https://www.ozon.ru/catalog/search", now=NOW)
    row = next(r for r in bridge.merge_browser([], now=NOW) if r["name"] == "fixture_new")
    assert row["domain"] == "www.ozon.ru" and row["hostOnly"] is True
    assert row["path"] == "/catalog" and row["session"] is True and row["expires"] is None
    assert row["partitionKey"] == PARTITION


def test_max_age_takes_precedence_over_old_expires_and_dates_are_not_renewed():
    bridge = jar()
    bridge.observe_response(response(set_cookie(**{
        "Max-Age": "120", "Expires": "Thu, 01 Jan 1970 00:00:01 GMT"
    })), "https://www.ozon.ru/", now=NOW)
    assert bridge.merge_browser([], now=NOW)[0]["expires"] == NOW + 120
    bridge.observe_response(response(set_cookie(Expires="Wed, 01 Jan 2031 00:00:00 GMT")),
                            "https://www.ozon.ru/", now=NOW)
    assert bridge.merge_browser([], now=NOW)[0]["expires"] == 1924992000


@pytest.mark.parametrize("line", [
    "fixture_partition=rotated; Partitioned; Secure; SameSite=None",
    "fixture_partition=rotated; Partitioned; HttpOnly; SameSite=None",
    "fixture_partition=rotated; Partitioned; HttpOnly; Secure; SameSite=Lax",
    set_cookie(Domain=".example.test"), set_cookie(Path="/different"),
    set_cookie(**{"Max-Age": "not-a-number"}), set_cookie(Expires="nonsense"),
    set_cookie() + "; Domain=.ozon.ru", set_cookie() + "; Partitioned",
    set_cookie() + "; Unexpected=attribute", set_cookie() + "\r\nX-Test: bad",
])
def test_bad_partition_response_cannot_mutate_the_external_jar(line):
    bridge = jar()
    assert_denied(lambda: bridge.observe_response(response(line), "https://www.ozon.ru/", now=NOW))
    assert bridge.merge_browser([], now=NOW) == [cookie()]


@pytest.mark.parametrize("url", ["http://www.ozon.ru/", "https://example.test/"])
def test_partition_response_from_wrong_site_is_rejected(url):
    bridge = jar()
    assert_denied(lambda: bridge.observe_response(response(set_cookie()), url, now=NOW))


def test_response_batch_is_atomic_if_later_partition_cookie_is_invalid():
    bridge = jar()
    headers = response(set_cookie()) + response(set_cookie() + "; Domain=.example.test")
    assert_denied(lambda: bridge.observe_response(headers, "https://www.ozon.ru/", now=NOW))
    assert bridge.merge_browser([], now=NOW) == [cookie()]


def test_naturally_expired_browser_cookie_does_not_remove_live_partition():
    bridge = jar()
    expired = cookie("fixture_ordinary", partitioned=False, expires=NOW + 1)
    assert bridge.merge_browser([expired], now=NOW + 2) == [cookie()]


def test_host_cookie_prefix_cannot_gain_domain_or_path_scope():
    assert_denied(lambda: jar(cookie(name="__Host-fixture")))
    bridge = jar()
    assert_denied(lambda: bridge.observe_response(response(
        "__Host-fixture=rotated; Domain=.ozon.ru; Path=/; HttpOnly; Secure; SameSite=None; Partitioned"
    ), "https://www.ozon.ru/", now=NOW))


def test_empty_attributes_and_trailing_semicolon_do_not_change_cookie_scope():
    bridge = jar()
    bridge.observe_response(response(set_cookie() + "; ;"), "https://www.ozon.ru/", now=NOW)
    assert bridge.merge_browser([], now=NOW)[0]["value"] == "rotated"


def test_empty_or_expired_seed_cannot_be_used_as_an_authenticated_source():
    assert_denied(lambda: FirstPartyPartitionJar(JOB, [], now=NOW), "SEED_INVALID")
    assert_denied(lambda: jar(cookie(expires=NOW - 1)), "SEED_INVALID")
