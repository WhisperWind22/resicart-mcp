# Claude Code и Claude Desktop

Ozon MCP использует стандартный stdio. Специальный API Claude и ключ OpenAI
не нужны. Сначала соберите образ и установите launcher по README.
Примеры ниже используют placeholders; замените имя Linux-пользователя и WSL distro.
Реальные cookies и ключи не вставляйте в клиентские JSON.

## Claude Code внутри WSL / Linux

```bash
claude mcp add --transport stdio --scope user ozon -- /usr/bin/env OZON_INSTANCE=claude "$HOME/.local/bin/ozon-mcp-http"
claude mcp get ozon
```

В Claude Code откройте `/mcp`: сервер должен подключиться и показать пять
инструментов. Затем попросите найти молоко Parmalat без лактозы до 250 рублей.
Проверьте применённые фильтры и регион в ответе.

## Claude Desktop на Windows, сервер в WSL

Откройте Settings → Developer → Edit Config и добавьте запись из
[`config/claude-desktop-wsl.example.json`](../config/claude-desktop-wsl.example.json)
в существующий объект `mcpServers`. Не заменяйте записи других серверов.
Конфигурация Desktop находится в `%APPDATA%\Claude\claude_desktop_config.json`.

Проверьте distro через `wsl.exe --list --quiet`, имя пользователя — внутри WSL
через `id -un`. Команда запуска использует `wsl.exe --exec /usr/bin/env`, чтобы
задать отдельный `OZON_INSTANCE=claude`, не передавая секреты.
Полностью закройте и снова откройте Claude Desktop, затем проверьте инструменты
и выполните один реальный поиск. Универсальный пример прямого stdio-запуска:
[`config/mcp-stdio.example.json`](../config/mcp-stdio.example.json).

## Claude Desktop на macOS, сервер в удалённом WSL

Добавьте запись из [`config/claude-desktop-ssh.example.json`](../config/claude-desktop-ssh.example.json)
в `~/Library/Application Support/Claude/claude_desktop_config.json`.
`YOUR_WSL_HOST` — ваш настроенный SSH alias; проверьте вход по ключу без
интерактивного пароля заранее. Пример отключает PTY и лишние SSH forwards,
передавая только stdio. После merge полностью перезапустите Desktop.
Никакие ключи SSH не копируются в репозиторий или JSON.

## Одновременная работа с ChatGPT

Один stdio-процесс обслуживает одного клиента. Каждый клиент запускает свой
контейнер; оба могут использовать один образ и read-only экспорт cookies.
Для Claude задан `OZON_INSTANCE=claude`, для второго клиента назначьте другой
суффикс. Значение ограничено 1–32 символами: строчные латинские буквы, цифры,
`_`, `-`, первый символ — буква или цифра. Без переменной сохраняется прежнее имя
`ozon-http-mcp`. Контейнер другого клиента автоматически не удаляется.
Каждый процесс имеет отдельную HTTP-сессию и ограничитель частоты запросов;
при параллельной работе суммарная нагрузка на Ozon увеличивается.

## Границы проверки

Стандартный MCP handshake и инструменты проверены через Python SDK; пример
конфигурации следует официальным схемам. Подключение именно вашего Claude
считается проверенным после его handshake и успешного вызова инструмента.

Источники: [Claude Code MCP](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server),
[MCP Desktop guide](https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers),
[Microsoft WSL commands](https://learn.microsoft.com/en-us/windows/wsl/basic-commands).
