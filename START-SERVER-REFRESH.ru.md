# Серверное обновление сессий: общая политика и Chromium

Для **Lightpanda 1.0.4 + Playwright 1.65.2** используйте
[установку и локальную проверку Lightpanda](START-LIGHTPANDA.ru.md).
Ниже описаны общая политика, вариант Chromium и systemd timer для обоих движков.
У Lightpanda публикация ограничена изменениями HttpOnly-cookies; изменения
JS-доступных cookies отклоняются. Каталог WB на этой версии Lightpanda не работает,
поэтому WB-пример ниже относится к Chromium. Шаблон Lightpanda — отключённый Ozon
с требованием выбрать наблюдённое имя HttpOnly-cookie.

Это **серверное автоматическое продление уже импортированной сессии**, а не
предыдущий интерактивный desktop-helper. Для автоматической попытки GUI, Xvfb
и монитор не нужны; первый вход и CAPTCHA остаются в Chrome с расширением.
Обычный MCP продолжает искать товары и работать с корзиной через HTTP. Chromium
запускается отдельным краткоживущим процессом только для обновления сессии и
закрывается после попытки. По умолчанию функция отключена.

## Выбранный движок

По умолчанию — Playwright + Chromium **new headless** (`channel="chromium"`). Это
полноценный движок без окон, а не имитация DOM. Playwright нужен только в отдельном
окружении обновления, не в обычном MCP-окружении/Containerfile. Xvfb не нужен.

Есть опция `browser: "headless-shell"`. Она использует отдельную headless-сборку:
можно не устанавливать полный Chromium, но совместимость отличается. Экономия
RAM не измерена и не обещается; для сайтов с защитой выбран обычный Chromium
new headless, не «самая маленькая любой ценой» сборка. Ни один режим не гарантирует
прохождение антибота. Stealth-патчи и автоматическое решение CAPTCHA не добавлены.

## Что происходит автоматически

1. systemd timer раз в две минуты запускает лёгкую проверку сроков. Если снимок
   ещё годен дольше `refresh_before`, браузер не запускается.
2. Перед запуском проверяются приватные файлы, исходный срок cookies, возраст
   снимка, согласие на аккаунт и доступная память с учётом cgroup-v2.
3. Для каждого магазина создаётся **один** изолированный контекст, заполняется
   существующими cookies; их значения, область действия и сроки сверяются
   с исходными до открытия фиксированной страницы магазина. Магазины
   выполняются последовательно. Поиск WB используется только для наблюдения
   нового штатного запроса с credentials, не для выдачи товаров через браузер.
4. JavaScript самого сайта может обновить сессию. Для обычных магазинов сохраняется
   только смена значения явно выбранных cookies либо увеличение срока действия
   при сохранённой области действия; для каталога WB — новый
   успешный JSON-запрос известного API с согласованными cookies/headers и прежним
   направлением доставки. Отсутствующий Bearer не придумывается.
5. До записи проверяется, что расширение/другой процесс не импортировал более новую
   сессию. Старый снимок сохраняется в приватном `.previous`. При ошибке до записи
   текущая сессия не заменяется; неизвестный исход записи блокирует автоматический повтор.
6. Закрываются контекст, браузер и драйвер. Родитель ограничивает срок и завершает
   всю выделенную группу процессов. При штатном запуске через серверный CLI
   Lightpanda наследует эту группу, поэтому остановка worker останавливает и браузер.
   systemd дополнительно ограничивает весь cgroup.

**Это не вход без пароля/OTP.** Первую сессию нужно получить обычным способом и
импортировать. Если сайт требует повторный вход, CAPTCHA, подтверждение телефона
или дополнительные данные из неизвестного хранилища, результат —
`INTERACTIVE_AUTH_REQUIRED`/`REAUTH_REQUIRED`, а не фальшивое «обновлено».
Подмена `captured_at` сама по себе не продлевает доступ. Аналитическая cookie
не считается доказательством обновления access token.

## Установка на Linux-хосте MCP

Нужен полный checkout текущего main и Python 3.12 на поддерживаемом Playwright
дистрибутиве. Пример предполагает checkout `$HOME/localcart`. Работайте под
обычным пользователем — желательно тем же, которому принадлежат сессии MCP.

```sh
cd "$HOME/localcart"
git pull --ff-only
python3.12 -m venv "$HOME/.local/share/localcart/server-browser"
localcart_python="$HOME/.local/share/localcart/server-browser/bin/python"
"$localcart_python" -m pip install -r requirements-server-refresh.txt
"$localcart_python" -m playwright install --no-shell chromium
```

Системные библиотеки Chromium устанавливаются администратором один раз, например
`sudo "$localcart_python" -m playwright install-deps chromium` на поддерживаемом Debian/Ubuntu.
Сам helper **не запускается от root**, sandbox не отключается. Разрешение user
namespaces и sandbox проверяйте на своём ядре/дистрибутиве; ошибка старта не повод
добавлять `--no-sandbox`.

Для альтернативного shell вместо последней install-команды:

```sh
"$localcart_python" -m playwright install --only-shell chromium
```

И установите `browser: "headless-shell"` в конфигурации. Не требуется держать оба
варианта браузера на диске. `requirements-server-refresh.txt` закрепляет
Playwright 1.65.2. При обновлении Playwright обновляйте его browser build.
Эта инструкция не является результатом живой проверки Chromium или магазина.

## Настройка

Скопируйте `config/server-refresh.example.json` в
`~/.config/ozon-mcp/server-refresh.json`, замените `USER`, проверьте пути и явно
поставьте `enabled: true`. В примере настроен **только каталог WB**, поскольку
для него уже есть проверяемый формат захвата headers; это не обещание успешного
запроса из вашей сети. Нужны ранее импортированные WB cookies/session/fashion-файлы.

```sh
mkdir -p "$HOME/.config/ozon-mcp"
chmod 700 "$HOME/.config/ozon-mcp"
cp -n config/server-refresh.example.json "$HOME/.config/ozon-mcp/server-refresh.json"
chmod 600 "$HOME/.config/ozon-mcp/server-refresh.json"
# Отредактируйте пути, enabled и jobs до запуска.
"$localcart_python" scripts/localcart-server-refresh.py --check
"$localcart_python" scripts/localcart-server-refresh.py
```

Существующий `server-refresh.json` не заменяется примером: отредактируйте выбранные
задания и пути в своём файле. `--check` не запускает браузер и не изменяет сессии;
он проверяет конфигурацию,
исходные файлы и память. Он **не проверяет наличие бинарника браузера, sandbox,
пригодность cookies у магазина или фактическую авторизацию**.

Для другого магазина в `jobs` нужен `renew_cookie_names`: имена конкретных cookies,
изменение которых вы наблюдали при штатном обновлении сессии этого магазина.
Значения cookies в конфигурацию не вставляются. Например, **шаблон, не готовые имена Ozon**:

```json
{
  "store": "ozon",
  "scope": "account",
  "context_id": "primary",
  "renew_cookie_names": ["REPLACE_WITH_OBSERVED_SESSION_COOKIE_NAME"],
  "identity_cookie_names": ["REPLACE_WITH_STABLE_ACCOUNT_ID_COOKIE_NAME"],
  "account_consent": true,
  "yandex_sso_consent": false
}
```

В аккаунтном режиме обязательны стабильные `identity_cookie_names`, отличные от
обновляемого токена: их значения должны остаться прежними. Не используйте для
этого случайную аналитическую cookie. Это дополнительная защита от смешивания,
**не криптографическое доказательство личности аккаунта**. Если у магазина нет
подтверждённого стабильного признака, оставьте автоматический account-refresh
выключенным, пока локальный агент не реализует проверку его identity endpoint.

Поддерживаются каталоговые имена всех 13 магазинов реестра. Account-снимки — только
Ozon, WB, Лавка, Lamoda. Наличие схемы cookies не добавляет отсутствующие API
покупателя. Ozon/Fresh обновляют один корневой файл, поэтому не выбирайте их
одновременно в одном каталожном контексте. Общие cookies Яндекса допустимы только
при ранее данном и повторно включённом `yandex_sso_consent` для аккаунтной Лавки.

Если JS обновления требует POST, можно локально указать `refresh_post_paths` —
точные, подтверждённые пути refresh без query. По умолчанию разрешены лишь уже
известные read/startup-запросы Лавки и создание антибот-токена WB. Фильтр
отклоняет известные пути корзины/checkout/payment/logout. Указатель произвольного URL,
исполняемого JS, чужого профиля или команды из MCP не принимается.

Не-cookie Bearer/device headers автоматически публикуются только для известного
каталога WB. Для остальных магазинов используются cookies. Между успешными
обновлениями сохраняется ограниченный localStorage только origin текущего магазина,
в приватном файле и с привязкой к конкретной версии исходной сессии. Это помогает
JS сайта продолжать refresh, но не экспортирует localStorage в HTTP-клиент.
IndexedDB, passkeys, sessionStorage и обычный профиль Chrome не читаются.
Перехват запросов устанавливается до восстановления localStorage, а исходные
cookies — после него. Lightpanda проверяет каждый шаг перенаправления через CDP
и отклоняет запросы других frame/всплывающих окон. Partitioned cookies
отклоняются в исходном снимке и в Set-Cookie; версия 1.0.4 теряет CHIPS, включая
JavaScript-присваивания. Поэтому все cookies выбранного магазина без HttpOnly должны оставаться
неизменными относительно состояния после заполнения браузера, кроме естественного
истечения срока. Даже изменение аналитической cookie может вызвать отказ.
Ограничения, включая несовместимость захвата каталога WB, описаны в
[инструкции Lightpanda](START-LIGHTPANDA.ru.md#ограничения-и-исходы).

## Автозапуск без графики и без постоянного браузера

Сначала выполните одну серверную попытку для выбранной сессии и проверьте её
результат, завершение процессов и обычный HTTP-запрос MCP. `NOT_DUE` означает,
что попытки с браузером ещё не было; дождитесь штатного срока. Затем оператор
может явно включить расписание. Проверьте путь checkout и Python в unit-файле:

```sh
install -Dm644 config/systemd/localcart-server-refresh.service \
  "$HOME/.config/systemd/user/localcart-server-refresh.service"
install -Dm644 config/systemd/localcart-server-refresh.timer \
  "$HOME/.config/systemd/user/localcart-server-refresh.timer"
systemctl --user daemon-reload
systemctl --user enable --now localcart-server-refresh.timer
systemctl --user list-timers localcart-server-refresh.timer
journalctl --user -u localcart-server-refresh.service -n 30
```

Для запуска после перезагрузки без интерактивного входа администратор может
включить `sudo loginctl enable-linger "$USER"`. Чтобы отключить автоматические
проверки: `systemctl --user disable --now localcart-server-refresh.timer`.
Чтобы остановить текущую попытку: `systemctl --user stop localcart-server-refresh.service`.

Ограничения в примере — **потолки и условия допуска, не измеренное потребление**:

| Настройка | Значение |
|---|---|
| Проверка свободной памяти до старта | не менее 512 МиБ с учётом cgroup |
| Мягкий порог / жёсткий лимит всего процесса дерева | 512 / 768 МиБ |
| CPUQuota | 50% одного логического CPU |
| Потоки и процессы | 256 |
| Один магазин | 60 секунд по умолчанию, настраивается 15–180 |
| Пауза после обычного отказа | 15 минут по умолчанию |

RAM-проверка ничего не резервирует; параллельная нагрузка может исчерпать память.
Без systemd/cgroup CLI не обеспечивает жёсткий MemoryMax/CPUQuota — только проверку
памяти, последовательность и timeout. User-service требует доступных контроллеров;
проверьте реально применённые `MemoryMax`, `CPUQuotaPerSecUSec`, `TasksMax` командой
`systemctl --user show localcart-server-refresh.service`. На машине с 1 ГБ общая
нагрузка MCP + ОС + Chromium может не поместиться. Снижать лимиты наугад не нужно:
сначала измерьте пик на своём магазине. В простое Chromium отсутствует; timer
периодически запускает только короткую Python-проверку.

## Как новая сессия попадает в работающий MCP

Helper работает **на хосте, где лежат файлы сессий MCP**. Ему не нужен публичный
входящий порт или отдельный облачный сервер. Lightpanda использует кратковременный
CDP-порт только на loopback; у варианта Chromium такого TCP-listener нет.
Расширение/Native Messaging используются для первоначального и ручного импорта.

- Account MCP создаёт читателя сессии на вызов. Новая сессия меняет generation:
  старые checkout-согласия/планы не переносятся; история по-прежнему требует
  предусмотренной проектом привязки/carry-history. Сам refresh не включает покупки.
- Долгоживущий Ozon HTTP-клиент и контейнеры с exact-file bind mounts могут видеть
  старые данные. Их нужно штатно перезапускать/пересоздавать. Не монтируйте весь
  приватный каталог в поисковый контейнер ради обхода этой проблемы.
- После смены базовых Ozon cookies прежний `address-state` требует штатной повторной
  привязки/проверки. Здесь не подменяется его SHA и не восстанавливается `verified`
  без фактической проверки адреса. До этого возможен `ADDRESS_STATE_STALE`.

Для отдельной **каталожной** user-службы можно явно добавить в ExecStart:

```sh
--reload-catalogue-unit localcart-catalogue.service
```

Разрешены только имена `localcart-catalogue[-NAME].service`. `try-restart` вызывается
после успешного обновления каталога, не после отказа. Ваша служба должна сама
пересоздавать контейнер при restart. Это не автоматическое обнаружение процесса
MCP и не подтверждение, что запущенный читатель принял новую сессию. Не размещайте
checkout в такой службе и не перезапускайте активные записи аккаунта. Без этого
явного параметра helper никого не перезапускает.

## Ошибки, сеть и безопасность

`UPDATED_UNVERIFIED` означает: свежие credentials сохранены, но приём сессии
HTTP-клиентом и адрес доставки ещё не доказаны. `NOT_DUE` — запуск браузера не нужен.
`NO_CREDENTIAL_ROTATION` — нужные credentials не изменились, TTL не продлён.
`SOURCE_CHANGED` — более свежий импорт победил; устаревший снимок не записан.
`BUSY` — импорт занят до начала записи; это известный отказ, который не создаёт
блокировку неизвестного исхода. Изменение domain/path/защитных флагов не считается
продлением; потеря partitionKey возвращает `COOKIE_PARTITION_DENIED`.
В Lightpanda изменение JS-доступных cookies приводит к `POLICY_DENIED` с
сохранением прежней сессии; это ограничение выбранного движка.
`INSUFFICIENT_MEMORY` — браузер не запускался. `INTERACTIVE_AUTH_REQUIRED`,
`REAUTH_REQUIRED`, `IDENTITY_CHANGED` и `IMPORT_OUTCOME_UNKNOWN` блокируют автоматические
повторы для того же source digest до нового ручного импорта. Статус содержит коды,
не cookies, URL страницы, телефон или raw exception. Не удаляйте latch вслепую.

Browser и HTTP должны выходить через подходящую сеть. При необходимости задайте
`proxy: "socks5://127.0.0.1:1080"` явно и используйте тот же домашний выход в MCP.
Browser не наследует HTTP_PROXY, ключи OpenAI/Anthropic, SSH_AUTH_SOCK, DISPLAY и
пользовательские tracing/debug переменные. Это не исправляет недоступность магазина
с датацентрового IP и не гарантирует переносимость браузерного токена в curl_cffi.

Рабочий Chrome-профиль не используется. Скачивание файлов, service workers,
картинки/видео/шрифты блокируются для уменьшения нагрузки. POST ограничены точными
read/refresh-маршрутами; helper не кликает кнопки покупки и не воспроизводит заказ.
Это фильтр операций, **не полноценный сетевой sandbox**: HTTPS-ресурсы сторонних
доменов страницы доступны, DNS rebinding/вся сеть хоста не изолируются этим кодом.
Для жёсткой изоляции используйте отдельного пользователя и сетевые правила/контейнер
с работающим Chromium sandbox. Remote-debugging TCP-порт не публикуется.

## Проверки и границы результата

```sh
.venv/bin/python -m pytest -q tests/test_server_refresh*.py tests/test_lightpanda_server.py tests/test_lightpanda_lifecycle.py
.venv/bin/python -m pytest -q tests/test_browser_refresh.py tests/test_browser_refresh_runtime.py
node --test tests/test_browser_refresh_extension.mjs
.venv/bin/python scripts/check-account-offline.py
```

Обычный набор использует синтетические browser/CDP-объекты, реальные приватные
файлы и локальные subprocess для проверки завершения процессов. WB publication
проверяется как контракт импорта, без вызова актуального API магазина.
Перед передачей изменения выполняется полный `bash scripts/check.sh`.

Дополнительно доступен [локальный тест с реальным Lightpanda](START-LIGHTPANDA.ru.md#проверка-браузера-без-магазинов).
Связка 1.0.4/Playwright 1.65.2 проверена на Linux x86_64; тест не использует
магазины или пользовательские credentials. Настоящий Chrome, Podman, SSH,
туннель и установка пользователя здесь не проверены. Работа конкретного
магазина подтверждается отдельно: одна попытка обновления, обычный HTTP-запрос,
повторная проверка адреса и несколько циклов с настоящим истечением сессии.

### Первичные источники API

- https://playwright.dev/python/docs/browsers — new headless, --no-shell/--only-shell.
- https://playwright.dev/python/docs/auth — повторное использование приватного состояния.
- https://playwright.dev/python/docs/api/class-browsertype — sandbox/headless/channel.
- https://chromedevtools.github.io/devtools-protocol/tot/Storage/#method-setCookies — cookie namespaces.
- https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html — лимиты всего cgroup.
- https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html — oneshot timer.
