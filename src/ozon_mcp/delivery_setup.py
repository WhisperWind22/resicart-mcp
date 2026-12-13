"""Local profile creation/rebinding. Never expose this module as an MCP tool."""
import argparse
import json
import os
from pathlib import Path
import tempfile

from .delivery_context import STORES, context_name, session_revision
from .grocery import config_dir, private_json, StoreError


def save_private(path: Path, value: dict):
    for p in (path, *path.parents):
        if p.is_symlink():
            raise StoreError("CONFIG_SYMLINK")
    if path.exists():
        private_json(path, 65536)
    fd, temporary = tempfile.mkstemp(prefix=".context-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            os.fchmod(f.fileno(), 0o600)
            json.dump(value, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "bind"))
    parser.add_argument("--store", choices=tuple(STORES), required=True)
    parser.add_argument("--context-id", default="home")
    args = parser.parse_args()
    try:
        folder = config_dir() / "contexts" / context_name(args.context_id)
        session = private_json(folder / f"{args.store}-cookies.json", 512 * 1024)
        if session.get("store") != args.store or session.get("context_id") != args.context_id:
            raise StoreError("SESSION_WRONG_CONTEXT")
        path = folder / f"{args.store}.json"
        if args.action == "init":
            if path.exists():
                raise StoreError("PROFILE_EXISTS_USE_BIND")
            address = input("Точный адрес с номером дома, как на сайте (сохраняется только локально): ").strip()
            mode = input("Режим delivery/pickup [delivery]: ").strip() or "delivery"
            expected = {"address": address, "mode": mode}
            for key, prompt in (("fulfillment_id", "ID обслуживающего магазина/склада"),
                                ("retailer_id", "ID сети в Купере"), ("channel", "Канал Ozon Fresh")):
                if key == "fulfillment_id" or (key == "retailer_id" and args.store == "kuper") or (key == "channel" and args.store == "ozon_fresh"):
                    value = input(prompt + " (пусто — неизвестно): ").strip()
                    if value:
                        expected[key] = value
            profile = {"version": 1, "store": args.store, "context_id": args.context_id,
                       "session_revision": "", "expected": expected, "evidence": {}, "pages": [],
                       "parser": {"samokat": "samokat", "lavka": "lavka", "ozon_fresh": "ozon"}.get(args.store, "mapped_json"),
                       "price_unit": "rub"}
            print("HTTP-схема ещё НЕ настроена: заполните evidence/pages по реальному ответу магазина.")
        else:
            profile = private_json(path, 65536)
        if input("Адрес выбран на сайте именно в импортированной сессии? Введите YES: ") != "YES":
            raise StoreError("CANCELLED")
        profile["session_revision"] = session_revision(session)
        save_private(path, profile)
        print("Профиль записан локально. Это НЕ подтверждение доставки. Перезапустите контейнер и выполните check_delivery_context.")
        return 0
    except (StoreError, OSError, EOFError):
        print("Не удалось сохранить профиль. Проверьте импорт, права, профиль и подтверждение.")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
