# Развёртывание ResiCart: Linux, Windows, macOS

Эти рецепты не требуют Chromium, Docker Desktop, Kubernetes, Redis или отдельной базы. Linux/WSL-лаунчер использует rootless Podman; нативный macOS-вариант — Python. Команды и шаблоны ниже требуют локальной проверки на вашей ОС. Offline-тесты не заменяют проверку перезагрузки и облачного вызова.

## 1. Выбрать модель запуска

| Хост | Рекомендация | Что расходует ресурсы сверх MCP | Изоляция |
|---|---|---|---|
| Домашний Linux/мини-ПК | Podman CLI rootless | Сетевые/helper-процессы контейнера и туннель | Namespaces/cgroups; не отдельное ядро |
| Windows | Ubuntu WSL2 + тот же Podman CLI | WSL2 и его Linux-ядро, сеть и туннель | Контейнер внутри WSL2 |
| macOS, минимальный overhead | Python venv + `localcart-native.py` | Туннель | **Нет контейнерной изоляции** |
| macOS, важнее изоляция | Отдельный домашний Linux или Linux VM | VM при локальном варианте | Настраивается внутри Linux |

[Podman на macOS/Windows использует VM](https://docs.podman.io/en/latest/markdown/podman-machine-init.1.html). Установка только CLI не устраняет VM. Подмена Docker Desktop на Podman Desktop сама по себе не даёт обещанного расхода памяти. Для одного MCP на уже работающем Linux-хосте обычно меньше инфраструктуры, чем отдельная VM ноутбука; это архитектурный выбор, а не проведённый сравнительный бенчмарк.

Не размещайте этот сервис на роутере, пока не проверены архитектура CPU, бинарные wheels `curl_cffi`, доступная RAM и обновления ОС. Поддержка x86_64/ARM64 библиотек зависит от выбранных релизов.

## 2. Linux: установка и конфигурация

Пример для Ubuntu/Debian с systemd:

Для клонирования задайте в переменной `LOCALCART_REPO_URL` URL вашего репозитория.

```bash
sudo apt-get update
sudo apt-get install -y git python3 python3-venv podman uidmap slirp4netns fuse-overlayfs dbus-user-session

git clone "${LOCALCART_REPO_URL:?Set LOCALCART_REPO_URL}" "$HOME/localcart-mcp"
cd "$HOME/localcart-mcp"
podman info --format '{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}'
grep "^$(id -un):" /etc/subuid /etc/subgid
```

Ожидается `true v2`, у пользователя должны быть выделенные непересекающиеся subordinate UID/GID ranges. Если диапазонов нет, настройте их по [rootless-документации Podman](https://github.com/containers/podman/blob/main/docs/tutorials/rootless_tutorial.md) для своего пользователя. Не копируйте чужой диапазон и не обходите ошибку запуском от root.

```bash
podman build -t localhost/ozon-http:local -f Containerfile .
install -Dm755 scripts/ozon-mcp-http "$HOME/.local/bin/ozon-mcp-http"
install -Dm755 scripts/ozon-tunnel "$HOME/.local/bin/ozon-tunnel"
install -Dm644 scripts/ozon-container-guard.py "$HOME/.local/lib/localcart/ozon-container-guard.py"
install -d -m700 "$HOME/.config/ozon-mcp"
test -e "$HOME/.config/ozon-mcp/ozon.env" || install -m600 config/ozon.env.example "$HOME/.config/ozon-mcp/ozon.env"
```

Редактируйте `~/.config/ozon-mcp/ozon.env`, не файл-пример в репозитории. Формат: `KEY=value`, без `export`, кавычек и CRLF; пробелы в адресе разрешены. Настройте город, при необходимости `OZON_EXPECT_ADDRESS` и `OZON_FRESH_ENABLED=1`. Не включайте смену адреса для простого поиска.

Импорт сессии: [SESSION-CONNECTOR.ru.md](SESSION-CONNECTOR.ru.md). Для Самоката и остальных профильных адаптеров одного импорта недостаточно: нужны соответствующие профили и фактические HTTP-схемы. Гостевой поиск Лавки описан в конце этого документа и не требует импорта cookies. Примеры не содержат вашего адреса.

```bash
"$HOME/.local/bin/ozon-mcp-http" probe
"$HOME/.local/bin/ozon-mcp-http" limits
```

`probe` обращается к магазину и может вывести адрес; не сохраняйте его вывод в публичный issue. `limits` проверяет cgroups, а не доступ к магазину.

### Автозапуск Linux после перезагрузки

Сначала настройте и проверьте [туннель](CHATGPT-TUNNEL.ru.md). Пример ниже рассчитан на **один `shopping`-контейнер**, профиль `ozon`, стандартный `home` и стандартный config path. Не используйте его без адаптации для другого `OZON_INSTANCE`/контекста.

```bash
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/ozon-tunnel.service" <<'UNIT'
[Unit]
Description=ResiCart private MCP tunnel
StartLimitIntervalSec=0

[Service]
Type=simple
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
RuntimeDirectory=localcart-mcp
RuntimeDirectoryMode=0700
UMask=0077
Delegate=yes
ExecStartPre=/usr/bin/python3 %h/.local/lib/localcart/ozon-container-guard.py prepare
ExecStart=%h/.local/bin/ozon-tunnel
ExecStopPost=/usr/bin/python3 %h/.local/lib/localcart/ozon-container-guard.py stop
Restart=always
RestartSec=30
TimeoutStopSec=45

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now ozon-tunnel.service
# Для запуска user manager при загрузке без интерактивного входа:
sudo loginctl enable-linger "$(id -un)"
```

Guard не удаляет произвольные контейнеры: проверяет имя, образ, пользователя, команду и mounts. Если найден работающий экземпляр или несовпадение, запуск прекращается. Если образ обновлён, а старый контейнер остался, сначала проверьте его локально; не добавляйте `--replace`/`--force` для обхода проверки.

```bash
systemctl --user status ozon-tunnel.service
journalctl --user -u ozon-tunnel.service -n 50 --no-pager
systemctl --user restart ozon-tunnel.service
systemctl --user disable --now ozon-tunnel.service
```

Журналы могут содержать диагностические данные — перед публикацией очищайте их. Не используйте `sudo podman`: это другой набор контейнеров/образов. Не стартуйте второй туннель вручную параллельно со службой.

### Общий каталог блокировок для серверных обработчиков

При совместном использовании `scripts/localcart-host-mcp` и
`scripts/localcart-session-ssh.py` оба обработчика должны получать один
`LOCALCART_ACCOUNT_LOCK_ROOT`. В примере это `/srv/localcart/state/account-session-locks`:
каталог заранее создаётся владельцем службы `localcart` с режимом `0700`,
без симлинков на пути. Конфигурация аккаунтов остаётся доступной только для чтения.

При обновлении завершите прежние передачи и процессы, убедитесь, что старый
mutex не занят, затем переключите оба обработчика вместе. Занятую блокировку
удалять нельзя. Native/WSL без этой переменной сохраняет mutex рядом с
`account/session.json`. Имя compatibility launcher сохранено для существующих
установок и не задаёт адрес сервера.

## 3. Windows: одна Ubuntu WSL2, без Desktop-движков

В PowerShell:

```powershell
wsl --install -d Ubuntu
wsl --update
wsl --list --verbose
```

При необходимости перезагрузите Windows, завершите первый запуск Ubuntu и создайте обычного Linux-пользователя. Затем выполните Linux-раздел **в WSL**. Храните config, cookies и checkout в Linux `$HOME`; разрешения `0600` на `/mnt/c` могут работать иначе.

Для systemd проверьте `ps -p 1 -o comm=` в Ubuntu. Если это не `systemd`, добавьте в существующий `/etc/wsl.conf`, не стирая другие настройки:

```ini
[boot]
systemd=true
```

Применение через `wsl --shutdown` остановит **все** WSL-дистрибутивы и их задачи; делайте это после сохранения работы. [Официальная инструкция](https://learn.microsoft.com/en-us/windows/wsl/systemd).

Необязательный пример `%UserProfile%\.wslconfig`:

```ini
[wsl2]
memory=2GB
processors=2
[experimental]
autoMemoryReclaim=gradual
```

Это общий потолок для WSL2, а не резерв памяти MCP. Он затрагивает остальные WSL-проекты; при сборке образа может потребоваться больше памяти. Не заменяйте существующий файл целиком. См. [настройки WSL](https://learn.microsoft.com/en-us/windows/wsl/wsl-config).

### Автозапуск Windows после входа

Одно `systemctl enable` внутри WSL не является задачей запуска WSL при загрузке Windows. Создайте в **Планировщике заданий Windows** задачу под **тем же Windows-пользователем**, которому принадлежит Ubuntu:

- Триггер: «При входе в систему» этого пользователя, задержка 30 секунд.
- Программа: `C:\Windows\System32\wsl.exe`.
- Аргументы, с вашими именами дистрибутива и Linux-пользователя:

```text
-d Ubuntu -u YOUR_LINUX_USER --exec /bin/bash -lc "systemctl --user start ozon-tunnel.service && exec /usr/bin/sleep infinity"
```

В параметрах задачи отключите ограничение длительности выполнения, включите перезапуск при ошибке с интервалом не менее минуты и выберите «Не запускать новый экземпляр», если задача уже выполняется. `sleep infinity` не опрашивает магазины; он держит foreground WSL-сеанс. Сам туннель контролируется systemd.

Это запуск **после входа**, не обещание работы на экране входа. Для работы до входа нужна отдельная настройка задачи с хранимыми Windows-учётными данными/условиями запуска; безопаснее для круглосуточного использования отдельный Linux-хост. Не запускайте задачу от `SYSTEM`: WSL-дистрибутивы и настройки привязаны к пользователю.

Для остановки сначала отключите задачу, затем в WSL `systemctl --user stop ozon-tunnel.service` и завершите оставшийся `sleep`. После обновления cookies перезапустите Linux-службу. Реальный тест: перезагрузить Windows, войти, убедиться в работе службы и выполнить один вызов из ChatGPT.

## 4. macOS: нативный режим с минимальной инфраструктурой

Нативный Python не равнозначен rootless-контейнеру: компрометация процесса потенциально даёт доступ к файлам вашего пользователя. Для авторизованных покупок этот вариант требует отдельной оценки угроз. Если изоляция принципиальна, используйте домашний Linux либо VM и инструкции Linux внутри неё.

```bash
brew install python@3.12 git
git clone "${LOCALCART_REPO_URL:?Set LOCALCART_REPO_URL}" "$HOME/localcart-mcp"
cd "$HOME/localcart-mcp"
"$(brew --prefix python@3.12)/bin/python3.12" -m venv .venv
.venv/bin/python -m pip install .
mkdir -p "$HOME/.config/ozon-mcp"
chmod 700 "$HOME/.config/ozon-mcp"
test -e "$HOME/.config/ozon-mcp/ozon.env" || cp config/ozon.env.example "$HOME/.config/ozon-mcp/ozon.env"
chmod 600 "$HOME/.config/ozon-mcp/ozon.env"
```

Настройте приватный env и импортируйте cookies тем же Python. Wrapper не исполняет содержимое env как shell и не передаёт известные OpenAI-ключи парсеру:

```bash
.venv/bin/python scripts/localcart-native.py shopping --check
```

`--check` не обращается к магазину. Для локального MCP-клиента укажите абсолютный путь `.venv/bin/python`, аргументы `scripts/localcart-native.py shopping` с абсолютным путём скрипта. Для ChatGPT выполните [настройку Tunnel](CHATGPT-TUNNEL.ru.md).

### Ozon через Chrome Relay для Orca/omp

Это отдельный локальный MCP stdio для двух read-only инструментов, а не
переключатель транспорта Python HTTP MCP и не плагин Browser MCP в ChatGPT.
Нужны checkout ResiCart с `.venv`, Node.js 24 и **уже запущенный** локальный
[omp Chrome Relay](https://github.com/can1357/oh-my-pi/blob/v19.8.14/packages/browser-relay/README.md)
в том профиле Chrome, которым вы хотите пользоваться. Не включайте
remote debugging Chrome и не публикуйте и не перенаправляйте порт Relay.

В Eval Orca/omp на время откройте пустую вкладку, чтобы увидеть порт нужного
Relay в сообщении инструмента, и сразу закройте её:

```js
const tab = await browser.open({ name: "resicart-relay-check", app: "relay" });
await tab.close();
```

Из корня checkout подставьте номер порта вместо `PORT`:

```bash
o2ctl mcp mount resicart-ozon-browser -- "$PWD/.venv/bin/python" \
  "$PWD/scripts/localcart-market-browser.py" --relay-port PORT
```

Вызовите `search_browser_products` с `{"query":"ночник маяк","limit":5,"max_price":4000}`,
затем `get_browser_product` с `{"url":"<url из последней выдачи>"}`. Каждый вызов
открывает и закрывает собственную вкладку Chrome. Поиск читает не более 30
загруженных карточек без прокрутки; `max_price` оставляет только видимые суммы
в рублях без явных условий **в самой плитке**. Карточка может раскрыть
банковские или другие условия, не показанные в выдаче. Пустой отфильтрованный
список не означает, что на Ozon нет таких товаров.
Наличие, адрес и цена оформления не проверяются. Витрина может потребовать
вход или проверку пользователя; сервер прекращает такой запрос без повтора
и без HTTP fallback.

Порт может измениться после перезапуска Chrome. Вновь определите его и
подключите сервер с актуальным номером. Отключение MCP:
`o2ctl mcp unmount resicart-ozon-browser`. Ключи туннеля, cookies, настройки
Chrome и сессия магазина для подключения не копируются и не меняются.

Профильные офлайн-проверки из корня checkout:

```bash
.venv/bin/python -m pytest -q tests/test_market_browser_launcher.py
node --test tests/test_market_browser_relay.mjs tests/test_browser_native_catalog_price.mjs
```

### Другие магазины через Chrome Relay

В `--stores` перечислите нужные магазины. Включать все необязательно. Без флага сохраняются два прежних инструмента Ozon без аргумента `store`.

```bash
.venv/bin/python scripts/localcart-market-browser.py --relay-port PORT --check
o2ctl mcp mount resicart-market-browser -- "$PWD/.venv/bin/python" \
  "$PWD/scripts/localcart-market-browser.py" --relay-port PORT \
  --stores ozon aliexpress wildberries lamoda yandex_market
```

`--check` и `browser_relay_status` проверяют соединение, не доступность каталога. Если порт меняется, вместо `--relay-port` укажите `--relay-port-file` с абсолютным путём к личному файлу вне Git (одна десятичная строка, владелец — текущий пользователь, 0600, без ссылок). Заменяйте его атомарно после выбора нового Relay. При смене подключения повторите поиск.

- `search_browser_products` без `store` ищет во всех включённых магазинах. Пример: `{"query":"наушники","min_rating":4.7,"max_price":5000,"sort":"price_asc","limit":5}`. Другие варианты сортировки: `relevance`, `rating_desc`, `popularity_desc` (число отзывов). `payment`: `ordinary`, `store_card`, `wallet`, `promo`, `subscription`. Цены сравниваются внутри одного класса. `load_more:true` запрашивает одну прокрутку на магазин и может кратко активировать созданную вкладку Ozon.
- `continue_browser_search` принимает `cursor` из `next_cursor`. Это порции собранного снимка, не новые страницы сайта. Новый поиск заменяет курсор. Ссылки на показанные товары действуют до десяти минут.
- `get_browser_product`, `get_browser_reviews`, `view_browser_product_images` принимают `store` и `url` из выдачи. Отзывы неполные; фото выдаются порциями до четырёх. `compare_browser_products` принимает `products` из 2–5 таких пар. Совпадение заявленных GTIN или бренда и артикула производителя не гарантирует одинаковый вариант.
- Для сравнения выберите один `payment` (как в поиске), при необходимости `min_rating` и `min_reviews`. При заданном пороге неизвестная оценка или число отзывов исключает предложение. Рейтинг может относиться ко всей линейке.
- По умолчанию `fulfillment: "pickup"` учитывает видимую плату за самовывоз на Ozon и Яндекс Маркете. Для курьерской доставки задайте `fulfillment: "delivery"` и в каждой паре `store`/`url` укажите `delivery_minor` — известную вам стоимость доставки со сборами в копейках. Явный `0` означает бесплатно, без суммы итог неизвестен. Это расчёт для одной единицы, не тариф по адресу.
- `offers` соответствует успешным `items`, суммы в копейках. `lowest_items` — индексы с нуля среди допущенных предложений с известным итогом минимум из двух магазинов. Если идентификаторы или характеристики варианта расходятся, общего победителя нет. Смотрите `pairs`, `offers[].issues`, `errors` и исходные условия цены. Неподписанная цена в `ordinary` не гарантирует оплату любой картой.
- Адрес, наличие и вход в аккаунт не проверяются. Для отключения используйте `o2ctl mcp unmount resicart-market-browser`.

### Автозапуск macOS после входа

Установите официальный `tunnel-client`; убедитесь, что `command -v tunnel-client` возвращает путь. Создайте LaunchAgent, не помещая runtime key в plist:

```bash
cd "$HOME/localcart-mcp"
.venv/bin/python - <<'PY'
import os, pathlib, plistlib, shutil
home = pathlib.Path.home()
repo = home / 'localcart-mcp'
binary = shutil.which('tunnel-client')
if not binary:
    raise SystemExit('Install the official tunnel-client first')
logs = home / '.local/state/localcart'
logs.mkdir(parents=True, exist_ok=True)
logs.chmod(0o700)
config = {
    'Label': 'io.localcart.tunnel',
    'ProgramArguments': [str(repo / '.venv/bin/python'), str(repo / 'scripts/localcart-native.py'), 'tunnel'],
    'WorkingDirectory': str(repo),
    'RunAtLoad': True,
    'KeepAlive': True,
    'ThrottleInterval': 30,
    'Umask': 63,
    'EnvironmentVariables': {'TUNNEL_CLIENT': binary, 'PATH': os.environ['PATH']},
    'StandardOutPath': str(logs / 'tunnel.out.log'),
    'StandardErrorPath': str(logs / 'tunnel.err.log'),
}
p = home / 'Library/LaunchAgents/io.localcart.tunnel.plist'
p.parent.mkdir(parents=True, exist_ok=True)
p.write_bytes(plistlib.dumps(config))
p.chmod(0o600)
PY
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/io.localcart.tunnel.plist"
launchctl print "gui/$(id -u)/io.localcart.tunnel"
```

Перезапуск: `launchctl kickstart -k "gui/$(id -u)/io.localcart.tunnel"`. Остановка и отмена автозапуска: `launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/io.localcart.tunnel.plist"`, затем удалите этот plist, если больше не нужен.

LaunchAgent запускается **при входе пользователя** и не обеспечивает работу до разблокировки FileVault. Во сне Mac туннель недоступен. Для настоящего unattended-boot нужны отдельный LaunchDaemon, системная учётная запись и дизайн хранения ключей; здесь этого нет. [Документация Apple](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html).

## 5. Обновления и измерения

Перед обновлением остановите свою службу, выполните `git pull --ff-only`, повторно соберите образ или установите пакет в venv и скопируйте обновлённые launcher/guard. Приватные файлы **не** заменяются примерами. Затем запустите службу и проверьте один запрос.

```bash
# Linux/WSL
podman stats --no-stream
ps -eo pid,comm,rss,%cpu --sort=-rss | head
# macOS
ps -axo pid,comm,rss,%cpu | sort -nr -k3 | head
```

Измеряйте состояние до запуска, простой после запуска и пик при одинаковом запросе. На Windows дополнительно учитывайте WSL в диспетчере задач; на macOS при VM — память VM. Один вызов MCP может породить несколько запросов к магазину. Не держите одновременно отдельные контейнеры для нескольких клиентов без необходимости.

384 МиБ — ограничение контейнера, а не обещание RSS; лимит одного CPU — не постоянная загрузка ядра. В native-режиме эти ограничения не применяются. Не включайте агрессивный cron-поиск или keep-alive запросы к магазинам ради поддержания cookies.

## Гостевой поиск Лавки

В `shopping` Лавка получает отдельную гостевую HTTP-сессию в памяти. Импорт Chrome cookies не нужен. Для адреса по умолчанию добавьте `LAVKA_DEFAULT_ADDRESS` в приватный `ozon.env`; не коммитьте значение. Либо передавайте `delivery_address` в `search_addressed_products` (тогда адрес входит в запрос облачного клиента). Отсутствие ETA не заменяется обещанием доставки за час. Старый CLI-парсер каталога и произвольные отдельные контексты — другой режим.
