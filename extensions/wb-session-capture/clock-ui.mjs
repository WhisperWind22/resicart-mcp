import {clockText, clockState, storageKey, readStamp, saveStamp} from './session-clock.mjs';
import {readReceipt, receiptText, identityKey, forgetReceipt} from './native-bridge.mjs';
const context = document.querySelector('#context');
const output = document.querySelector('#session-clock');
const importOutput = document.querySelector('#import-status');
let stamp = null, receipt = null, interval = null, revision = 0, stopped = false, expiredCleaned = false;
function render() {
  const active = ['fresh','expiring'].includes(clockState(stamp).state);
  const visibleReceipt = active ? receipt : null;
  output.textContent = visibleReceipt ? clockText(stamp).replace(' Импорт на сервер не подтверждён.', '') : clockText(stamp);
  importOutput.textContent = receiptText(visibleReceipt);
  if (!active && stamp && !expiredCleaned) {
    expiredCleaned = true;
    readReceipt(chrome.storage.local, context.value, stamp).catch(() => {});
  }
}
function schedule() {
  clearInterval(interval); interval = null;
  if (!stopped && !document.hidden) { render(); interval = setInterval(render, 1000); }
}
async function load() {
  const current = ++revision;
  try {
    const next = await readStamp(chrome.storage.local, context.value);
    if (current !== revision || stopped) return;
    const nextReceipt = await readReceipt(chrome.storage.local, context.value, next);
    if (current !== revision || stopped) return;
    stamp = next; receipt = nextReceipt; expiredCleaned = false; render();
  } catch {
    if (current !== revision || stopped) return;
    stamp = null; receipt = null; importOutput.textContent = receiptText(null); output.textContent = 'Статус снимка недоступен. Проверьте контекст и разрешение storage.';
  }
}
export async function rememberCapture(contextId, metadata) {
  try {
    await saveStamp(chrome.storage.local, contextId, metadata);
    await load();
    return true;
  } catch { return false; }
}
function changed(changes, area) {
  if (area !== 'local') return;
  try {
    const clockKey = storageKey(context.value), idKey = identityKey(context.value);
    const prefix = `wb.importReceipt.v1.${context.value}.`;
    if (Object.keys(changes).some(k => k === clockKey || k === idKey || k.startsWith(prefix))) load();
  } catch {}
}
context.addEventListener('change', load);
chrome.storage.onChanged.addListener(changed);
document.querySelector('#forget-clock').onclick = async () => {
  try { await chrome.storage.local.remove(storageKey(context.value)); await forgetReceipt(chrome.storage.local, context.value); await load(); }
  catch { output.textContent = 'Не удалось удалить локальный статус.'; }
};
document.addEventListener('visibilitychange', schedule);
window.addEventListener('pagehide', () => {
  stopped = true; ++revision; clearInterval(interval);
  chrome.storage.onChanged.removeListener(changed);
});
// No content script uses these values; explicit access restriction is defense in depth.
if (chrome.storage.local.setAccessLevel)
  chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}).catch(() => {});
load(); schedule();
