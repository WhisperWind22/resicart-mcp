import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIAGNOSTICS, MAX_DIAGNOSTIC_EVENTS, recordDiagnostic, loadDiagnostics,
  buildDiagnostics, safeDiagnosticCode
} from '../extensions/wb-session-capture/oneclick-diagnostics.mjs';

const stamp = 1793910000000;
const row = (change = {}) => ({
  updated_at: stamp, store: 'ozon', scope: 'account', browser_source: 'profile',
  code: 'OPENING', imported: false, ...change
});
function fixture() {
  const data = {};
  const storage = {
    get: async key => ({[key]: structuredClone(data[key])}),
    set: async value => Object.assign(data, structuredClone(value))
  };
  return {data, storage};
}

for(const store of ['kuper','samokat'])for(const suffix of ['CAPTURE_TIMEOUT','HTTP_BLOCKED','DEBUGGER_UNAVAILABLE','RESPONSE_INVALID'])
test(`${store} browser catalogue failure remains visible without product/session data: ${suffix}`,async()=>{
 const {storage,data}=fixture(),code=store.toUpperCase()+'_'+suffix;
 await recordDiagnostic(storage,row({store,scope:'catalog',code,snapshot:{name:'PRIVATE_PRODUCT'},headers:{authorization:'PRIVATE_TOKEN'}}));
 const [event]=await loadDiagnostics(storage);assert.equal(event.code,code);assert.equal(event.store,store);
 assert.equal(JSON.stringify(data).includes('PRIVATE_'),false);
});

for(const code of ['LENTA_CAPTURE_TIMEOUT','LENTA_HEADERS_NOT_EXPOSED','LENTA_HTTP_BLOCKED',
 'LENTA_DEBUGGER_UNAVAILABLE','LENTA_RESPONSE_INVALID'])
test(`Lenta capture failure stays value-free and visible: ${code}`,async()=>{
 const {storage,data}=fixture();
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code,
  headers:{sessiontoken:'PRIVATE_TOKEN'},error:Error('PRIVATE_TOKEN')}));
 const events=await loadDiagnostics(storage);
 assert.equal(events.length,1);assert.equal(events[0].code,code);
 assert.equal(events[0].imported,false);assert.ok(!JSON.stringify(data).includes('PRIVATE_TOKEN'));
});

test('diagnostics retain lifecycle and confirmed outcome without personal or request data', async () => {
  const {storage, data} = fixture();
  await recordDiagnostic(storage, row({
    context: 'PRIVATE_HOME_LABEL', tabId: 77, url: 'https://example.test/?token=PRIVATE_TOKEN',
    cookies: [{name: 'session', value: 'PRIVATE_COOKIE'}], headers: {authorization: 'PRIVATE_BEARER'},
    error: Error('PRIVATE_RAW_ERROR'), error_code: 'PRIVATE_UPPERCASE_SECRET', stage: 'PRIVATE_STAGE'
  }));
  await recordDiagnostic(storage, row({updated_at: stamp + 1, code: 'SENDING'}));
  await recordDiagnostic(storage, row({updated_at: stamp + 2, code: 'UNKNOWN_RESULT', imported: null,
    error_code: 'NATIVE_TIMEOUT'}));
  const out = await buildDiagnostics(storage, {version: '0.9.2', browserSource: 'profile'});
  assert.deepEqual(out.events.map(event => [event.stage, event.code, event.imported]), [
    ['OPENING', 'OPENING', false], ['SENDING', 'SENDING', false], ['RESULT', 'UNKNOWN_RESULT', null]
  ]);
  assert.equal(out.events.at(-1).error_code, 'NATIVE_TIMEOUT');
  assert.equal(out.extension_version, '0.9.2');
  assert.equal(out.browser_source, 'profile');
  assert.equal(out.version, 1);
  assert.equal(JSON.stringify(data).includes('PRIVATE_'), false);
  assert.equal(JSON.stringify(out).includes('PRIVATE_'), false);
  assert.deepEqual(Object.keys(out.events[0]).sort(), [
    'timestamp', 'store', 'scope', 'browser_source', 'stage', 'code', 'imported'
  ].sort());
});

test('only exact known import and transport codes survive diagnostic serialization', async () => {
  const {storage} = fixture();
  for (const error_code of [
    'SESSION_IMPORT_BUSY', 'WB_IMPORTED_CONTEXT_NOT_READY', 'WB_NATIVE_INVALID_RECEIPT', 'WB_SYNC_COMMAND_DENIED',
    'NATIVE_HELPER_UNAVAILABLE', 'NATIVE_RECEIPT_INVALID', 'NATIVE_TIMEOUT'
  ]) {
    assert.equal(safeDiagnosticCode(error_code), error_code);
    await recordDiagnostic(storage, row({code: 'UNKNOWN_RESULT', imported: null, error_code}));
  }
  const events = await loadDiagnostics(storage);
  assert.equal(events.length, 7);
  assert(events.every(event => typeof event.error_code === 'string'));
  for (const code of ['OTHER_ALL_CAPS_SECRET', 'NATIVE_TIMEOUT token=secret', '', undefined, {}, 1])
    assert.equal(safeDiagnosticCode(code), null);
});

test('catalogue timer diagnostics reject arbitrary stages, results and other stores',async()=>{
 const {storage}=fixture();
 const base={store:'wildberries',scope:'catalog',browser_source:'incognito',code:'CATALOG_AUTO_RESULT',
  catalog_phase:'navigation',catalog_result:'BROWSER_CATALOG_RELOAD_TIMEOUT',imported:false};
 await recordDiagnostic(storage,row(base));
 for(const bad of [{catalog_phase:'PRIVATE_QUERY'},{catalog_result:'PRIVATE_TOKEN'},
   {store:'ozon'},{scope:'account'},{browser_source:'PRIVATE_PROFILE'}])
  assert.equal(await recordDiagnostic(storage,row({...base,...bad})),null);
 const out=await loadDiagnostics(storage);assert.equal(out.length,1);
 assert.equal(out[0].catalog_phase,'navigation');assert.equal(out[0].catalog_result,'BROWSER_CATALOG_RELOAD_TIMEOUT');
 assert.equal(JSON.stringify(out).includes('PRIVATE_'),false);
});

test('serialized concurrent appends keep the latest hundred events in order', async () => {
  const {storage} = fixture();
  const pending = Array.from({length: 135}, (_, i) => recordDiagnostic(storage, row({updated_at: stamp + i})));
  // Loading/exporting waits for already queued appends, so the newest phases are present.
  const events = await loadDiagnostics(storage);
  await Promise.all(pending);
  assert.equal(events.length, MAX_DIAGNOSTIC_EVENTS);
  assert.equal(events[0].timestamp, stamp + 35);
  assert.equal(events.at(-1).timestamp, stamp + 134);
  assert.deepEqual(events.map(event => event.timestamp), Array.from({length: 100}, (_, i) => stamp + 35 + i));
});

test('invalid input cannot add arbitrary labels or misstate the import result', async () => {
  const {storage, data} = fixture();
  for (const change of [
    {store: 'PRIVATE_STORE'}, {scope: 'PRIVATE_SCOPE'}, {browser_source: 'PRIVATE_PROFILE'},
    {code: 'PRIVATE_CODE'}, {imported: 'true'}, {imported: 0}, {imported: undefined},
    {updated_at: NaN}, {updated_at: Infinity}, {updated_at: -1}, {updated_at: 'PRIVATE_TIMESTAMP'}
  ]) assert.equal(await recordDiagnostic(storage, row(change)), null);
  for (const value of [null, [], 'PRIVATE_ROW']) assert.equal(await recordDiagnostic(storage, value), null);
  assert.deepEqual(data, {});
});

test('load and export validate persisted entries and strip unexpected data again', async () => {
  const {storage, data} = fixture();
  await recordDiagnostic(storage, row({code: 'IMPORTED_UNVERIFIED', imported: true}));
  const safe = data[DIAGNOSTICS].events[0];
  data[DIAGNOSTICS].events = [
    {...safe, cookie: 'PRIVATE_COOKIE', context: 'PRIVATE_CONTEXT', error_code: 'PRIVATE_SECRET'},
    {...safe, timestamp: 'PRIVATE_TIMESTAMP'}, {...safe, store: 'PRIVATE_STORE'},
    {...safe, scope: 'PRIVATE_SCOPE'}, {...safe, browser_source: 'PRIVATE_PROFILE'},
    {...safe, stage: 'SENDING'}, {...safe, code: 'PRIVATE_ERROR'},
    {...safe, imported: 'false'}, null, ['PRIVATE_ARRAY'],
    {...safe, browser_source: 'incognito', code: 'IMPORT_REJECTED', imported: false,
      error_code: 'SESSION_IMPORT_BUSY'}
  ];
  const out = await buildDiagnostics(storage, {version: '0.9.2', browserSource: 'incognito'});
  assert.equal(out.events.length, 2);
  assert.equal(out.events[0].imported, true);
  assert.equal(out.events[1].imported, false);
  assert.equal(out.events[1].error_code, 'SESSION_IMPORT_BUSY');
  assert.equal(JSON.stringify(out).includes('PRIVATE_'), false);
});

test('malformed envelopes and externally enlarged logs cannot bypass the cap', async () => {
  const {storage, data} = fixture();
  for (const value of [null, [], {version: '1', events: []}, {version: 2, events: []}, {version: 1, events: 'PRIVATE'}]) {
    data[DIAGNOSTICS] = value;
    assert.deepEqual(await loadDiagnostics(storage), []);
  }
  await recordDiagnostic(storage, row());
  const event = data[DIAGNOSTICS].events[0];
  data[DIAGNOSTICS].events = Array.from({length: 400}, (_, i) => ({...event, timestamp: stamp + i}));
  const out = await buildDiagnostics(storage, {version: '0.9.2', browserSource: 'profile'});
  assert.equal(out.events.length, 100);
  assert.equal(out.events[0].timestamp, stamp + 300);
  await recordDiagnostic(storage, row({updated_at: stamp + 400}));
  assert.equal(data[DIAGNOSTICS].events.length, 100);
});

test('a failed diagnostic write does not poison the next event or persist its raw error', async () => {
  const {storage, data} = fixture();
  const save = storage.set;
  let reject = true;
  storage.set = async value => {if (reject) {reject = false; throw Error('PRIVATE_QUOTA_ERROR');} return save(value);};
  await assert.rejects(recordDiagnostic(storage, row()));
  await recordDiagnostic(storage, row({code: 'SENDING'}));
  assert.equal((await loadDiagnostics(storage)).length, 1);
  assert.equal(JSON.stringify(data).includes('PRIVATE_'), false);
});

test('record copies permitted metadata immediately and never retains a mutable raw row', async () => {
  const {storage} = fixture();
  const original = row();
  const saving = recordDiagnostic(storage, original);
  original.store = 'PRIVATE_STORE';
  original.code = 'PRIVATE_CODE';
  original.error_code = 'PRIVATE_SECRET';
  await saving;
  const events = await loadDiagnostics(storage);
  assert.equal(events.length, 1);
  assert.equal(events[0].store, 'ozon');
  assert.equal(events[0].code, 'OPENING');
  assert.equal(JSON.stringify(events).includes('PRIVATE_'), false);
});

test('WB timeout observations preserve only fixed bounded counters and stage', async () => {
 const {storage,data}=fixture();
 const counts=Object.fromEntries(['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
  'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale',
  'no_wire_cookie','paired','evicted','evicted_matched','body_invalid'].map(k=>[k,0]));
 const observation={phase:'observe',...counts,requests:3,body_error:'WB_PRODUCTS_UNVERIFIED',route_kind:'legacy_search',mime_kind:'text',url:'PRIVATE_URL',cookie:'PRIVATE_COOKIE'};
 await recordDiagnostic(storage,row({store:'wildberries',scope:'catalog',code:'WB_CAPTURE_TIMEOUT',wb_observation:observation}));
 const event=(await loadDiagnostics(storage))[0];
 assert.equal(event.wb_observation.requests,3);assert.equal(event.wb_observation.body_error,'WB_PRODUCTS_UNVERIFIED');
 assert.equal(event.wb_observation.route_kind,'legacy_search');assert.equal(event.wb_observation.mime_kind,'text');
 assert(!JSON.stringify(data).includes('PRIVATE_'));
 data[DIAGNOSTICS].events[0].wb_observation.route_kind='PRIVATE_ROUTE';
 assert.equal((await loadDiagnostics(storage))[0].wb_observation.route_kind,undefined);
 data[DIAGNOSTICS].events[0].wb_observation.extra='PRIVATE_SECRET';
 assert.equal((await loadDiagnostics(storage))[0].wb_observation,undefined);
});

test('export metadata accepts only an extension version and a known browser source', async () => {
  const {storage} = fixture();
  for (const version of ['0.9.2', '1', '1.2.3.4', '65535.0'])
    assert.equal((await buildDiagnostics(storage, {version, browserSource: 'profile'})).extension_version, version);
  for (const version of ['PRIVATE_VERSION', '1.2.3 PRIVATE', '01.2', '0', '0.0.0.0', '65536', '1.2.3.4.5', 1, undefined])
    await assert.rejects(buildDiagnostics(storage, {version, browserSource: 'profile'}), /DIAGNOSTICS_METADATA_INVALID/);
  await assert.rejects(buildDiagnostics(storage, {version: '0.9.2', browserSource: 'PRIVATE_PROFILE'}), /DIAGNOSTICS_METADATA_INVALID/);
});

test('catalog freshness diagnostic exports fixed reasons without page or clock data',async()=>{
 const {storage,data}=fixture();
 for(const code of ['BROWSER_CATALOG_DOCUMENT_CHANGED','BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED','BROWSER_CATALOG_CLOCK_INVALID']){
  await recordDiagnostic(storage,{store:'wildberries',scope:'catalog',browser_source:'incognito',
   code:'CATALOG_AUTO_RESULT',catalog_phase:'freshness',catalog_result:code,imported:false,
   origin:'PRIVATE_ORIGIN',age:'PRIVATE_CLOCK',url:'PRIVATE_URL'});
 }
 const log=await loadDiagnostics(storage);
 assert.equal(log.length,3);
 assert.deepEqual(log.map(e=>e.catalog_result),['BROWSER_CATALOG_DOCUMENT_CHANGED','BROWSER_CATALOG_DOCUMENT_AGE_EXCEEDED','BROWSER_CATALOG_CLOCK_INVALID']);
 assert.equal(JSON.stringify(data).includes('PRIVATE_'),false);
});

test('Lenta timeout evidence survives diagnostics with only bounded counters and fixed enums',async()=>{
 const {LENTA_COUNTS}=await import('../extensions/wb-session-capture/lenta-auto.mjs');
 const {storage,data}=fixture(),observation={phase:'observe',...Object.fromEntries(LENTA_COUNTS.map(k=>[k,0])),exact_posts:1,extra_early_matched:1,route_kind:'catalog_items',headers:{sessiontoken:'PRIVATE_TOKEN'},url:'PRIVATE_URL',requestId:'PRIVATE_ID'};
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_CAPTURE_TIMEOUT',lenta_observation:observation}));
 const events=await loadDiagnostics(storage);assert.equal(events[0].lenta_observation.extra_early_matched,1);assert.equal(events[0].lenta_observation.route_kind,'catalog_items');assert.ok(!JSON.stringify(data).includes('PRIVATE_'));
 for(const bad of [{...observation,phase:'PRIVATE_PHASE'},{...observation,exact_posts:10000},{...observation,extra_matched:-1}]){
  await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_CAPTURE_TIMEOUT',lenta_observation:bad}));
  assert.equal((await loadDiagnostics(storage)).at(-1).lenta_observation,undefined);
 }
});

test('reload diagnostics preserve old observations and export only finite new readiness fields',async()=>{
 const {LENTA_COUNTS}=await import('../extensions/wb-session-capture/lenta-auto.mjs'),{storage,data}=fixture();
 const base={phase:'input',...Object.fromEntries(LENTA_COUNTS.map(k=>[k,0]))};
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_DEBUGGER_UNAVAILABLE',lenta_observation:base}));
 assert.equal((await loadDiagnostics(storage))[0].lenta_observation.reload_phase,undefined);
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_DEBUGGER_UNAVAILABLE',lenta_observation:{...base,reload_requested:1,reload_loading:0,reload_complete:0,input_attempts:1,reload_phase:'requested',input_tab_status:'complete',error_kind:'frame_removed',wire_source:'response_headers',response_wire_headers:1,error:'PRIVATE_RAW'}}));
 const event=(await loadDiagnostics(storage)).at(-1);assert.equal(event.lenta_observation.error_kind,'frame_removed');assert.equal(event.lenta_observation.wire_source,'response_headers');assert.equal(event.lenta_observation.response_wire_headers,1);assert.equal(event.lenta_observation.reload_phase,'requested');assert.equal(event.lenta_observation.input_tab_status,'complete');assert(!JSON.stringify(data).includes('PRIVATE_RAW'));
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_DEBUGGER_UNAVAILABLE',lenta_observation:{...base,error_kind:'PRIVATE_ERROR',reload_phase:'PRIVATE_PHASE',input_attempts:10000}}));
 const rejected=(await loadDiagnostics(storage)).at(-1).lenta_observation;assert.equal(rejected.error_kind,undefined);assert.equal(rejected.reload_phase,undefined);assert.equal(rejected.input_attempts,undefined);
});

test('request-event header provenance remains explicitly nonwire in diagnostics',async()=>{
 const {LENTA_COUNTS}=await import('../extensions/wb-session-capture/lenta-auto.mjs'),{storage}=fixture();
 const base={phase:'body',...Object.fromEntries(LENTA_COUNTS.map(k=>[k,0])),header_source:'request_event',wire_verified:false,request_headers_missing:0};
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_RESPONSE_INVALID',lenta_observation:base}));const evidence=(await loadDiagnostics(storage)).at(-1).lenta_observation;
 assert.equal(evidence.header_source,'request_event');assert.equal(evidence.wire_verified,false);
 await recordDiagnostic(storage,row({store:'lenta',scope:'catalog',code:'LENTA_RESPONSE_INVALID',lenta_observation:{...base,wire_verified:true}}));assert.equal((await loadDiagnostics(storage)).at(-1).lenta_observation.header_source,undefined);
});

test('normal-profile catalogue results retain their actual source without admitting private fields',async()=>{
 const {storage,data}=fixture();
 for(const store of ['lamoda','wildberries'])await recordDiagnostic(storage,row({store,scope:'catalog',browser_source:'profile',
  code:'CATALOG_AUTO_RESULT',catalog_phase:'capture',catalog_result:'CHALLENGE_REQUIRED',imported:false,
  url:'PRIVATE_URL',headers:{Cookie:'PRIVATE_COOKIE'}}));
 const exported=await buildDiagnostics(storage,{version:'0.14.1',browserSource:'profile'});
 assert.equal(exported.events.length,2);assert(exported.events.every(e=>e.browser_source==='profile'));
 assert(exported.events.every(e=>e.catalog_result==='CHALLENGE_REQUIRED'&&e.imported===false));
 assert.equal(JSON.stringify(data).includes('PRIVATE_'),false);
});
test('WB debugger refusal retains only fixed phase and reason in diagnostic export',async()=>{
 const {storage,data}=fixture();const counts=Object.fromEntries(['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
  'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale','no_wire_cookie','paired','evicted','evicted_matched','body_invalid'].map(k=>[k,0]));
 await recordDiagnostic(storage,row({store:'wildberries',scope:'catalog',code:'WB_DEBUGGER_UNAVAILABLE',wb_observation:{phase:'lease',reason:'lease_rejected',...counts,raw:'PRIVATE_COOKIE'}}));
 const [event]=await loadDiagnostics(storage);assert.equal(event.wb_observation.phase,'lease');assert.equal(event.wb_observation.reason,'lease_rejected');
 assert(!JSON.stringify(data).includes('PRIVATE_COOKIE'));
 data[DIAGNOSTICS].events[0].wb_observation.reason='PRIVATE_TOKEN';assert.equal((await loadDiagnostics(storage))[0].wb_observation.reason,undefined);
});
test('WB lease rejection category is revalidated on storage and export',async()=>{
 const {storage,data}=fixture(),counts=Object.fromEntries(['requests','exact_requests','unknown_catalog','extra','extra_matched','matched','request_rejected',
 'response_ok','response_unpaired','finished','cached','http_other','mime_other','invalid_event','stale','no_wire_cookie','paired','evicted','evicted_matched','body_invalid'].map(k=>[k,0]));
 await recordDiagnostic(storage,row({store:'wildberries',scope:'catalog',code:'WB_DEBUGGER_UNAVAILABLE',wb_observation:{phase:'lease',reason:'lease_rejected',lease_reason:'owner_window',...counts}}));
 assert.equal((await loadDiagnostics(storage))[0].wb_observation.lease_reason,'owner_window');
 data[DIAGNOSTICS].events[0].wb_observation.lease_reason='PRIVATE_URL';assert.equal((await loadDiagnostics(storage))[0].wb_observation.lease_reason,undefined);
});
