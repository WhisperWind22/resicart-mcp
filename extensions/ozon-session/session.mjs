/** Explicit local session transfer only; no background browser or page scripts. */
export const STORES = Object.freeze({
  ozon: {title: "Ozon", hosts: ["ozon.ru", "www.ozon.ru"], domain: "ozon.ru", permission: "https://*.ozon.ru/*"},
  samokat: {title: "Самокат", hosts: ["samokat.ru", "www.samokat.ru", "web.samokat.ru"], domain: "samokat.ru", permission: "https://*.samokat.ru/*"},
  lavka: {title: "Яндекс Лавка", hosts: ["lavka.yandex.ru"], domain: "lavka.yandex.ru", permission: "https://lavka.yandex.ru/*"},
  kuper: {title: "Купер", hosts: ["kuper.ru", "www.kuper.ru", "web.kuper.ru"], domain: "kuper.ru", permission: "https://*.kuper.ru/*"},
  ozon_fresh: {title: "Ozon Fresh", hosts: ["ozon.ru", "www.ozon.ru"], domain: "ozon.ru", permission: "https://*.ozon.ru/*"},
  lenta: {title: "Лента", hosts: ["lenta.com", "www.lenta.com"], domain: "lenta.com", permission: "https://*.lenta.com/*"},
  perekrestok: {title: "Перекрёсток", hosts: ["perekrestok.ru", "www.perekrestok.ru"], domain: "perekrestok.ru", permission: "https://*.perekrestok.ru/*"},
  pyaterochka: {title: "Пятёрочка", hosts: ["5ka.ru", "www.5ka.ru"], domain: "5ka.ru", permission: "https://*.5ka.ru/*"},
  magnit: {title: "Магнит", hosts: ["magnit.ru", "www.magnit.ru", "dostavka.magnit.ru"], domain: "magnit.ru", permission: "https://*.magnit.ru/*"},
  wildberries: {title: "Wildberries", hosts: ["www.wildberries.ru", "wildberries.ru"], domain: "wildberries.ru", permission: "https://*.wildberries.ru/*"},
  lamoda: {title: "Lamoda", hosts: ["www.lamoda.ru", "lamoda.ru"], domain: "lamoda.ru", permission: "https://*.lamoda.ru/*"},
  aliexpress: {title: "AliExpress RU", hosts: ["aliexpress.ru", "www.aliexpress.ru"], domain: "aliexpress.ru", permission: "https://*.aliexpress.ru/*"},
  dixy: {title: "Дикси", hosts: ["dixy.ru", "www.dixy.ru", "dostavka.dixy.ru"], domain: "dixy.ru", permission: "https://*.dixy.ru/*"}
});
export const IMPORT_URL = "http://127.0.0.1:18765/v1/ozon/import";
export const HOST_PERMISSION = STORES.ozon.permission;
export function storeForTab(tab) {
  if (!tab || !Number.isInteger(tab.id) || tab.incognito !== true)
    throw new Error("Откройте магазин в инкогнито и нажмите значок расширения в этом окне.");
  let url;
  try { url = new URL(tab.url); } catch { throw new Error("Не удалось прочитать адрес вкладки."); }
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    throw new Error("Нужна HTTPS-вкладка поддерживаемого магазина.");
  const store = Object.keys(STORES).find(key => STORES[key].hosts.includes(url.hostname));
  if (!store) throw new Error("Откройте сайт поддерживаемого магазина.");
  return store;
}
export function validateToken(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token) || token.length !== 43)
    throw new Error("Нужен ключ подключения из локального приёмника (43 символа).");
  return token;
}
export function validateContextId(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(value))
    throw new Error("Профиль: 1–32 строчных латинских символа, цифры, _ или -.");
  return value;
}
export async function collectSession(api, expectedStore, contextId) {
  const [tab] = await api.tabs.query({active: true, currentWindow: true});
  let store = storeForTab(tab);
  if (store === "ozon" && expectedStore === "ozon_fresh") store = "ozon_fresh";
  const spec = STORES[store];
  if (expectedStore !== undefined && store !== expectedStore)
    throw new Error("Магазин во вкладке изменился. Откройте расширение заново.");
  const stores = await api.cookies.getAllCookieStores();
  const matching = stores.filter(s => s.tabIds.includes(tab.id));
  if (matching.length !== 1) throw new Error("Не удалось однозначно определить cookie store инкогнито.");
  const domains = new Set(spec.hosts.flatMap(h => [h, `.${h}`]));
  const all = await api.cookies.getAll({domain: spec.domain, storeId: matching[0].id});
  const cookies = all.filter(c => domains.has(c.domain)).map(c => {
    if (c.storeId !== matching[0].id) throw new Error("Браузер вернул другой cookie store.");
    if (c.partitionKey !== undefined) throw new Error("Partitioned cookies пока не поддерживаются.");
    const out = {name: c.name, value: c.value, domain: c.domain, path: c.path,
      hostOnly: c.hostOnly, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite};
    if (c.expirationDate !== undefined) out.expires = c.expirationDate;
    return out;
  });
  if (!cookies.length) throw new Error("Cookies магазина не найдены. Загрузите магазин и пройдите проверку. Общие cookies Яндекса не экспортируются.");
  if (cookies.length > 512) throw new Error("Слишком много cookies.");
  const result = {version: contextId ? 2 : 1, store, incognito: true, cookies};
  if (contextId) result.context_id = validateContextId(contextId);
  return result;
}
export async function sendSession(payload, token, fetchImpl = fetch) {
  validateToken(token);
  if (!payload || !Object.hasOwn(STORES, payload.store)) throw new Error("Неизвестный магазин.");
  let response;
  try {
    response = await fetchImpl(`http://127.0.0.1:18765/v1/${payload.store}/import`, {
      method: "POST", mode: "cors", credentials: "omit", cache: "no-store", redirect: "error",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10000),
      headers: {"Content-Type": "application/json", "Authorization": `Bearer ${token}`},
      body: JSON.stringify(payload)
    });
  } catch {
    throw new Error("Нет связи с локальным приёмником. Проверьте запуск, ID расширения и localhost.");
  }
  if (!response.ok) {
    const messages = {401: "Ключ подключения неверен.", 403: "Проверьте ID расширения и --store у приёмника.",
      409: "Импорт уже завершён; запустите приёмник заново.", 413: "Слишком большой экспорт cookies."};
    throw new Error(messages[response.status] || `Приёмник отклонил импорт (HTTP ${response.status}).`);
  }
  const result = await response.json();
  if (result.ok !== true || !Number.isInteger(result.imported)) throw new Error("Некорректный ответ приёмника.");
  return result;
}
