"""Exact cross-check of a public VkusVill offer against a browser candidate."""

import re

from .vkusvill_fields import MAX_PRODUCT_ID, _GOODS_URL

_MAX_SAFE_INTEGER = 2**53 - 1
_DECIMAL_COMMA = re.compile(r"(?<=[0-9]),(?=[0-9])")
_PACK = re.compile(r"(?<=[ ,])([0-9]+(?:\.[0-9]+)?) *(кг|г|мл|л|шт)\.?$")
_PACK_UNITS = {"г": ("g", 0), "кг": ("g", 3), "мл": ("ml", 0),
               "л": ("ml", 3), "шт": ("pieces", 0)}
_OTHER_QUANTITY = re.compile(
    r"(?<![0-9])[0-9]+(?:\.[0-9]+)? *(?:кг|г|мл|л|шт|штук[аи]?|"
    r"уп(?:аков(?:ка|ки|ок))?|бутыл(?:ка|ки|ок)|бан(?:ка|ки|ок)|пач(?:ка|ки|ек)|"
    r"пакет(?:а|ов|ик(?:а|ов)?)?|килограмм(?:а|ов)?|грамм(?:а|ов)?|"
    r"миллилитр(?:а|ов)?|литр(?:а|ов)?)(?!\w)"
)
_AMBIGUOUS_PACK = re.compile(
    r"\b(?:примерно|приблизительно|ориентировочно|около|порядка|"
    r"весов[а-яё]+|на развес|переменный вес|к?бжу|калорийность|"
    r"белки?|белка|протеина?|жиры?|углевод[а-яё]*|сахара|клетчатк[а-яё]*|"
    r"соли|ккал|кдж|пищевая ценность|энергетическая ценность|набор из)\b"
)
_UNCERTAIN_END = re.compile(
    r"(?:\b(?:от|до|по|менее|более|меньше|больше|минимум|максимум|"
    r"на|и|или|x|х|осталось|в наличии)\b|[~≈≃∼<>≤≥±×*+/\\(\[]|"
    r"[0-9] *[xх.,:‐‑‒–—−-]?|(?:^| )[-−]) *[:,]? *$"
)
_GRADE_END = re.compile(r"\b[сcд][012]\s*,?\s*$|№\s*[0-9]{1,3}\s*,?\s*$")
_PRICE_HINT = re.compile(
    r"\b(?:акция|скидк[а-яё]*|по карте|с (?:картой|подпиской)|по подписке|"
    r"по промокоду|при покупке|в подарок|любимая цена)\b"
)
_PRICE_TEXT = re.compile(r"([0-9]+|[0-9]{1,3}(?: [0-9]{3})+)(\.[0-9]{1,2})? *(?:₽|rub|руб\.?)")


def _normalized(value: str) -> str:
    return _DECIMAL_COMMA.sub(".", " ".join(value.casefold().split()))


def _scaled_integer(value: str, places: int) -> int | None:
    # Reject inexact conversions instead of rounding grams, millilitres or kopecks.
    whole, _, fraction = value.partition(".")
    fraction = fraction.rstrip("0")
    digits = (whole + fraction.ljust(places, "0")).lstrip("0")
    if len(fraction) > places or not 1 <= len(digits) <= 16:
        return None
    amount = int(digits)
    return amount if amount <= _MAX_SAFE_INTEGER else None


def _title_pack(name: str) -> tuple[str, int] | None:
    match = _PACK.search(name)
    if not match:
        return None
    prefix = name[:match.start()]
    if (_AMBIGUOUS_PACK.search(prefix) or _OTHER_QUANTITY.search(prefix)
            or _UNCERTAIN_END.search(_GRADE_END.sub("", prefix))):
        return None
    unit, places = _PACK_UNITS[match[2]]
    amount = _scaled_integer(match[1], places)
    return (unit, amount) if amount is not None else None


def _positive_integer(value: object) -> bool:
    return type(value) is int and 0 < value <= _MAX_SAFE_INTEGER


def match_issue(public: dict, candidate: dict, *, whole_packs: bool = False) -> str | None:
    """Return a stable rejection code, or None when the observed offers agree."""
    if candidate.get("status") != "eligible" or candidate.get("issue") is not None:
        return "ineligible_candidate"

    url, product_id = public.get("url"), public.get("id")
    if isinstance(url, str) and len(url) <= 512 and url == candidate.get("url"):
        url_match = _GOODS_URL.fullmatch(url)
    else:
        url_match = None
    if (not url_match or type(product_id) is not int or not 1 <= product_id <= MAX_PRODUCT_ID
            or url_match[1] != str(product_id)):
        return "url_mismatch"

    public_name, candidate_name = public.get("name"), candidate.get("name")
    if not isinstance(public_name, str) or not isinstance(candidate_name, str):
        return "name_mismatch"
    name = _normalized(public_name)
    expected = _title_pack(name)
    if not name or name != _normalized(candidate_name):
        return "name_mismatch" if expected else "unknown_pack"

    pack = candidate.get("pack")
    # Chrome extracts pieces only for a need in pieces. For whole packs both
    # normalized titles already agree, including the explicit retail count.
    if whole_packs and pack is None and expected and expected[0] == "pieces":
        pack = {"unit": "pieces", "amount": expected[1]}
    if (expected is None or not isinstance(pack, dict) or not _positive_integer(pack.get("amount"))
            or pack.get("unit") not in ("g", "ml", "pieces")):
        return "unknown_pack"
    if expected != (pack["unit"], pack["amount"]):
        return "pack_mismatch"

    price = public.get("price")
    if public.get("unit") != "шт" or not isinstance(price, dict) or price.get("currency") != "RUB":
        return "unknown_price"
    if (_PRICE_HINT.search(name)
            or any(price.get(key) is not None for key in ("old", "discount_info", "discount_percent"))):
        return "conditional_price"
    current, minor = price.get("current"), candidate.get("price_minor")
    if (type(current) not in (int, float) or not 0.01 <= current <= _MAX_SAFE_INTEGER
            or not _positive_integer(minor)):
        return "unknown_price"
    public_minor = _scaled_integer(str(current), 2)
    if public_minor is None:
        return "unknown_price"
    if "price_text" in candidate:
        caption = candidate["price_text"]
        shown = _PRICE_TEXT.fullmatch(_normalized(caption)) if isinstance(caption, str) else None
        if not shown:
            return "conditional_price"
        if _scaled_integer(shown[1].replace(" ", "") + (shown[2] or ""), 2) != minor:
            return "price_mismatch"
    return None if public_minor == minor else "price_mismatch"
