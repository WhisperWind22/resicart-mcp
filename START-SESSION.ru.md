# Подключение сессии и облачных агентов

Дополнение к существующему HTTP-only `resicart-mcp`; парсер и его MCP API не заменяются.

1. [Расширение Chrome/Edge и локальный импорт cookies](docs/SESSION-CONNECTOR.ru.md).
2. [ChatGPT Work, Claude и Claude Code Cloud: защищённый доступ домой](docs/CLOUD-MCP.ru.md).

Браузер нужен только для получения сессии пользователем. Нет Playwright, Selenium,
фоновой вкладки или автоматизации браузера. Приёмник Python stdlib завершает работу
после одного импорта либо тайм-аута. Необходим перезапуск уже работающего MCP после
обновления cookies. Облачные агенты получают только существующие инструменты магазина,
не интерфейс импорта, cookie-файл или доступ к ПК.

Проверки дополнения:

```bash
python3 -m unittest discover -s tests -p 'test_session_import.py' -v
python3 -m unittest discover -s tests -p 'test_cloud_bridge.py' -v
node --test tests/test_session_extension.mjs
```

Node нужен только для тестов JS, не для запуска расширения или MCP.
Полная проверка с настоящим Chrome, WSL, Ozon и облачными аккаунтами выполняется
владельцем локально по инструкциям. Автономные тесты не доказывают прохождение антибота.
