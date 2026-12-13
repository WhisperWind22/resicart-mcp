import {collectSession, sendSession, validateToken, STORES, storeForTab, validateContextId} from "./session.mjs";
const el = id => document.getElementById(id);
el("extension-id").textContent = chrome.runtime.id;
let selectedStore;
try {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  selectedStore = storeForTab(tab);
  el("fresh-row").hidden = selectedStore !== "ozon";
  el("store-label").textContent = `Магазин: ${STORES[selectedStore].title}. Приёмник: --store ${selectedStore}`;
} catch (error) {
  el("store-label").textContent = error.message;
  el("connect").disabled = true;
}
const saved = await chrome.storage.local.get("pairingKey");
const temporary = await chrome.storage.session.get("pairingKey");
el("token").value = temporary.pairingKey || saved.pairingKey || "";
el("remember").checked = !!saved.pairingKey;
el("forget").addEventListener("click", async () => {
  await chrome.storage.local.remove("pairingKey");
  await chrome.storage.session.remove("pairingKey");
  el("token").value = "";
  el("remember").checked = false;
  el("status").textContent = "Ключ удалён из расширения. Для отзыва удалите pairing-key на ПК. Cookies MCP это не удаляет.";
});
el("connect").addEventListener("click", async () => {
  el("status").textContent = "";
  if (!el("consent").checked) { el("status").textContent = "Требуется явное разрешение на передачу сессии."; return; }
  el("connect").disabled = true;
  try {
    const contextId = el("context-id").value.trim();
    if (contextId) validateContextId(contextId);
    const store = selectedStore === "ozon" && el("fresh").checked ? "ozon_fresh" : selectedStore;
    const token = validateToken(el("token").value.trim());
    // Must be called from a user gesture; never request access automatically at installation.
    const granted = await chrome.permissions.request({origins: [STORES[store].permission]});
    if (!granted) throw new Error("Доступ к cookies выбранного магазина не разрешён.");
    const payload = await collectSession(chrome, store, contextId);
    const result = await sendSession(payload, token);
    await chrome.storage.session.set({pairingKey: token});
    if (el("remember").checked) await chrome.storage.local.set({pairingKey: token});
    else await chrome.storage.local.remove("pairingKey");
    el("status").textContent = `Сохранено cookies: ${result.imported}.\nПерезапустите работающие MCP/туннели и выполните probe. Импорт сам по себе не проверяет доступ магазина или адрес доставки.`;
  } catch (error) {
    el("status").textContent = error instanceof Error ? error.message : "Импорт не выполнен.";
  } finally { el("connect").disabled = false; }
});

function updateHint() {
  if (!selectedStore) return;
  const store = selectedStore === "ozon" && el("fresh").checked ? "ozon_fresh" : selectedStore;
  const context = el("context-id").value.trim();
  el("store-label").textContent = `Магазин: ${STORES[store].title}. Приёмник: --store ${store}${context ? ` --context-id ${context}` : ""}`;
}
el("fresh").addEventListener("change", updateHint);
el("context-id").addEventListener("input", updateHint);
