"""Golden routing boundaries extracted from WB's official frontend, no network.

Source: https://static-basket-01.wbbasket.ru/vol2/site/app/c/entry.65f31c0d89cf86ee.js
Source SHA256: 682bdb6c448d0058eeaee3d49283dcd833d836f17e43fdfa2731cae1f9d92994
The frontend's broad last-shard fallback is intentionally not reproduced.
"""
from urllib.parse import urlsplit

import pytest

from ozon_mcp import fashion

SHARDS = (
        (0, 143, '01'), (144, 287, '02'), (288, 431, '03'),
        (432, 719, '04'), (720, 1007, '05'), (1008, 1061, '06'),
        (1062, 1115, '07'), (1116, 1169, '08'), (1170, 1313, '09'),
        (1314, 1601, '10'), (1602, 1655, '11'), (1656, 1919, '12'),
        (1920, 2045, '13'), (2046, 2189, '14'), (2190, 2405, '15'),
        (2406, 2621, '16'), (2622, 2837, '17'), (2838, 3053, '18'),
        (3054, 3269, '19'), (3270, 3485, '20'), (3486, 3701, '21'),
        (3702, 3917, '22'), (3918, 4133, '23'), (4134, 4349, '24'),
        (4350, 4565, '25'), (4566, 4877, '26'), (4878, 5189, '27'),
        (5190, 5501, '28'), (5502, 5813, '29'), (5814, 6125, '30'),
        (6126, 6437, '31'), (6438, 6749, '32'), (6750, 7061, '33'),
        (7062, 7373, '34'), (7374, 7685, '35'), (7686, 7997, '36'),
        (7998, 8309, '37'), (8310, 8741, '38'), (8742, 9173, '39'),
        (9174, 9605, '40'), (9606, 10373, '41'), (10374, 11141, '42'),
        (11142, 11909, '43'), (11910, 12677, '44'), (12678, 13445, '45'),
        (13446, 14213, '46'), (14214, 14981, '47'), (14982, 15749, '48'),
        (15750, 16517, '49'), (16518, 17285, '50'), (17286, 18053, '51'),
        (18054, 18821, '52'), (18822, 19589, '53'), (19590, 20357, '54'),
        (20358, 21125, '55'), (21126, 21893, '56'), (21894, 22661, '57'),
        (22662, 23429, '58'), (23430, 24197, '59'), (24198, 24965, '60'),
        (24966, 25733, '61'), (25734, 26501, '62'), (26502, 27269, '63'),
        (27270, 28037, '64'), (28038, 28805, '65'),
)


def sku_for_volume(volume):
    return str(volume * 100000 or 1000)


@pytest.mark.parametrize('lower,upper,shard', SHARDS)
def test_official_range_boundaries(lower, upper, shard):
    for volume in {lower, upper}:
        sku = sku_for_volume(volume)
        images = fashion.wb_images(sku, 1)
        assert len(images) == 1
        parsed = urlsplit(images[0])
        assert parsed.scheme == 'https'
        assert parsed.netloc == f'basket-{shard}.wbbasket.ru'
        assert parsed.path == f'/vol{volume}/part{int(sku) // 1000}/{sku}/images/c516x688/1.webp'
        assert parsed.query == parsed.fragment == ''
        assert fashion.image_url('wildberries', images[0]) == images[0]


def test_snapshot_ranges_are_contiguous_and_bounded():
    assert len(SHARDS) == 65
    assert SHARDS[0][0] == 0 and SHARDS[-1][1] == 28805
    for previous, current in zip(SHARDS, SHARDS[1:]):
        assert current[0] == previous[1] + 1
        assert int(current[2]) == int(previous[2]) + 1


@pytest.mark.parametrize('volume', [28806, 30000, 99999])
def test_unknown_volumes_do_not_reuse_last_shard(volume):
    assert fashion.wb_images(sku_for_volume(volume), 8) == []


def test_observed_current_product_and_updated_old_boundaries():
    assert fashion.wb_images('952379554', 1) == [
        'https://basket-40.wbbasket.ru/vol9523/part952379/952379554/images/c516x688/1.webp'
    ]
    assert urlsplit(fashion.wb_images('478200000', 1)[0]).netloc == 'basket-26.wbbasket.ru'
    assert urlsplit(fashion.wb_images('499800000', 1)[0]).netloc == 'basket-27.wbbasket.ru'


@pytest.mark.parametrize('count', [True, False, 0, -1, 1.0, None, '3'])
def test_invalid_photo_count_does_not_make_urls(count):
    assert fashion.wb_images('952379554', count) == []


def test_photo_sequence_is_bounded_and_keeps_exact_sku():
    images = fashion.wb_images('952379554', 100)
    assert len(images) == 8 and len(set(images)) == 8
    for index, url in enumerate(images, 1):
        assert url.endswith(f'/952379554/images/c516x688/{index}.webp')
