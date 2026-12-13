import {clockState, validStamp, storageKey} from './session-clock.mjs';
export const HOST = 'com.localcart.wb_session';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_ERROR = /^[A-Z][A-Z0-9_]{2,80}$/;
// Persist only known codes, never arbitrary exception text or credential-shaped values.
const IMPORT_CODES = new Set([
  'WB_NATIVE_INPUT_INVALID', 'WB_NATIVE_INVALID_REQUEST', 'WB_NATIVE_MESSAGE_SIZE',
  'WB_NATIVE_INVALID_RECEIPT', 'WB_SYNC_OUTCOME_UNKNOWN', 'WB_SYNC_COMMAND_DENIED', 'WB_REMOTE_IMPORT_FAILED',
  'WB_IMPORTED_CONTEXT_NOT_READY', 'WB_IMPORT_BUSY', 'WB_DESTINATION_CHANGED',
  'WB_CAPTURE_EXPIRED', 'WB_TOKEN_EXPIRED', 'WB_SESSION_EXPIRED', 'WB_SESSION_INVALID',
  'WB_SESSION_COOKIE_MISMATCH', 'WB_AUTH_CONTEXT_MISSING', 'WB_AUTH_CONTEXT_INCOMPLETE',
  'SESSION_TARGET_INVALID', 'SESSION_TARGET_PATH_INVALID', 'SESSION_TARGET_USER_INVALID',
  'SESSION_TARGET_INSIDE_GIT', 'CONFIG_INSIDE_GIT',
  'NATIVE_REQUEST_INVALID', 'SESSION_IMPORT_REJECTED', 'SESSION_IMPORT_BUSY',
  'SESSION_SYNC_OUTCOME_UNKNOWN', 'SSO_CONSENT_INVALID', 'COOKIE_PARTITION_DENIED',
  'SNAPSHOT_SCHEMA_INVALID', 'SNAPSHOT_TOO_LARGE', 'STORE_SCOPE_INVALID', 'CONTEXT_INVALID',
  'INCOGNITO_REQUIRED', 'BROWSER_SOURCE_INVALID', 'BROWSER_SOURCE_MISMATCH', 'CONSENT_REQUIRED',
  'ACCOUNT_CONSENT_REQUIRED', 'WB_REQUEST_CAPTURE_REQUIRED', 'CAPTURE_TIME_INVALID',
  'USER_AGENT_INVALID', 'COOKIES_INVALID', 'COOKIE_SCHEMA_INVALID', 'COOKIE_NAME_INVALID',
  'COOKIE_DOMAIN_DENIED', 'COOKIE_VALUE_INVALID', 'COOKIE_PATH_INVALID', 'COOKIE_FLAG_INVALID',
  'COOKIE_HOST_INVALID', 'COOKIE_NAMESPACE_COLLISION', 'COOKIE_EXPIRY_INVALID', 'NO_LIVE_COOKIES',
  'PRIVATE_PATH_UNSAFE', 'PRIVATE_FILE_PERMISSIONS', 'PRIVATE_FILE_TOO_LARGE', 'PRIVATE_FILE_INVALID',
  'PRIVATE_DIRECTORY_PERMISSIONS', 'PRIVATE_STATE_INSIDE_GIT', 'USE_WSL_OR_POSIX',
  'ADDRESS_STATE_INVALID', 'ADDRESS_STATE_STALE', 'ADDRESS_STATE_PENDING', 'ADDRESS_STATE_LOCK_TIMEOUT',
  'OZON_ROOT_HOME_ONLY', 'SOURCE_CHANGED', 'SESSION_IMPORT_FINALIZE_FAILED',
  'CATALOG_RELOAD_POLICY_INVALID', 'OZON_HISTORY_BUYER_MISMATCH',
  'NATIVE_IMPORT_REJECTED', 'NATIVE_IMPORT_CHECK_FAILED', 'NATIVE_IMPORT_OUTCOME_UNKNOWN'
]);
export const safeImportCode = code => IMPORT_CODES.has(code) ? code : null;
export class NativeImportError extends Error {
  // Call only after validating a receipt against the exact dispatched request.
  constructor(receipt) {
    const imported = receipt.imported;
    super(safeImportCode(receipt.error) ?? (imported === false ? 'NATIVE_IMPORT_REJECTED'
      : imported === true ? 'NATIVE_IMPORT_CHECK_FAILED' : 'NATIVE_IMPORT_OUTCOME_UNKNOWN'));
    this.imported = imported;
  }
}
const alive = (stamp, now) => ['fresh', 'expiring'].includes(clockState(stamp, now).state);
export function identityKey(context) { storageKey(context); return `wb.captureIdentity.v1.${context}`; }
export function receiptKey(context, id) {
  storageKey(context); if (!UUID.test(id)) throw new Error('WB_RECEIPT_INVALID');
  return `wb.importReceipt.v1.${context}.${id}`;
}
export function validateReceipt(value, request) {
  const keys = ['version','request_id','context_id','captured_at','imported','live_verified','reload_strategy','auth_context_valid','error'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k)) ||
      value.version !== 1 || value.request_id !== request.request_id || value.context_id !== request.context_id ||
      value.captured_at !== request.snapshot.captured_at || ![true,false,null].includes(value.imported) ||
      value.live_verified !== false || ('error' in value && (typeof value.error !== 'string' || !SAFE_ERROR.test(value.error))) ||
      ('auth_context_valid' in value && typeof value.auth_context_valid !== 'boolean') ||
      ('reload_strategy' in value && value.reload_strategy !== 'new_reader_per_request')) return null;
  if (!('error' in value) && !(value.imported === true && value.auth_context_valid === true && value.reload_strategy === 'new_reader_per_request')) return null;
  return {...value};
}
export function receiptText(receipt) {
  if (!receipt) return 'Импорт на сервер не подтверждён.';
  if (receipt.imported === true && !receipt.error)
    return 'Снимок установлен на хост MCP и проверен локальным импортёром. Живой запрос магазина ещё не проверен.';
  if (receipt.imported === null) {
    const code = typeof receipt.error === 'string' && SAFE_ERROR.test(receipt.error) ? ` Код: ${receipt.error}.` : '';
    return 'Результат импорта неизвестен.' + code + ' Проверьте хост MCP перед повторной отправкой; автоматического повтора нет.';
  }
  if (receipt.imported === true)
    return `Снимок записан, но проверка не завершилась: ${receipt.error}. Живой запрос магазина не проверен.`;
  return `Импорт не подтверждён: ${receipt.error}.`;
}
// One explicit attempt per capture; invalidate() also discards secrets on navigation/expiry.
export function createSender(runtime, {now = Date.now, uuid = () => crypto.randomUUID()} = {}) {
  let current = null;
  return {
    setCapture(snapshot, context, stamp) {
      storageKey(context); if (!validStamp(stamp) || !alive(stamp, now())) throw new Error('WB_CAPTURE_EXPIRED');
      const id = uuid(); if (!UUID.test(id)) throw new Error('WB_REQUEST_INVALID');
      current = {snapshot, context, stamp, id, attempted:false}; return id;
    },
    invalidate() { current = null; },
    async send() {
      const active = current;
      if (!active || active.attempted) throw new Error('WB_SEND_UNAVAILABLE');
      if (!alive(active.stamp, now())) { current = null; throw new Error('WB_CAPTURE_EXPIRED'); }
      active.attempted = true;
      const request = {version:1, operation:'import_wb', request_id:active.id, context_id:active.context, snapshot:active.snapshot};
      let receipt;
      try { receipt = validateReceipt(await runtime.sendNativeMessage(HOST, request), request); } catch {}
      if (current !== active || !alive(active.stamp, now())) return null;
      return {capture_id:active.id, context:active.context, stamp:active.stamp, receipt:receipt ?? {
        version:1, request_id:active.id, context_id:active.context, captured_at:active.stamp.captured_at,
        imported:null, live_verified:false, error:'WB_SYNC_OUTCOME_UNKNOWN'}};
    }
  };
}
export async function rememberIdentity(storage, context, id, stamp) {
  if (!validStamp(stamp)) throw new Error('WB_RECEIPT_INVALID');
  receiptKey(context,id);
  const key = identityKey(context), previous = (await storage.get(key))[key];
  await storage.set({[key]: {version:1, capture_id:id, captured_at:stamp.captured_at, valid_until:stamp.valid_until}});
  if (UUID.test(previous?.capture_id ?? '') && previous.capture_id !== id)
    await storage.remove(receiptKey(context,previous.capture_id));
}
export async function rememberReceipt(storage, result) {
  const {context, capture_id:id, stamp, receipt} = result;
  const request = {request_id:id, context_id:context, snapshot:{captured_at:stamp.captured_at}};
  if (!validStamp(stamp) || !validateReceipt(receipt, request)) throw new Error('WB_RECEIPT_INVALID');
  const key = identityKey(context), rk = receiptKey(context,id);
  const matches = identity => identity?.capture_id === id && identity.captured_at === stamp.captured_at && identity.valid_until === stamp.valid_until;
  if (!matches((await storage.get(key))[key])) return;
  // A late write has its own key; it cannot replace the new capture's pointer.
  await storage.set({[rk]: receipt});
  if (!matches((await storage.get(key))[key])) await storage.remove(rk);
}
export async function readReceipt(storage, context, stamp, now = Date.now()) {
  if (!validStamp(stamp)) return null;
  const key = identityKey(context), identity = (await storage.get(key))[key];
  if (!identity || Object.keys(identity).sort().join(',') !== 'capture_id,captured_at,valid_until,version' ||
      identity.version !== 1 || identity.captured_at !== stamp.captured_at || identity.valid_until !== stamp.valid_until || !UUID.test(identity.capture_id)) return null;
  const rk = receiptKey(context,identity.capture_id);
  if (!alive(stamp,now)) { await storage.remove(rk); return null; }
  const value = (await storage.get(rk))[rk];
  return validateReceipt(value, {request_id:identity.capture_id, context_id:context, snapshot:{captured_at:stamp.captured_at}});
}
export async function forgetReceipt(storage, context) {
  const key=identityKey(context), identity=(await storage.get(key))[key];
  const keys=[key]; if (UUID.test(identity?.capture_id ?? '')) keys.push(receiptKey(context,identity.capture_id));
  await storage.remove(keys);
}
