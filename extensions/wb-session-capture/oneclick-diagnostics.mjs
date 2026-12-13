/** Bounded, metadata-only events. Never persist a page, request, cookie or raw error. */
import {STORES} from './stores.mjs';
import {safeImportCode} from './native-bridge.mjs';
import {loadTimerJournal} from './timer-diagnostics.mjs';

export const DIAGNOSTICS = 'localcart.oneclick.diagnostics.v1';
export const MAX_DIAGNOSTIC_EVENTS = 100;
const ACTIVE_STAGES = new Set(['OPENING', 'CHECKING', 'CAPTURING', 'SENDING']);
const CODES = new Set([
  ...ACTIVE_STAGES, 'IMPORTED_UNVERIFIED', 'NEEDS_USER', 'TAB_TIMEOUT',
  'WB_HTTP_BLOCKED', 'WB_CAPTURE_TIMEOUT', 'WB_HEADERS_NOT_EXPOSED',
  'WB_DEBUGGER_UNAVAILABLE', 'TAB_CHANGED', 'COOKIES_MISSING_OR_TOO_MANY',
  'PERMISSION_DENIED', 'INCOGNITO_REQUIRED', 'PROFILE_REQUIRED', 'BROWSER_SOURCE_INVALID',
  'SHARED_SOURCE_CHANGED',
  'JOURNAL_INVALID', 'JOURNAL_FULL',
  'UNKNOWN_RESULT', 'IMPORT_REJECTED', 'IMPORTED_NOT_READY', 'CANCELLED', 'FAILED',
  'COURIER_ADDRESS_UNVERIFIED', 'CATALOG_AUTO_RESULT',
  'LENTA_SEARCH_INPUT_UNAVAILABLE','LENTA_CAPTURE_TIMEOUT','LENTA_HEADERS_NOT_EXPOSED','LENTA_HTTP_BLOCKED',
  'LENTA_DEBUGGER_UNAVAILABLE','LENTA_RESPONSE_INVALID'
  ,'PYATEROCHKA_CAPTURE_TIMEOUT','PYATEROCHKA_HTTP_BLOCKED','PYATEROCHKA_DEBUGGER_UNAVAILABLE','PYATEROCHKA_RESPONSE_INVALID','PYATEROCHKA_CAPTURE_INVALID'
  ,'PEREKRESTOK_CAPTURE_TIMEOUT','PEREKRESTOK_HTTP_BLOCKED','PEREKRESTOK_DEBUGGER_UNAVAILABLE','PEREKRESTOK_RESPONSE_INVALID','PEREKRESTOK_CAPTURE_INVALID'
  ,'SAMOKAT_CAPTURE_TIMEOUT','SAMOKAT_HTTP_BLOCKED','SAMOKAT_DEBUGGER_UNAVAILABLE','SAMOKAT_RESPONSE_INVALID','SAMOKAT_CAPTURE_INVALID',
  'KUPER_CAPTURE_TIMEOUT','KUPER_HTTP_BLOCKED','KUPER_DEBUGGER_UNAVAILABLE','KUPER_RESPONSE_INVALID','BROWSER_CATALOG_RECEIPT_UNCONFIRMED'
]);
const CATALOG_PHASES = new Set(['preflight','tab','before_reload','reload','navigation','capture','freshness','dispatch','stop']);
const CATALOG_RESULTS = new Set(['IMPORTED','STOPPED','CHALLENGE_REQUIRED','BROWSER_CATALOG_CHECK_PENDING','TAB_CHANGED','TAB_UNAVAILABLE',
  'BROWSER_CATALOG_DOCUMENT_CHANGED','BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED','BROWSER_CATALOG_CLOCK_INVALID',
  'BROWSER_CATALOG_RELOAD_TIMEOUT','BROWSER_CATALOG_SEARCH_PAGE_REQUIRED','BROWSER_CATALOG_PRODUCTS_MISSING',
  'BROWSER_CATALOG_LAYOUT_UNSUPPORTED','BROWSER_CATALOG_CAPTURE_FAILED','BROWSER_CATALOG_QUERY_INVALID',
  'BROWSER_CATALOG_QUERY_MISMATCH','NATIVE_TIMEOUT','BROWSER_CATALOG_REFRESH_FAILED','BROWSER_CATALOG_FENCE_PENDING','BROWSER_CATALOG_FENCE_UNAVAILABLE']);
export const safeCatalogFailure = code => CATALOG_RESULTS.has(code) && !['IMPORTED','STOPPED'].includes(code)
  ? code : 'BROWSER_CATALOG_REFRESH_FAILED';
const TRANSPORT_CODES = new Set([
  'NATIVE_HELPER_UNAVAILABLE', 'NATIVE_RECEIPT_INVALID', 'WB_NATIVE_INVALID_RECEIPT', 'NATIVE_TIMEOUT',
  'BROWSER_CATALOG_RECEIPT_UNCONFIRMED','BROWSER_CATALOG_INVALID'
]);
export const safeDiagnosticCode = code => safeImportCode(code) ?? (TRANSPORT_CODES.has(code) ? code : null);
const sourceOK = source => source === 'profile' || source === 'incognito';
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stageFor = code => ACTIVE_STAGES.has(code) ? code : 'RESULT';
const WB_PHASES = new Set(['owner','lease','attach','network_enable','navigation','observe','body']);
const WB_COUNTS = ['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
  'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale',
  'no_wire_cookie','paired','evicted','evicted_matched','body_invalid'];
const WB_BODY_ERRORS = new Set(['WB_RESPONSE_EMPTY','WB_RESPONSE_NON_JSON','WB_RESPONSE_TOO_LARGE',
  'WB_RESPONSE_ENCODING','WB_PRODUCTS_UNVERIFIED','WB_DEST_REQUIRED','WB_REQUEST_NOT_ELIGIBLE',
  'WB_REQUEST_NOT_FRESH','WB_HEADERS_INVALID']);
const WB_ROUTE_KINDS = new Set(['current_search','current_card','legacy_search','legacy_card']);
const WB_MIME_KINDS = new Set(['json','text']);
const WB_FAILURE_REASONS = new Set(['api_missing','owner_lookup_failed','lease_rejected','lease_transport_error','attach_failed','network_enable_failed','navigation_failed','debugger_detached','other']);
const WB_LEASE_FAILURES = new Set(['sender_id','sender_url','request_invalid','lease_mismatch','worker_profile','active_lease','owner_id','target_id','owner_profile','target_profile','owner_window','owner_url','target_page','internal_read','internal_cleanup','internal_lookup','internal_write','internal_alarm','internal_other']);
export function safeWBObservation(value) {
  if (!object(value) || !WB_PHASES.has(value.phase) ||
      WB_COUNTS.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 9999)) return null;
  return {phase:value.phase,...Object.fromEntries(WB_COUNTS.map(key => [key,value[key]])),
    ...(WB_FAILURE_REASONS.has(value.reason) ? {reason:value.reason} : {}),
    ...(value.phase==='lease'&&value.reason==='lease_rejected'&&WB_LEASE_FAILURES.has(value.lease_reason) ? {lease_reason:value.lease_reason} : {}),
    ...(WB_BODY_ERRORS.has(value.body_error) ? {body_error:value.body_error} : {}),
    ...(WB_ROUTE_KINDS.has(value.route_kind) ? {route_kind:value.route_kind} : {}),
    ...(WB_MIME_KINDS.has(value.mime_kind) ? {mime_kind:value.mime_kind} : {})};
}

const LENTA_PHASES=new Set(['preflight','owner','lease','attach','network_enable','reload','input','observe','body','cookies','finalize']);
const LENTA_COUNTS=['requests','exact_posts','extra_unmatched','extra_early_matched','extra_matched','response_ok','response_unpaired','cached','service_worker','prefetch','loading_failed','finished','stale_request','future_request','row_limit','paired','wire_missing','wire_conflict','headers_invalid','body_invalid','oversize'];
function safeLentaObservation(value){
 if(!object(value)||!LENTA_PHASES.has(value.phase)||LENTA_COUNTS.some(key=>!Number.isSafeInteger(value[key])||value[key]<0||value[key]>9999))return null;
 return {phase:value.phase,...Object.fromEntries(LENTA_COUNTS.map(key=>[key,value[key]])),
  ...(['catalog_items','catalog_selections'].includes(value.route_kind)?{route_kind:value.route_kind}:{}),
  ...Object.fromEntries(['reload_requested','reload_loading','reload_complete','input_attempts','response_wire_headers','request_headers_missing'].filter(key=>Number.isSafeInteger(value[key])&&value[key]>=0&&value[key]<=9999).map(key=>[key,value[key]])),
  ...(value.header_source==='request_event'&&value.wire_verified===false?{header_source:'request_event',wire_verified:false}:{}),
  ...(['extra_info','response_headers'].includes(value.wire_source)?{wire_source:value.wire_source}:{}),
  ...(['not_requested','requested','loading','complete'].includes(value.reload_phase)?{reload_phase:value.reload_phase}:{}),
  ...(['loading','complete'].includes(value.input_tab_status)?{input_tab_status:value.input_tab_status}:{}),
  ...(['frame_removed','context_destroyed','access_denied','other'].includes(value.error_kind)?{error_kind:value.error_kind}:{})};
}

export function safeEvent(value) {
  if (!object(value) || !Number.isSafeInteger(value.timestamp) || value.timestamp < 0 ||
      value.timestamp > 8640000000000000 || typeof value.store !== 'string' ||
      !Object.hasOwn(STORES, value.store) || !['catalog', 'account'].includes(value.scope) ||
      !sourceOK(value.browser_source) || !CODES.has(value.code) ||
      value.stage !== stageFor(value.code) || ![true, false, null].includes(value.imported)) return null;
  const errorCode = safeDiagnosticCode(value.error_code);
  const catalog = value.code === 'CATALOG_AUTO_RESULT';
  if (catalog && (!['wildberries','lamoda'].includes(value.store) || value.scope !== 'catalog' ||
      !CATALOG_PHASES.has(value.catalog_phase) ||
      !CATALOG_RESULTS.has(value.catalog_result))) return null;
  const wb = value.store === 'wildberries' && value.scope === 'catalog' && ['WB_CAPTURE_TIMEOUT','WB_DEBUGGER_UNAVAILABLE'].includes(value.code)
    ? safeWBObservation(value.wb_observation) : null;
  const lenta=value.store==='lenta'&&value.scope==='catalog'&&['LENTA_SEARCH_INPUT_UNAVAILABLE','LENTA_CAPTURE_TIMEOUT','LENTA_HEADERS_NOT_EXPOSED','LENTA_HTTP_BLOCKED','LENTA_DEBUGGER_UNAVAILABLE','LENTA_RESPONSE_INVALID','TAB_CHANGED','CANCELLED'].includes(value.code)?safeLentaObservation(value.lenta_observation):null;
  return {
    timestamp: value.timestamp, store: value.store, scope: value.scope,
    browser_source: value.browser_source, stage: value.stage, code: value.code,
    imported: value.imported, ...(errorCode ? {error_code: errorCode} : {}), ...(wb ? {wb_observation:wb} : {}),...(lenta?{lenta_observation:lenta}:{}),
    ...Object.fromEntries(['run_id','request_id','generation_id'].filter(k=>typeof value[k]==='string'&&UUID.test(value[k])).map(k=>[k,value[k]])),
    ...(catalog ? {catalog_phase:value.catalog_phase,catalog_result:value.catalog_result} : {})
  };
}

// A failed write must not poison later events. Separate storage instances do not
// block each other; the caller keeps diagnostic failures separate from imports.
const writes = new WeakMap();
function serialize(storage, action) {
  const pending = (writes.get(storage) ?? Promise.resolve()).then(action);
  writes.set(storage, pending.catch(() => {}));
  return pending;
}

async function readEvents(storage) {
  const envelope = (await storage.get(DIAGNOSTICS))?.[DIAGNOSTICS];
  if (!object(envelope) || envelope.version !== 1 || !Array.isArray(envelope.events)) return [];
  // Even malformed or externally enlarged storage cannot produce an unbounded export.
  return envelope.events.slice(-MAX_DIAGNOSTIC_EVENTS).map(safeEvent).filter(Boolean);
}

export function recordDiagnostic(storage, row) {
  if (!object(row)) return Promise.resolve(null);
  // Copy only permitted fields before awaiting anything; never retain the raw row.
  const event = safeEvent({
    timestamp: row.updated_at === undefined ? Date.now() : row.updated_at,
    store: row.store, scope: row.scope, browser_source: row.browser_source,
    stage: stageFor(row.code), code: row.code, imported: row.imported, error_code: row.error_code,
    wb_observation: row.wb_observation,lenta_observation:row.lenta_observation, catalog_phase: row.catalog_phase, catalog_result: row.catalog_result,
    run_id:row.run_id,request_id:row.request_id,generation_id:row.generation_id
  });
  if (!event) return Promise.resolve(null);
  return serialize(storage, async () => {
    const events = [...await readEvents(storage), event].slice(-MAX_DIAGNOSTIC_EVENTS);
    await storage.set({[DIAGNOSTICS]: {version: 1, events}});
    return {...event};
  });
}

export async function loadDiagnostics(storage) {
  await writes.get(storage);
  return readEvents(storage);
}

function extensionVersionOK(version) {
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(version)) return false;
  const parts = version.split('.').map(Number);
  return parts.every(part => part <= 65535) && parts.some(part => part > 0);
}

export async function buildDiagnostics(storage, {version, browserSource} = {}) {
  if (!extensionVersionOK(version) || !sourceOK(browserSource)) throw Error('DIAGNOSTICS_METADATA_INVALID');
  return {
    format: 'localcart.oneclick.diagnostics', version: 1, extension_version: version,
    browser_source: browserSource, events: await loadDiagnostics(storage),timer_log:await loadTimerJournal(storage)
  };
}
