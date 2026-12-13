"""Ozon review photos stay attached to their own review and use the CDN policy."""
import pytest

from ozon_mcp import parse


def raw_review(review_id="review-one", photos=None):
    return {
        "uuid": review_id,
        "itemId": "1837133915",
        "content": {"score": 4, "comment": "Фото товара", "photos": photos or [],
                    "videos": [{"url": "https://example.invalid/video"}]},
    }


def test_review_exposes_only_its_nested_photo_urls_and_keeps_media_counts():
    photos = [
        {"name": "", "url": "https://ir.ozone.ru/s3/rp-photo-15/review-a.jpeg",
         "width": 900, "height": 1200, "UUID": "photo-one", "published": True,
         "iconBlur": None},
        {"name": "", "url": "https://ir-2.ozone.ru/s3/rp-photo-14/review-b.jpeg",
         "width": 900, "height": 1200, "UUID": "photo-two", "published": True},
    ]
    result = parse.review(raw_review(photos=photos), {})
    assert result["photo_urls"] == [photo["url"] for photo in photos]
    assert result["review_id"] == "review-one" and result["sku"] == 1837133915
    assert result["photos"] == 2 and result["videos"] == 1
    assert "UUID" not in str(result) and "iconBlur" not in result


@pytest.mark.parametrize("url", [
    "http://ir.ozone.ru/s3/photo.jpeg",
    "https://ir.ozone.ru.evil.test/photo.jpeg",
    "https://evil.test/photo.jpeg",
    "https://ir.ozone.ru@evil.test/photo.jpeg",
    "https://ir.ozone.ru:443/photo.jpeg",
    "https://ir.ozone.ru/photo.jpeg?session=private",
    "https://ir.ozone.ru/photo.jpeg#private",
    "https://ir.ozone.ru/../photo.jpeg",
    "https://ir.ozone.ru/%2e%2e/photo.jpeg",
    "https://ir.ozone.ru/\\photo.jpeg",
])
def test_rejected_photo_url_does_not_change_reported_media_counts(url):
    result = parse.review(raw_review(photos=[{"url": url}]), {})
    assert result["photos"] == 1 and result["videos"] == 1
    assert "photo_urls" not in result
    assert url not in str(result)


def test_photo_urls_are_not_invented_from_counts_or_unrelated_review_fields():
    raw = raw_review(photos=[{"UUID": "photo-without-url", "width": 900}])
    raw["author"] = {"avatar": "https://ir.ozone.ru/s3/avatar.jpeg"}
    raw["comments"] = {"photos": [{"url": "https://ir.ozone.ru/s3/comment.jpeg"}]}
    result = parse.review(raw, {"1837133915": {"image": "https://ir.ozone.ru/s3/product.jpeg"}})
    assert result["photos"] == 1 and "photo_urls" not in result


def test_photo_urls_do_not_leak_between_reviews_and_are_bounded():
    first = raw_review(photos=[{"url": "https://ir.ozone.ru/s3/first.jpeg"}])
    second = raw_review("review-two", photos=[
        {"url": f"https://ir.ozone.ru/s3/second-{i}.jpeg"} for i in range(12)
    ])
    a, b = parse.review(first, {}), parse.review(second, {})
    assert a["photo_urls"] == ["https://ir.ozone.ru/s3/first.jpeg"]
    assert b["photos"] == 12 and len(b["photo_urls"]) == 8
    assert all("second-" in url for url in b["photo_urls"])
