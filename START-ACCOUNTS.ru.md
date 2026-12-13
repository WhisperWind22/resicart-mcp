# Личные аккаунты ResiCart

[Возможности, установка, Native Messaging и ограничения](docs/ACCOUNTS.ru.md).
[Текущие ограничения](docs/LIMITATIONS.ru.md).

Начните с обновления `extensions/wb-session-capture` (единый popup), исходников
на машине браузера и на целевом MCP-хосте. Старое сопряжение Native Messaging
сохраняется при обновлении той же папки расширения. Затем:

```bash
python scripts/localcart-account.py --store lavka --account primary init
# Импортируйте именно account-сессию через popup и настройте приватный config.json.
python scripts/localcart-account.py --store lavka --account primary capabilities
python scripts/localcart-account.py --store lavka --account primary --mode history serve
```

Это отдельный stdio MCP, не новый порт обычного поискового сервера. `init` ничего
не включает и не перезаписывает существующую настройку. Подключайте отдельным
профилем Secure MCP Tunnel. Не отправляйте cookies и конфигурацию в чат.

Ozon и Лавка получили экспериментальные HTTP-операции истории/корзины.
Checkout реализован только для ограниченного Лавка-сценария и выключен по умолчанию.
WB/Lamoda: импорт личной сессии и локальная нормализованная история; автоматические
покупательские history/cart/checkout пока не реализованы. Все live-пути требуют
проверки на собственном аккаунте. Реальные заказы при разработке не отправлялись.
