"""Observed Pyaterochka public search profile; no HTTP or account access."""
from . import x5_catalog as _shared
from .x5_catalog import DIGITS, PRICE, KEYS, ITEM_KEYS, product_id

STORE_CODE = '5413'
SOURCE = 'https://5d.5ka.ru/api/catalog/v3/stores/5413/search'


def image_url(raw):
    return _shared.image_url(raw, store='pyaterochka')


def product_url(raw, sku):
    return _shared.product_url(raw, sku, store='pyaterochka')


def normalize(data, *, now=None, importing=False):
    return _shared.normalize(data, store='pyaterochka', now=now, importing=importing)


def project(payload, query, store_code=STORE_CODE, *, captured_at, capture_id, product_urls=None):
    return _shared.project(payload, query, store_code, store='pyaterochka', captured_at=captured_at,
                           capture_id=capture_id, product_urls=product_urls)
