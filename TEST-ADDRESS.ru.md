# Проверки адресного дополнения

Python 3.13.5 в рабочем Linux-окружении; Node.js для MV3-логики.

Выполнено отдельными прогонами:

```bash
PYTHONPATH=src python -m pytest -q tests/test_grocery.py tests/test_grocery_import.py tests/test_session_import.py tests/test_cloud_bridge.py
# 82 passed, 35 subtests passed
PYTHONPATH=src python -m pytest -q tests/test_shopping_launcher.py
# 11 passed
PYTHONPATH=src python -m pytest -q tests/test_delivery_context.py
# 52 passed, 19 subtests passed
node --test tests/test_*extension.m*
# 32 passed
python -m compileall -q src scripts
bash -n scripts/ozon-mcp-http
bash -n scripts/ozon-cloud-bridge
node --check extensions/ozon-session/popup.js
```

Итого: **145 Python-тестов + 54 subtests, 32 JavaScript-теста**.
Некоторые объединённые прогоны были прерваны лимитом времени инструмента;
числа выше взяты из завершившихся раздельных прогонов, а не из прерванных.

Проверено: девять отдельных реестров магазинов; версия 2 cookie-envelope с context_id;
старый импорт версии 1; обычный Ozon не становится Fresh; запрет общих Yandex cookies;
два дома/корпуса одного города; режим самовывоза; смена склада и сети Купера; слот;
неизвестная/ложная serviceability; нулевые остатки; изменение сессии и профиля во время
запроса; отсутствие адресов и секретов в результатах; SSRF/redirect/size guards;
read-only точечные Podman-монты без каталога секретов; режим addressed без ozon.env.

HTTP-магазины, Podman и browser API подставные. Реальный loopback использован прежними
receiver-тестами с синтетическими cookies. Новые тесты используют только синтетические
ответы, не сохранённые сессии или персональные данные.

Не запускались: полный исходный Ozon test suite, реальный MCP SDK (не установлен здесь),
curl_cffi (не установлен здесь), Chrome/WSL/Podman E2E, живые запросы всех девяти магазинов,
облачные клиенты и замеры RAM/CPU production-связки. Совместимость native API и адресные
JSON/HTML-схемы должны быть проверены локально до перевода интеграций в production.
