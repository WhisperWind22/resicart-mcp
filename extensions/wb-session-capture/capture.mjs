const CURRENT_PATHS = new Set([
  '/__internal/u-search/exactmatch/ru/common/v18/search',
  '/__internal/u-card/cards/v4/detail'
]);
const LEGACY_SEARCH_PATH = '/__internal/search/exactmatch/ru/common/v18/search';
export const PATHS = new Set([
  ...CURRENT_PATHS,
  LEGACY_SEARCH_PATH,
  '/__internal/card/cards/v4/detail'
]);
const REQUIRED = ['authorization', 'deviceid', 'x-userid', 'x-spa-version', 'user-agent', 'cookie'];
const ALLOWED = new Set([...REQUIRED, 'accept', 'accept-language', 'sec-ch-ua',
  'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'x-requested-with', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site']);
export function eligible(entry) {
  try {
    const u = new URL(entry.request.url);
    const mime = entry.response.content.mimeType.toLowerCase().split(';')[0].trim();
    return entry.request.method === 'GET' && u.protocol === 'https:' &&
      u.host === 'www.wildberries.ru' && !u.username && !u.password && !u.hash &&
      PATHS.has(u.pathname) && entry.response.status === 200 &&
      (mime === 'application/json' || (mime === 'text/plain' && (CURRENT_PATHS.has(u.pathname) || u.pathname === LEGACY_SEARCH_PATH)));
  } catch { return false; }
}
// Observations are value-free and never widen the credential capture allowlist.
export function diagnose(entry) {
  try {
    const u = new URL(entry.request.url), status = entry.response.status;
    if (u.protocol !== 'https:' || u.host !== 'www.wildberries.ru' || u.username || u.password || u.hash ||
        !Number.isInteger(status) || status < 0 || status > 599) return null;
    const path = u.pathname, method = entry.request.method;
    if (method === 'GET' && (PATHS.has(path) || /^\/__internal\/(?:u-)?search\/exactmatch\/ru\/common\/v[0-9]+\/search$/.test(path) ||
        /^\/__internal\/(?:u-)?card\/cards\/v[0-9]+\/detail$/.test(path))) {
      if (!PATHS.has(path)) return {kind:'catalog_version',status};
      if (status !== 200) return {kind:'catalog_http',status};
      return {kind:eligible(entry) ? 'catalog_ready' : 'catalog_non_json',status};
    }
    if (method === 'GET' && /^\/__internal\/u-suggests\/suggests\/api\/v[0-9]+\/hint$/.test(path) && status !== 200)
      return {kind:'suggests_http',status};
    if (method === 'POST' && path === '/__internal/antibot/api/v1/create-token' && status !== 200)
      return {kind:'antibot_http',status};
  } catch {}
  return null;
}
export function diagnosticSummary(observations, timedOut = false) {
  const labels = {catalog_ready:'Каталог JSON 200',catalog_http:'Ответ каталога',
    catalog_non_json:'Каталог без JSON',catalog_version:'Неизвестная версия API каталога',
    suggests_http:'Ответ подсказок',antibot_http:'Ответ создания антибот-токена'};
  const groups = new Map();
  for (const item of observations) {
    if (!item || !Object.hasOwn(labels,item.kind) || !Number.isInteger(item.status) || item.status < 0 || item.status > 599) continue;
    const key=item.kind+':'+item.status;
    groups.set(key,{kind:item.kind,status:item.status,count:(groups.get(key)?.count ?? 0)+1});
  }
  const text=[...groups.values()].map(x=>`${labels[x.kind]}: ${x.status}, запросов ${x.count}`).join('; ');
  if (!timedOut) return text ? `Наблюдения: ${text}. Ожидается подходящий успешный запрос каталога.` : 'Новый запрос каталога ещё не замечен.';
  let advice='Выполните новый поиск после включения записи; уже показанные товары могли загрузиться раньше.';
  if (observations.some(x=>x?.kind==='catalog_version')) advice='Замечена другая версия API каталога. Нужна проверка совместимости расширения.';
  else if (observations.some(x=>x?.kind==='catalog_http' || x?.kind==='antibot_http')) advice='WB вернул неуспешный ответ. Проверьте обычную загрузку каталога в браузере; снимок из такого ответа не создаётся.';
  else if (observations.some(x=>x?.kind==='catalog_non_json')) advice='Каталог вернул ответ без JSON; проверьте страницу магазина в браузере.';
  return `Время записи истекло. Снимок не создан. ${text ? text+'. ' : ''}${advice}`;
}
const BODY_ERRORS = new Set(['WB_RESPONSE_EMPTY','WB_RESPONSE_NON_JSON','WB_RESPONSE_TOO_LARGE','WB_RESPONSE_ENCODING','WB_PRODUCTS_UNVERIFIED']);
export function bodyCaptureError(code) { return BODY_ERRORS.has(code); }
export function decodeResponseBody(body, encoding) {
  if (body === null || body === undefined || body === '') throw new Error('WB_RESPONSE_EMPTY');
  if (typeof body !== 'string') throw new Error('WB_RESPONSE_ENCODING');
  if (!encoding) return body;
  if (encoding !== 'base64') throw new Error('WB_RESPONSE_ENCODING');
  if (body.length > 6 * 1024 * 1024) throw new Error('WB_RESPONSE_TOO_LARGE');
  try { return new TextDecoder('utf-8', {fatal:true}).decode(Uint8Array.from(atob(body), c=>c.charCodeAt(0))); }
  catch { throw new Error('WB_RESPONSE_ENCODING'); }
}
export function capture(entry, responseText, {now = Date.now(), armedAt = now - 60000} = {}) {
  if (!eligible(entry)) throw new Error('WB_REQUEST_NOT_ELIGIBLE');
  const captured = Date.parse(entry.startedDateTime);
  if (!Number.isFinite(captured) || captured < armedAt || captured > now + 30000 || now - captured > 60000)
    throw new Error('WB_REQUEST_NOT_FRESH');
  if (responseText === null || responseText === undefined || responseText === '') throw new Error('WB_RESPONSE_EMPTY');
  if (typeof responseText !== 'string') throw new Error('WB_RESPONSE_ENCODING');
  if (responseText.length > 4 * 1024 * 1024) throw new Error('WB_RESPONSE_TOO_LARGE');
  let data;
  try { data = JSON.parse(responseText); } catch { throw new Error('WB_RESPONSE_NON_JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      !Array.isArray(data.products ?? data.data?.products)) throw new Error('WB_PRODUCTS_UNVERIFIED');
  const u = new URL(entry.request.url);
  const dests = u.searchParams.getAll('dest');
  if (dests.length !== 1 || !/^-?\d{1,12}(?:,-?\d{1,12}){0,4}$/.test(dests[0]))
    throw new Error('WB_DEST_REQUIRED');
  const headers = {};
  if (!Array.isArray(entry.request.headers) || entry.request.headers.length > 128)
    throw new Error('WB_HEADERS_INVALID');
  for (const h of entry.request.headers) {
    if (typeof h.name !== 'string') throw new Error('WB_HEADERS_INVALID');
    const name = h.name.toLowerCase();
    if (!ALLOWED.has(name)) continue;
    if (Object.hasOwn(headers, name) || typeof h.value !== 'string' || !h.value.length ||
        h.value.length > (name === 'cookie' ? 65536 : 8192) || /[^\x20-\x7e]/.test(h.value))
      throw new Error('WB_HEADERS_INVALID');
    headers[name] = h.value;
  }
  // Some current catalogue requests are guest requests; preserve absence of Bearer.
  const missing = REQUIRED.filter(h => !Object.hasOwn(headers, h) &&
    !(h === 'authorization' && CURRENT_PATHS.has(u.pathname)) &&
    !(h === 'x-userid' && u.pathname === '/__internal/u-card/cards/v4/detail' && !Object.hasOwn(headers,'authorization')));
  if (missing.length) {
    const error = new Error('WB_HEADERS_NOT_EXPOSED');
    error.missing = missing; // Fixed allowlisted names only; never header values.
    error.authorization_present = Object.hasOwn(headers, 'authorization');
    error.route_kind = u.pathname === '/__internal/u-card/cards/v4/detail' ? 'current_card'
      : u.pathname === '/__internal/u-search/exactmatch/ru/common/v18/search' ? 'current_search' : 'legacy_catalog';
    throw error;
  }
  // Observed WB routes can label JSON as text/plain. Normalize only after JSON
  // parsing and products-shape validation; HTML/challenges are never a capture.
  return {version: 1, store: 'wildberries', captured_at: captured / 1000,
    source_path: u.pathname, status: 200, content_type: 'application/json', dest: dests[0], headers};
}
