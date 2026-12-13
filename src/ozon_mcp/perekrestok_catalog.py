"""Observed Perekrestok public search profile; no HTTP or account access."""
from . import x5_catalog as _shared
from .x5_catalog import DIGITS, PRICE, KEYS, ITEM_KEYS, product_id

STORE_CODE = 'B505'
SOURCE = 'https://x5m.x5.ru/tcx/api/catalog/v3/stores/B505/search'


def image_url(raw):
    return _shared.image_url(raw, store='perekrestok')


def product_url(raw, sku):
    return _shared.product_url(raw, sku, store='perekrestok')


def normalize(data, *, now=None, importing=False):
    return _shared.normalize(data, store='perekrestok', now=now, importing=importing)


def project(payload, query, store_code=STORE_CODE, *, captured_at, capture_id, product_urls=None):
    return _shared.project(payload, query, store_code, store='perekrestok', captured_at=captured_at,
                           capture_id=capture_id, product_urls=product_urls)
