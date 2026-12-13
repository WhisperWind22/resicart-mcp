# Домашний MCP для ChatGPT Work / Codex и Claude Cloud

Проверено по официальной документации 26 октября 2026. Установка и реальные вызовы
из аккаунтов пользователя ещё не проверены. Не смешивайте три вещи: расширение для
локального импорта сессии, MCP как интерфейс инструментов и туннель как сетевой транспорт.

## Какие маршруты поддержаны

| Клиент | Рекомендуемый маршрут |
|---|---|
| ChatGPT Web, hosted Work | Существующий частный MCP-плагин через OpenAI Secure MCP Tunnel |
| Codex / Work Cloud в интерфейсе ChatGPT | Подключённый облачный плагин; проверять доступность в конкретной задаче |
| Claude.ai | Custom connector → HTTPS MCP через защищённый Cloudflare Tunnel |
| Claude Code cloud | Включить тот же MCP connector в облачной сессии/routine |
| Локальные Claude Code / Codex CLI | Existing stdio launcher; внешний туннель не обязателен |

OpenAI Secure MCP Tunnel документирован для продуктов OpenAI. Совместимость его
`tunnel_id` с Claude не подтверждена: не вставляйте его в Claude как URL и не передавайте
Claude ключ управления OpenAI. Для Claude предлагается отдельный стандартный HTTPS-вход.

Туннель не переносит парсер в датацентр: HTTP-запросы к Ozon продолжает выполнять
домашний MCP. Cloudflare видит MCP-трафик на своём HTTPS-входе, а не cookie-файл Ozon.
Это доверенный посредник; не обещайте сквозное end-to-end шифрование до домашнего процесса.
Оба варианта требуют включённого домашнего хоста и действующей сессии магазина.

## A. Минимум процессов: только ChatGPT / Work

Используйте уже настроенный `scripts/ozon-tunnel` и stdio launcher. Новое расширение
не требует замены рабочего туннеля. После импорта cookies перезапустите его MCP-процесс.

Для новой установки откройте Platform → Tunnels, выберите существующий туннель или
создайте новый, свяжите с нужным ChatGPT workspace и Platform organization.
Установите `tunnel-client` из официального источника и проверьте `help quickstart`.
Runtime key вводите локально, не в чат и не в командную строку с буквальным значением.
Профиль stdio запускает `~/.local/bin/ozon-mcp-http`. Затем:

```bash
tunnel-client doctor --profile ozon --explain
tunnel-client run --profile ozon
```

В ChatGPT: Plugins → + → Add custom MCP server → Connection: Tunnel → нужный туннель
→ Create as a plugin → установить и включить в задаче Work. Проверить `tools/list`
и один поиск. Локальный `~/.codex/config.toml` не устанавливает облачный плагин.
Документация OpenAI называет Codex поддерживаемым потребителем, но конкретный доступ
зависит от поверхности, workspace и прав; не считайте все cloud-runner интерфейсы одинаковыми.

Источники:
- https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
- https://learn.chatgpt.com/docs/extend/mcp?surface=cli

## B. Один backend для OpenAI и Claude

```text
ChatGPT Work ─ OpenAI Secure MCP Tunnel ─┐
                                       ├─ localhost:18766/mcp ─ stdio ─ Podman Ozon MCP ─ Ozon
Claude cloud ─ HTTPS + Cloudflare Access ┘

Браузер ─ localhost:18765/v1/ozon/import ─ cookie-файл (только кратковременный локальный импорт)
```

Сначала настройте Ozon и получите успешный локальный probe. Затем установите
[Python mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) в отдельное tool-окружение,
чтобы не менять версии зависимостей Ozon:

```bash
uv tool install mcp-proxy
mcp-proxy --version
mcp-proxy --help
install -Dm755 scripts/ozon-cloud-bridge ~/.local/bin/ozon-cloud-bridge
~/.local/bin/ozon-cloud-bridge
```

Лаунчер ограничивает bind адресом `127.0.0.1:18766`, не включает wildcard CORS,
задаёт отдельный `OZON_INSTANCE=cloud` и не передаёт все переменные окружения backend.
Он использует документированные `--port`, `--host`, `--stateless`, `--env`, `--no-pass-environment`.
`mcp-proxy` преобразует Streamable HTTP в существующий stdio MCP. Сам по себе этот
локальный HTTP endpoint **не имеет авторизации**; публиковать его без следующего шага нельзя.
Если версия proxy отклоняет публичный Host, пример cloudflared переписывает его на loopback.
Не отключайте защиту DNS rebinding вместо корректной настройки origin.

Для OpenAI можно направить отдельный HTTP-профиль tunnel-client на этот же
`http://127.0.0.1:18766/mcp`, используя документированный `--mcp-server-url` вместо
`--mcp-command`. Переиспользуйте свой tunnel_id, не держите старый stdio-процесс ради
того же backend. Так не требуется отдельный Ozon-контейнер для каждого облачного клиента.
Параллельные вызовы остаются ограничены самим Ozon-клиентом; суммарную нагрузку проверяйте.

## C. Защищённый вход для Claude

Нужны Cloudflare account, настроенный домен и `cloudflared` на домашнем Linux/WSL.
Установку берите из официальной документации, не запускайте случайные curl|bash скрипты.
Не используйте Quick Tunnel: случайный URL не заменяет аутентификацию.

**До публикации маршрута** создайте Cloudflare Access self-hosted application на
весь hostname, например `ozon-mcp.example.com`. Создайте отдельный Service Token для
Claude с конечным сроком действия. Политика: действие **Service Auth**, разрешён
только этот Service Token. Никаких Bypass/Everyone. Обычный браузерный login Access
не заменяет Service Auth для серверных вызовов Claude.

Для locally-managed tunnel можно использовать:

```bash
cloudflared tunnel login
cloudflared tunnel create ozon-mcp
```

Скопируйте `config/cloudflared.ozon.example.yml` за пределы Git, укажите UUID,
путь к credentials JSON и свой hostname. Credentials остаются только дома.
После создания Access policy:

```bash
cloudflared tunnel route dns ozon-mcp ozon-mcp.example.com
cloudflared tunnel --config ~/.cloudflared/ozon.yml ingress validate
cloudflared tunnel --config ~/.cloudflared/ozon.yml run ozon-mcp
```

Публикуется только `/mcp` и `/mcp/`, остальные пути дают 404. Порт 18765 не входит
в ingress. `cloudflared` сам устанавливает исходящее соединение; проброс портов
роутера не нужен. Это не гарантия, что в вашей сети разрешены все требуемые исходящие
соединения — проверьте текущие требования Cloudflare.

Источники:
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/
- https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/

## D. Добавить в Claude.ai и Claude Code Cloud

В Claude: Customize → Connectors → + Add → Add custom connector. URL:
`https://ozon-mcp.example.com/mcp`. Для fixed-header авторизации выберите отсутствие
OAuth-входа (No sign in), но **обязательно** добавьте Request headers:

```text
CF-Access-Client-Id: <ID отдельного Service Token>
CF-Access-Client-Secret: <его secret>
```

Это credentials ограниченного MCP-входа, не Cloudflare admin key и не cookies Ozon.
Они должны храниться в настройках коннектора, не в prompt или Git.
На Team/Enterprise коннектор добавляет владелец; общий credential может использоваться
всеми, кому он доступен. Для личной домашней сессии не раздавайте такой коннектор команде.

В Claude Code cloud включите connector в нужной сессии или routine. Документация
указывает, что такой трафик проходит через серверы Anthropic, отдельно от сетевого
allowlist VM. Установка локальным `claude mcp add` сама по себе не переносится в cloud.
Repo `.mcp.json` — отдельный механизм; он не нужен для этого варианта с connector.
Включённые только в локальных настройках плагины также нельзя считать облачно доступными.

Источники:
- https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
- https://code.claude.com/docs/en/cloud-environments

## Проверка перед использованием

С внешнего устройства запрос без service-token headers должен быть отклонён Access,
не вернуть JSON-RPC данные. Проверьте также запрос с неправильным token. Затем из
Claude выполните один поиск, сравните город и цены с локальным probe. Повторите в
задаче Work. Не открывайте магазин напрямую облачным браузером для проверки этого маршрута.

Остановка домашнего bridge должна сделать инструменты недоступными. Отзыв service
токена должен закрыть доступ Claude, не влияя на локальный MCP. Удаление подключения
OpenAI не отзывает Cloudflare-токен: это разные границы доступа.

Если connectors UI не предлагает Request headers, не снимайте защиту Access: обновите
клиент/проверьте возможности плана или используйте отдельно спроектированный OAuth MCP.
Самодельный OAuth в это дополнение намеренно не включён.

## Ресурсы и границы проверки

При импорте: существующий браузер пользователя и кратковременный Python stdlib процесс.
При обычном поиске браузер и приёмник не нужны. Только OpenAI: прежний MCP + tunnel-client.
Для Claude добавляются cloudflared и Python mcp-proxy; это дополнительная память/CPU,
не «бесплатная» часть туннеля. Числа RSS/CPU этой конфигурации ещё не измерены.
Не добавлены Chromium, Node-сервис, Redis, база данных или polling магазинов.

Ни браузерный E2E, ни реальный Ozon, ни облачные аккаунты в данной среде не проверялись.
Тесты дополнения покрывают импорт, ограничения и построение команды bridge, но не
совместимость установленной версии mcp-proxy, Cloudflare и облачных клиентов end-to-end.
