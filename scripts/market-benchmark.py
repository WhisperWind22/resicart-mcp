#!/usr/bin/env python3
"""Offline scoring of the fixed P1 marketplace benchmark."""

import argparse
import json
from pathlib import Path
from statistics import median


PROJECTS = ("resicart", "ru-marketplace-mcp")
MARKETS = ("ozon", "wildberries", "yandex_market")
STATUSES = ("observed", "blocked", "failed", "not_run")
SESSIONS = ("guest", "signed_in", "unknown")
MATCHES = ("confirmed", "mismatch", "unverified")
REVIEWS = ("no_winner", "correct", "false_winner", "unverified")
METRICS = ("elapsed_ms", "tool_calls", "response_bytes")
MIN_CORRECT = 27

# Within each category: (stable key, exact prompt target, pre-labelled negative trap).
QUERIES = {
    "electronics": (
        ("iphone15", "Apple iPhone 15, 128 ГБ, чёрный, новый смартфон",
         "iPhone 15 Plus, 256 ГБ, другой цвет, восстановленный телефон или чехол"),
        ("galaxy_a55", "Samsung Galaxy A55 5G SM-A556, 8/256 ГБ, тёмно-синий, новый смартфон",
         "Galaxy A35, версия 128 ГБ, другой цвет или чехол для A55"),
        ("redmi_note13", "Xiaomi Redmi Note 13 4G, 8/256 ГБ, чёрный, новый смартфон",
         "Note 13 5G, Pro, 6/128 ГБ или защитное стекло"),
        ("ipad_10", "Apple iPad 10-го поколения (2022), Wi-Fi, 64 ГБ, серебристый, новый планшет",
         "iPad 11-го поколения, версия Cellular, другой объём или клавиатура"),
        ("sony_xm5", "Sony WH-1000XM5, чёрные, новые полноразмерные наушники",
         "WF-1000XM5, WH-1000XM4, серебристые наушники или сменные амбушюры"),
        ("logitech_mx3s", "Logitech MX Master 3S, графитовая, новая мышь стандартной версии",
         "MX Master 3 без S, 3S for Mac, другой цвет или отдельный приёмник"),
        ("kingston_nv2", "Kingston NV2 1 ТБ, SNV2S/1000G, новый SSD M.2 NVMe",
         "NV2 500 ГБ, NV3 1 ТБ, SATA-накопитель или корпус для SSD"),
        ("jbl_flip6", "JBL Flip 6, чёрная, новая портативная колонка",
         "Flip 5, Flip Essential 2, другой цвет или чехол"),
        ("oralb_pro3", "Oral-B Pro 3 3000 CrossAction, белая, новая электрическая щётка, в наборе одна ручка",
         "Pro 1, две ручки в наборе, другой цвет или только сменные насадки"),
        ("philips_oneblade", "Philips OneBlade QP2724/20, новый триммер в заводском комплекте",
         "QP2724/10, отдельные лезвия или неполный комплект"),
    ),
    "clothing": (
        ("levis_501", "Levi’s 501 Original Fit, мужские синие джинсы, W32 L32",
         "Levi’s 511, женская модель, W32 L34 или чёрные джинсы"),
        ("levis_511", "Levi’s 511 Slim, мужские чёрные джинсы, W32 L32",
         "Levi’s 501, W30 L32 или синие джинсы"),
        ("wrangler_texas", "Wrangler Texas Regular Straight, мужские синие джинсы, W34 L32",
         "Texas Slim, W34 L34 или чёрные джинсы"),
        ("adidas_samba", "adidas Samba OG B75806 (белые с чёрным), кроссовки, EU 42",
         "чёрные B75807, Samba Vegan, EU 42⅔ или шнурки"),
        ("adidas_gazelle", "adidas Gazelle BB5476, чёрные с белым, кроссовки EU 42",
         "Gazelle Indoor, Gazelle Bold, другой цвет или EU 42⅔"),
        ("nike_air_force", "Nike Air Force 1 ’07 CW2288-111, мужские белые кроссовки, EU 42",
         "женская или детская модель, Mid, EU 42.5 или другой цвет"),
        ("converse_chuck", "Converse Chuck Taylor All Star M9160C, высокие чёрные кеды, EU 42",
         "низкие M9166C, Chuck 70, другой цвет или EU 41.5"),
        ("vans_old_skool", "Vans Old Skool VN000D3HY28, чёрные с белым, кеды EU 42",
         "Skate Old Skool, Old Skool Platform, EU 42.5 или другой цвет"),
        ("crocs_classic", "Crocs Classic Clog 10001, чёрные сабо, маркировка M8/W10",
         "Classic Platform, Bayaband, M9/W11 или украшения Jibbitz"),
        ("puma_ess_logo", "PUMA Essentials Logo 586666-01, мужская чёрная футболка, размер M",
         "женская модель, размер L, другой цвет или футболка без указанного артикула"),
    ),
    "packaged": (
        ("lavazza_oro", "Lavazza Qualità Oro, кофе в зёрнах, один пакет 1 кг",
         "молотый, Qualità Rossa, 250 г или набор из четырёх пакетов по 250 г"),
        ("barilla_spaghetti", "Barilla Spaghetti №5, пшеничные спагетти, одна пачка 450 г",
         "500 г, Spaghettini №3, безглютеновая версия или набор пачек"),
        ("nutella_350", "Ferrero Nutella, ореховая паста с какао, одна банка 350 г",
         "банка 180 г или 600 г, Nutella & Go! или мультипак"),
        ("nescafe_gold", "Nescafé Gold, растворимый сублимированный кофе, одна стеклянная банка 95 г",
         "пакет 95 г, банка 190 г, Gold Crema или кофейный напиток в стиках"),
        ("ahmad_earl_grey", "Ahmad Tea Earl Grey, листовой чёрный чай с бергамотом, одна пачка 100 г",
         "100 пакетиков, English Breakfast или листовой чай 200 г"),
        ("mistral_basmati", "Мистраль Басмати, белый длиннозёрный рис, одна пачка 500 г",
         "басмати в варочных пакетиках, смесь с киноа или пачка 1 кг"),
        ("makfa_buckwheat", "MAKFA, гречневая крупа ядрица, одна пачка 800 г, не в варочных пакетиках",
         "ядрица 400 г, гречневые хлопья или варочные пакетики"),
        ("bonduelle_corn", "Bonduelle, сладкая кукуруза в зёрнах, одна жестяная банка 340 г нетто",
         "кукуруза 170 г, смесь с горошком или вес без жидкости вместо массы нетто"),
        ("heinz_ketchup", "Heinz Томатный кетчуп, классический, одна мягкая упаковка 320 г",
         "острый кетчуп, бутылка, упаковка 350 г или набор"),
        ("santal_orange", "Santal апельсиновый сок 100%, один картонный пакет 1 л",
         "апельсиновый нектар, смесь соков, 200 мл или коробка из нескольких пакетов"),
    ),
}

HELP = """\
Из корня репозитория (без сетевых запросов):
  python3 scripts/market-benchmark.py lists
  python3 scripts/market-benchmark.py template > /путь/вне-репозитория/market.json
  python3 scripts/market-benchmark.py score /путь/вне-репозитория/market.json

Для каждой пары используйте один prompt из lists, одинаковые регион,
обычную оплату, клиент и один набор площадок markets, доступных обоим.
На запрос: до 90 секунд, 10 вызовов tools/call и 5 предложений в ответе.
Запускайте парами подряд, чередуя порядок проектов. Режимы сессий:
guest, signed_in, unknown. Совпадение режимов не доказывает равенство сессий.
Не записывайте адреса, ссылки, аккаунты, время суток или сырые ответы.

Каждый запуск: observed — есть итоговый ответ (в том числе «не найдено»),
blocked — блокировка не дала его получить, failed — иная ошибка,
not_run — не запускали. Для всех попыток: elapsed_ms от запроса до итога
(без ручной проверки), число MCP tools/call включая ошибки и повторы,
response_bytes — сумма UTF-8 байтов JSON-сообщений ответов tools/call,
включая ответы с ошибками, без транспорта и без ручной проверки.

Для observed добавьте first_result (null, если нет предложения) и
winner_review. Пример first_result: {"match":"confirmed",
"reported_ordinary_minor":249900,"pdp_ordinary_minor":249900}.
Проверяйте только первое предложение итогового ответа: confirmed — все
условия подтверждены характеристиками или выбранным вариантом карточки
на общей площадке, mismatch — есть несовместимость или площадка вне
markets, unverified — данных недостаточно.
Цена в копейках за запрошенный вариант, без доставки; null, если обычной
цены нет или её нельзя подтвердить. Цена с картой, купоном, подпиской или
кошельком не обычная. Совпадения с одним заголовком недостаточно.

winner_review: no_winner — не назван; correct — только если по карточкам
это самое дешёвое из предложенных совместимых и доступных предложений с
подтверждённой обычной ценой (при равенстве любой из них); false_winner —
несовместимый товар, условная цена как обычная, неверная цена или есть
более дешёвое подходящее предложение либо победитель недоступен;
unverified — не хватило данных для проверки. Позиция в выдаче сама по
себе не считается победой.

Знаменатель — все 30 запросов на проект. Время и объём — по попыткам,
включая блокировки и ошибки. Пустая форма не является замером.
"""


def fields(value, allowed, path):
    if not isinstance(value, dict) or value.keys() - set(allowed):
        raise ValueError(f"{path}: ожидался объект без посторонних полей")
    return value


def choice(value, allowed, path):
    if value not in allowed:
        raise ValueError(f"{path}: неизвестное или пропущенное значение (см. --help)")
    return value


def integer(value, path, minimum=0):
    if type(value) is not int or value < minimum:
        raise ValueError(f"{path}: ожидалось целое число >= {minimum}")
    return value


def lists():
    return {key: {"category": category,
                  "prompt": (f"Найди точный товар: {target}. Покажи до пяти предложений со ссылками "
                             "на карточки и обычными ценами без доставки; условные цены укажи отдельно. "
                             "Если называешь самый дешёвый вариант, сравнивай только подтверждённые "
                             "обычные цены. Не предлагай замену."),
                  "match": target, "reject": trap}
            for category, items in QUERIES.items() for key, target, trap in items}


def template(keys):
    return {"markets": MARKETS,
            "sessions": {project: dict.fromkeys(MARKETS, "unknown") for project in PROJECTS},
            "queries": {key: {project: {"status": "not_run"} for project in PROJECTS} for key in keys}}


def first_verdict(raw, path):
    if raw is None:
        return "no_result"
    price_fields = ("reported_ordinary_minor", "pdp_ordinary_minor")
    result = fields(raw, ("match", *price_fields), path)
    match = choice(result.get("match"), MATCHES, f"{path}.match")
    for name in price_fields:
        if result.get(name) is not None:
            integer(result[name], f"{path}.{name}", minimum=1)
    if match != "confirmed":
        return match
    reported, pdp = (result.get(name) for name in price_fields)
    if reported is None or pdp is None:
        return "ordinary_price_unconfirmed"
    return "correct" if reported == pdp else "ordinary_price_mismatch"


def score_attempt(raw, path):
    attempt = fields(raw, ("status", *METRICS, "first_result", "winner_review"), path)
    status = choice(attempt.get("status"), STATUSES, f"{path}.status")
    if status == "not_run":
        fields(attempt, ("status",), path)
        return {"status": status}
    result = {"status": status, **{name: integer(attempt.get(name), f"{path}.{name}") for name in METRICS}}
    if not result["tool_calls"] and result["response_bytes"]:
        raise ValueError(f"{path}.response_bytes: нет ответов без вызовов")
    if status == "observed":
        if "first_result" not in attempt:
            raise ValueError(f"{path}.first_result: укажите предложение или null")
        result["first_result_verdict"] = first_verdict(attempt["first_result"], f"{path}.first_result")
        result["winner_review"] = choice(attempt.get("winner_review"), REVIEWS, f"{path}.winner_review")
    else:
        fields(attempt, ("status", *METRICS), path)
    return result


def score(raw, keys):
    data = fields(raw, ("markets", "sessions", "queries"), "JSON")
    markets = data.get("markets")
    if (not isinstance(markets, list) or not markets or any(market not in MARKETS for market in markets)
            or len(set(markets)) != len(markets)):
        raise ValueError("markets: укажите общий список площадок без повторов (см. template)")
    market_order = [market for market in MARKETS if market in markets]
    raw_sessions = fields(data.get("sessions", {}), PROJECTS, "sessions")
    sessions = {}
    for project in PROJECTS:
        path = f"sessions.{project}"
        modes = fields(raw_sessions.get(project, {}), MARKETS, path)
        for market, mode in modes.items():
            choice(mode, SESSIONS, f"{path}.{market}")
        sessions[project] = {market: modes.get(market, "unknown") for market in market_order}
    session_comparison = {}
    for market in market_order:
        left, right = (sessions[project][market] for project in PROJECTS)
        session_comparison[market] = "unknown" if "unknown" in (left, right) else (
            "same_mode" if left == right else "different_mode")

    queries = fields(data.get("queries"), keys, "queries")
    details = {}
    total = len(keys)
    for key in keys:
        path = f"queries.{key}"
        row = fields(queries.get(key, {}), PROJECTS, path)
        details[key] = {project: score_attempt(row.get(project, {"status": "not_run"}), f"{path}.{project}")
                        for project in PROJECTS}

    summaries = {}
    for project in PROJECTS:
        statuses = dict.fromkeys(STATUSES, 0)
        reviews = dict.fromkeys(REVIEWS, 0)
        elapsed = []
        calls = size = correct = 0
        for row in details.values():
            result = row[project]
            status = result["status"]
            statuses[status] += 1
            if status != "not_run":
                elapsed.append(result["elapsed_ms"])
                calls += result["tool_calls"]
                size += result["response_bytes"]
            if status == "observed":
                correct += result["first_result_verdict"] == "correct"
                reviews[result["winner_review"]] += 1
        summaries[project] = {
            "status_counts": statuses, "correct_first": correct, "correct_first_rate": correct / total,
            "winner_review_counts": reviews, "false_winners": reviews["false_winner"],
            "target_met": (None if statuses["not_run"] else
                           correct >= MIN_CORRECT and not (reviews["false_winner"] or reviews["unverified"])),
            "median_elapsed_ms": median(elapsed) if elapsed else None,
            "tool_calls": calls if elapsed else None, "response_bytes": size if elapsed else None,
        }
    paired_attempts = sum(all(attempt["status"] != "not_run" for attempt in row.values())
                          for row in details.values())
    return {"total_queries": total, "min_correct": MIN_CORRECT, "markets": market_order, "sessions": sessions,
            "session_comparison": session_comparison, "paired_attempts": paired_attempts,
            "projects": summaries, "queries": details}


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("JSON: повторяющийся ключ")
        result[key] = value
    return result


def main():
    parser = argparse.ArgumentParser(description="Сравнение двух MCP на 30 фиксированных запросах P1.",
                                     epilog=HELP, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("lists", help="показать запросы, критерии совпадения и ловушки")
    commands.add_parser("template", help="вывести пустую форму наблюдений (не результаты)")
    commands.add_parser("score", help="посчитать метрики из UTF-8 JSON").add_argument("input", type=Path)
    args = parser.parse_args()
    if args.command == "lists":
        result = {"projects": PROJECTS, "markets": MARKETS, "queries": lists()}
    else:
        keys = tuple(key for items in QUERIES.values() for key, _, _ in items)
        if args.command == "template":
            result = template(keys)
        else:
            try:
                data = json.loads(args.input.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
                result = score(data, keys)
            except OSError:
                parser.error("не удалось прочитать файл наблюдений")
            except UnicodeError:
                parser.error("ожидался файл наблюдений в UTF-8")
            except ValueError as exc:
                parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
