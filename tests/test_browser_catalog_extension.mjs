import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {capture,send,projectCatalog,readReceipt,projectWbCatalog} from '../extensions/wb-session-capture/browser-catalog.mjs';

function mock(){
 const tab={id:7,windowId:3,incognito:true,url:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
 let evals=0;
 const result={query:'test',source_url:tab.url,browser_login_observed:true,
  items:[{id:'MP002XM12345',name:'Example',url:'https://www.lamoda.ru/p/mp002xm12345/',price_rub:'100'}]};
 const api={storage:{local:{get:async()=>({})}},extension:{inIncognitoContext:true},runtime:{sendMessage:async()=>({...tab})},
  devtools:{inspectedWindow:{tabId:7,eval:(expression,callback)=>{evals++;assert(!expression.includes('document.cookie'));assert(!expression.includes('localStorage'));callback(result,null);}}}};
 return {api,tab,result,evals:()=>evals};
}
test('capture binds explicit inspected Incognito tab and original clock',async()=>{
 const m=mock();const r=await capture(m.api,{now:()=>1234});
 assert.equal(r.captured_at,1234);assert.equal(r.context_id,'home');assert.equal(m.evals(),1);
 assert.deepEqual(Object.keys(r).sort(),['browser_login_observed','captured_at','capture_id','context_id','incognito','items','query','source_url','store','version'].sort());
});
test('reject crossed browser profiles and navigation before sending',async()=>{
 const m=mock();m.api.extension.inIncognitoContext=false;
 await assert.rejects(capture(m.api),/BROWSER_CATALOG_SEARCH_PAGE_REQUIRED/);assert.equal(m.evals(),0);
 m.api.extension.inIncognitoContext=true;let n=0;
 m.api.runtime.sendMessage=async()=>({...m.tab,url:++n===1?m.tab.url:'https://www.lamoda.ru/account/'});
 await assert.rejects(capture(m.api),/TAB_CHANGED/);
});
test('unknown native result is never automatically retried',async()=>{
 const m=mock(),s=await capture(m.api);let calls=0;
 m.api.runtime.sendNativeMessage=async(_,r)=>{if(r.operation==='catalog_guard_reserve')return {version:1,request_id:r.request_id,store:r.store,context_id:r.context_id,imported:false,live_verified:false,status:'prepared',ticket:'11111111-1111-4111-8111-111111111111',until:Date.now()/1000+90,identity:r.identity};calls++;throw Error('private provider text');};
 await assert.rejects(send(m.api,s),/^Error: SESSION_SYNC_OUTCOME_UNKNOWN$/);assert.equal(calls,1);
});
test('fixed DOM projection rejects account pages and explicit challenge',()=>{
 globalThis.location={href:'https://www.lamoda.ru/account/'};
 globalThis.document={title:'Lamoda'};
 assert.equal(projectCatalog().error,'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');
 globalThis.location.href='https://www.lamoda.ru/catalogsearch/result/?q=test';
 globalThis.document.title='Пройдите проверку';
 assert.equal(projectCatalog().error,'CHALLENGE_REQUIRED');
 delete globalThis.location;delete globalThis.document;
});

test('rendered search grid binds SKU and current price; recommendations stay outside',()=>{
 globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
 function card(id,{ambiguous=false}={}){
  const anchors=[{href:`https://www.lamoda.ru/p/${id.toLowerCase()}/example/`,textContent:'Example'}];
  if(ambiguous)anchors.push({href:'https://www.lamoda.ru/p/mp002xm99999/other/'});
  return {getClientRects:()=>[{}],getAttribute:()=>id,querySelectorAll:()=>anchors,
   querySelector:s=>s.includes('product-name')?{textContent:'Футболка'}:
    s.includes('brand-name')?{textContent:'Example'}:s.includes('price-new')?{textContent:'1 000 ₽'}:
    s.includes('price-single')?{textContent:'9 000 ₽'}:null};
 }
 const cards=[card('MP002XM12345'),card('MP002XM11111',{ambiguous:true})];
 globalThis.document={title:'Lamoda',querySelector:s=>s.startsWith('.x-catalog')?{querySelectorAll:()=>cards}:null,
  querySelectorAll:()=>[]};
 const result=projectCatalog();
 assert.equal(result.items.length,1);assert.equal(result.items[0].id,'MP002XM12345');
 assert.equal(result.items[0].name,'Example Футболка');assert.equal(result.items[0].price_rub,'1000');
 globalThis.location.href+='&oirutpspca=PRIVATE_PROOF&oirutpspsc=PRIVATE_PROOF&oirutpspid=PRIVATE_PROOF';
 const verified=projectCatalog();
 assert.equal(verified.items.length,1);
 assert.equal(verified.source_url,'https://www.lamoda.ru/catalogsearch/result/?q=test');
 assert(!JSON.stringify(verified).includes('PRIVATE_PROOF'));
 for(const suffix of ['&brand=unknown','&oirutpspid=duplicate']){
  const original=globalThis.location.href;
  globalThis.location.href+=suffix;
  assert.equal(projectCatalog().error,'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');
  globalThis.location.href=original;
 }
 delete globalThis.location;delete globalThis.document;
});

test('page cannot return a different query than the browser tab metadata',async()=>{
 const m=mock();m.result.query='private-other';m.result.source_url='https://www.lamoda.ru/catalogsearch/result/?q=private-other';
 await assert.rejects(capture(m.api),/BROWSER_CATALOG_QUERY_MISMATCH/);
});

test('browser photos come only from the identified product card and strict public Lamoda CDN',()=>{
 globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
 const good='https://a.lmcdn.ru/img600x866/M/P/MP002XM12345_1.jpg';
 const card={getClientRects:()=>[{}],getAttribute:()=>null,
  querySelectorAll:selector=>selector==='img'?[{currentSrc:good,src:'https://evil.test/fallback.jpg'},
   {src:good},{src:'https://evil.test/x.jpg'},{src:'https://a.lmcdn.ru/x.jpg?private=token'},
   {src:'https://a.lmcdn.ru:443/x.jpg'},{src:'https://a.lmcdn.ru/%2e/x.jpg'}]:
   [{href:'https://www.lamoda.ru/p/mp002xm12345/'}],
  querySelector:selector=>selector.includes('product-name')?{textContent:'Example'}:null};
 globalThis.document={title:'Lamoda',querySelector:()=>({querySelectorAll:()=>[card]}),querySelectorAll:()=>[]};
 try{assert.deepEqual(projectCatalog().items[0].images,[good]);}
 finally{delete globalThis.location;delete globalThis.document;}
});

test('metadata broker accepts only paired extension and exact Incognito search tab',async()=>{
 const source=await readFile(new URL('../extensions/wb-session-capture/catalog-background.mjs',import.meta.url),'utf8');
 let listener;const tab={id:7,windowId:2,incognito:true,url:'https://www.lamoda.ru/catalogsearch/result/?q=test',title:'private title'};
 vm.runInNewContext(source.replace(/^import[^\n]*\n/gm,''),{registerServerProbes:()=>{},registerWatchdog:()=>{},registerAutoRefresh:()=>{},registerLavkaAuto:()=>{},registerStoreAuto:()=>{},registerCatalogWorker:()=>{},URL,chrome:{extension:{inIncognitoContext:true},runtime:{id:'paired',onMessage:{addListener:f=>listener=f}},tabs:{get:async()=>tab}}});
 let responses=0;
 assert.equal(listener({operation:'arbitrary'}, {id:'paired'},()=>responses++),undefined);
 assert.equal(listener({operation:'lamoda_catalog_tab',tabId:7},{id:'foreign'},()=>responses++),undefined);
 assert.equal(responses,0);
 const ask=()=>new Promise(resolve=>listener({operation:'lamoda_catalog_tab',tabId:7},{id:'paired'},resolve));
 const allowed=await ask();assert.deepEqual(Object.keys(allowed).sort(),['id','incognito','url','windowId']);
 tab.url+='&oirutpspca=proof-a&oirutpspsc=proof-b&oirutpspid=proof-c';
 assert.equal((await ask()).url,tab.url);
 for(const suffix of ['&brand=123','&oirutpspid=duplicate']){
  const saved=tab.url;tab.url+=suffix;assert.ok((await ask()).error);tab.url=saved;
 }
 tab.incognito=false;assert.ok((await ask()).error);
 tab.incognito=true;tab.url='https://www.lamoda.ru/account/';assert.ok((await ask()).error);
 const history=()=>new Promise(resolve=>listener({operation:'lavka_history_tab',tabId:7},{id:'paired'},resolve));
 assert.ok((await history()).error);
 tab.url='https://lavka.yandex.ru/history';
 assert.equal((await history()).url,tab.url);
 for(const url of ['https://lavka.yandex.ru/history?account=other','https://lavka.yandex.ru/history#x',
  'https://lavka.yandex.ru/history/','https://evil.test/history']){
  tab.url=url;assert.ok((await history()).error);
 }
 tab.url='https://lavka.yandex.ru/history';tab.incognito=false;assert.ok((await history()).error);
 const wb=()=>new Promise(resolve=>listener({operation:'wb_history_tab',tabId:7},{id:'paired'},resolve));
 tab.incognito=true;
 for(const host of ['wildberries.ru','www.wildberries.ru']){
  tab.url=`https://${host}/lk/myorders/archive`;assert.equal((await wb()).url,tab.url);
 }
 for(const url of ['https://wildberries.ru/lk/myorders/archive?buyer=other',
  'https://wildberries.ru/lk/myorders/delivery','https://wildberries.ru.evil.test/lk/myorders/archive']){
  tab.url=url;assert.ok((await wb()).error);
 }
 tab.url='https://wildberries.ru/lk/myorders/archive';tab.incognito=false;assert.ok((await wb()).error);
});

test('unknown receipt keeps capture id visible; confirmed success permits a new capture',async()=>{
 const source=(await readFile(new URL('../extensions/wb-session-capture/browser-catalog-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 for(const succeeds of [false,true]){
  const button={disabled:false},status={textContent:''},context={value:'home'};
  vm.runInNewContext(source,{chrome:{},reconcileGuard:async()=>{},document:{querySelector:s=>s==='#capture-lamoda-catalog'?button:s==='#lamoda-catalog-result'?status:context},
   capture:async()=>({capture_id:'fixed-capture'}),send:async()=>{if(!succeeds)throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');return {items:3,capture_id:'fixed-capture'};}});
  await button.onclick();assert.match(status.textContent,/fixed-capture/);assert.equal(button.disabled,!succeeds);
 }
});

// Observed in Lamoda R-2026.11.02: catalogue root and card classes changed.
test('current Lamoda grid is scoped to catalog-main and preserves card identity',()=>{
 globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
 const card={getClientRects:()=>[{}],getAttribute:()=>null,
  querySelectorAll:()=>[{href:'https://www.lamoda.ru/p/mp002xm0rsqt/clothes-omsa-futbolki-sht/'}],
  querySelector:s=>s.includes('product-name')?{textContent:'Футболки 3 шт.'}:
   s.includes('brand-name')?{textContent:'Omsa'}:s.includes('price-new')?{textContent:'1 961 ₽'}:null};
 globalThis.document={title:'Lamoda',querySelector:s=>s.includes('#catalog-main .grid__catalog')?
  {querySelectorAll:s=>s.includes('.x-product-card__card')?[card]:[]}:null,querySelectorAll:()=>[]};
 const result=projectCatalog();assert.equal(result.items?.length,1);
 assert.equal(result.items[0].name,'Omsa Футболки 3 шт.');assert.equal(result.items[0].price_rub,'1961');
 delete globalThis.location;delete globalThis.document;
});
test('receipt lookup verifies original identity and rejects absence or altered evidence',async()=>{
 const pending={context:'home',capture_id:'11111111-1111-4111-8111-111111111111',captured_at:1000};
 for(const change of [null,r=>r.capture_id='other',r=>r.context_id='other',r=>r.valid_until++,
  r=>r.snapshot_sha256=['a'.repeat(64)],r=>r.items=true,r=>r.extra='PRIVATE',r=>r.imported=false]){
 let calls=0;
 const api={runtime:{sendNativeMessage:async(host,m)=>{
 calls++;assert.equal(m.operation,'browser_catalog_receipt');assert.equal(m.capture_id,pending.capture_id);
 assert(!('snapshot' in m));
 const r={version:1,request_id:m.request_id,store:'lamoda',imported:true,live_verified:false,
 context_id:pending.context,capture_id:pending.capture_id,captured_at:1000,valid_until:1600,items:2,snapshot_sha256:'a'.repeat(64)};
 if(change)change(r);return r;
 }}};
 if(change)await assert.rejects(readReceipt(api,pending),/RECEIPT_UNCONFIRMED/);
 else{const r=await readReceipt(api,pending);assert.equal(r.valid_until,1600);}
 assert.equal(calls,1);
 }
});
test('WB projection keeps exact card identity, public photos and unknown mixed price',()=>{
 globalThis.location={href:'https://www.wildberries.ru/catalog/0/search.aspx?search=test'};
 const card={getClientRects:()=>[{}],querySelectorAll:s=>s==='img'?
 [{src:'https://basket-27.wbbasket.ru/vol5063/part506304/506304244/images/c516x688/1.webp'},
  {src:'https://evil.test/private.jpg'}]:[{href:'https://www.wildberries.ru/catalog/506304244/detail.aspx'}],
 querySelector:()=>({textContent:'Brand / Example Shirt'})};
 globalThis.document={title:'Wildberries',querySelector:s=>s.includes('#catalog')?{querySelectorAll:()=>[card]}:null};
 try{
 const r=projectWbCatalog();assert.equal(r.items.length,1);assert.equal(r.items[0].id,'506304244');
 assert.equal(r.items[0].price_rub,null);assert.equal(r.items[0].images.length,1);assert.equal(r.browser_login_observed,false);
 globalThis.location.href+='&sort=popular';assert.equal(projectWbCatalog().error,'BROWSER_CATALOG_SEARCH_PAGE_REQUIRED');
 globalThis.location.href='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
 globalThis.document.title='Browser Challenge';assert.equal(projectWbCatalog().error,'CHALLENGE_REQUIRED');
 }finally{delete globalThis.location;delete globalThis.document;}
});
test('WB capture and send bind explicit store and choose only its native opcode',async()=>{
 const m=mock();m.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
 m.result.source_url=m.tab.url;m.result.items[0]={id:'506304244',name:'Example',url:'https://www.wildberries.ru/catalog/506304244/detail.aspx',price_rub:null};
 m.api.runtime.sendMessage=async request=>{assert.equal(request.operation,'wb_catalog_tab');return {...m.tab};};
 const s=await capture(m.api,{store:'wildberries'});assert.equal(s.store,'wildberries');
 m.api.runtime.sendNativeMessage=async(_,r)=>{
 if(r.operation==='catalog_guard_reserve')return {version:1,request_id:r.request_id,store:r.store,context_id:r.context_id,imported:false,live_verified:false,status:'prepared',ticket:'11111111-1111-4111-8111-111111111111',until:Date.now()/1000+90,identity:{captured_at:r.identity.captured_at,capture_id:r.identity.capture_id}};
 assert.equal(r.operation,'catalog_guard_import');return {version:1,request_id:r.request_id,imported:true,
 store:'wildberries',context_id:'home',capture_id:s.capture_id,captured_at:s.captured_at,valid_until:s.captured_at+600,
 snapshot_sha256:'a'.repeat(64),items:1,live_verified:false};
 };
 assert.equal((await send(m.api,s)).store,'wildberries');
});
test('WB uses observed public image fallback and explicitly labelled wallet price only',()=>{
 globalThis.location={href:'https://www.wildberries.ru/catalog/0/search.aspx?search=test'};
 let labelled=true;
 const card={getClientRects:()=>[{}],querySelectorAll:s=>s==='img'?
 [{src:'https://spb-basket-cdn-06.geobasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2',
 getAttribute:()=> 'https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2'},
 {src:'https://basket-15.wbbasket.ru/vol2403/part240385/999999999/images/c516x688/1.webp?picsUpdate=2'}]:
 [{href:'https://www.wildberries.ru/catalog/240385498/detail.aspx'}],
 querySelector:s=>s.includes('h2')?{textContent:'ТВОЕ/Футболка'}:s.includes('product-card-price')?
 {textContent:labelled?'388 ₽ 1 399 ₽ с\u00a0WB\u00a0Кошельком':'388 ₽ 1 399 ₽',querySelector:()=>({textContent:'388\u00a0₽'})}:null};
 globalThis.document={title:'WB',querySelector:()=>({querySelectorAll:()=>[card]})};
 try{
 let r=projectWbCatalog().items[0];assert.equal(r.price_rub,'388');assert.equal(r.price_basis,'wb_wallet');
 assert.deepEqual(r.images,['https://basket-15.wbbasket.ru/vol2403/part240385/240385498/images/c516x688/1.webp?picsUpdate=2']);
 labelled=false;r=projectWbCatalog().items[0];assert.equal(r.price_rub,null);assert(!('price_basis' in r));
 }finally{delete globalThis.location;delete globalThis.document;}
});

test('normal-profile capture records the actual profile and rejects a crossed profile before evaluation',async()=>{
 for(const store of ['lamoda','wildberries']){
  const m=mock();m.api.extension.inIncognitoContext=false;m.tab.incognito=false;
  if(store==='wildberries'){
   m.tab.url='https://www.wildberries.ru/catalog/0/search.aspx?search=test';
   m.result.source_url=m.tab.url;
  }
  const result=await capture(m.api,{store,now:()=>1234});
  assert.equal(result.incognito,false);assert.equal(result.captured_at,1234);
  assert.equal(result.store,store);assert.equal(m.evals(),1);
  m.tab.incognito=true;
  await assert.rejects(capture(m.api,{store}),/BROWSER_CATALOG_SEARCH_PAGE_REQUIRED/);
  assert.equal(m.evals(),1);
 }
});
test('profile replacement after evaluation cannot be imported',async()=>{
 const m=mock();m.api.extension.inIncognitoContext=false;m.tab.incognito=false;
 let n=0;m.api.runtime.sendMessage=async()=>({...m.tab,incognito:++n>1});
 await assert.rejects(capture(m.api),/TAB_CHANGED/);assert.equal(m.evals(),1);
});

test('normal-profile metadata broker exposes only its same-profile catalogue and keeps histories Incognito-only',async()=>{
 const source=await readFile(new URL('../extensions/wb-session-capture/catalog-background.mjs',import.meta.url),'utf8');
 const extension={inIncognitoContext:false};let listener;
 const tab={id:7,windowId:2,incognito:false,url:'https://www.lamoda.ru/catalogsearch/result/?q=test',title:'private title'};
 vm.runInNewContext(source.replace(/^import[^\n]*\n/gm,''),{registerServerProbes:()=>{},registerWatchdog:()=>{},registerAutoRefresh:()=>{},registerLavkaAuto:()=>{},registerStoreAuto:()=>{},registerCatalogWorker:()=>{},URL,
  chrome:{extension,runtime:{id:'paired',onMessage:{addListener:f=>listener=f}},tabs:{get:async()=>({...tab})}}});
 const ask=operation=>new Promise(resolve=>listener({operation,tabId:7},{id:'paired'},resolve));
 for(const [operation,url] of [
  ['lamoda_catalog_tab','https://www.lamoda.ru/catalogsearch/result/?q=test'],
  ['wb_catalog_tab','https://www.wildberries.ru/catalog/0/search.aspx?search=test']]){
  tab.url=url;const result=await ask(operation);
  assert.equal(result.incognito,false);assert.equal(result.url,url);
  assert.deepEqual(Object.keys(result).sort(),['id','incognito','url','windowId']);
  tab.incognito=true;assert.ok((await ask(operation)).error);tab.incognito=false;
 }
 for(const [operation,url] of [['lavka_history_tab','https://lavka.yandex.ru/history'],['wb_history_tab','https://www.wildberries.ru/lk/myorders/archive']]){
  tab.url=url;
  for(const incognito of [false,true]){tab.incognito=incognito;assert.ok((await ask(operation)).error);}
 }
 tab.incognito=false;tab.url='https://www.lamoda.ru/catalogsearch/result/?q=test';
 extension.inIncognitoContext=undefined;assert.ok((await ask('lamoda_catalog_tab')).error);
});
test('capture rejects absent or non-boolean extension profile before reading a page',async()=>{
 for(const incognito of [undefined,null,0,1,'false']){
  const m=mock();m.api.extension.inIncognitoContext=incognito;
  await assert.rejects(capture(m.api),/BROWSER_CATALOG_DEVTOOLS_REQUIRED/);assert.equal(m.evals(),0);
 }
});
test('manual unknown import remains fenced after panel recreation',async()=>{
 const source=(await readFile(new URL('../extensions/wb-session-capture/browser-catalog-ui.mjs',import.meta.url),'utf8')).replace(/^import[^\n]*\n/,'');
 let sends=0;const shared={};
 const make=()=>{
  const button={disabled:false},status={textContent:''},context={value:'home'};
  vm.runInNewContext(source,{chrome:{storage:{local:shared}},reconcileGuard:async()=>{if(shared.pending)throw Error('BROWSER_CATALOG_FENCE_PENDING');},document:{querySelector:s=>s==='#capture-lamoda-catalog'?button:s==='#lamoda-catalog-result'?status:context},
   capture:async()=>({capture_id:'fixed-capture'}),send:async()=>{sends++;shared.pending=true;throw Error('SESSION_SYNC_OUTCOME_UNKNOWN');}});
  return button;
 };
 await make().onclick();await make().onclick();
 assert.equal(sends,1,'lost manual reply must remain fenced after panel recreation');
});
test('capture accepts an explicit fixed page adapter and retains binding checks',async()=>{
 const m=mock();delete m.api.devtools;let projected=0,reads=0;
 const result=await capture(m.api,{store:'lamoda',now:()=>1234,readTab:async()=>{reads++;return {...m.tab};},project:async fn=>{projected++;assert.equal(fn,projectCatalog);return m.result;}});
 assert.equal(result.capture_id.length,36);assert.equal(reads,2);assert.equal(projected,1);
 await assert.rejects(capture(m.api,{readTab:async()=>m.tab}),/BROWSER_CATALOG_DEVTOOLS_REQUIRED/);
 let count=0;await assert.rejects(capture(m.api,{readTab:async()=>({...m.tab,windowId:++count}),project:async()=>m.result}),/TAB_CHANGED/);
});
test('guarded sender never imports after lost reservation acknowledgement or user stop',async()=>{
 for(const outcome of ['lost','stop']){
  const m=mock(),snapshot=await capture(m.api);let imports=0;
  m.api.runtime.sendNativeMessage=async(_,r)=>{
   if(r.operation==='catalog_guard_import'){imports++;throw Error('must not dispatch');}
   assert.equal(r.operation,'catalog_guard_reserve');
   if(outcome==='lost')throw Error('PRIVATE');
   return {version:1,request_id:r.request_id,store:r.store,context_id:r.context_id,imported:false,live_verified:false,
    status:'prepared',ticket:'11111111-1111-4111-8111-111111111111',until:Date.now()/1000+90,identity:r.identity};
  };
  await assert.rejects(send(m.api,snapshot,{mayDispatch:()=>outcome!=='stop'}),outcome==='stop'?/CANCELLED/:/BROWSER_CATALOG_FENCE_UNAVAILABLE/);
  assert.equal(imports,0);
 }
});
test('legacy markers from all tabs reach the native guard without raw storage contents',async()=>{
 const m=mock(),snapshot=await capture(m.api);let observed;
 m.api.storage.local.get=async()=>({'lamodaCatalogAutoPending:3':{context:'home',capture_id:'11111111-1111-4111-8111-111111111111',captured_at:1000,private:'PRIVATE'},
  'lamodaCatalogAutoPending:4':{context:'other',capture_id:'22222222-2222-4222-8222-222222222222',captured_at:1000}});
 m.api.runtime.sendNativeMessage=async(_,r)=>{observed=r;return {version:1,request_id:r.request_id,store:r.store,context_id:r.context_id,imported:false,live_verified:false,error:'BROWSER_CATALOG_FENCE_PENDING'};};
 await assert.rejects(send(m.api,snapshot),/BROWSER_CATALOG_FENCE_PENDING/);
 assert.deepEqual(observed.legacy,[{capture_id:'11111111-1111-4111-8111-111111111111',captured_at:1000}]);assert(!JSON.stringify(observed).includes('PRIVATE'));
});
test('old native host cannot silently downgrade guarded catalog transfer',async()=>{
 const m=mock(),snapshot=await capture(m.api);let attempts=0;
 m.api.runtime.sendNativeMessage=async()=>{attempts++;return {version:1,imported:false,live_verified:false,error:'WB_NATIVE_INPUT_INVALID'};};
 await assert.rejects(send(m.api,snapshot),/BROWSER_CATALOG_FENCE_UNAVAILABLE/);assert.equal(attempts,1);
});

test('Lamoda dormant challenge placeholders retain the bounded hydration classification',()=>{
 const previous={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 try{
  globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
  for(const grid of [false,true])for(const condition of ['hidden','display-none','visibility-hidden','visibility-collapse','zero-area','transparent','visible']){
   const node={hidden:condition==='hidden',getClientRects:()=>[{width:condition==='zero-area'?0:100,height:100}]};
   globalThis.getComputedStyle=()=>({display:condition==='display-none'?'none':'block',visibility:condition==='visibility-hidden'?'hidden':condition==='visibility-collapse'?'collapse':'visible',opacity:condition==='transparent'?'0':'1'});
   globalThis.document={title:'Футболки — Lamoda',querySelector:()=>grid?{querySelectorAll:()=>[]}:null,
    querySelectorAll:selector=>selector==='js-challenge-loader'?[node]:[]};
   assert.equal(projectCatalog().error,condition==='visible'?'BROWSER_CATALOG_CHECK_PENDING':grid?'BROWSER_CATALOG_PRODUCTS_MISSING':'BROWSER_CATALOG_LAYOUT_UNSUPPORTED',`${condition}, grid=${grid}`);
   globalThis.document.title='Пройдите проверку';
   assert.equal(projectCatalog().error,'CHALLENGE_REQUIRED','explicit challenge title must remain authoritative');
  }
 }finally{
  for(const [key,value] of Object.entries(previous)){if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
 }
});
test('only a visible automatic loader is pending; a manual CAPTCHA remains terminal',()=>{
 const previous={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 try{
  globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
  const node={hidden:false,getClientRects:()=>[{width:100,height:100}]};let manual=false;
  globalThis.getComputedStyle=()=>({display:'block',visibility:'visible',opacity:'1'});
  globalThis.document={title:'Just a moment',querySelector:()=>null,
   querySelectorAll:s=>s==='js-challenge-loader'?[node]:manual?[node]:[]};
  assert.equal(projectCatalog().error,'BROWSER_CATALOG_CHECK_PENDING');
  manual=true;assert.equal(projectCatalog().error,'CHALLENGE_REQUIRED');
  globalThis.document.title='CAPTCHA';assert.equal(projectCatalog().error,'CHALLENGE_REQUIRED');
 }finally{for(const[k,v]of Object.entries(previous)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
});
test('pending automatic projection is never returned as a snapshot',async()=>{
 const m=mock();m.result.error='BROWSER_CATALOG_CHECK_PENDING';
 await assert.rejects(capture(m.api),/^Error: BROWSER_CATALOG_CHECK_PENDING$/);
});
test('dormant manual placeholders do not stop an automatic loader',()=>{
 const previous={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 try{
  globalThis.location={href:'https://www.lamoda.ru/catalogsearch/result/?q=test'};
  const loader={hidden:false,getClientRects:()=>[{width:100,height:100}]};
  for(const condition of ['hidden','display-none','visibility-hidden','visibility-collapse','zero-area','transparent']){
   const manual={hidden:condition==='hidden',getClientRects:()=>[{width:condition==='zero-area'?0:100,height:100}]};
   globalThis.getComputedStyle=node=>({display:node===manual&&condition==='display-none'?'none':'block',
    visibility:node===manual&&condition==='visibility-hidden'?'hidden':node===manual&&condition==='visibility-collapse'?'collapse':'visible',
    opacity:node===manual&&condition==='transparent'?'0':'1'});
   globalThis.document={title:'Lamoda',querySelector:()=>null,querySelectorAll:s=>s==='js-challenge-loader'?[loader]:[manual]};
   assert.equal(projectCatalog().error,'BROWSER_CATALOG_CHECK_PENDING',condition);
  }
 }finally{for(const[k,v]of Object.entries(previous)){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}}
});
