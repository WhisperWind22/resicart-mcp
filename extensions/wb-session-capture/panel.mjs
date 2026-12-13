import {capture, eligible, diagnose, diagnosticSummary, decodeResponseBody, bodyCaptureError} from './capture.mjs';
import {makeStamp, clockState} from './session-clock.mjs';
import {rememberCapture} from './clock-ui.mjs';
import {createSender, rememberIdentity, rememberReceipt, receiptText} from './native-bridge.mjs';
const status = document.querySelector('#status');
const download = document.querySelector('#download');
const send = document.querySelector('#send');
const sender = createSender(chrome.runtime);
let captureSaved = Promise.resolve();
let observations = [], lastBodyError = null;
const arm = document.querySelector('#arm');
const cancel = document.querySelector('#cancel');
const contextInput = document.querySelector('#context');
let armedAt = null, armedContext = null, armedIncognito = null, timer = null, blobUrl = null;
let generation = 0, busy = false, downloadStamp = null, downloadTimer = null;
function clearDownload() {
  sender.invalidate(); send.hidden = true; send.disabled = true;
  clearTimeout(downloadTimer); downloadTimer = null; downloadStamp = null;
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = null; download.hidden = true; download.removeAttribute('href');
}
function stop() {
  armedAt = null; armedContext = null; armedIncognito = null; clearTimeout(timer); timer = null; generation += 1;
  arm.disabled = false; cancel.disabled = true; contextInput.disabled = false; busy = false;
}
function expireDownload() {
  if (downloadStamp && ['expired', 'clock_changed', 'unknown'].includes(clockState(downloadStamp).state)) {
    clearDownload(); status.textContent = 'Срок снимка истёк или часы изменились. Запишите новый запрос WB.';
    return true;
  }
  return false;
}
download.onclick = event => { if (expireDownload()) event.preventDefault(); };
send.onclick = async () => {
  if (expireDownload() || send.disabled) return;
  send.disabled = true;
  const current = generation;
  status.textContent = 'Передача снимка на хост MCP через локальный helper…';
  try {
    await captureSaved;
    if (current !== generation || expireDownload()) return;
    const result = await sender.send();
    if (!result || current !== generation) return;
    status.textContent = receiptText(result.receipt);
    await rememberReceipt(chrome.storage.local, result);
  } catch {
    if (current === generation) status.textContent = 'Импорт не подтверждён. Проверьте локальный helper и хост MCP перед повторной отправкой.';
  }
};
arm.onclick = () => {
  stop(); clearDownload();
  if (typeof chrome.extension.inIncognitoContext !== 'boolean') { status.textContent = 'Не удалось определить профиль Chrome. Откройте DevTools в нужной вкладке WB.'; return; }
  const context = contextInput.value;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context)) { status.textContent = 'Неверный идентификатор контекста.'; return; }
  observations = []; lastBodyError = null;
  armedAt = Date.now(); armedContext = context; armedIncognito = chrome.extension.inIncognitoContext;
  arm.disabled = true; cancel.disabled = false; contextInput.disabled = true;
  status.textContent = 'Выполните поиск WB в этой вкладке. Ожидается один новый успешный запрос каталога.';
  timer = setTimeout(() => { stop(); status.textContent = diagnosticSummary(observations, true) + (lastBodyError ? ' Последний непригодный ответ: '+lastBodyError+'.' : ''); }, 60000);
};
cancel.onclick = () => { stop(); clearDownload(); status.textContent = 'Запись отменена.'; };
contextInput.addEventListener('change', () => {
  stop(); clearDownload(); status.textContent = 'Контекст изменён. Запишите новый запрос для выбранного контекста.';
});
chrome.devtools.network.onRequestFinished.addListener(entry => {
  if (armedAt === null || busy) return;
  if (chrome.extension.inIncognitoContext !== armedIncognito) { stop(); clearDownload(); status.textContent = 'Профиль Chrome изменился. Запишите новый запрос WB.'; return; }
  const started = Date.parse(entry.startedDateTime);
  if (!Number.isFinite(started) || started < armedAt) return;
  const observation = diagnose(entry);
  if (observation && observations.length < 256) observations.push(observation);
  if (!eligible(entry)) {
    if (observation) status.textContent = diagnosticSummary(observations);
    return;
  }
  const start = armedAt, current = generation, context = armedContext;
  busy = true;
  entry.getContent((body, encoding) => {
    if (current !== generation || armedAt === null) return;
    if (chrome.extension.inIncognitoContext !== armedIncognito) { stop(); clearDownload(); status.textContent = 'Профиль Chrome изменился. Запишите новый запрос WB.'; return; }
    try {
      body = decodeResponseBody(body, encoding);
      const snapshot = capture(entry, body, {armedAt: start});
      const metadata = makeStamp(snapshot);
      clearDownload();
      blobUrl = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], {type: 'application/json'}));
      downloadStamp = metadata;
      download.href = blobUrl; download.download = `localcart-wb-${context}.private.json`; download.hidden = false;
      downloadTimer = setTimeout(expireDownload, Math.max(1, metadata.valid_until * 1000 - Date.now()));
      stop(); const completed = generation;
      const captureId = sender.setCapture(snapshot, context, metadata);
      send.hidden = false; send.disabled = false;
      status.textContent = 'Снимок создан. Отправьте его на хост MCP кнопкой ниже или сохраните файл для ручного импорта.';
      captureSaved = rememberIdentity(chrome.storage.local, context, captureId, metadata)
        .then(() => rememberCapture(context, metadata)).then(saved => {
        if (!saved && generation === completed) status.textContent += ' Не удалось сохранить таймер.';
      }).catch(() => { if (generation === completed) status.textContent += ' Не удалось сохранить локальный статус.'; });
    } catch (e) {
      const code = /^[A-Z][A-Z_]{2,64}$/.test(e?.message || '') ? e.message : 'WB_CAPTURE_FAILED';
      if (bodyCaptureError(code)) {
        busy = false; lastBodyError = code;
        status.textContent = `Непригодный ответ каталога: ${code}. Ожидается следующий запрос браузера до исходного срока записи; снимок не сохранён.`;
        return;
      }
      stop(); clearDownload();
      const headerNames = new Set(['authorization','deviceid','x-userid','x-spa-version','user-agent','cookie']);
      const missing = code === 'WB_HEADERS_NOT_EXPOSED' && Array.isArray(e?.missing)
        ? e.missing.filter(name => headerNames.has(name)) : [];
      const routeLabels = {current_card:'текущая карточка',current_search:'текущий поиск',legacy_catalog:'прежний каталог'};
      const metadata = code === 'WB_HEADERS_NOT_EXPOSED' && typeof e?.authorization_present === 'boolean' && Object.hasOwn(routeLabels,e?.route_kind)
        ? ` Тип запроса: ${routeLabels[e.route_kind]}; Bearer ${e.authorization_present ? 'присутствует' : 'отсутствует'}.` : '';
      status.textContent = `Снимок не создан: ${code}.${missing.length ? ' Chrome не предоставил заголовки: '+missing.join(', ')+'.' : ''}${metadata} Cookies или Bearer не подставляются из других источников.`;
    }
  });
});
chrome.devtools.network.onNavigated.addListener(url => {
  try { if (new URL(url).origin === 'https://www.wildberries.ru') return; } catch {}
  stop(); clearDownload(); status.textContent = 'Вкладка покинула WB. Запись остановлена.';
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) expireDownload(); });
window.addEventListener('pagehide', () => { stop(); clearDownload(); });
