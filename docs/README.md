# Документация ResiCart

Начните с [главного README](../README.md). Для обычного Chrome используйте Browser MCP; серверный путь нужен для ещё не перенесённых функций и отдельных stdio/host-сценариев.

## Запуск

| Сценарий | Документы |
|---|---|
| Browser MCP без сервера | [Установка](../START-BROWSER-MCP.ru.md), [сохранение подключения](../START-BROWSER-MCP-PERSISTENCE.ru.md) |
| Python MCP на своём компьютере/хосте | [Развёртывание](DEPLOYMENT.ru.md), [local/SSH конфигурация](PORTABLE-SETUP.ru.md) |
| Импорт сессий в Python MCP | [Расширение](../START-ONE-CLICK.ru.md), [Windows/SSH](WINDOWS-SESSION-SSH.ru.md), [Windows/WSL](WINDOWS-WSL-NATIVE.ru.md) |
| Удалённый MCP-клиент | [ChatGPT Tunnel](CHATGPT-TUNNEL.ru.md), [HTTPS-мост](CLOUD-MCP.ru.md), [Claude](CLAUDE.ru.md) |
| Обновление сессии на сервере | [Общая политика](../START-SERVER-REFRESH.ru.md), [Lightpanda](../START-LIGHTPANDA.ru.md) |

## Возможности и ограничения

| Тема | Документы |
|---|---|
| Приоритетные доработки | [Roadmap](ROADMAP.ru.md), [пошаговый план реализации](IMPLEMENTATION-PLAN.ru.md), [передача агенту с живым Chrome](LIVE-CHROME-HANDOFF.ru.md) |
| Реализовано и запланировано | [Ограничения](LIMITATIONS.ru.md), [Browser parity](BROWSER-MCP-PARITY-PLAN.ru.md), [приоритеты сессий](SESSION-AUTOMATION-PLAN.ru.md), [известные проблемы](KNOWN-PROBLEMS.ru.md) |
| Ozon, фильтры, Fresh | [Поиск](../README.FILTERS.ru.md), [Fresh](../START-FRESH.ru.md) |
| Одежда, изображения, отзывы | [Fashion](FASHION.ru.md), [Wildberries](WILDBERRIES.ru.md), [отзывы](REVIEWS.ru.md) |
| Адрес и продуктовые магазины | [Контекст адреса](ADDRESS-CONTEXT.ru.md), [Лавка/Самокат](SAMOKAT-LAVKA.ru.md) |
| История и корзина | [Аккаунты](ACCOUNTS.ru.md), [корзина](../START-CART.ru.md), [границы browser history](BROWSER-ORDER-HISTORY.ru.md) |
| Выбор подходящего проекта | [Сравнение с аналогами](ALTERNATIVES.ru.md) |

## Разработка и сопровождение

[Архитектура](ARCHITECTURE.md), [CONTRIBUTING](../CONTRIBUTING.md), [AGENTS](../AGENTS.md), [карта модулей и проверки](MAINTENANCE.ru.md), [диагностика](DIAGNOSTICS.ru.md), [HTTP-политика](HTTP-RELIABILITY.ru.md), [безопасность](../SECURITY.md), [лицензии](../NOTICE.md), [публикация чистого снимка](PUBLICATION.ru.md).

Протокольные документы отдельных магазинов описывают ограничения конкретного адаптера. Наличие такого документа или магазина в настройках не означает готовый поиск или успешную текущую сессию. Внутренние журналы личных установок и завершённые промежуточные планы в публичный снимок не включаются.
