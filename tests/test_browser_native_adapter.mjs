import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,expireIdleTab,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {searchURL,productURL,storeURL,samePageURL,catalogURL} from '../extensions/resicart-browser-mcp/schema.mjs';
const result=url=>({page_url:url,items:[{url:'https://www.ozon.ru/product/fixture-123/',name:'Fixture shirt',price_text:'1 000 ₽ с картой',image_url:null}],complete:false,address_verified:false});
function fixture({pageResult,permission=true}={}){
 let seq=100;const tabs=new Map(),calls=[];
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>permission},
  tabs:{create:async o=>{calls.push(['create',o]);const t={id:seq++,incognito:false,status:'complete',url:o.url};tabs.set(t.id,t);return t;},
   get:async id=>{if(!tabs.has(id))throw Error('No tab with id: '+id+'.');return {...tabs.get(id)};},
   update:async(id,o)=>{calls.push(['update',o]);Object.assign(tabs.get(id),o);return {...tabs.get(id)};},remove:async id=>tabs.delete(id)},
  scripting:{executeScript:async args=>{calls.push(['script',args]);return [{frameId:0,result:pageResult??result(tabs.get(args.target.tabId).url)}];}}};
 return {api,tabs,calls};
}
function idleFixture(t,options){
 t.mock.timers.enable({apis:['Date'],now:100000});
 const f=fixture(options),saved={},alarms=new Map();
 f.api.storage={session:{
  get:async keys=>Object.fromEntries([].concat(keys).map(k=>[k,saved[k]])),
  set:async values=>Object.assign(saved,values),
  remove:async keys=>{for(const k of [].concat(keys))delete saved[k];}
 }};
 f.api.alarms={create:async(name,{when})=>alarms.set(name,when)};
 const a=new BrowserAdapter(f.api,['ozon']);
 const search=()=>a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 const fire=(current=()=>a)=>expireIdleTab(f.api,{name:[...alarms.keys()][0]},current);
 return {...f,a,alarms,search,fire};
}
test('minute starts after completion; a running follow-up survives the previous alarm',async t=>{
 const f=idleFixture(t);await f.search();
 assert.deepEqual([...f.alarms.values()],[160000]);
 t.mock.timers.tick(59000);
 const script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async args=>{
  t.mock.timers.tick(2000);await f.fire();return script(args);
 };
 await f.search();assert.equal(f.tabs.size,1);
 assert.deepEqual([...f.alarms.values()],[221000]);
 t.mock.timers.tick(59999);await f.fire();assert.equal(f.tabs.size,1);
 t.mock.timers.tick(1);await f.fire();assert.equal(f.tabs.size,0);
 assert.equal((await f.a.status()).stores[0].state,'READ');
});
test('alarm after worker restart closes only the automatic tab, including after failure',async t=>{
 const f=idleFixture(t,{pageResult:{error:'BROWSER_REQUEST_FAILED'}});
 f.tabs.set(1,{id:1,incognito:false,url:searchURL('ozon','shirt')});
 await assert.rejects(f.search(),/BROWSER_REQUEST_FAILED/);
 t.mock.timers.tick(60000);await f.fire(()=>null);
 assert.deepEqual([...f.tabs.keys()],[1]);
});
for(const mode of ['pin','navigate','open'])test(`idle cleanup preserves a tab after ${mode}`,async t=>{
 const f=idleFixture(t);await f.search();
 if(mode==='pin')f.tabs.get(100).pinned=true;
 if(mode==='navigate')f.tabs.get(100).url='https://www.ozon.ru/my/orderlist';
 if(mode==='open')await f.a.open('ozon');
 t.mock.timers.tick(60000);await f.fire();assert.ok(f.tabs.has(100));
});
test('challenge pauses cleanup until explicit resume',async t=>{
 const f=idleFixture(t,{pageResult:{error:'CHALLENGE_REQUIRED'}});
 await assert.rejects(f.search(),/CHALLENGE_REQUIRED/);assert.equal(f.alarms.size,0);
 await f.a.resume('ozon');t.mock.timers.tick(60000);await f.fire();assert.equal(f.tabs.size,0);
});
test('search URLs fixed; query cannot inject destination',()=>{
 const u=new URL(searchURL('ozon','a&redirect=https://evil.test'));assert.equal(u.hostname,'www.ozon.ru');assert.equal(u.searchParams.get('text'),'a&redirect=https://evil.test');
 assert.throws(()=>searchURL('lavka','milk'),/SEARCH_UI_REQUIRED/);
 for(const u of ['http://www.ozon.ru/product/123/','https://www.ozon.ru@evil.test/product/123/','https://www.ozon.ru:444/product/123/'])assert.equal(storeURL('ozon',u),false);
 assert.throws(()=>productURL('ozon','https://www.ozon.ru/my/orderlist'));
});
test('requires explicit store opt-in and optional permission',async()=>{
 const f=fixture();const a=new BrowserAdapter(f.api,['ozon']);await assert.rejects(a.execute('read_browser_catalog',{store:'wildberries'}),/STORE_NOT_CONNECTED/);assert.equal(f.calls.length,0);
 const g=fixture({permission:false});await assert.rejects(new BrowserAdapter(g.api,['ozon']).execute('search_browser_products',{store:'ozon',query:'shirt'}),/STORE_PERMISSION_REQUIRED/);assert.equal(g.calls.length,0);
});
test('uses extension-owned tab and returns only normalized card fields',async()=>{
 const f=fixture();const a=new BrowserAdapter(f.api,['ozon']);const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 assert.equal(r.items[0].name,'Fixture shirt');assert.equal(r.complete,false);assert.equal(r.address_verified,false);assert.equal(r.items[0].available,null);
 assert.equal(f.calls[0][0],'create');assert.equal(f.calls.filter(c=>c[0]==='script')[0][1].world,'ISOLATED');
 assert.ok(!JSON.stringify(f.calls).includes('apiKey'));
});
test('product can only be opened after returned by same connection',async()=>{
 const f=fixture();const a=new BrowserAdapter(f.api,['ozon']);
 await assert.rejects(a.execute('get_browser_product',{store:'ozon',url:'https://www.ozon.ru/product/fixture-123/'}),/PRODUCT_REFERENCE_EXPIRED/);
 await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 await a.execute('get_browser_product',{store:'ozon',url:'https://www.ozon.ru/product/fixture-123/'});
 assert.ok(f.calls.some(c=>c[0]==='update'&&c[1].url.includes('/product/')));
});
test('challenge is not an empty catalog and is not automatically retried',async()=>{
 const f=fixture({pageResult:{error:'CHALLENGE_REQUIRED'}});const a=new BrowserAdapter(f.api,['ozon']);
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/CHALLENGE_REQUIRED/);
 const n=f.calls.length;await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/CHALLENGE_REQUIRED/);assert.equal(f.calls.length,n);
});
test('closed tab not mistaken for expired store session',async()=>{
 const f=fixture();const a=new BrowserAdapter(f.api,['ozon']);await a.execute('search_browser_products',{store:'ozon',query:'shirt'});f.tabs.clear();
 await assert.rejects(a.execute('read_browser_catalog',{store:'ozon'}),/TAB_CLOSED/);
});
test('page/schema errors and private URLs rejected',()=>{
 const url='https://www.ozon.ru/search/?text=shirt';const r=result(url);r.items[0].url='https://www.ozon.ru/my/orderlist?token=secret';
 assert.throws(()=>validatePageResult('ozon',r,url,10),/CATALOG_NOT_READY/);
 assert.throws(()=>validatePageResult('ozon',result('https://evil.test'),url,10),/PAGE_CHANGED/);
});
test('unrecognized fields are not sent to cloud',()=>{
 const u='https://www.ozon.ru/search/?text=shirt';const r=result(u);r.cookies='secret';r.items[0].token='secret';r.items[0].address='private';
 const out=validatePageResult('ozon',r,u,10);assert.ok(!JSON.stringify(out).includes('secret'));assert.ok(!JSON.stringify(out).includes('private'));
});
test('cancel before starting cannot open page',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']),c=new AbortController();c.abort();
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'},{signal:c.signal}),/STOPPED/);assert.equal(f.calls.length,0);
});
test('normal-profile only',()=>{const f=fixture();f.api.extension.inIncognitoContext=true;assert.throws(()=>new BrowserAdapter(f.api,['ozon']),/WRONG_PAGE/);});
test('account page cannot be read as catalog',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.open('ozon');f.tabs.get(100).url='https://www.ozon.ru/my/orderlist';
 await assert.rejects(a.execute('read_browser_catalog',{store:'ozon'}),/WRONG_PAGE/);
 assert.equal(f.calls.filter(c=>c[0]==='script').length,0);
});
test('navigation mismatch never returns old page result',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);const script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const out=await script(options);f.tabs.get(options.target.tabId).url='https://www.ozon.ru/my/orderlist';return out;};
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/PAGE_CHANGED/);
});
test('pending browser navigation waits before DOM read',async()=>{
 const f=fixture(),create=f.api.tabs.create;let waited=0;
 f.api.tabs.create=async options=>{const tab=await create(options);Object.assign(tab,{url:'about:blank',pendingUrl:options.url,status:'loading'});return tab;};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{waited++;const t=f.tabs.get(100);t.url=t.pendingUrl;delete t.pendingUrl;t.status='complete';}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(r.items.length,1);assert.equal(waited,1);
});

test('observed Lamoda CDN images survive normalization; sibling/lookalike hosts do not',()=>{
 const url='https://www.lamoda.ru/catalogsearch/result/?q=shirt';
 const page={page_url:url,items:[{url:'https://www.lamoda.ru/p/mp002xm0rsqt/',name:'Fixture',image_url:'https://a.lmcdn.ru/img236x341/M/P/MP002XM0RSQT_1.jpg'}]};
 assert.equal(validatePageResult('lamoda',page,url,1).items[0].image_url,page.items[0].image_url);
 for(const bad of ['https://a.lmcdn.ru.evil.test/1.jpg','https://evil-lmcdn.ru/1.jpg','https://user@a.lmcdn.ru/1.jpg']){
  page.items[0].image_url=bad;assert.equal(validatePageResult('lamoda',page,url,1).items[0].image_url,null);
 }
});
test('Lavka product references include observed nearby and large format routes only',()=>{
 for(const path of ['/good/moloko-fixture','/supermarket/good/moloko-fixture'])assert.equal(productURL('lavka','https://lavka.yandex.ru'+path),'https://lavka.yandex.ru'+path);
 for(const path of ['/supermarket/order/123','/supermarket/good/','/supermarket/good/a/b','/supermarket/good/../account'])assert.throws(()=>productURL('lavka','https://lavka.yandex.ru'+path));
});

test('Lamoda search permits only observed tracking-only canonical redirects',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url+='&oirutpspca=fixture&oirutpspsc=fixture&oirutpspid=fixture';return tab;};
 f.api.scripting.executeScript=async options=>[{frameId:0,result:{page_url:f.tabs.get(options.target.tabId).url,items:[{url:'https://www.lamoda.ru/p/mp002xm0rsqt/',name:'Fixture',image_url:null}]}}];
 const result=await new BrowserAdapter(f.api,['lamoda']).execute('search_browser_products',{store:'lamoda',query:'shirt'});assert.equal(result.items.length,1);
});
test('Lamoda query/filter changes still fail before DOM reading',async()=>{
 for(const suffix of ['&q=other','&brand=123','&oirutpspid=one&oirutpspid=two']){
  const f=fixture(),create=f.api.tabs.create;f.api.tabs.create=async options=>{const tab=await create(options);tab.url+=suffix;return tab;};
  await assert.rejects(new BrowserAdapter(f.api,['lamoda']).execute('search_browser_products',{store:'lamoda',query:'shirt'}),/PAGE_CHANGED/);
  assert.equal(f.calls.filter(c=>c[0]==='script').length,0);
 }
});
test('Samokat accepts equivalent query encoding but never extra filters, ambiguous queries or a challenge',async()=>{
 const store='samokat',query='молоко 1+1',expected=searchURL(store,query);
 const encoded='https://samokat.ru/search?value='+encodeURIComponent(query);
 assert.ok(samePageURL(store,expected,encoded));
 for(const actual of [encoded+'&value=x',encoded+'&sort=price',encoded+'#details',encoded.replace('%2B','+'),encoded.replace('samokat.ru','example.org')])
  assert.ok(!samePageURL(store,expected,actual));
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://samokat.ru/xpvnsulc/';return tab;};
 const adapter=new BrowserAdapter(f.api,[store]);
 const search=()=>adapter.execute('search_browser_products',{store,query});
 await assert.rejects(search(),/CHALLENGE_REQUIRED/);
 const count=f.calls.length;
 await assert.rejects(search(),/CHALLENGE_REQUIRED/);
 assert.equal(f.calls.length,count);
 assert.ok(!f.calls.some(c=>c[0]==='script'));
});
test('Samokat pauses on pending and committed challenges even during extraction and after premature resume',async()=>{
 const store='samokat',query='молоко',gate='https://samokat.ru/xpvnsulc/';
 for(const phase of ['acquire','pending','committed']){
  const f=fixture(),create=f.api.tabs.create,script=f.api.scripting.executeScript;
  const adapter=new BrowserAdapter(f.api,[store]);
  const search=()=>adapter.execute('search_browser_products',{store,query});
  f.api.tabs.create=async options=>{
   const tab=await create(options);
   if(phase==='acquire')tab.pendingUrl=gate;
   return tab;
  };
  f.api.scripting.executeScript=async options=>{
   const frames=await script(options);
   f.tabs.get(options.target.tabId)[phase==='pending'?'pendingUrl':'url']=gate;
   return frames;
  };
  await assert.rejects(search(),/CHALLENGE_REQUIRED/);
  assert.equal(f.calls.filter(([op])=>op==='script').length,phase==='acquire'?0:1);
  const count=f.calls.length;
  await assert.rejects(search(),/CHALLENGE_REQUIRED/);
  await adapter.resume(store);
  await assert.rejects(search(),/CHALLENGE_REQUIRED/);
  assert.equal(f.calls.length,count);
 }
});
test('observed Lamoda manual challenge redirect pauses store instead of reading old catalog',async()=>{
 const f=fixture(),create=f.api.tabs.create;f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://www.lamoda.ru/xpvnsulc/?back_location=fixture';return tab;};
 const a=new BrowserAdapter(f.api,['lamoda']);await assert.rejects(a.execute('search_browser_products',{store:'lamoda',query:'shirt'}),/CHALLENGE_REQUIRED/);
 const count=f.calls.length;await assert.rejects(a.execute('search_browser_products',{store:'lamoda',query:'shirt'}),/CHALLENGE_REQUIRED/);assert.equal(f.calls.length,count);
});

test('AliExpress RU uses fixed observed search/product routes and all five stores can be selected',async()=>{
 const {selected}=await import('../extensions/resicart-browser-mcp/schema.mjs');
 assert.equal(selected(['ozon','wildberries','lamoda','lavka','aliexpress']).length,5);
 const u=new URL(searchURL('aliexpress','usb&redirect=https://evil.test'));assert.equal(u.origin,'https://aliexpress.ru');assert.equal(u.pathname,'/wholesale');assert.equal(u.searchParams.get('SearchText'),'usb&redirect=https://evil.test');assert.equal([...u.searchParams].length,1);
 assert.equal(productURL('aliexpress','https://www.aliexpress.ru/item/1_1005001234567890.html?fixture=1'),'https://aliexpress.ru/item/1005001234567890.html');
 for(const bad of ['https://aliexpress.com/item/1005001234567890.html','https://aliexpress.ru.evil.test/item/1005001234567890.html','https://aliexpress.ru/one-price','https://aliexpress.ru/item/123.html','https://aliexpress.ru/item/2_1005001234567890.html'])assert.throws(()=>productURL('aliexpress',bad));
});
test('AliExpress cards pass the same browser boundary and exact scoped CDN allowlist',async()=>{
 const f=fixture();f.api.scripting.executeScript=async options=>[{frameId:0,result:{page_url:f.tabs.get(options.target.tabId).url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture USB cable',image_url:'https://ae01.alicdn.com/kf/fixture.jpg'}]}}];
 const a=new BrowserAdapter(f.api,['aliexpress']);const result=await a.execute('search_browser_products',{store:'aliexpress',query:'usb cable',limit:1});
 assert.equal(result.items[0].image_url,'https://ae01.alicdn.com/kf/fixture.jpg');assert.equal(result.items[0].available,null);assert.equal(result.address_verified,false);
 await a.execute('get_browser_product',{store:'aliexpress',url:result.items[0].url});
 for(const image of ['https://alicdn.com.evil.test/1.jpg','https://a.b.alicdn.com/1.jpg','https://user@ae01.alicdn.com/1.jpg']){
  const url=searchURL('aliexpress','usb');const page={page_url:url,items:[{url:result.items[0].url,name:'Fixture',image_url:image}]};assert.equal(validatePageResult('aliexpress',page,url,1).items[0].image_url,null);
 }
});

test('Ozon search accepts the observed same-origin predicted category redirect with unchanged query',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://www.ozon.ru/category/moloko-syr-yaytsa-9276/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE';return tab;};
 const result=await new BrowserAdapter(f.api,['ozon']).execute('search_browser_products',{store:'ozon',query:'молоко'});assert.equal(result.items.length,1);assert.equal(result.address_verified,false);
});
test('Ozon category redirect rejects changed query, origin, extra filter, marker and duplicate parameters',async()=>{
 const good='https://www.ozon.ru/category/moloko-syr-yaytsa-9276/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=milk';
 for(const url of [good.replace('text=milk','text=other'),good.replace('www.ozon.ru','evil.test'),good.replace('www.ozon.ru','ozon.ru'),good+'&brand=123',good+'&text=milk',good+'&from_global=true',good.replace('from_global=true','from_global=false'),good.replace('deny_category_prediction=true','deny_category_prediction=false'),good.replace('/moloko-syr-yaytsa-9276/','/moloko-syr-yaytsa-9276/brand-123/'),good.replace('/category/moloko-syr-yaytsa-9276/','/my/orderlist/')]){
  const f=fixture(),create=f.api.tabs.create;f.api.tabs.create=async options=>{const tab=await create(options);tab.url=url;return tab;};
  await assert.rejects(new BrowserAdapter(f.api,['ozon']).execute('search_browser_products',{store:'ozon',query:'milk'}),/PAGE_CHANGED|WRONG_PAGE/);assert.equal(f.calls.filter(c=>c[0]==='script').length,0);
 }
});

test('Ozon accepts observed compact category redirect from www to canonical host',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://ozon.ru/category/odezhda-obuv-i-aksessuary-7500/?category_was_predicted=true&deny_category_prediction=true&text=shirt';return tab;};
 const r=await new BrowserAdapter(f.api,['ozon']).execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(r.items.length,1);
});

test('Ozon reads the canonical predicted category with a single numeric abt_att and unchanged query',async()=>{
 const query='футболка',expected=searchURL('ozon',query);
 const canonical='https://ozon.ru/category/shirts-123/?abt_att=1&category_was_predicted=true&deny_category_prediction=true&text='+encodeURIComponent(query);
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>Object.assign(await create(options),{url:canonical});
 const data=await new BrowserAdapter(f.api,['ozon']).execute('search_browser_products',{store:'ozon',query});
 assert.equal(data.items[0].name,'Fixture shirt');
 for(const bad of [canonical+'&abt_att=1',canonical+'&sort=price',canonical+'&text=other',canonical.replace('abt_att=1','abt_att='),
  canonical.replace('abt_att=1','abt_att=x'),canonical.replace('abt_att=1','abt_att=12'),canonical.replace('category_was_predicted=true','category_was_predicted=false'),
  canonical.replace('ozon.ru','example.org'),canonical.replace('/category/shirts-123/','/search/'),canonical.replace(encodeURIComponent(query),'other')]){
  assert.equal(samePageURL('ozon',expected,bad),false,bad);
 }
});
test('AliExpress accepts the observed first-page metadata redirect without changing search',async()=>{
 const expected=searchURL('aliexpress','футболка');
 const actual=expected+'&g=y&page=1&searchInfo=fixture-search-metadata';
 assert.equal(samePageURL('aliexpress',expected,actual),true);
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url=actual;return tab;};
 f.api.scripting.executeScript=async options=>[{frameId:0,result:{page_url:f.tabs.get(options.target.tabId).url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture shirt',image_url:null}]}}];
 const result=await new BrowserAdapter(f.api,['aliexpress']).execute('search_browser_products',{store:'aliexpress',query:'футболка'});
 assert.equal(result.items.length,1);
});
test('AliExpress metadata redirect rejects modified query, host, page, filters and ambiguous metadata',async()=>{
 const expected=searchURL('aliexpress','shirt'),good=expected+'&g=y&page=1&searchInfo=fixture-search-metadata';
 for(const actual of [good.replace('SearchText=shirt','SearchText=other'),good.replace('aliexpress.ru','www.aliexpress.ru'),
  good.replace('aliexpress.ru','evil.test'),good.replace('/wholesale?','/item/1005001234567890.html?'),
  good.replace('g=y','g=n'),good.replace('page=1','page=2'),good+'&brand=123',good+'&SearchText=shirt',
  good+'&g=y',good+'&page=1',good+'&searchInfo=another',good.replace('searchInfo=fixture-search-metadata','searchInfo='),
  good.replace('searchInfo=fixture-search-metadata','searchInfo='+('x'.repeat(4097))),
  good.replace('searchInfo=fixture-search-metadata','searchInfo=bad%00value'),
  good.replace('&g=y',''),good.replace('&page=1','')]){
  assert.equal(samePageURL('aliexpress',expected,actual),false);
  const f=fixture(),create=f.api.tabs.create;f.api.tabs.create=async options=>{const tab=await create(options);tab.url=actual;return tab;};
  await assert.rejects(new BrowserAdapter(f.api,['aliexpress']).execute('search_browser_products',{store:'aliexpress',query:'shirt'}),/PAGE_CHANGED|WRONG_PAGE/);
  assert.equal(f.calls.filter(c=>c[0]==='script').length,0);
 }
 assert.equal(samePageURL('aliexpress',expected+'&brand=123',good),false);
});

test('committed matching catalogue can be read while non-document assets keep loading',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.status='loading';return tab;};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{throw Error('must not wait for assets');}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 assert.equal(r.items.length,1);assert.equal(f.calls.filter(c=>c[0]==='script').length,1);
});
test('even an old matching URL is not read while another document navigation is pending',async()=>{
 const f=fixture(),create=f.api.tabs.create;let waits=0;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.status='loading';tab.pendingUrl=options.url;return tab;};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{assert.equal(f.calls.filter(c=>c[0]==='script').length,0);waits++;delete f.tabs.get(100).pendingUrl;}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(r.items.length,1);assert.equal(waits,1);
});
test('loading a different URL remains unread and the original deadline bounds waiting',async()=>{
 const f=fixture(),create=f.api.tabs.create;let now=0;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://www.ozon.ru/search/?text=other';tab.status='loading';return tab;};
 const a=new BrowserAdapter(f.api,['ozon'],{clock:()=>now,sleep:async ms=>{now+=ms;}});
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/BROWSER_TIMEOUT/);
 assert.equal(now,15000);assert.equal(f.calls.filter(c=>c[0]==='script').length,0);
});
test('loading committed catalogue retains bounded retries when DOM is not ready',async()=>{
 const f=fixture(),create=f.api.tabs.create,script=f.api.scripting.executeScript;let reads=0;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.status='loading';return tab;};
 f.api.scripting.executeScript=async options=>++reads<3?[{frameId:0,result:{error:'CATALOG_NOT_READY'}}]:script(options);
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(r.items.length,1);assert.equal(reads,3);
});
test('new pending navigation invalidates a DOM result even when committed URL has not changed',async()=>{
 const f=fixture(),script=f.api.scripting.executeScript;
 f.api.scripting.executeScript=async options=>{const r=await script(options);f.tabs.get(options.target.tabId).pendingUrl='https://www.ozon.ru/search/?text=other';return r;};
 await assert.rejects(new BrowserAdapter(f.api,['ozon']).execute('search_browser_products',{store:'ozon',query:'shirt'}),/PAGE_CHANGED/);
});
test('DOM readiness retries cannot start another read beyond the shared navigation deadline',async()=>{
 const f=fixture();let now=0,reads=0;
 f.api.scripting.executeScript=async()=>{reads++;return [{frameId:0,result:{error:'CATALOG_NOT_READY'}}];};
 const a=new BrowserAdapter(f.api,['ozon'],{clock:()=>now,sleep:async()=>{now=15000;}});
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/BROWSER_TIMEOUT/);assert.equal(reads,1);
});
test('repeated canonical search reads the same query without restarting navigation',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url+='&g=y&page=1&searchInfo=fixture-search-metadata';return tab;};
 f.api.scripting.executeScript=async options=>[{frameId:0,result:{page_url:f.tabs.get(options.target.tabId).url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture shirt',image_url:null}]}}];
 const a=new BrowserAdapter(f.api,['aliexpress']);
 await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 const repeated=await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 assert.equal(repeated.items.length,1);assert.equal(f.calls.filter(c=>c[0]==='update').length,0);
 await a.execute('search_browser_products',{store:'aliexpress',query:'other'});
 const updates=f.calls.filter(c=>c[0]==='update');assert.equal(updates.length,1);
 assert.equal(new URL(updates[0][1].url).searchParams.get('SearchText'),'other');
});
test('canonical search navigation during DOM read discards that result and reads the committed page afresh',async()=>{
 const canonical='https://www.ozon.ru/category/odezhda-obuv-i-aksessuary-7500/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=shirt';
 for(const firstResult of [{error:'PAGE_CHANGED'},{page_url:searchURL('ozon','shirt'),items:[{url:'https://www.ozon.ru/product/stale-456/',name:'Discarded stale item'}]}]){
  const f=fixture();let reads=0;
  f.api.scripting.executeScript=async options=>{
   reads++;const tab=f.tabs.get(options.target.tabId);
   if(reads===1){tab.url=canonical;return [{frameId:0,result:firstResult}];}
   assert.equal(options.args[0].expectedURL,canonical);
   return [{frameId:0,result:result(tab.url)}];
  };
  const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{}});
  const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
  assert.equal(reads,2);assert.equal(r.items[0].name,'Fixture shirt');assert.equal(a.refs.has('ozon|https://www.ozon.ru/product/stale-456/'),false);
  assert.equal(f.calls.filter(c=>c[0]==='update').length,0);
 }
});
test('changed query or unrecognized filter during DOM read fails without another read',async()=>{
 const canonical='https://www.ozon.ru/category/odezhda-obuv-i-aksessuary-7500/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=shirt';
 for(const changed of [canonical.replace('text=shirt','text=other'),canonical+'&brand=123']){
  const f=fixture();let reads=0;
  f.api.scripting.executeScript=async options=>{reads++;f.tabs.get(options.target.tabId).url=changed;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];};
  await assert.rejects(new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{throw Error('must not retry');}}).execute('search_browser_products',{store:'ozon',query:'shirt'}),/PAGE_CHANGED/);
  assert.equal(reads,1);
 }
});
test('canonical navigation DOM retry does not run beyond its original deadline',async()=>{
 const f=fixture();let now=0,reads=0;
 f.api.scripting.executeScript=async options=>{reads++;f.tabs.get(options.target.tabId).url='https://www.ozon.ru/category/shirts-123/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=shirt';now=15000;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];};
 const a=new BrowserAdapter(f.api,['ozon'],{clock:()=>now,sleep:async()=>{throw Error('deadline passed');}});
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/PAGE_CHANGED/);assert.equal(reads,1);
});
test('unstable equivalent search routes exhaust the same eight DOM-read budget',async()=>{
 const f=fixture();let reads=0;
 f.api.scripting.executeScript=async options=>{reads++;f.tabs.get(options.target.tabId).url=reads%2?'https://www.ozon.ru/category/shirts-123/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=shirt':searchURL('ozon','shirt');return [{frameId:0,result:{error:'PAGE_CHANGED'}}];};
 await assert.rejects(new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{}}).execute('search_browser_products',{store:'ozon',query:'shirt'}),/PAGE_CHANGED/);assert.equal(reads,8);
});
test('reading an open catalogue without a search target never retries a navigation',async()=>{
 const f=fixture();let reads=0;
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{throw Error('no target to reconcile');}});await a.open('ozon');
 f.api.scripting.executeScript=async options=>{reads++;f.tabs.get(options.target.tabId).url=searchURL('ozon','shirt');return [{frameId:0,result:{error:'PAGE_CHANGED'}}];};
 await assert.rejects(a.execute('read_browser_catalog',{store:'ozon'}),/PAGE_CHANGED/);assert.equal(reads,1);
});

test('explicit search recreates only its confirmed closed owned tab',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);
 await a.execute('search_browser_products',{store:'ozon',query:'shirt'});f.tabs.clear();
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 assert.equal(r.items.length,1);assert.equal(f.calls.filter(c=>c[0]==='create').length,2);
 assert.equal(a.tabs.get('ozon'),101);assert.equal(f.calls.filter(c=>c[0]==='create')[1][1].url,searchURL('ozon','shirt'));
});
test('closed catalogue and delivery reads without a target never recreate a tab',async()=>{
 for(const name of ['read_browser_catalog','get_browser_delivery_context']){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);
  await a.execute('search_browser_products',{store:'ozon',query:'shirt'});f.tabs.clear();
  await assert.rejects(a.execute(name,{store:'ozon',url:'https://www.ozon.ru/product/fixture-123/'}),/TAB_CLOSED/);
  assert.equal(f.calls.filter(c=>c[0]==='create').length,1);
 }
});
test('search never recreates foreign or incognito owned tabs',async()=>{
 for(const mutation of [t=>t.url='https://evil.test/',t=>t.incognito=true]){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);
  await a.execute('search_browser_products',{store:'ozon',query:'shirt'});mutation(f.tabs.get(100));
  await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/WRONG_PAGE/);
  assert.equal(f.calls.filter(c=>c[0]==='create').length,1);
 }
});
test('generic tab API errors and another missing-tab ID are not recovery evidence',async()=>{
 for(const message of ['Tabs service unavailable','No tab with id: 999.']){
  const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);
  await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
  f.api.tabs.get=async()=>{throw Error(message);};
  await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'}),/BROWSER_REQUEST_FAILED/);
  assert.equal(f.calls.filter(c=>c[0]==='create').length,1);
 }
});
test('abort while discovering a closed search tab prevents recreation',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']),controller=new AbortController();
 await a.execute('search_browser_products',{store:'ozon',query:'shirt'});
 f.api.tabs.get=async()=>{controller.abort();throw Error('No tab with id: 100.');};
 await assert.rejects(a.execute('search_browser_products',{store:'ozon',query:'shirt'},{signal:controller.signal}),/STOPPED/);
 assert.equal(f.calls.filter(c=>c[0]==='create').length,1);
});

test('complete old document with requested pending navigation waits without reading it',async()=>{
 const f=fixture(),create=f.api.tabs.create;let waits=0;
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url='https://www.ozon.ru/search/?text=old';tab.pendingUrl=options.url;return tab;};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{waits++;assert.equal(f.calls.filter(c=>c[0]==='script').length,0);const t=f.tabs.get(100);t.url=t.pendingUrl;delete t.pendingUrl;}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(waits,1);assert.equal(r.items.length,1);
});
test('pending canonical redirect discards old DOM before reading committed search',async()=>{
 const f=fixture();let reads=0;
 const canonical='https://www.ozon.ru/category/shirts-123/?category_was_predicted=true&deny_category_prediction=true&from_global=true&text=shirt';
 f.api.scripting.executeScript=async options=>{reads++;const t=f.tabs.get(options.target.tabId);if(reads===1){t.pendingUrl=canonical;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];}return [{frameId:0,result:result(t.url)}];};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{const t=f.tabs.get(100);t.url=t.pendingUrl;delete t.pendingUrl;}});
 const r=await a.execute('search_browser_products',{store:'ozon',query:'shirt'});assert.equal(reads,2);assert.equal(r.items.length,1);
});

test('slow canonical AliExpress navigation waits without spending DOM-read attempts',async()=>{
 const f=fixture();let now=0,reads=0;
 const initial=searchURL('aliexpress','shirt'),canonical=initial+'&g=y&page=1&searchInfo=fixture-search-metadata';
 f.api.scripting.executeScript=async options=>{
  reads++;const t=f.tabs.get(options.target.tabId);
  if(reads===1){t.pendingUrl=canonical;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];}
  assert.equal(t.pendingUrl,undefined);assert.equal(t.url,canonical);
  return [{frameId:0,result:{page_url:t.url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture shirt'}]}}];
 };
 const a=new BrowserAdapter(f.api,['aliexpress'],{clock:()=>now,sleep:async ms=>{
  now+=ms;const t=f.tabs.get(100);if(now>=2000){t.url=t.pendingUrl;delete t.pendingUrl;}
 }});
 const r=await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 assert.equal(reads,2);assert.equal(now,2000);assert.equal(r.items.length,1);
});

test('recognized pending search wait retains deadline, cancellation and query guards',async()=>{
 for(const outcome of ['timeout','cancel','changed_query']){
  const f=fixture(),controller=new AbortController();let now=0,reads=0;
  const initial=searchURL('aliexpress','shirt'),canonical=initial+'&g=y&page=1&searchInfo=fixture-search-metadata';
  f.api.scripting.executeScript=async options=>{reads++;f.tabs.get(options.target.tabId).pendingUrl=canonical;return [{frameId:0,result:{error:'PAGE_CHANGED'}}];};
  const a=new BrowserAdapter(f.api,['aliexpress'],{clock:()=>now,sleep:async ms=>{
   now+=ms;
   if(outcome==='cancel')controller.abort();
   if(outcome==='changed_query')f.tabs.get(100).pendingUrl=canonical.replace('SearchText=shirt','SearchText=other');
  }});
  const expected={timeout:/BROWSER_TIMEOUT/,cancel:/STOPPED/,changed_query:/PAGE_CHANGED/}[outcome];
  await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:'shirt'},{signal:controller.signal}),expected);
  assert.equal(reads,1);if(outcome==='timeout')assert.equal(now,15000);
 }
});

test('last read diagnostics expose only fixed navigation facts, never page values',async()=>{
 const f=fixture(),secret='PRIVATE-QUERY-VALUE',a=new BrowserAdapter(f.api,['aliexpress']);
 f.api.scripting.executeScript=async options=>{
  f.tabs.get(options.target.tabId).url='https://aliexpress.ru/account?credential='+secret;
  return [{frameId:0,result:{error:'PAGE_CHANGED',page_url:'https://private.test/'+secret,body:secret}}];
 };
 await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:secret}),/PAGE_CHANGED/);
 const status=await a.status(),d=status.stores[0].read_diagnostics;
 assert.equal(d.phase,'after_read');assert.equal(d.attempt,1);assert.equal(d.reader_error,'PAGE_CHANGED');
 assert.equal(d.target_class,'search');assert.equal(d.before.target_matches_url,true);
 assert.equal(d.after.target_matches_url,false);assert.equal(d.after.url_class,'other');assert.equal(d.document_unchanged,false);
 const serialized=JSON.stringify(status);for(const forbidden of [secret,'credential','private.test','https://','SearchText'])assert.equal(serialized.includes(forbidden),false);
 d.after.url_class='MUTATED';assert.equal((await a.status()).stores[0].read_diagnostics.after.url_class,'other');
});
test('unknown reader errors and browser statuses are not diagnostic strings',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['aliexpress']);
 f.api.scripting.executeScript=async options=>{
  f.tabs.get(options.target.tabId).status='PRIVATE-STATUS';return [{frameId:0,result:{error:'PRIVATE-ERROR'}}];
 };
 await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:'shirt'}),/CATALOG_NOT_READY/);
 const status=await a.status(),d=status.stores[0].read_diagnostics;
 assert.equal(d.after.status,'unknown');assert.equal(d.reader_error,null);assert.equal(JSON.stringify(status).includes('PRIVATE-'),false);
});

test('Lavka retries only an explicitly pre-mutation readiness refusal',async()=>{
 const f=fixture();let now=0,setters=0,reads=0,mutations=0;
 const a=new BrowserAdapter(f.api,['lavka'],{clock:()=>now,sleep:async ms=>now+=ms});
 f.api.scripting.executeScript=async o=>{
  if(o.func.name==='setLavkaQuery'){
   setters++;if(setters<3)return [{frameId:0,result:{error:'CATALOG_NOT_READY',mutation_started:false,document_ready:'interactive'}}];
   mutations++;const page_url='https://lavka.yandex.ru/search?text=milk';f.tabs.get(100).url=page_url;
   return [{frameId:0,result:{page_url,query:'milk',changed:true,before_signature:'old',document_ready:'complete',previous_query_empty:true,input_connected:true,post_input_matches_query:true}}];
  }
  reads++;const page_url=f.tabs.get(100).url;
  return [{frameId:0,result:{page_url,search_query:'milk',catalog_signature:'new',items:[{url:'https://lavka.yandex.ru/good/milk',name:'Milk'}]}}];
 };
 const r=await a.execute('search_browser_products',{store:'lavka',query:'milk'});
 assert.equal(setters,3);assert.equal(mutations,1);assert.equal(reads,1);assert.equal(now,400);assert.equal(r.items.length,1);
 assert.equal((await a.status()).stores[0].read_diagnostics.lavka_input.document_ready,'complete');
});
test('Lavka readiness wait retains deadline, cancellation, permissions and URL guards',async()=>{
 for(const outcome of ['timeout','cancel','permission','changed_url','unknown_outcome']){
  const f=fixture(),controller=new AbortController();let now=0,setters=0;
  const a=new BrowserAdapter(f.api,['lavka'],{clock:()=>now,sleep:async ms=>{
   now+=ms;if(outcome==='cancel')controller.abort();
   if(outcome==='permission')f.api.permissions.contains=async()=>false;
   if(outcome==='changed_url')f.tabs.get(100).url='https://lavka.yandex.ru/search?text=other';
  }});
  f.api.scripting.executeScript=async o=>{
   assert.equal(o.func.name,'setLavkaQuery');setters++;
   return [{frameId:0,result:{error:'CATALOG_NOT_READY',...(outcome==='unknown_outcome'?{}:{mutation_started:false}),document_ready:'interactive'}}];
  };
  const expected={timeout:/BROWSER_TIMEOUT/,cancel:/STOPPED/,permission:/STORE_PERMISSION_REQUIRED/,changed_url:/PAGE_CHANGED/,unknown_outcome:/CATALOG_NOT_READY/}[outcome];
  await assert.rejects(a.execute('search_browser_products',{store:'lavka',query:'milk'},{signal:controller.signal}),expected);
  if(outcome==='timeout')assert.equal(now,15000);else assert.equal(setters,1);
  assert.equal(a.refs.size,0);
 }
});

test('AliExpress navigation shape diagnoses fixed fields without emitting names or values',async()=>{
 const secret='PRIVATE-QUERY-VALUE',unknownName='PRIVATE-PARAM-NAME';
 const initial=searchURL('aliexpress',secret);
 const cases=[
  [initial+'&g=y&page=1&searchInfo=PRIVATE-METADATA&'+unknownName+'=PRIVATE-VALUE',{origin:'canonical',search_path:true,trailing_slash:false,search_text_count:1,g_count:1,page_count:1,search_info_count:1,unknown_count:1,expected_query_matches:true,g_y:true,page_one:true,search_info_valid:true}],
  [initial.replace('/wholesale?','/wholesale/?').replace('aliexpress.ru','www.aliexpress.ru')+'&SearchText=another&g=n&page=2&searchInfo=',{origin:'www',search_path:false,trailing_slash:true,search_text_count:2,g_count:1,page_count:1,search_info_count:1,unknown_count:0,expected_query_matches:false,g_y:false,page_one:false,search_info_valid:false}]
 ];
 for(const [actual,expected]of cases){
  const f=fixture(),create=f.api.tabs.create;
  f.api.tabs.create=async o=>{const tab=await create(o);tab.url=actual;return tab;};
  const a=new BrowserAdapter(f.api,['aliexpress']);
  await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:secret}),/PAGE_CHANGED/);
  const status=await a.status(),shape=status.stores[0].read_diagnostics.navigation.search_shape;
  assert.deepEqual(shape,expected);
  const serialized=JSON.stringify(status);for(const forbidden of [secret,unknownName,'PRIVATE-METADATA','PRIVATE-VALUE','SearchText','searchInfo','https://'])assert.equal(serialized.includes(forbidden),false);
 }
});

test('own navigation waits through a missing Chrome URL without reading an unverified page',async()=>{
 for(const outcome of ['commit','foreign','timeout','incognito','complete']){
  const f=fixture(),create=f.api.tabs.create;let now=0;
  f.api.tabs.create=async options=>{
   const tab=await create(options);
   return Object.assign(tab,{url:undefined,status:outcome==='complete'?'complete':'loading',incognito:outcome==='incognito'});
  };
  const a=new BrowserAdapter(f.api,['ozon'],{clock:()=>now,sleep:async ms=>{
   assert.equal(f.calls.some(([name])=>name==='script'),false);
   now+=ms;
   if(outcome!=='timeout')Object.assign(f.tabs.get(100),{status:'complete',url:outcome==='commit'?searchURL('ozon','shirt'):'https://example.org/'});
  }});
  const request=a.execute('search_browser_products',{store:'ozon',query:'shirt'});
  if(outcome==='commit')assert.equal((await request).items[0].name,'Fixture shirt');
  else{
   await assert.rejects(request,outcome==='timeout'?/BROWSER_TIMEOUT/:/WRONG_PAGE/);
   assert.equal(f.calls.some(([name])=>name==='script'),false);
   if(outcome==='incognito'||outcome==='complete')assert.equal(now,0);
  }
 }
});
test('AliExpress diagnostics tolerate a pending tab without a committed URL',async()=>{
 const f=fixture(),create=f.api.tabs.create;let waits=0;
 f.api.tabs.create=async o=>{const tab=await create(o);tab.url=undefined;tab.status='loading';tab.pendingUrl=o.url;return tab;};
 let a;
 a=new BrowserAdapter(f.api,['aliexpress'],{sleep:async()=>{
  waits++;const diagnostic=(await a.status()).stores[0].read_diagnostics.navigation;
  assert.equal(diagnostic.target_matches_pending,true);
  assert.deepEqual(diagnostic.search_shape,{origin:'other',search_path:false,trailing_slash:false,search_text_count:0,g_count:0,page_count:0,search_info_count:0,unknown_count:0,expected_query_matches:false,g_y:false,page_one:false,search_info_valid:false});
  const tab=f.tabs.get(100);tab.url=tab.pendingUrl;delete tab.pendingUrl;tab.status='complete';
 }});
 f.api.scripting.executeScript=async o=>[{frameId:0,result:{page_url:f.tabs.get(o.target.tabId).url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture shirt'}]}}];
 const r=await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 assert.equal(waits,1);assert.equal(r.items.length,1);
});
test('AliExpress diagnostic parameter counts are capped without retaining unknown names',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 f.api.tabs.create=async o=>{const tab=await create(o);tab.url+=('&g=y&PRIVATE-PARAM-NAME=PRIVATE-VALUE').repeat(101);return tab;};
 const a=new BrowserAdapter(f.api,['aliexpress']);
 await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:'shirt'}),/PAGE_CHANGED/);
 const status=await a.status(),shape=status.stores[0].read_diagnostics.navigation.search_shape;
 assert.equal(shape.g_count,100);assert.equal(shape.unknown_count,100);assert.equal(JSON.stringify(status).includes('PRIVATE-'),false);
});

test('AliExpress intermediate-to-final first-page metadata transition discards stale DOM',async()=>{
 const f=fixture(),create=f.api.tabs.create;let reads=0;
 const initial=searchURL('aliexpress','shirt'),intermediate=initial+'&g=y&page=1',canonical=intermediate+'&searchInfo=fixture-search-metadata';
 f.api.tabs.create=async o=>{const tab=await create(o);tab.url=intermediate;return tab;};
 f.api.scripting.executeScript=async o=>{
  reads++;const tab=f.tabs.get(o.target.tabId);
  if(reads===1){assert.equal(o.args[0].expectedURL,intermediate);tab.url=canonical;
   return [{frameId:0,result:{page_url:intermediate,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Discarded stale item'}]}}];
  }
  assert.equal(o.args[0].expectedURL,canonical);
  return [{frameId:0,result:{page_url:canonical,items:[{url:'https://aliexpress.ru/item/1005009876543210.html',name:'Fresh shirt'}]}}];
 };
 const a=new BrowserAdapter(f.api,['aliexpress'],{sleep:async()=>{}});
 const r=await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 assert.equal(reads,2);assert.equal(r.items[0].name,'Fresh shirt');
 assert.equal(a.refs.has('aliexpress|https://aliexpress.ru/item/1005001234567890.html'),false);
 assert.equal(a.refs.has('aliexpress|https://aliexpress.ru/item/1005009876543210.html'),true);
 assert.equal(f.calls.filter(c=>c[0]==='update').length,0);
});
test('fresh PDP reference recreates only its confirmed closed owned tab in background',async()=>{
 const f=fixture(),a=new BrowserAdapter(f.api,['ozon']);await a.execute('search_browser_products',{store:'ozon',query:'shirt'});f.tabs.clear();
 const r=await a.execute('get_browser_product',{store:'ozon',url:'https://www.ozon.ru/product/fixture-123/'});
 assert.equal(r.items.length,1);const created=f.calls.filter(c=>c[0]==='create').at(-1)[1];assert.equal(created.active,false);assert.equal(created.url,'https://www.ozon.ru/product/fixture-123/');
});


test('slow AliExpress catalog can finish after the generic eight-read budget',async()=>{
 const f=fixture();let reads=0,now=0;
 f.api.scripting.executeScript=async options=>++reads<10?[{frameId:0,result:{error:'CATALOG_NOT_READY'}}]:[{frameId:0,result:{page_url:f.tabs.get(options.target.tabId).url,items:[{url:'https://aliexpress.ru/item/1005001234567890.html',name:'Fixture shirt'}]}}];
 const a=new BrowserAdapter(f.api,['aliexpress'],{clock:()=>now,sleep:async ms=>{now+=ms;}});
 const r=await a.execute('search_browser_products',{store:'aliexpress',query:'shirt'});
 assert.equal(r.items.length,1);assert.equal(reads,10);assert.equal(now,3600);
});
test('slow AliExpress never starts a DOM read after the original deadline',async()=>{
 const f=fixture();let reads=0,now=0;
 f.api.scripting.executeScript=async()=>{reads++;return [{frameId:0,result:{error:'CATALOG_NOT_READY'}}];};
 const a=new BrowserAdapter(f.api,['aliexpress'],{clock:()=>now,sleep:async()=>{now=15000;}});
 await assert.rejects(a.execute('search_browser_products',{store:'aliexpress',query:'shirt'}),/BROWSER_TIMEOUT/);
 assert.equal(reads,1);
});


test('Ozon query-preserving category and brand prediction is a bounded catalog route',()=>{
 const initial=searchURL('ozon','WAGO 221-2411');
 const actual='https://ozon.ru/category/clamps-123/brand-456/?brand_was_predicted=true&category_was_predicted=true&deny_category_prediction=true&text=WAGO+221-2411';
 assert.equal(samePageURL('ozon',initial,actual),true);assert.equal(catalogURL('ozon',actual),true);
 for(const bad of [actual.replace('WAGO+221-2411','other'),actual+'&text=WAGO+221-2411',actual+'&currency_price=1',actual.replace('brand_was_predicted=true','brand_was_predicted=false'),actual.replace('brand_was_predicted=true&',''),actual.replace('/brand-456/','/brand-456/extra-789/'),actual.replace('https://ozon.ru','https://evil.test'),actual.replace('deny_category_prediction=true','deny_category_prediction=false')])assert.equal(samePageURL('ozon',initial,bad),false,bad);
 assert.equal(catalogURL('ozon',actual.replace('/brand-456/','/brand-456/extra-789/')),false);
});
test('Ozon predicted brand redirect can commit before DOM read',async()=>{
 const f=fixture(),create=f.api.tabs.create;
 const actual='https://ozon.ru/category/clamps-123/brand-456/?brand_was_predicted=true&category_was_predicted=true&deny_category_prediction=true&text=WAGO+221-2411';
 f.api.tabs.create=async options=>{const tab=await create(options);tab.url=actual;return tab;};
 const a=new BrowserAdapter(f.api,['ozon']);
 const r=await a.execute('search_browser_products',{store:'ozon',query:'WAGO 221-2411'});
 assert.equal(r.items.length,1);
 assert.equal((await a.execute('read_browser_catalog',{store:'ozon'})).items.length,1);
});

test('Ozon COMMO same-query global search canonicalization is bounded',()=>{
 const query='COMMO Range Cable USB-C USB-C 2.2м Dim Gray',expected=searchURL('ozon',query);
 const u=new URL('/search/','https://ozon.ru');u.searchParams.set('from_global','true');u.searchParams.set('text',query);
 assert.equal(samePageURL('ozon',expected,u.href),true);
 for(const bad of [u.href+'&text=other',u.href+'&sort=price',u.href+'&from_global=true',u.href.replace('from_global=true','from_global=false'),u.href.replace('https://ozon.ru','https://evil.test'),u.href.replace('/search/','/highlight/'),u.href.replace('Dim+Gray','other')])assert.equal(samePageURL('ozon',expected,bad),false,bad);
});
test('Ozon COMMO global search pending URL waits for its exact committed document',async()=>{
 const f=fixture(),create=f.api.tabs.create,originalGet=f.api.tabs.get;let reads=0;
 const query='COMMO Range Cable USB-C USB-C 2.2м Dim Gray',u=new URL('/search/','https://ozon.ru');u.searchParams.set('from_global','true');u.searchParams.set('text',query);
 f.api.tabs.create=async options=>{const t=await create(options);Object.assign(f.tabs.get(t.id),{status:'loading',pendingUrl:u.href});return {...f.tabs.get(t.id)};};
 f.api.tabs.get=async id=>{const t=await originalGet(id);if(t.pendingUrl&&++reads>1){Object.assign(f.tabs.get(id),{url:u.href,status:'complete'});delete f.tabs.get(id).pendingUrl;return {...f.tabs.get(id)};}return t;};
 const a=new BrowserAdapter(f.api,['ozon'],{sleep:async()=>{}});
 const r=await a.execute('search_browser_products',{store:'ozon',query,limit:5});assert.equal(r.items.length,1);assert.ok(reads>=2);
});

test('reconnect reuses the service tab without adopting an existing personal shop tab',async()=>{
 const f=fixture(),saved={};
 f.api.storage={session:{get:async key=>({[key]:saved[key]}),set:async values=>Object.assign(saved,values)}};
 f.tabs.set(1,{id:1,url:'https://www.ozon.ru/',incognito:false});
 const first=new BrowserAdapter(f.api,['ozon']);
 await first.execute('search_browser_products',{store:'ozon',query:'first'});
 first.close();
 const second=new BrowserAdapter(f.api,['ozon']);
 await second.execute('search_browser_products',{store:'ozon',query:'second'});
 assert.equal(f.calls.filter(([action])=>action==='create').length,1);
 assert.equal(f.tabs.get(1).url,'https://www.ozon.ru/');
 f.tabs.delete(100);
 await second.execute('search_browser_products',{store:'ozon',query:'third'});
 const third=new BrowserAdapter(f.api,['ozon']);
 await third.execute('search_browser_products',{store:'ozon',query:'fourth'});
 assert.equal(f.calls.filter(([action])=>action==='create').length,2);
});
