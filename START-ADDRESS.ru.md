# Адресные профили: начать здесь

Для стандартного контекста `home` Ozon Fresh используйте
[native-адаптер Fresh](START-FRESH.ru.md), который переиспользует Ozon-сессию и
проверяет конкретные предложения. Описанный ниже общий механизм остаётся для
других магазинов и вручную настроенных контекстов.


**Это рабочий общий механизм проверки адреса, а не девять подтверждённых интеграций поисковых API.**
Поддерживаются отдельные сессии и профили Самоката, Купера, Ozon Fresh, Ленты,
Перекрёстка, Пятёрочки, Магнита и Дикси. Живые схемы новых магазинов не проверены;
до локальной настройки они возвращают ошибку конфигурации, а не чужие региональные цены.

Лавка в режиме `shopping` также имеет гостевой поиск по явно переданному адресу:
он не требует сохранённой сессии Chrome. Подробнее — в
[документации Лавки](docs/SAMOKAT-LAVKA.ru.md).

## Подключение одного адреса

1. Обновите распакованное расширение `extensions/ozon-session`.
2. В инкогнито откройте нужный магазин, выберите точный адрес и способ получения.
3. В Linux/WSL из checkout запустите, например:

```bash
python3 scripts/ozon-session-import.py --extension-id <ID> --store samokat --context-id home
```

4. В расширении укажите профиль `home` и нажмите «Подключить магазин».
   Для Ozon Fresh дополнительно включите флажок Fresh. Один домен Ozon не доказывает канал Fresh.
5. В локальном окружении с установленным пакетом создайте профиль:

```bash
PYTHONPATH=src python3 -m ozon_mcp.delivery_setup init --store samokat --context-id home
```

Адрес вводится в интерактивном приглашении, не в облачном чате. Файл сохраняется только локально:
`~/.config/ozon-mcp/contexts/home/samokat.json`. Заполните HTTP-правила по инструкции
`docs/ADDRESS-CONTEXT.ru.md`. Шаблон намеренно не притворяется настроенным адаптером.

6. Пересоберите образ, обновите лаунчер и перезапустите процессы:

```bash
podman build -t localhost/ozon-http:local -f Containerfile .
install -Dm755 scripts/ozon-mcp-http "$HOME/.local/bin/ozon-mcp-http"
install -Dm755 scripts/ozon-cloud-bridge "$HOME/.local/bin/ozon-cloud-bridge"
SHOPPING_CONTEXT_ID=home "$HOME/.local/bin/ozon-mcp-http" addressed
```

`addressed` — stdio, а не интерактивная командная строка. Ожидание ввода JSON-RPC нормально.
Для ручной локальной диагностики:

```bash
PYTHONPATH=src python3 - <<'PY'
from ozon_mcp.addressed_catalog import status, query_catalog
print(status('samokat', 'home'))
print(query_catalog('samokat', 'молоко', 'home', available_only=True))
PY
```

## Облако

В существующем OpenAI tunnel-профиле замените MCP-команду на абсолютный путь к
`ozon-mcp-http addressed`. Настройку туннеля и ключи менять не требуется. Для настроенного
защищённого HTTPS-моста Claude: `ozon-cloud-bridge addressed`. Публиковать порт импорта нельзя.

Инструменты: `get_delivery_contexts`, `check_delivery_context`, `search_addressed_products`.
В режиме `shopping` эти инструменты добавлены рядом со старыми; для строгого адресного
сценария предпочтителен `addressed`, где нет старого поиска Ozon с проверкой только города.
Транспорт облака не проверялся повторно; сохраняются требования `docs/CLOUD-MCP.ru.md`.

После нового импорта cookies выполните `delivery_setup bind` для той же пары store/context,
подтвердите выбранный на сайте адрес и перезапустите контейнер. Новый импорт без перепривязки
возвращает `SESSION_CHANGED_RECONNECT_CONTEXT`. Атомарную замену отдельного bind-mounted файла
работающий контейнер может не увидеть, поэтому перезапуск обязателен.
