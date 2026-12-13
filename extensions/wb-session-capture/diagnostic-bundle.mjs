/** Schema-filtered diagnostic bundle. No credentials, arbitrary logs or merchant calls. */
import {safeEvent as safeBrowserEvent} from './oneclick-diagnostics.mjs';
import {safeTimerJournal} from './timer-diagnostics.mjs';
import {safeImportCode} from './native-bridge.mjs';
const HOSTS=new Set(["www.ozon.ru","id.yandex.ru","lavka.yandex.ru","other","passport.yandex.com","passport.yandex.ru","smartcaptcha.yandexcloud.net","yandex.ru"]);
const SEGMENTS=new Set(["composer-api.bx","entrypoint-api.bx","page","json","modal","addressbook","address","api","auth","authorize","captcha","cart","catalog","category","checkcaptcha","geo","geocode","good","grocery","history","lavka","list","login","order-log","orders","passport","product","providers","retrieve","search","service-info","showcaptcha","smartcaptcha","startup","submit","suggest-geocode-location","suggest-search","supermarket","update","v1","v2","v3","v4"]);
const COMPONENTS=new Set(["ozon_http","fashion_http","addressed_http","account_http","lavka_redirect","native","runtime_control","store_gate"]);
const EVENTS=new Set(["response_refused","http_response","control_result","cooldown_blocked","cooldown_started","native_result","redirect"]);
const STORES=new Set(["aliexpress","all","dixy","kuper","lamoda","lavka","lenta","magnit","ozon","ozon_fresh","perekrestok","pyaterochka","samokat","unknown","wildberries"]);
const OPERATIONS=new Set(["browser_catalog_receipt","import_wb_browser_catalog","wb_browser_catalog_receipt","dixy_refresh_tick","point","store","search","card","sizes","reviews","browser_refresh","history_browser_bind","history_browser_import","history_browser_prepare","history_browser_receipt","import_browser_catalog","import_store","import_wb","refresh_status","reset_cooldown","restart_mcp","unknown"]);
const CODES=new Set(["ACCOUNT_ACCESS_BLOCKED","ACCOUNT_COOLDOWN","CHALLENGE","CHALLENGE_REQUIRED","CONTROL_BUSY","CONTROL_CONFIG_INVALID","CONTROL_FAILED","CONTROL_NOT_CONFIGURED","CONTROL_OUTCOME_UNKNOWN","COOLDOWN_RESET_SCHEDULED","FAILED","FOLLOW","LAVKA_REDIRECT_DENIED","LAVKA_REDIRECT_LIMIT","LAVKA_REDIRECT_LOOP","LAVKA_REDIRECT_MISSING_LOCATION","LAVKA_REDIRECT_UNSUPPORTED","LAVKA_REDIRECT_WRITE_DENIED","MCP_RESTARTED","NATIVE_IMPORT_CHECK_FAILED","NATIVE_IMPORT_OUTCOME_UNKNOWN","NATIVE_IMPORT_REJECTED","NATIVE_REQUEST_INVALID","SESSION_IMPORT_BUSY","SESSION_IMPORT_REJECTED","SESSION_REAUTH_REQUIRED","SESSION_SYNC_OUTCOME_UNKNOWN","SESSION_TARGET_INVALID","STORE_COOLDOWN","SUCCESS","UNKNOWN","WB_NATIVE_INPUT_INVALID","WB_NATIVE_INVALID_RECEIPT","WB_NATIVE_INVALID_REQUEST","WB_NATIVE_MESSAGE_INVALID","WB_NATIVE_MESSAGE_SIZE","WB_SYNC_OUTCOME_UNKNOWN"]);
CODES.add('INVALID_PRODUCT');
CODES.add('SESSION_IDENTITY_CHANGED');
for(const code of ('DIXY_AUTO_BUSY DIXY_AUTO_FAILED DIXY_AUTO_POLICY_INVALID DIXY_AUTO_SESSION_INVALID '+
 'DIXY_CONTROL_BUSY DIXY_CONTROL_INVALID DIXY_CONTROL_RECOVERY_REQUIRED DIXY_RECOVERY_REQUIRED '+
 'DIXY_REFRESH_BUSY DIXY_REFRESH_FAILED DIXY_REFRESH_OUTCOME_UNKNOWN DIXY_REFRESH_UNFINISHED DIXY_REFRESH_REQUEST_ID_REQUIRED '+
 'DIXY_REFRESH_ACTIVE_CONTEXT_CHANGED DIXY_REFRESH_POLICY_CHANGED DIXY_REFRESH_POLICY_INVALID '+
 'DIXY_REFRESH_ADDRESS_NOT_APPROVED DIXY_REFRESH_STATE_INVALID DIXY_REFRESH_IDENTITY_MISMATCH '+
 'DIXY_REFRESH_NOT_VERIFIED DIXY_REFRESH_NOT_FRESH_GUEST DIXY_REFRESH_NO_PRODUCTS DIXY_REFRESH_STORE_UNVERIFIED '+
 'DIXY_CATALOG_DEPOT_MISMATCH DIXY_DELIVERY_MODE_UNVERIFIED DIXY_PRICE_SCHEMA_CHANGED '+
 'DIXY_PRODUCT_SCHEMA_CHANGED DIXY_SEARCH_SCHEMA_CHANGED DIXY_SELECTED_ADDRESS_UNVERIFIED '+
 'HTTP_ONLY_BLOCKED HTTP_REQUEST_FAILED INVALID_JSON INVALID_RESPONSE_ENCODING '+
 'REQUEST_BUDGET_EXCEEDED RESPONSE_TOO_LARGE SESSION_CHANGED_RECONNECT_CONTEXT').split(' '))CODES.add(code);
for(const code of ['BROWSER_CATALOG_FENCE_PENDING','BROWSER_CATALOG_FENCE_UNAVAILABLE','BROWSER_CATALOG_GUARD_REQUIRED','GUARD_PREPARED','FENCE_CLEAR'])CODES.add(code);
for(const operation of ['catalog_guard_reserve','catalog_guard_import','catalog_guard_reconcile'])OPERATIONS.add(operation);
OPERATIONS.add('probe_store');
for(const store of ['kuper','samokat','perekrestok','pyaterochka','lenta'])for(const operation of [`import_${store}_browser_catalog`,`${store}_browser_catalog_receipt`])OPERATIONS.add(operation);
CODES.add('BROWSER_CATALOG_RECEIPT_UNCONFIRMED');CODES.add('BROWSER_CATALOG_INVALID');
for(const code of ('PROBE_OK PROBE_UNSUPPORTED PROBE_INVALID_REQUEST PROBE_CONFIG_INVALID PROBE_CONFIG_REQUIRED '+
 'PROBE_BUSY PROBE_RATE_LIMITED PROBE_TIMEOUT PROBE_REPLY_INVALID PROBE_FAILED SESSION_MISSING SESSION_EXPIRED '+
 'SESSION_CHANGED_DURING_PROBE SESSION_REAUTH_REQUIRED CHALLENGE_REQUIRED ACCESS_BLOCKED STORE_COOLDOWN '+
 'UPSTREAM_ERROR SESSION_INVALID DEPENDENCY_MISSING').split(' '))CODES.add(code);
for(let n=100;n<600;n++)CODES.add(`HTTP_${n}`);
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STATUSES=new Set(['ok','partial','missing','busy','unavailable','timeout','invalid']);
const REASONS=new Set(['LOG_MISSING','LOG_UNAVAILABLE','LOG_BUSY','TARGET_NOT_CONFIGURED_OR_INVALID',
  'REMOTE_TIMEOUT','REMOTE_COMMAND_FAILED','REMOTE_REPLY_INVALID']);
const QUERY_KEYS=new Set(('url __rr page_changed text from_global deny_category_prediction sorting '+
  'currency_price page brand seller delivery notcontain newfeatures category_was_predicted brand_was_predicted '+
  'miniapp category other').split(' '));
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const number=(x,max)=>Number.isSafeInteger(x)&&x>=0&&x<=max;
const member=(x,set,fallback)=>typeof x==='string'&&set.has(x)?x:fallback;
const missing=status=>({status,events:[],truncated:false,invalid_records:0});

function dixyOutcome(x){
 return x.component==='runtime_control'&&x.event==='control_result'&&x.store==='dixy'&&
   x.operation==='dixy_refresh_tick'&&['published','deferred','requires_action'].includes(x.outcome)?x.outcome:null;
}

function safeURL(x){
 if(!object(x))x={};
 let path=x.path;
 if(typeof path!=='string'||path.length>180||!path.startsWith('/')||
    path.split('/').some(p=>p!==''&&p!==':redacted'&&!SEGMENTS.has(p)))path='/:redacted';
 return {scheme:['https','http'].includes(x.scheme)?x.scheme:'other',host:member(x.host,HOSTS,'other'),path,
   query_present:x.query_present===true,fragment_present:x.fragment_present===true};
}
function safeEvent(x){
 if(!object(x)||!COMPONENTS.has(x.component)||!EVENTS.has(x.event)||!number(x.timestamp_ms,8640000000000000))return null;
 const row={timestamp_ms:x.timestamp_ms,component:x.component,event:x.event,store:member(x.store,STORES,'unknown'),
   code:safeImportCode(x.code)??member(x.code,CODES,'UNKNOWN')};
 if(typeof x.request_id==='string'&&UUID.test(x.request_id))row.request_id=x.request_id;
 for(const [key,max] of [['pid',2**32],['status',599],['hop',100],['seconds',86400],
   ['body_bytes',4*1024*1024],['elapsed_ms',120000],['ua_major',999]])if(number(x[key],max))row[key]=x[key];
 if(['GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS'].includes(x.method))row.method=x.method;
 if(Object.hasOwn(x,'operation'))row.operation=member(x.operation,OPERATIONS,'unknown');
 const outcome=dixyOutcome(x);if(outcome!==null)row.outcome=outcome;
 for(const key of ['ok','imported','auth_context_present','location_present'])if(Object.hasOwn(x,key)&&[true,false,null].includes(x[key]))row[key]=x[key];
 for(const key of ['body_kind','content_kind'])if(Object.hasOwn(x,key))
   row[key]=member(x[key],new Set(key==='body_kind'?['empty','json','html','other']:['json','html','other']),'other');
 if(row.component==='fashion_http'&&row.store==='aliexpress'&&row.event==='response_refused'&&row.code==='INVALID_PRODUCT'){
  row.ali_stage=member(x.ali_stage,new Set(['id','url']),'invalid');
  row.ali_value_type=member(x.ali_value_type,new Set(['str','int','float','bool','null','list','dict','other']),'other');
  row.ali_route_shape=member(x.ali_route_shape,new Set(['not_applicable','not_string','ali_prefixed','ali_numeric','ali_other_path','relative_prefixed','relative_numeric','relative_other','foreign_origin','invalid']),'invalid');
 }
 for(const key of ['source','target'])if(Object.hasOwn(x,key))row[key]=safeURL(x[key]);
 for(const key of ['source_params','target_params','changed_params','outer_changed_params'])
   if(Array.isArray(x[key])&&x[key].length<=32)row[key]=[...new Set(x[key].map(name=>member(name,QUERY_KEYS,'other')))].sort();
 return row;
}
function safeSource(x){
 if(!object(x)||!STATUSES.has(x.status)||!Array.isArray(x.events))throw Error('INVALID_SOURCE');
 const events=x.events.slice(-200).map(safeEvent).filter(Boolean);
 const invalid=(number(x.invalid_records,100000)?x.invalid_records:0)+Math.min(200,x.events.length)-events.length;
 const result={status:invalid&&x.status==='ok'?'partial':x.status,events,
   truncated:x.truncated===true||x.events.length>200,invalid_records:invalid};
 if(REASONS.has(x.reason))result.reason=x.reason;
 const m=x.metadata;
 if(object(m)&&m.diagnostics_schema===1){
   const meta={diagnostics_schema:1};
   if(typeof m.python==='string'&&/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(m.python))meta.python=m.python;
   if(['linux','darwin','win32','other'].includes(m.platform))meta.platform=m.platform;
   if(object(m.source_hashes))meta.source_hashes=Object.fromEntries(Object.entries(m.source_hashes).filter(([k,v])=>
     ['diagnostics.py','diagnostic_bundle.py','lavka_redirects.py','store_gate.py'].includes(k)&&typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)));
   result.metadata=meta;
 }
 return result;
}
function safeBrowser(x,safeError){
 if(!object(x)||x.format!=='localcart.oneclick.diagnostics'||x.version!==1||!Array.isArray(x.events)||
   typeof x.extension_version!=='string'||!/^\d{1,5}(?:\.\d{1,5}){0,3}$/.test(x.extension_version)||
   !['profile','incognito'].includes(x.browser_source))throw Error('INVALID_BROWSER_DIAGNOSTICS');
 const events=[];
 for(const e of x.events.slice(-100)){
   if(!object(e))continue;
   // Older exports omitted stage; normalize that derived field, then use the
   // same projector as stored oneclick diagnostics (including timer reasons).
   const row=safeBrowserEvent({...e,
     stage:['OPENING','CHECKING','CAPTURING','SENDING'].includes(e.code)?e.code:'RESULT',
     error_code:safeError(e.error_code)});
   if(!row)continue;
   events.push(row);
 }
 const invalid=Math.min(x.events.length,100)-events.length;
 const timer_log=x.timer_log===undefined?null:safeTimerJournal(x.timer_log);
 return {status:invalid?'partial':'ok',events,extension_version:x.extension_version,browser_source:x.browser_source,
   ...(timer_log?{timer_log}:{}),
   invalid_records:invalid,truncated:x.events.length>=100};
}
async function bounded(fn,ms){
 let timer;
 try{return await Promise.race([Promise.resolve().then(fn),new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Error('TIMEOUT')),ms);
 })]);}finally{clearTimeout(timer);}
}

export function analyzeBundle(sources){
 const windows={},server_failures=new Map();
 for(const [name,source] of Object.entries(sources)){
  const times=source.events.map(e=>e.timestamp_ms??e.timestamp).filter(x=>Number.isSafeInteger(x));
  windows[name]={events:source.events.length,first_at:times.length?Math.min(...times):null,
   last_at:times.length?Math.max(...times):null,truncated:source.truncated===true};
 }
 for(const e of sources.server.events){
  if(['SUCCESS','PROBE_OK','FOLLOW','HTTP_200','GUARD_PREPARED','FENCE_CLEAR'].includes(e.code)||e.ok===true||e.imported===true)continue;
  const outcome=dixyOutcome(e),key=[e.store,e.component,e.code,outcome??''].join('/');
  if(!server_failures.has(key))server_failures.set(key,{store:e.store,component:e.component,code:e.code,
   ...(outcome!==null?{outcome}:{}),count:0,last_at:0});
  const group=server_failures.get(key);group.count++;group.last_at=Math.max(group.last_at,e.timestamp_ms);
 }
 const browserIDs=new Set((sources.extension.timer_log?.events??[]).map(e=>e.request_id).filter(Boolean));
 const matches=name=>new Set(sources[name].events.filter(e=>browserIDs.has(e.request_id)).map(e=>e.request_id)).size;
 return {schema:1,basis:'retained_log_windows_not_current_health',source_windows:windows,
  timer_summary:sources.extension.timer_log?.summary??{scope:'retained_events_only',runs_observed:0,incidents:[]},
  native_success_with_unknown_legacy_code:sources.helper.events.filter(e=>e.code==='UNKNOWN'&&e.ok===true).length,
  request_correlation:{browser_request_ids:browserIDs.size,helper_matches:matches('helper'),server_matches:matches('server')},
  server_observations:[...server_failures.values()].sort((a,b)=>b.count-a.count||b.last_at-a.last_at)};
}

export async function collectBundle({loadBrowser,sendNative,safeBrowserError=()=>null,
    uuid=()=>crypto.randomUUID(),timeoutMs=25000,now=()=>new Date().toISOString()}){
 if(typeof loadBrowser!=='function'||typeof sendNative!=='function'||!Number.isFinite(timeoutMs)||timeoutMs<=0)
   throw Error('DIAGNOSTICS_ARGUMENT_INVALID');
 const request_id=uuid();
 if(typeof request_id!=='string'||!UUID.test(request_id))throw Error('DIAGNOSTICS_ARGUMENT_INVALID');
 const request={version:1,operation:'collect_diagnostics',request_id};
 const [extension,native]=await Promise.all([
   bounded(async()=>safeBrowser(await loadBrowser(),safeBrowserError),timeoutMs).catch(()=>missing('unavailable')),
   bounded(()=>sendNative(request),timeoutMs).then(reply=>{
     if(!object(reply)||reply.version!==1||reply.operation!=='collect_diagnostics')
       return {helper:missing('unsupported'),server:missing('unsupported')};
     if(reply.request_id!==request_id||reply.ok!==true||!['DIAGNOSTICS_COLLECTED','DIAGNOSTICS_PARTIAL'].includes(reply.code)||
       !object(reply.sources)||new TextEncoder().encode(JSON.stringify(reply)).length>600*1024)throw Error('INVALID');
     return {helper:safeSource(reply.sources.helper),server:safeSource(reply.sources.server)};
   }).catch(error=>{
     const status=error?.message==='TIMEOUT'?'timeout':error?.message==='INVALID'?'invalid':'unavailable';
     return {helper:missing(status),server:missing(status)};
   })
 ]);
 const sources={extension,...native};
 return {format:'localcart.diagnostics.bundle',version:1,generated_at:now(),request_id,
   complete:Object.values(sources).every(s=>s.status==='ok'&&!s.truncated)&&
     (!extension.timer_log||extension.timer_log.status==='ok'&&!extension.timer_log.truncated),sources,
   analysis:analyzeBundle(sources),
   limits:{extension_events:100,events_per_native_source:200,retained_server_events:500},
   exclusions:['cookies','authorization_headers','request_response_bodies','query_fragment_values',
     'dynamic_path_segments','raw_system_logs','delivery_addresses','account_history'],
   live_verified:false};
}
