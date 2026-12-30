import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP,tools} from '../extensions/resicart-browser-mcp/protocol.mjs';
const product=(store,id)=>({ozon:`https://www.ozon.ru/product/fixture-${id}/`,wildberries:`https://www.wildberries.ru/catalog/${id}/detail.aspx`,lamoda:`https://www.lamoda.ru/p/fixture${id}/shirt/`,lavka:`https://lavka.yandex.ru/good/fixture-${id}`,aliexpress:`https://aliexpress.ru/item/1005001234567${String(id).padStart(3,'0')}.html`})[store];
function fixture({store='ozon',documentId='doc1',size=30}={}){
 let nextID=1,time=1,doc=documentId,allowed=true,query='fixture',error=null,malformed=false,changed=false,changedPrice=false,reordered=false;const tabs=new Map(),scripts=[],navigations=[];
 const items=Array.from({length:size},(_,i)=>({url:product(store,i+1),name:'Product '+(i+1),price_text:'100 ₽'}));
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>allowed},tabs:{
  create:async o=>{const t={id:nextID++,url:o.url,status:'complete',incognito:false};tabs.set(t.id,t);navigations.push(o.url);return {...t};},
  get:async id=>{if(!tabs.has(id))throw Error(`No tab with id: ${id}.`);return {...tabs.get(id)};},
  update:async(id,o)=>{Object.assign(tabs.get(id),o);if(o.url)navigations.push(o.url);return {...tabs.get(id)};}
 },scripting:{executeScript:async o=>{scripts.push(o);const tab=tabs.get(o.target.tabId);
  if(o.func.name==='setLavkaQuery'){query=o.args[0].query;const page_url=tab.url;tab.url='https://lavka.yandex.ru/search?text='+encodeURIComponent(query);return [{frameId:0,result:{page_url,query,changed:true,before_signature:'old'}}];}
  if(malformed)return [];
  return [{frameId:0,...(doc?{documentId:doc}:{}),result:error?{error}:{page_url:tab.url,items:changed?[{...items[0],url:product(store,99)},...items.slice(1)]:reordered?[...items].reverse():changedPrice?items.map(row=>({...row,price_text:'200 ₽',image_url:'https://ir.ozone.ru/changed.jpg'})):items,...(store==='lavka'?{search_query:query,catalog_signature:'new'}:{})}}];
 }}};
 const a=new BrowserAdapter(api,[store],{clock:()=>time,sleep:async()=>{}});
 return {a,api,store,tabs,scripts,navigations,items,reload:()=>doc='doc2',change:()=>changed=true,changePrice:()=>changedPrice=true,reorder:()=>reordered=true,setError:value=>error=value,malform:()=>malformed=true,revoke:()=>allowed=false,advance:ms=>time+=ms,
  search:(limit=10)=>a.execute('search_browser_products',{store,query:'fixture',limit}),
  next:(cursor,extra={})=>a.execute('search_browser_products',{store,query:'fixture',cursor,...extra})};
}
const rpc=(name,args)=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});

test('initial search collects30cards and serves three fixed-size chunks without navigation',async()=>{
 const f=fixture(),a=await f.search(),n=f.navigations.length,b=await f.next(a.next_cursor),c=await f.next(b.next_cursor);
 assert.deepEqual([...a.items,...b.items,...c.items].map(x=>x.sku),Array.from({length:30},(_,i)=>String(i+1)));
 assert.equal(f.scripts[0].args[0].limit,500);assert.equal(f.navigations.length,n);assert.equal(a.returned,10);assert.equal(b.returned,10);assert.equal(c.returned,10);
 assert.equal(a.has_more,true);assert.equal(c.has_more,null);assert.equal(c.next_cursor,null);assert.equal(c.observed_end,false);assert.equal(c.complete,false);assert.equal(c.observed_at,a.observed_at);
});
test('exact numeric Ozon search follows an observed same-SKU PDP transition as one result',async()=>{
 const sku='3584323702',pdp=product('ozon',sku)+'?sh=retailer_marker';
 for(const redirectDuringRead of [false,true]){
  const f=fixture();const create=f.api.tabs.create,get=f.api.tabs.get,executeScript=f.api.scripting.executeScript;let pendingObserved=false;
  f.api.tabs.create=async options=>{
   const tab=await create(options);
   if(!redirectDuringRead)Object.assign(f.tabs.get(tab.id),{status:'loading',pendingUrl:pdp});
   return tab;
  };
  f.api.tabs.get=async id=>{
   const tab=await get(id);
   if(tab.pendingUrl){pendingObserved=true;Object.assign(f.tabs.get(id),{url:pdp,status:'complete',pendingUrl:undefined});}
   return tab;
  };
  f.api.scripting.executeScript=async options=>{
   const tab=f.tabs.get(options.target.tabId);
   assert.equal(tab.pendingUrl,undefined);
   if(options.args[0].kind==='catalog'){
    const oldResult=await executeScript(options);
    Object.assign(tab,{status:'loading',pendingUrl:pdp});
    return oldResult;
   }
   assert.equal(options.args[0].kind,'product');
   assert.equal(options.args[0].expectedURL,pdp);
   return [{frameId:0,documentId:'pdp',result:{page_url:pdp,items:[{
    url:product('ozon',sku),name:'Exact product',description:'Description from the product page',price_text:'1 299 ₽',image_url:'https://ir.ozone.ru/fixture.jpg'}]}}];
  };
  const result=await f.a.execute('search_browser_products',{store:'ozon',query:sku,limit:3});
  assert.equal(result.returned,1);
  assert.equal(result.items[0].sku,sku);
  assert.equal(result.items[0].description,'Description from the product page');
  assert.equal(result.items[0].price_text,'1 299 ₽');
  assert.equal(result.next_cursor,null);
  assert.equal(result.has_more,null);
  assert.equal(result.observed_end,false);
  assert.ok(pendingObserved);
  assert.equal(f.a.resolveProduct('ozon',sku),product('ozon',sku));
  assert.equal(f.a.images.get('ozon|'+product('ozon',sku))?.snapshot.kind,'product');
 }
});
test('a transient isolated-reader page change permits one fresh read of the still matching search',async()=>{
 for(const persistent of [false,true]){
  const f=fixture(),execute=f.api.scripting.executeScript;let reads=0;
  f.api.scripting.executeScript=async options=>{
   if(++reads===1||persistent)return [{frameId:0,documentId:'discard',result:{error:'PAGE_CHANGED'}}];
   return execute(options);
  };
  if(persistent){
   await assert.rejects(f.search(),/PAGE_CHANGED/);
   assert.equal(f.a.refs.size,0);
  }else{
   const result=await f.search(2);
   assert.deepEqual(result.items.map(x=>x.sku),['1','2']);
  }
  assert.equal(reads,2);
 }
});
test('numeric and text searches reject redirects without an exact same-SKU Ozon PDP binding',async()=>{
 const sku='3584323702',pdp=product('ozon',sku);
 for(const [query,url] of [[sku,product('ozon',3584323703)],[sku,pdp+'?seller=7'],[sku,pdp+'?sh=a&sh=b'],['fixture',pdp]]){
  const f=fixture();const create=f.api.tabs.create;
  f.api.tabs.create=async options=>{const tab=await create(options);Object.assign(f.tabs.get(tab.id),{pendingUrl:url,status:'loading'});return tab;};
  await assert.rejects(f.a.execute('search_browser_products',{store:'ozon',query}),/PAGE_CHANGED/);
  assert.equal(f.scripts.length,0);assert.equal(f.a.refs.size,0);
 }
});
test('numeric Ozon search refuses a mismatched row from the matching product document',async()=>{
 const sku='3584323702',pdp=product('ozon',sku),f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);Object.assign(f.tabs.get(tab.id),{url:pdp});return tab;};
 f.api.scripting.executeScript=async()=>[{frameId:0,documentId:'pdp',result:{page_url:pdp,items:[{url:product('ozon',3584323703),name:'Other product'}]}}];
 await assert.rejects(f.a.execute('search_browser_products',{store:'ozon',query:sku}),/PAGE_CHANGED/);
 assert.equal(f.a.refs.size,0);
});
test('cursor replay preserves observation metadata and omitted limit inherits the stored size',async()=>{
 const f=fixture(),a=await f.search(3),b=await f.next(a.next_cursor),again=await f.next(a.next_cursor);
 assert.equal(b.returned,3);assert.equal(b.observed_at,a.observed_at);assert.deepEqual(again,b);assert.equal(f.navigations.length,1);
});
test('changed limit/query, unknown cursor and wrong store fail before tab or DOM I/O',async()=>{
 const f=fixture(),a=await f.search(3);let gets=0;const get=f.api.tabs.get;f.api.tabs.get=async id=>{gets++;return get(id);};const scripts=f.scripts.length;
 for(const extra of [{limit:2},{query:'other'},{cursor:'search_cursor_unknown'}])await assert.rejects(f.next(a.next_cursor,extra),/SEARCH_CURSOR_EXPIRED/);
 await assert.rejects(f.a.execute('search_browser_products',{store:'wildberries',query:'fixture',cursor:a.next_cursor}),/STORE_NOT_CONNECTED/);
 assert.equal(gets,0);assert.equal(f.scripts.length,scripts);
 assert.equal((await f.next(a.next_cursor)).items[0].sku,'4');
});
test('same-URL reload, manual navigation, pending document, closed tab and changed SPA cards expire cursors',async()=>{
 for(const change of [f=>f.reload(),f=>f.tabs.get(1).url='https://www.ozon.ru/search/?text=other',f=>f.tabs.get(1).pendingUrl='https://www.ozon.ru/search/?text=other',f=>f.tabs.clear(),f=>f.change(),f=>f.reorder()]){
  const f=fixture(),a=await f.search();change(f);const n=f.navigations.length;await assert.rejects(f.next(a.next_cursor),/SEARCH_CURSOR_EXPIRED/);assert.equal(f.navigations.length,n);assert.equal(f.a.searchSnapshots.size,0);
 }
});
test('fallback without documentId verifies the loaded catalog fingerprint',async()=>{
 const f=fixture({documentId:null}),a=await f.search(3);assert.equal((await f.next(a.next_cursor)).returned,3);f.change();await assert.rejects(f.next(a.next_cursor),/SEARCH_CURSOR_EXPIRED/);
});
test('new search, PDP navigation, expiry and shutdown invalidate older search cursors',async()=>{
 for(const action of [f=>f.search(),f=>f.a.execute('get_browser_product',{store:'ozon',url:product('ozon',1)}),f=>f.advance(600000)]){
  const f=fixture(),a=await f.search(3);await action(f);await assert.rejects(f.next(a.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 }
 const f=fixture(),a=await f.search();f.a.close();await assert.rejects(f.next(a.next_cursor),/STOPPED/);assert.equal(f.a.searchSnapshots.size,0);assert.equal(f.a.searches.searches.size,0);
});
test('permission, challenge, login and uncertain snapshot replies never expose buffered rows',async()=>{
 for(const [action,code] of [[f=>f.revoke(),/STORE_PERMISSION_REQUIRED/],[f=>f.setError('CHALLENGE_REQUIRED'),/CHALLENGE_REQUIRED/],[f=>f.setError('LOGIN_REQUIRED'),/LOGIN_REQUIRED/],[f=>f.malform(),/BROWSER_REQUEST_FAILED/],[f=>f.api.scripting.executeScript=async()=>{throw Error('uncertain');},/BROWSER_REQUEST_FAILED/]]){
  const f=fixture(),a=await f.search(),n=f.navigations.length;action(f);await assert.rejects(f.next(a.next_cursor),code);assert.equal(f.navigations.length,n);
 }
});
test('cancellation and the original operation deadline are enforced around readonly continuation',async()=>{
 const f=fixture(),a=await f.search(),controller=new AbortController();f.api.scripting.executeScript=async()=>{controller.abort();throw Error('interrupted');};await assert.rejects(f.a.execute('search_browser_products',{store:'ozon',query:'fixture',cursor:a.next_cursor},{signal:controller.signal}),/STOPPED/);
 const g=fixture(),b=await g.search(),script=g.api.scripting.executeScript;g.api.scripting.executeScript=async o=>{const r=await script(o);g.advance(45000);return r;};await assert.rejects(g.next(b.next_cursor),/BROWSER_TIMEOUT/);assert.equal(g.navigations.length,1);
});
test('all five stores can buffer observed cards; Lavka retains its explicit search freshness metadata',async()=>{
 for(const store of ['ozon','wildberries','lamoda','lavka','aliexpress']){
  const f=fixture({store}),a=await f.search(3),b=await f.next(a.next_cursor);assert.equal(a.returned,3);assert.equal(b.returned,3);assert.equal(b.observed_at,a.observed_at);
  if(store==='lavka'){assert.equal(b.search_query,'fixture');assert.equal(b.freshness_scope,'query_echo_and_changed_product_links');assert.equal(b.format_verified,false);}
 }
});
test('search aliases expose and preserve buffered cursor while refusing old pagination arguments',async()=>{
 for(const [name,store] of [['search_browser_products','ozon'],['search_products','ozon'],['search_fashion_products','wildberries'],['search_grocery_products','lavka']]){
  assert.ok(tools.find(t=>t.name===name).inputSchema.properties.cursor);
  const f=fixture({store}),m=new MCP(f.a),args={...(name==='search_products'?{}:{store}),query:'fixture',limit:3};
  const a=await m.handle(rpc(name,args));assert.equal(a.result.isError,false);const b=await m.handle(rpc(name,{...args,cursor:a.result.structuredContent.next_cursor,limit:undefined}));
  // Omitted is valid; explicitly undefined is not a JSON argument.
  assert.equal(b.error?.code,-32602);
  const follow={...args,cursor:a.result.structuredContent.next_cursor};delete follow.limit;
  const c=await m.handle(rpc(name,follow));assert.equal(c.result.isError,false);assert.equal(c.result.structuredContent.returned,3);
  const bad=await m.handle(rpc(name,{...args,page:2}));assert.equal(bad.error.code,-32602);
 }
});


test('a changed price expires the cursor even when SKUs stay in order and images load',async()=>{
 const f=fixture(),a=await f.search(3);f.changePrice();
 await assert.rejects(f.next(a.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 assert.equal(f.navigations.length,1);
});
test('lazy-image hydration alone preserves the original snapshot',async()=>{
 const f=fixture(),a=await f.search(3);
 for(const row of f.items)row.image_url='https://ir.ozone.ru/changed.jpg';
 const b=await f.next(a.next_cursor);
 assert.equal(b.returned,3);assert.equal(b.observed_at,a.observed_at);assert.ok(b.items.every(row=>row.price_text==='100 ₽'&&row.image_url===null));
 assert.equal(f.navigations.length,1);
});

function scrollFixture({initial=4,after=[3,4,5,6,7,8],badAck=false,noNew=false,challenge=false,reload=false,notReady=0,windowHidden=false,foreignWindow=false}={}){
 let ids=Array.from({length:initial},(_,i)=>i+1),actions=0,reads=0,time=1,doc='doc1',windowFocused=!windowHidden;const windowCalls=[];const tabs=new Map(),calls=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  create:async o=>{const tab={id:1,url:o.url,status:'complete',incognito:false,active:o.active,windowId:7};tabs.set(1,tab);return {...tab};},get:async id=>{if(!tabs.has(id))throw Error('No tab with id: '+id+'.');return {...tabs.get(id)};},update:async(id,o)=>{Object.assign(tabs.get(id),o);calls.push(o);return {...tabs.get(id)};}
 },windows:{get:async id=>{windowCalls.push(['get',id]);return {id:foreignWindow?8:id,incognito:false,state:'minimized'};},update:async(id,o)=>{windowCalls.push(['update',id,o]);windowFocused=true;return {id};}},scripting:{executeScript:async o=>{
  if(o.func.name==='scrollOzonSearch'){
   actions++;assert.equal(o.args[0].expectedTailSKU,String(ids.at(-1)));if(!noNew)ids=after;if(reload)doc='doc2';
   return [{frameId:0,result:badAck?{page_url:tabs.get(1).url}:{page_url:tabs.get(1).url,attempted:true,outcome:'dispatched'}}];
  }
  reads++;if(actions&&notReady-->0)return [{frameId:0,documentId:doc,result:{error:'CATALOG_NOT_READY'}}];return [{frameId:0,documentId:doc,result:challenge&&actions?{error:'CHALLENGE_REQUIRED'}:{page_url:tabs.get(1).url,items:ids.map(id=>({url:product('ozon',id),name:'Product '+id,price_text:'100 ₽'})),search_navigation:{root_present:true,tail_sku:String(ids.at(-1)),scan_limited:false,document_visibility:tabs.get(1).active&&windowFocused?'visible':'hidden'}}}];
 }}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>time,sleep:async()=>{time+=400;}});
 return {a,api,calls,tabs,windowCalls,setIDs:value=>ids=value,counts:()=>({actions,reads}),search:limit=>a.execute('search_browser_products',{store:'ozon',query:'fixture',limit}),next:cursor=>a.execute('search_browser_products',{store:'ozon',query:'fixture',cursor})};
}
test('native Ozon buffer is exhausted before one proven scroll; virtualized overlap is deduplicated',async()=>{
 const f=scrollFixture(),a=await f.search(2),b=await f.next(a.next_cursor);assert.equal(f.counts().actions,0);assert.deepEqual(b.items.map(x=>x.sku),['3','4']);
 const c=await f.next(b.next_cursor);assert.equal(f.counts().actions,1);assert.equal(f.calls.filter(o=>o.active===true).length,1);assert.deepEqual(c.items.map(x=>x.sku),['5','6']);
 const replay=await f.next(b.next_cursor);assert.deepEqual(replay,c);assert.equal(f.counts().actions,1);
 const d=await f.next(c.next_cursor);assert.deepEqual(d.items.map(x=>x.sku),['7','8']);assert.equal(f.counts().actions,1);assert.equal(d.complete,false);assert.equal(d.observed_end,false);
});
test('passively appended rows are buffered without another action; old IDs must remain ordered',async()=>{
 const f=scrollFixture(),a=await f.search(2);f.setIDs([1,2,3,4,5,6]);const b=await f.next(a.next_cursor),c=await f.next(b.next_cursor);
 assert.deepEqual(b.items.map(x=>x.sku),['3','4']);assert.equal(b.observed_at,a.observed_at);assert.deepEqual(c.items.map(x=>x.sku),['5','6']);assert.equal(f.counts().actions,0);
 const g=scrollFixture(),x=await g.search(2);g.setIDs([4,3,2,1,5]);await assert.rejects(g.next(x.next_cursor),/SEARCH_CURSOR_EXPIRED/);assert.equal(g.counts().actions,0);
});
test('mounted windows larger than30 do not lose observed cards before the next step',async()=>{
 const f=scrollFixture({initial:48}),a=await f.search(10);let r=a,ids=r.items.map(x=>x.sku);
 while(ids.length<48){r=await f.next(r.next_cursor);ids.push(...r.items.map(x=>x.sku));}
 assert.equal(new Set(ids).size,48);assert.equal(f.counts().actions,0);assert.equal(r.returned,8);assert.ok(r.next_cursor);
});
test('one scroll with no new identities returns an explicit cached limit, never a false end',async()=>{
 const f=scrollFixture({initial:2,noNew:true}),a=await f.search(2),b=await f.next(a.next_cursor);
 assert.equal(f.counts().actions,1);assert.equal(b.returned,0);assert.equal(b.next_cursor,null);assert.equal(b.continuation_limited,'SEARCH_NO_NEW_ITEMS');assert.equal(b.has_more,null);assert.equal(b.observed_end,false);assert.equal(b.complete,false);
 assert.deepEqual(await f.next(a.next_cursor),b);assert.equal(f.counts().actions,1);
});
test('unknown scroll acknowledgement, changed document and challenge never repeat an action',async()=>{
 for(const [options,code] of [[{badAck:true},/BROWSER_REQUEST_FAILED/],[{reload:true},/SEARCH_CURSOR_EXPIRED/],[{challenge:true},/CHALLENGE_REQUIRED/]]){
  const f=scrollFixture({initial:2,...options}),a=await f.search(2);await assert.rejects(f.next(a.next_cursor),code);assert.equal(f.counts().actions,1);await assert.rejects(f.next(a.next_cursor),/SEARCH_CURSOR_EXPIRED|CHALLENGE_REQUIRED/);assert.equal(f.counts().actions,1);
 }
});


test('temporary empty virtual DOM after the acknowledged scroll is polled without repeating the action',async()=>{
 const f=scrollFixture({initial:2,notReady:2}),a=await f.search(2),b=await f.next(a.next_cursor);
 assert.deepEqual(b.items.map(x=>x.sku),['3','4']);assert.equal(f.counts().actions,1);
 const g=scrollFixture({initial:2,notReady:100}),c=await g.search(2);await assert.rejects(g.next(c.next_cursor),/CATALOG_NOT_READY/);assert.equal(g.counts().actions,1);
});


test('only an exhausted native buffer may focus its exact owned hidden window once before scrolling',async()=>{
 const f=scrollFixture({windowHidden:true}),a=await f.search(2),b=await f.next(a.next_cursor);assert.equal(f.windowCalls.length,0);assert.equal(f.counts().actions,0);
 const c=await f.next(b.next_cursor);assert.equal(c.returned,2);assert.equal(f.counts().actions,1);
 assert.deepEqual(f.windowCalls,[['get',7],['update',7,{focused:true,state:'normal'}]]);
 await f.next(b.next_cursor);assert.equal(f.windowCalls.length,2);assert.equal(f.counts().actions,1);
 const g=scrollFixture({initial:2,windowHidden:true,foreignWindow:true}),x=await g.search(2);await assert.rejects(g.next(x.next_cursor),/SEARCH_CURSOR_EXPIRED/);assert.equal(g.counts().actions,0);assert.deepEqual(g.windowCalls,[['get',7]]);
});


test('tail changed before any scroll accepts only ordered passive additions without retry',async()=>{
 for(const mode of ['append','replacement','same','unknown','foreign','reload']){
  const f=scrollFixture({initial:2}),a=await f.search(2);let calls=0;
  const original=f.api.scripting.executeScript;
  f.api.scripting.executeScript=async o=>{
   if(o.func.name!=='scrollOzonSearch')return original(o);
   calls++;
   if(mode==='append'||mode==='unknown'||mode==='foreign'||mode==='reload')f.setIDs([1,2,3,4]);
   if(mode==='replacement')f.setIDs([3,4]);
   if(mode==='reload'){
    const read=f.api.scripting.executeScript;f.api.scripting.executeScript=async options=>{
     const response=await read(options);if(options.func.name!=='scrollOzonSearch')response[0].documentId='doc2';return response;
    };
   }
   return [{frameId:0,result:{page_url:mode==='foreign'?'https://www.ozon.ru/search/?text=other':f.tabs.get(1).url,error:'PAGE_CHANGED',attempted:mode==='unknown'?null:false,outcome:mode==='unknown'?'unknown':'not_ready',refusal:'tail_changed'}}];
  };
  if(mode==='append'){
   const b=await f.next(a.next_cursor);assert.deepEqual(b.items.map(x=>x.sku),['3','4']);
   assert.deepEqual(await f.next(a.next_cursor),b);assert.equal(b.search_ref,a.search_ref);
  }else await assert.rejects(f.next(a.next_cursor),mode==='same'?/CATALOG_NOT_READY/:/SEARCH_CURSOR_EXPIRED/);
  assert.equal(calls,1);assert.equal(f.counts().actions,0);
 }
});
