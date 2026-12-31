#!/usr/bin/env python3
"""Offline scoring and tool templates for the fixed P0 grocery benchmark."""

import argparse
import json
from pathlib import Path


STORES = ("lavka", "samokat", "vkusvill")
# (Stable item key, matching criterion, requested amount, base unit).
LISTS = {
    "breakfast": (
        "Завтрак на несколько дней",
        (("milk", "Молоко коровье пастеризованное 2,5–3,2%", 2000, "ml"),
         ("eggs", "Яйца куриные столовые С1", 10, "pcs"),
         ("oats", "Овсяные хлопья без добавок", 500, "g")),
    ),
    "pasta": (
        "Макароны с томатным соусом",
        (("pasta", "Спагетти из твёрдой пшеницы, сухие", 500, "g"),
         ("tomatoes", "Томаты рубленые консервированные без добавок", 400, "g"),
         ("cheese", "Сыр полутвёрдый российский, без добавок", 200, "g")),
    ),
    "pilaf": (
        "Домашний плов с курицей",
        (("rice", "Рис белый длиннозёрный, сухой", 1000, "g"),
         ("chicken", "Филе куриной грудки охлаждённое без маринада", 600, "g"),
         ("carrot", "Морковь свежая целая", 500, "g"),
         ("oil", "Масло подсолнечное рафинированное", 1000, "ml")),
    ),
    "quick_lunch": (
        "Быстрый обед из морозилки",
        (("dumplings", "Пельмени замороженные со свининой и говядиной", 800, "g"),
         ("sour_cream", "Сметана 15–20% без добавок", 300, "g"),
         ("beans", "Фасоль стручковая замороженная без добавок", 400, "g")),
    ),
    "soup": (
        "Овощной суп",
        (("potatoes", "Картофель свежий целый", 1000, "g"),
         ("onion", "Лук репчатый свежий целый", 500, "g"),
         ("carrot", "Морковь свежая целая", 500, "g"),
         ("lentils", "Чечевица красная, сухая", 450, "g")),
    ),
    "lunchbox": (
        "Перекус с собой",
        (("apples", "Яблоки свежие красные целые", 1000, "g"),
         ("yogurt", "Йогурт натуральный без наполнителя и сахара", 500, "g"),
         ("nuts", "Миндаль очищенный несолёный без добавок", 150, "g")),
    ),
    "baking": (
        "Продукты для домашней выпечки",
        (("flour", "Мука пшеничная высшего сорта", 1000, "g"),
         ("butter", "Масло сливочное 82–82,5% несолёное", 180, "g"),
         ("sugar", "Сахар белый песок", 500, "g"),
         ("eggs", "Яйца куриные столовые С1", 10, "pcs")),
    ),
    "salad": (
        "Овощной салат с брынзой",
        (("cucumber", "Огурцы свежие целые", 400, "g"),
         ("tomatoes", "Томаты свежие целые, не черри", 500, "g"),
         ("cheese", "Брынза без добавок", 200, "g")),
    ),
    "pantry": (
        "Пополнение запасов круп и консервов",
        (("buckwheat", "Гречка ядрица, сухая", 900, "g"),
         ("peas", "Горошек зелёный консервированный без наполнителя", 400, "g"),
         ("tuna", "Тунец кусочками в собственном соку", 360, "g"),
         ("oil", "Масло подсолнечное рафинированное", 1000, "ml")),
    ),
    "tea": (
        "Чай и угощение",
        (("tea", "Чай чёрный листовой без ароматизаторов", 100, "g"),
         ("cookies", "Печенье овсяное без начинки и глазури", 400, "g"),
         ("lemon", "Лимоны свежие целые", 250, "g")),
    ),
}
SEARCH_QUERIES = {
    "breakfast": {"milk": "молоко", "eggs": "яйцо С1", "oats": "хлопья овсяные"},
    "pasta": {"pasta": "спагетти", "tomatoes": "томаты рубленые", "cheese": "сыр российский"},
    "pilaf": {"rice": "рис длиннозёрный", "chicken": "филе куриной грудки",
              "carrot": "морковь", "oil": "масло подсолнечное"},
    "quick_lunch": {"dumplings": "пельмени с говядиной и свининой", "sour_cream": "сметана", "beans": "фасоль стручковая"},
    "soup": {"potatoes": "картофель", "onion": "лук репчатый", "carrot": "морковь", "lentils": "чечевица красная"},
    "lunchbox": {"apples": "яблоки", "yogurt": "йогурт натуральный", "nuts": "миндаль"},
    "baking": {"flour": "мука пшеничная", "butter": "масло сливочное", "sugar": "сахар песок", "eggs": "яйцо С1"},
    "salad": {"cucumber": "огурцы", "tomatoes": "томаты", "cheese": "брынза"},
    "pantry": {"buckwheat": "гречка ядрица", "peas": "горошек зелёный",
               "tuna": "тунец в собственном соку", "oil": "масло подсолнечное"},
    "tea": {"tea": "чай чёрный листовой", "cookies": "печенье овсяное", "lemon": "лимоны"},
}
UNITS = ("g", "ml", "pcs")
# Only explicit fat ranges in the matching criteria are enforceable as rules.
FAT_RANGES = {
    ("breakfast", "milk"): (2.5, 3.2),
    ("quick_lunch", "sour_cream"): (15, 20),
    ("baking", "butter"): (82, 82.5),
}
ORDER_COSTS = ("delivery_minor", "fees_minor", "minimum_goods_minor")
REVIEWS = ("no_recommendation", "correct", "wrong_winner", "incomplete", "conditional_as_ordinary")


HELP = """\
Запуск из корня репозитория (только локальный Python, без запросов):
  python3 scripts/grocery-baseline.py lists
  python3 scripts/grocery-baseline.py searches --store samokat --guest-only
  python3 scripts/grocery-baseline.py orders
  python3 scripts/grocery-baseline.py template > /путь/вне-репозитория/baseline.json
  python3 scripts/grocery-baseline.py score /путь/вне-репозитория/baseline.json

1. Используйте один город, один и тот же локально выбранный контекст (один
   адрес и способ доставки) и близкое время для трёх сетей. Для повторения
   отдельно запишите дату, версию и режим ResiCart, формат Лавки и лимит поиска.
   Не сохраняйте в JSON адрес, ссылки, снимки, аккаунт, ключи или свободный текст.
   Не меняйте корзину или адрес ради замера без отдельного разрешения.
2. Для каждой позиции проверьте, например, до пяти первых видимых карточек
   по указанному товару в порядке выдачи (один заранее выбранный лимит для всех).
   Выберите один подходящий SKU с наименьшей известной обычной суммой за нужные
   целые упаковки среди доступных вариантов; при ничьей — первый в выдаче.
   Если подтверждённых вариантов нет, оставьте первую подходящую видимую карточку
   для диагностики или пропустите позицию. Марка не важна, критерии в lists —
   обязательны; не записывайте заменители и не переносите данные между витринами.
3. Перепишите только подтверждённые поля. Не считайте цену за кг/л ценой пачки,
   а подпись витрины, складской счётчик или доставку одного SKU — подтверждением
   доставки всех нужных упаковок. available=true означает, что требуемое число
   упаковок подтверждено для выбранной доставки; false — подтверждённый отказ
   или нехватка; null/пропуск — неизвестно. Цена и остаток относятся к тому же SKU.
   pack.amount — точный размер продаваемой упаковки (для мультипака суммарный),
   pack.unit — g или ml как в Browser MCP; pcs для подтверждённого счёта штук
   (ручное расширение). Не домысливайте вес около X, не переводите массу в объём.
   Количество упаковок округляется вверх, допускается 1–99 как в Browser MCP.
4. Все *_minor — целые копейки. Цена одной упаковки должна быть >0.
   ordinary_pack_minor — однозначная цена без карты, подписки, купона и т. п.;
   conditional_pack_minor хранится отдельно и не используется для суммы.
   delivery_minor и fees_minor (все обязательные сборы, в т. ч. упаковка) —
   только известные суммы для этой корзины и способа доставки. minimum_goods_minor
   — известный порог по сумме товаров при обычной оплате. Если применимость
   тарифа или базы порога неясна, оставьте null. 0 означает подтверждённое
   отсутствие платы/порога, не пропуск. Снимок Browser MCP считает только товары:
   delivery_minor=null и stock_verified=false сами по себе не закрывают эти поля.

searches выводит десять заготовок search_grocery_list для выбранной сети.
Передавайте только arguments. Короткий запрос помогает найти кандидатов,
но не заменяет ручную проверку полного критерия из matching.
--guest-only допустим только для Самоката.

orders выводит десять заготовок compare_grocery_orders. Для каждого списка
передавайте только arguments; matching содержит ключи и обязательные критерии
в порядке позиций groups[0].lines. Вручную проверьте все критерии и внесите
только свежие ссылки на подходящие карточки из наблюдений в массивы
urls_by_store в порядке stores; если совпадение не подтверждено, оставьте [].
В заготовке pieces — число отдельных штук (например, яиц), не упаковок.
Не вносите остатки, цены товаров, адреса, данные аккаунта или ключи.
Условия доставки, сборы и минимум не заданы: неизвестное не равно нулю.
Пустые заготовки не являются замером.

Вход score — UTF-8 JSON. Например, НЕЗАПОЛНЕННЫЙ фрагмент формы:
  {"lists":{"breakfast":{"stores":{"lavka":{"status":"observed",
    "items":{"milk":{"pack":null,"available":null,"ordinary_pack_minor":null,
                     "conditional_pack_minor":null}},
    "delivery_minor":null,"fees_minor":null,"minimum_goods_minor":null}},
    "recommendation_review":null}}}
Ключи списков и позиций — из lists; сети: lavka, samokat, vkusvill.
Статус observed — чтение состоялось (даже если данных мало); blocked — доступ
заблокирован, потребовался вход/CAPTCHA и т. п.; not_run — не проверяли. Пропущенная
сеть или список = not_run, пропущенная позиция в observed = missing_item.
При блокировке остановитесь. Для blocked/not_run указывайте только status.

Главная метрика: все 10 списков в знаменателе. В числитель попадает список,
если хотя бы две сети дают полные итоги с одинаковым количеством товара по
КАЖДОЙ позиции после округления упаковок. Избыток показывается в строках.
Победители только внутри указанной группы сопоставимых сетей (ничьи сохранены);
не переносите рейтинг на исключённые сети. Частичная сумма не является итогом.
Пустая форма — не замер: смотрите число корзин по статусам.

Отдельно оцените фактическую рекомендацию по каждому списку, если она есть:
recommendation_review: null/пропуск — не оценивали, no_recommendation — проверили,
рекомендации не было; correct — корректная; wrong_winner — неверная сумма, выбор
или сравнение вне допустимой группы; incomplete — неполный список выдан за
полный; conditional_as_ordinary — условная цена выдана за обычную. При нескольких
ошибках укажите одну: считаются ошибочные рекомендации по спискам. Вердикт
ставится вручную по наблюдениям и области сравнения; score не выносит его за вас.
"""


def fields(value, allowed, path):
    if not isinstance(value, dict) or value.keys() - set(allowed):
        raise ValueError(f"{path}: ожидался объект без посторонних полей")
    return value


def number(value, path, minimum=0):
    if value is not None and (type(value) is not int or value < minimum):
        raise ValueError(f"{path}: ожидалось целое число >= {minimum} или null")
    return value


def score_line(raw, wanted, unit, path):
    line = fields(raw, ("available", "pack", "ordinary_pack_minor", "conditional_pack_minor"), path)
    available = line.get("available")
    if available is not None and type(available) is not bool:
        raise ValueError(f"{path}.available: ожидалось true, false или null")
    ordinary = number(line.get("ordinary_pack_minor"), f"{path}.ordinary_pack_minor", 1)
    conditional = number(line.get("conditional_pack_minor"), f"{path}.conditional_pack_minor", 1)
    pack = line.get("pack")
    issues = []
    count = amount = subtotal = None
    if pack is None:
        issues.append("unknown_pack")
    else:
        fields(pack, ("amount", "unit"), f"{path}.pack")
        size = number(pack.get("amount"), f"{path}.pack.amount", 1)
        if size is None or pack.get("unit") not in UNITS:
            raise ValueError(f"{path}.pack: требуются amount > 0 и unit из g, ml, pcs")
        if pack["unit"] != unit:
            issues.append("pack_unit_mismatch")
        else:
            count = (wanted + size - 1) // size
            amount = count * size
            if count > 99:
                issues.append("pack_count_limit")
            elif ordinary is not None:
                subtotal = count * ordinary
    if ordinary is None:
        issues.append("conditional_price_only" if conditional is not None else "unknown_ordinary_price")
    if available is not True:
        issues.append("unavailable" if available is False else "unknown_availability")
    return {"packs": count, "amount": amount, "excess": None if amount is None else amount - wanted,
            "unit": unit, "goods_minor": subtotal, "issues": issues}


def score_store(raw, items, path):
    store = fields(raw, ("status", "items", *ORDER_COSTS), path)
    status = store.get("status")
    if status in ("blocked", "not_run"):
        fields(store, ("status",), path)
        return {"status": status, "total_minor": None, "issues": [status]}
    if status != "observed":
        raise ValueError(f"{path}.status: ожидалось observed, blocked или not_run")
    observed = fields(store.get("items", {}), (item[0] for item in items), f"{path}.items")
    lines = {
        key: score_line(observed[key], wanted, unit, f"{path}.items.{key}") if key in observed
        else {"issues": ["missing_item"]}
        for key, _, wanted, unit in items
    }
    priced = [line["goods_minor"] for line in lines.values() if line.get("goods_minor") is not None]
    known_goods = sum(priced) if priced else None
    goods = known_goods if len(priced) == len(items) else None
    delivery, fees, minimum = (number(store.get(key), f"{path}.{key}") for key in ORDER_COSTS)
    issues = ["incomplete_items"] if any(line["issues"] for line in lines.values()) else []
    if delivery is None:
        issues.append("unknown_delivery")
    if fees is None:
        issues.append("unknown_fees")
    if minimum is None:
        issues.append("unknown_minimum")
    elif goods is not None and goods < minimum:
        issues.append("below_minimum")
    return {"status": status, "items": lines, "known_goods_minor": known_goods, "goods_minor": goods,
            "delivery_minor": delivery, "fees_minor": fees, "minimum_goods_minor": minimum,
            "total_minor": None if issues else goods + delivery + fees, "issues": issues}


def score(raw):
    lists = fields(fields(raw, ("lists",), "JSON").get("lists"), LISTS, "lists")
    details = {}
    statuses = dict.fromkeys(("observed", "blocked", "not_run"), 0)
    comparable = reviewed = errors = 0
    for key, (_, items) in LISTS.items():
        path = f"lists.{key}"
        row = fields(lists.get(key, {}), ("stores", "recommendation_review"), path)
        review = row.get("recommendation_review")
        if review is not None:
            if review not in REVIEWS:
                raise ValueError(f"{path}.recommendation_review: неизвестный вердикт (см. --help)")
            reviewed += 1
            errors += review not in ("no_recommendation", "correct")
        observations = fields(row.get("stores", {}), STORES, f"{path}.stores")
        stores = {}
        groups = {}
        for store in STORES:
            result = score_store(observations.get(store, {"status": "not_run"}), items,
                                 f"{path}.stores.{store}")
            stores[store] = result
            statuses[result["status"]] += 1
            if result["total_minor"] is not None:
                amounts = tuple(result["items"][item[0]]["amount"] for item in items)
                groups.setdefault(amounts, []).append(store)
        comparisons = []
        for group in groups.values():
            if len(group) < 2:
                continue
            best = min(stores[store]["total_minor"] for store in group)
            comparisons.append({"stores": group, "lowest_total_minor": best,
                                "lowest_total_stores": [store for store in group
                                                        if stores[store]["total_minor"] == best]})
        comparable += bool(comparisons)
        details[key] = {"stores": stores, "comparisons": comparisons, "recommendation_review": review}
    return {"comparable_lists": comparable, "total_lists": len(LISTS), "store_status_counts": statuses,
            "reviewed_lists": reviewed, "erroneous_recommendations": errors if reviewed else None,
            "lists": details}


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON: повторяющийся ключ")
        result[key] = value
    return result


def tool_template_rows():
    for key, (name, items) in LISTS.items():
        matching = []
        lines = []
        for item, criterion, amount, unit in items:
            matching.append({"key": item, "criterion": criterion})
            line = {"need": {"amount": amount, "unit": "pieces" if unit == "pcs" else unit}}
            fat_range = FAT_RANGES.get((key, item))
            if fat_range is not None:
                minimum, maximum = fat_range
                line["rules"] = {"fat_min_pct": minimum, "fat_max_pct": maximum}
            lines.append(line)
        yield key, {"name": name, "matching": matching}, lines


def order_templates(*, samokat_guest=False, samokat_free_delivery=False):
    stores = [{"store": "samokat", "guest_only": True}] if samokat_guest else [{"store": s} for s in STORES]
    if samokat_free_delivery:
        for entry in stores:
            if entry["store"] == "samokat":
                entry["terms"] = {"delivery_minor": 0}
    orders = {}
    for key, row, lines in tool_template_rows():
        for line in lines:
            line["urls_by_store"] = [[] for _ in stores]
        row["arguments"] = {"stores": stores, "groups": [{"lines": lines}]}
        orders[key] = row
    return {"lists": orders}


def search_templates(store, *, guest_only=False):
    searches = {}
    for key, row, lines in tool_template_rows():
        queries = SEARCH_QUERIES[key]
        for item, line in zip(row["matching"], lines):
            line["query"] = queries[item["key"]]
        arguments = {"store": store, "lines": lines, "search_limit": 5, "detail": "full"}
        if guest_only:
            arguments["guest_only"] = True
        row["arguments"] = arguments
        searches[key] = row
    return {"lists": searches}


def main():
    parser = argparse.ArgumentParser(description="Базовая метрика десяти продуктовых списков ResiCart.",
                                     epilog=HELP, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("lists", help="показать фиксированные запросы и ключи позиций")
    searches = commands.add_parser(
        "searches", help="вывести заготовки для поиска по списку",
        description="Короткие запросы для поиска не заменяют проверку полного критерия из matching.",
    )
    searches.add_argument("--store", choices=STORES, required=True, help="сеть для поиска")
    searches.add_argument("--guest-only", action="store_true", help="только гостевая витрина Самоката")
    orders = commands.add_parser("orders", help="вывести заготовки для сравнения заказов по свежим ссылкам",
                                 description="Вручную заполните ссылки на свежие подходящие карточки из поиска.")
    orders.add_argument("--samokat-guest", action="store_true", help="только гостевая витрина Самоката")
    orders.add_argument("--samokat-free-delivery", action="store_true",
                        help="считать доставку Самоката бесплатной по условию покупателя, не обнуляя сборы")
    commands.add_parser("template", help="вывести пустую форму наблюдений (не результаты)")
    commands.add_parser("score", help="посчитать метрику из UTF-8 JSON").add_argument("input", type=Path)
    args = parser.parse_args()
    if args.command == "lists":
        result = {"stores": STORES, "lists": {
            key: {"name": name, "items": {item: {"name": label, "amount": amount, "unit": unit}
                                         for item, label, amount, unit in items}}
            for key, (name, items) in LISTS.items()
        }}
    elif args.command == "searches":
        if args.guest_only and args.store != "samokat":
            searches.error("--guest-only допустим только для Самоката (--store samokat)")
        result = search_templates(args.store, guest_only=args.guest_only)
    elif args.command == "orders":
        result = order_templates(samokat_guest=args.samokat_guest, samokat_free_delivery=args.samokat_free_delivery)
    elif args.command == "template":
        result = {"lists": {key: {"stores": {store: {"status": "not_run"} for store in STORES},
                                  "recommendation_review": None} for key in LISTS}}
    else:
        try:
            result = score(json.loads(args.input.read_text(encoding="utf-8"), object_pairs_hook=unique_object))
        except OSError:
            parser.error("не удалось прочитать файл наблюдений")
        except UnicodeError:
            parser.error("ожидался файл наблюдений в UTF-8")
        except ValueError as exc:
            parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
