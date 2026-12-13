# Проверки дополнения Самокат / Яндекс Лавка

Проверено автономно: **89 Python-тестов + 19 JavaScript-тестов**.
Python-группы: 45 parser/config/HTTP, 5 multi-store import, 27 прежних import,
5 cloud-bridge (4 прежних + shopping), 7 Podman launcher construction.
JavaScript: 10 прежних extension + 9 multi-store.

```bash
python -m unittest discover -s tests -p 'test_grocery*.py' -v
python -m unittest discover -s tests -p test_session_import.py -v
python -m unittest discover -s tests -p test_cloud_bridge.py -v
python -m unittest discover -s tests -p test_shopping_launcher.py -v
node --test tests/test_session_extension.mjs tests/test_grocery_extension.mjs
python -m py_compile src/ozon_mcp/grocery.py src/ozon_mcp/shopping.py scripts/ozon-session-import.py
bash -n scripts/ozon-mcp-http scripts/ozon-cloud-bridge
node --check extensions/ozon-session/popup.js
```

Прежний полный suite Ozon не запускался: полный checkout и установленные MCP SDK /
curl_cffi отсутствуют в рабочей среде. Декораторы нового MCP-entrypoint проверены
только синтаксически; код HTTP-парсера и обработки ответов исполнялся с подставными
HTTP-ответами. Тесты приёмника открывают реальный loopback listener с синтетическими
cookies; launcher-тесты не создают контейнеры.

Не проверены живой Самокат/Лавка, установка Chrome, WSL/Podman, mcp-proxy и
облачные аккаунты. Память/CPU реального развёртывания не измерены.
Результат разработки — экспериментальный частичный HTTP/SSR-поиск и multi-store
session onboarding, а не подтверждённый нативный глобальный поиск магазинов.
