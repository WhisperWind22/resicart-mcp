import pytest

from ozon_mcp.vkusvill_composition import composition_issue


def public(*compositions, **properties):
    return {"properties": [
        {"name": "Состав", "value": value} for value in compositions
    ] + [{"name": name, "value": value} for name, value in properties.items()]}


@pytest.mark.parametrize("rules", [[], [{"brands": ["ВкусВилл"]}], [{"fat_max_pct": 5}]])
def test_non_dietary_rules_do_not_require_public_composition(rules):
    assert composition_issue({"properties_incomplete": True}, rules) is None


@pytest.mark.parametrize("rules", [
    [{"labels": ["lactose_free"]}], [{"excluded_ingredients": ["арахис"]}],
])
def test_dietary_rules_require_available_complete_composition(rules):
    assert composition_issue({}, rules) == "composition_missing"
    assert composition_issue(public(Аллергены="Молочный белок"), rules) == "composition_missing"
    assert composition_issue(
        {**public("Рис"), "properties_incomplete": True}, rules
    ) == "composition_incomplete"


@pytest.mark.parametrize("recipe", [
    "", "Нет данных", "см. на упаковке", "рис, масло…", "А: рис\nБ: не указан",
])
def test_placeholder_or_partial_recipe_is_not_complete(recipe):
    assert composition_issue(public(recipe), [{"labels": ["gluten_free"]}]) == "composition_incomplete"


@pytest.mark.parametrize(("label", "recipe"), [
    ("lactose_free", "молоко, раствор лактозы"),
    ("gluten_free", "мука, концентрат глютена"),
    ("sugar_free", "ягоды, сироп из сахара"),
    ("no_added_sugar", "ягоды, сахар"),
    ("lactose_free", "milk, lactose"),
])
def test_listed_ingredient_overrides_the_browser_label(label, recipe):
    product = {**public(recipe), "name": "Наименование с подтверждённой браузером маркировкой"}
    assert composition_issue(product, [{"labels": [label]}]) == "composition_conflict"


@pytest.mark.parametrize("field", ["Аллергены", "Аллергены по производителям"])
@pytest.mark.parametrize(("warning", "rules"), [
    ("Возможно наличие следов лактозы", [{"labels": ["lactose_free"]}]),
    ("А: отсутствуют\nБ: глютен", [{"labels": ["gluten_free"]}]),
    ("Производится на оборудовании, где используют арахис", [{"excluded_ingredients": ["арахис"]}]),
    ("Содержит следы арахисового масла", [{"excluded_ingredients": [" АРАХИС "]}]),
])
def test_every_manufacturers_precaution_can_veto(field, warning, rules):
    assert composition_issue(public("Рис", **{field: warning}), rules) == "allergen_conflict"


def test_composition_ambiguity_is_not_proof_of_absence():
    rules = [{"excluded_ingredients": ["глютен"]}]
    assert composition_issue(public("А: рис\nБ: рис без глютена?"), rules) == "composition_conflict"


def test_rules_are_cumulative_and_multiword_exclusions_are_literal():
    rules = [
        {"brands": ["ВкусВилл"], "labels": ["lactose_free"]},
        {"excluded_ingredients": ["масло (рафинированное)"]},
        {"excluded_ingredients": ["Красный   перец"]},
    ]
    assert composition_issue(public("рис, масло (рафинированное)"), rules) == "composition_conflict"
    assert composition_issue(public("рис, КРАСНЫЙ ПЕРЕЦ"), rules) == "composition_conflict"
    assert composition_issue(public("рис, масло рафинированное, чёрный перец"), rules) is None


def test_lactase_milk_protein_and_other_terms_do_not_match_lactose():
    product = public("молоко, фермент лактаза, закваска", Аллергены="Молочный белок")
    assert composition_issue(product, [{"labels": ["lactose_free"]}]) is None
    assert composition_issue(product, [{"excluded_ingredients": ["молочный белок"]}]) == "allergen_conflict"


def test_nutrition_is_not_added_sugar_and_absent_warnings_do_not_add_a_veto():
    product = public("ягоды", **{"Пищевая и энергетическая ценность в 100 г": "сахар 2 г"})
    assert composition_issue(product, [{"labels": ["no_added_sugar"]}]) is None
    assert composition_issue(product, [{"excluded_ingredients": ["арахис"]}]) is None


def test_exclusion_requires_a_word_boundary():
    assert composition_issue(public("вода, сахароза"), [{"excluded_ingredients": ["сахар"]}]) is None
