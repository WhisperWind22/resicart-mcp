# ChatGPT Web → домашний ResiCart через Secure MCP Tunnel

Инструкция сверена с официальной документацией OpenAI 27 октября 2026 года. Настройки workspace и доступность интерфейса могут различаться. `tunnel-client` и MCP работают на вашем домашнем хосте; обычный web-поиск ChatGPT для получения товаров не используется.

## 1. Условия и установка клиента

Сначала установите ResiCart по [DEPLOYMENT.ru.md](DEPLOYMENT.ru.md) и проверьте локальную конфигурацию. Для Ozon выполните `ozon-mcp-http probe`. На Windows запускайте Linux-версию клиента **в той же Ubuntu WSL2**, где установлен Podman; на macOS используйте macOS-бинарник и нативный Python либо отдельный Linux-хост.

Откройте [Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels). Создание/редактирование туннеля требует Tunnels Read + Manage; работа runtime-клиента — Read + Use. Свяжите туннель с нужной Platform organization и ChatGPT workspace. Это отдельные разрешения от права добавлять MCP в ChatGPT.

Скачайте поддерживаемый `tunnel-client` для своей архитектуры со страницы Tunnels или из [официального репозитория OpenAI](https://github.com/openai/tunnel-client). Проверьте контрольную сумму/подпись по инструкции релиза. Не используйте случайные install-скрипты. На Linux разместите исполняемый бинарник в `~/.local/bin`; на macOS этот путь тоже подходит.

```bash
mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
tunnel-client --help
tunnel-client help quickstart
```

Не используйте административный API key для постоянно работающего клиента. Не вставляйте ключ ни в чат, ни в README, ни в команду с буквальным значением.

## 2. Сохранить runtime key только локально

На Linux/WSL/macOS следующий код запросит ключ скрытым вводом и создаст приватный файл. Он **откажется перезаписывать существующий файл**; при обновлении сохраните права и выполняйте замену локально после остановки службы.

```bash
python3 - <<'PY'
import getpass, os, pathlib
root = pathlib.Path.home() / '.config/ozon-tunnel'
root.mkdir(parents=True, exist_ok=True)
if root.resolve() != root:
    raise SystemExit('Use a non-symlink private directory')
root.chmod(0o700)
key = getpass.getpass('OpenAI tunnel runtime key: ').strip()
if not key or any(c.isspace() for c in key):
    raise SystemExit('Invalid key format')
fd = os.open(root / 'runtime-key', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
with os.fdopen(fd, 'w') as stream:
    stream.write(key + '\n')
print('Saved locally; key not printed')
PY
```

Файл находится вне репозитория. `tunnel-client` получает ключ через переменную окружения; parser launcher удаляет известные OpenAI-ключи из окружения MCP. Это не защита от root/вредоносного процесса того же пользователя: защищайте сам домашний хост.

## 3. Создать профиль stdio

В обычном shell с выключенным трассированием:

```bash
set +x
export CONTROL_PLANE_API_KEY="$(cat "$HOME/.config/ozon-tunnel/runtime-key")"
```

### Linux / WSL

```bash
tunnel-client init \
  --sample sample_mcp_stdio_local \
  --profile ozon \
  --tunnel-id YOUR_TUNNEL_ID \
  --mcp-command "$HOME/.local/bin/ozon-mcp-http shopping"
tunnel-client doctor --profile ozon --explain
unset CONTROL_PLANE_API_KEY
"$HOME/.local/bin/ozon-tunnel"
```

### macOS native

```bash
tunnel-client init \
  --sample sample_mcp_stdio_local \
  --profile ozon \
  --tunnel-id YOUR_TUNNEL_ID \
  --mcp-command "\"$HOME/localcart-mcp/.venv/bin/python\" \"$HOME/localcart-mcp/scripts/localcart-native.py\" shopping"
tunnel-client doctor --profile ozon --explain
unset CONTROL_PLANE_API_KEY
"$HOME/localcart-mcp/.venv/bin/python" "$HOME/localcart-mcp/scripts/localcart-native.py" tunnel
```

`YOUR_TUNNEL_ID` — идентификатор созданного туннеля, не API key. Профиль исторически называется `ozon`, даже когда плагин называется ResiCart. Используйте абсолютные пути, чтобы автозапуск не зависел от рабочей директории. Если профиль уже существует, не создавайте второй процесс: остановите старую службу и измените профиль по `tunnel-client help quickstart`/инструкции установленной версии.

Для обычного Ozon вместо `shopping` допустим стандартный режим без аргумента Linux-лаунчера или `mcp` у native-лаунчера. Для generic address-only режима — `addressed`. Не запускайте одновременно несколько профилей с одним контейнерным именем.

**Входящих интернет-портов не требуется.** MCP stdio не слушает HTTP-порт; `tunnel-client` устанавливает исходящий HTTPS к OpenAI. Диагностический listener лаунчера привязан к `127.0.0.1` с автоматически выбранным портом. Приёмник cookies на `127.0.0.1:18765` остаётся отдельным кратковременным локальным сервисом и не входит в туннель.

## 4. Добавить плагин в ChatGPT Web

В **Plugins → + → Add custom MCP server** задайте имя `ResiCart`, выберите **Connection: Tunnel**, затем свой туннель. Настройте требуемую аутентификацию, ознакомьтесь с предупреждением и создайте плагин. После создания **установите** его в личное пространство/нужный workspace. В чате вызовите через `@ResiCart`.

Не вводите домашний `http://localhost:...` в поле обычного публичного Server URL: localhost облачного сервиса не является вашим ПК. Если список туннелей пуст, проверьте organization/workspace associations и права Read + Use. Если нет самого пункта подключения, проверьте права и доступность функции, а не открывайте локальные порты наружу.

Первый безопасный тест в объединённом режиме:

```text
Используй только ResiCart. Вызови get_delivery_contexts один раз.
Не используй web-поиск и не меняй адрес.
```

Затем проверьте один поиск с малым `limit`, совпадение выбранного контекста, цены и ограничений результата. `configured=true` не доказывает доступ к магазину. Для native Fresh включите `OZON_FRESH_ENABLED=1` и следуйте [START-FRESH.ru.md](../START-FRESH.ru.md).

В настройках плагина выключите ненужные инструменты записи. После обновления сервера обновите список инструментов в плагине. Не обещайте постоянную доступность при выключенном или спящем хосте.

## 5. Автозапуск и эксплуатация

После успешного foreground-теста завершите его и настройте **одного** supervisor по [DEPLOYMENT.ru.md](DEPLOYMENT.ru.md): systemd на Linux/WSL, Windows Task Scheduler для старта WSL, LaunchAgent на macOS. Не оставляйте ручной экземпляр работающим параллельно.

После импорта новых cookies перезапускайте процесс/контейнер. После отзыва runtime key замените его только в приватном файле и перезапустите tunnel-client. Удаление ChatGPT-плагина само по себе не отзывает сессию магазина.

При ошибке не отправляйте в чат HAR, полный `doctor` output, cookies или конфигурацию с ключами. Для отчёта достаточно кода ошибки, версии и очищенного описания. Не отключайте firewall/TLS validation для устранения проблемы.

## Частный туннель и публичная публикация

Публичный исходный код можно распространять отдельно: каждый пользователь запускает свой MCP и свой частный туннель. **Secure MCP Tunnel не предназначен для публикации общего плагина в каталоге ChatGPT.** Для такой публикации OpenAI требует стабильный публичный HTTPS MCP endpoint. Общий шлюз должен отдельно решать аутентификацию, привязку домашнего агента, разграничение сессий пользователей и защиту записей; нельзя просто опубликовать чей-то приватный туннель.

Для Claude нужен отдельный стандартный HTTPS MCP endpoint с авторизацией, а не OpenAI `tunnel_id`. См. [CLOUD-MCP.ru.md](CLOUD-MCP.ru.md). Этот маршрут добавляет процессы и не нужен пользователю, который подключает только ChatGPT.

## Источники

- [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
- [Add custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server)
- [Официальный onboarding tunnel-client](https://github.com/openai/tunnel-client/blob/master/docs/onboarding.md)

Эта инструкция не заменяет проверку доступности функций вашего аккаунта и не утверждает, что выполнен E2E в Windows/macOS или облачном аккаунте пользователя.
