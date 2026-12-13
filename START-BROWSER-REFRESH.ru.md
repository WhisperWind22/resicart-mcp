# Резервный браузер — только обновление сессий

ResiCart Shopping Sessions **0.7.0**. Обычные запросы MCP остаются HTTP-only.
Новый браузерный helper — отдельный необязательный процесс на компьютере
пользователя, не браузерный транспорт поиска, корзины или оформления заказа.
Включать его в автозагрузку или запускать после каждого HTTP 403 не нужно.

## Как работает

На общем экране расширения отметьте магазины и назначение сессий. Вместо обычного
импорта выберите **«Резерв: обновить через временный браузер»**. Native Messaging
запускает разрешённый локальной конфигурацией Python, который открывает Chromium
(либо отдельно выбранный Chrome/Edge) с новым изолированным контекстом. Рабочий
профиль Chrome, сохранённые пароли и существующие вкладки не читаются.

Магазины обрабатываются последовательно. Для каждого появятся страница магазина
и отдельная локальная страница ResiCart со scope и названием профиля. Войдите
в магазин, при необходимости вручную пройдите CAPTCHA, выберите доставку.
На локальной странице нажмите **«Передать сессию MCP»**. Можно пропустить магазин
или остановить очередь. Для каталога WB перед нажатием сделайте новый поиск,
чтобы получить успешный JSON-запрос с согласованными headers и cookies.

После импорта контекст магазина закрывается. После всей очереди закрываются
браузер и Playwright driver. Общий предел — 600 секунд по умолчанию (локально
настраивается 60–900). Родительский процесс дополнительно ограничивает время
и завершает выделенную группу дочерних процессов, в том числе при тайм-ауте.
Один helper не запускает несколько браузеров параллельно.

**Это bootstrap, а не автоматический refresh-token API.** Постоянный профиль и
storage-state не сохраняются: при следующем резервном запуске вход может
потребоваться заново. Импортированные cookies на MCP-хосте после закрытия
браузера остаются, как и при обычном экспорте через расширение.

## Установка на компьютере с графическим интерфейсом

Обновите `main` на компьютере браузера и MCP-хосте. Оставьте обычный Native
Messaging setup и `session-target.json` как в [PORTABLE-SETUP](docs/PORTABLE-SETUP.ru.md).
Playwright нужен только на машине, где открывается окно; на удалённый MCP-хост
и в основной Containerfile его устанавливать не надо.

Linux / macOS, из полного checkout:

```sh
python3 -m venv "$HOME/.local/share/localcart/browser-helper"
"$HOME/.local/share/localcart/browser-helper/bin/python" -m pip install -r requirements-browser-refresh.txt
"$HOME/.local/share/localcart/browser-helper/bin/python" -m playwright install chromium
```

На Linux должны быть установлены системные библиотеки Chromium и доступен
графический сеанс. Сам helper запускайте от обычного пользователя, **не sudo**;
Chromium sandbox включён, `--no-sandbox` не используется. Не отключайте sandbox
ради запуска в ограниченном контейнере — запускайте helper на рабочем столе.

Windows: CLI может запускаться в Ubuntu WSL2 с настроенным WSLg и Linux GUI;
обычная регистрация Native Messaging между Windows Chrome и WSL этой доработкой
не добавлена. Существующий native host рассчитан на Chrome на Linux/macOS.
До настройки отдельного Windows↔WSL моста используйте CLI из WSL. Браузерный
helper внутри WSL тоже использует память WSL; экономии как у чистого Linux нет.

## Явное включение

Рядом с вашим приватным `session-target.json` создайте `browser-refresh.json`.
Обычно это `~/.config/ozon-mcp/browser-refresh.json`; каталог 0700, файл 0600.
Пример, **замените путь на абсолютный путь своей машины**:

```json
{
  "version": 1,
  "enabled": true,
  "python": "/home/USER/.local/share/localcart/browser-helper/bin/python",
  "channel": "chromium",
  "timeout": 600
}
```

```sh
chmod 700 "$HOME/.config/ozon-mcp"
chmod 600 "$HOME/.config/ozon-mcp/browser-refresh.json"
```

Для macOS путь начинается с `/Users/USER/…`. Значение `channel` может быть
`chromium` (установленный Playwright browser), `chrome` или `msedge` (установленный
системный браузер). Пользовательский `executable_path`, профиль, JS и URL из
расширения не принимаются. Настройка Python доверенная локальная, её нельзя
отдавать модели или хранить рядом с чужим доступным для записи кодом.

При необходимости явно задайте `proxy: "socks5://127.0.0.1:1080"` в этом же
файле. Не открывайте SOCKS наружу. Выход в интернет у bootstrap и HTTP MCP должен
соответствовать вашему развёртыванию; перенос с домашнего IP на IP датацентра
может снова привести к отказу. Неявные переменные HTTP_PROXY и аналогичные
настройки не используются helper. SSH-agent доступен импортёру, но не браузеру.

Перезагрузите **существующее** расширение `extensions/wb-session-capture` в
`chrome://extensions`. Его ID и Native Messaging name не меняются. Новых
Chrome permissions и фонового service worker не добавлено. Запускайте общий
экран в инкогнито; резервный helper создаёт собственные новые контексты и не
использует выбранные вкладки обычного импорта.

## Запуск без расширения

```sh
python scripts/localcart-browser-refresh.py --stores ozon,lavka,lamoda --scope catalog
python scripts/localcart-browser-refresh.py --stores wildberries --scope catalog
python scripts/localcart-browser-refresh.py --stores ozon,lavka --scope account --context primary --account-consent
```

`--stores all` означает каталог всех магазинов, кроме дублирующего имени
`ozon_fresh`. Ozon/Fresh обновляют один root cookie-файл, поэтому нельзя выбрать
оба в одной очереди. Для аккаунтной Лавки общие `.yandex.ru` SSO-cookies включаются
только отдельным флажком в расширении или `--yandex-sso-consent` в CLI.
Не используйте последнее разрешение для анонимного каталога.

Нестандартный `session-target.json` задаётся `--target-config /absolute/path/...`;
`browser-refresh.json` должен лежать рядом с ним. SSH-маршрут, Python и пути
целевого MCP задаются только вашим `session-target.json`, не страницей магазина.

## Границы поддержки

- Все 13 каталоговых имён поддерживают cookie-bootstrap (Ozon/Fresh — один target).
  Личные cookie-снимки предусмотрены для Ozon, WB, Лавки и Lamoda; наличие снимка
  не добавляет отсутствующие покупательские API.
- Отдельные вне-cookie headers/Bearer сейчас извлекаются только из уже известного
  успешного запроса каталога WB. Cookie-токены остальных магазинов передаются
  как cookies. LocalStorage/IndexedDB не выгружаются, произвольного поиска токенов нет.
- Для partitioned cookies используются настоящие CDP-метаданные из конкретного
  off-record browserContextId. При неизвестном контексте, непрозрачном partition
  или неподдерживаемом namespace импорт останавливается; атрибуты не угадываются.
- Секреты идут через существующие приватные импортёры/SSH stdin; не через чат,
  stdout, URL, localStorage расширения или git. Отчёт содержит только allowlisted
  коды и результаты. API key туннеля браузеру не передаётся.
- Импорт не означает успешную авторизацию, совпадение адреса или прохождение
  антибота HTTP-клиентом. 403/498 могут сохраняться даже со свежими cookies.
- Существующие TTL снимка, разделение аккаунтов и каталога, инвалидирование
  checkout-планов и необходимость restart/address revalidation не ослаблены.
- При неизвестном исходе передачи нет автоматического повтора. Остановка очереди
  не отменяет уже записанные сессии. Если закрыть Native Messaging/расширение во
  время передачи, сначала проверьте состояние хоста перед повторным запуском.

## Офлайн-проверка и локальная приёмка

```sh
PYTHONPATH=src python -m pytest -q tests/test_browser_refresh.py tests/test_browser_refresh_runtime.py
node --test tests/test_browser_refresh_extension.mjs
python scripts/check-account-offline.py
```

Эти проверки используют синтетические cookies, mock browser/response и реальные
локальные subprocess, а не аккаунты магазинов. Отдельно локально проверить:
установку браузера, запуск из Chrome Native Messaging, ручной вход, одну передачу,
закрытие всех процессов, затем один read-only HTTP-запрос MCP. Не оформляйте
реальный заказ в качестве smoke-test.

Выполнено в этой ревизии: **46 новых Python-тестов, 6 новых JS-тестов**;
повторный аккаунтный/сессионный набор — **212 Python и 55 JS**, оба mock-demo.
Это не полный CI репозитория. Исходная рабочая копия восстановлена из предыдущих
артефактов; изменяемые существующие файлы сверены с blobs текущего main.
Playwright/Chromium против реальных сайтов, настоящий Chrome Native Messaging,
SSH, WSLg и фактический расход RAM/CPU здесь не проверялись. Тесты browser/CDP
используют подставные объекты; в среде проверки root не разрешён к запуску helper.

Источники API:
- https://playwright.dev/python/docs/api/class-browsertype
- https://playwright.dev/python/docs/api/class-browsercontext
- https://playwright.dev/python/docs/auth
- https://chromedevtools.github.io/devtools-protocol/tot/Storage/#method-getCookies
