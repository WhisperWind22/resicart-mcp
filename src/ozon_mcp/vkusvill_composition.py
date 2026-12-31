"""Veto browser-eligible offers on conflicting public VkusVill composition."""

import re
from unicodedata import normalize

_LABEL_INGREDIENTS = {
    "lactose_free": ("лактоза", "lactose"),
    "gluten_free": ("глютен", "gluten"),
    "sugar_free": ("сахар", "sugar"),
    "no_added_sugar": ("сахар", "sugar"),
}
# Keep the ingredient forms used by grocery-eligibility.mjs. Other exclusions
# are literal, not stems: lactase and milk protein are not lactose.
_FORMS = {
    "лактоза": re.compile(r"лактоз(?:а|ы|е|у|ой|ою)"),
    "глютен": re.compile(r"глютен(?:а|у|ом|е)?"),
    "сахар": re.compile(r"сахар(?:а|у|ом|е)?"),
    "арахис": re.compile(
        r"арахис(?:а|у|ом|е)?|арахисов(?:ый|ая|ое|ые|ого|ой|ых|ому|ыми|ым|ую|ом)"
    ),
}
_ALLERGEN_FIELDS = {"аллергены", "аллергены по производителям"}
_UNKNOWN = re.compile(
    r"[-‐‑‒–—−]+|n/a|не (?:указан[оа]?|известн[оа]?)|нет (?:данных|информации)|"
    r"unknown|(?:см\.?|смотрите|указан[оа]?) на (?:упаковке|этикетке)"
)


def _text(value: str) -> str:
    return " ".join(normalize("NFKC", value).lower().replace("ё", "е").split())


def _forms(ingredient: str) -> str:
    for pattern in _FORMS.values():
        if pattern.fullmatch(ingredient):
            return pattern.pattern
    return re.escape(ingredient)


def _unknown_composition(value: str) -> bool:
    # The catalogue can give one recipe per manufacturer, separated by lines.
    # Inspect every one instead of letting a populated recipe hide a blank one.
    return "…" in value or "..." in value or any(
        not (text := _text(line.rsplit(":", 1)[-1]).rstrip(".; "))
        or _UNKNOWN.fullmatch(text)
        for line in value.splitlines() if line.strip()
    )


def composition_issue(public: dict, rules: list[dict]) -> str | None:
    """Return a veto code; None does not verify a label, exclusion or allergy safety."""
    ingredients = {
        ingredient for rule in rules for label in rule.get("labels", ())
        for ingredient in _LABEL_INGREDIENTS[label]
    }
    ingredients.update(
        term for rule in rules for raw in rule.get("excluded_ingredients", ())
        if (term := _text(raw))
    )
    if not ingredients:
        return None
    if public.get("properties_incomplete"):
        return "composition_incomplete"

    composition = []
    allergens = []
    for prop in public.get("properties", ()):
        name = _text(prop["name"])
        value = prop["value"]
        if name == "состав":
            if not value.strip() or _unknown_composition(value):
                return "composition_incomplete"
            composition.append(_text(value))
        elif name in _ALLERGEN_FIELDS:
            allergens.append(_text(value))
    if not composition:
        return "composition_missing"

    # As in the browser ingredient check, a mention in ingredient or allergen
    # prose is at least ambiguous; do not infer scope from a nearby negation.
    # Unlike nutritional sugar, sugar listed as an ingredient can be added sugar.
    terms = "|".join(sorted({_forms(term) for term in ingredients}))
    mention = re.compile(r"(?<![^\W_])(?:" + terms + r")(?![^\W_])")
    if any(mention.search(text) for text in composition):
        return "composition_conflict"
    if any(mention.search(text) for text in allergens):
        return "allergen_conflict"
    return None
