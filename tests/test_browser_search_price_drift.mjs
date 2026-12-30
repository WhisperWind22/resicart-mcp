import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {searchNavigation} from '../extensions/resicart-browser-mcp/browser-search.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/browser-observations.mjs';
import {STORES,searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';

const query='fixture',ordinary='100 ₽',conditional='100 ₽ с картой';
const product=(id,sku)=>({
 ozon:`https://www.ozon.ru/product/fixture-${sku}/`,
 ozon_fresh:`https://www.ozon.ru/product/fixture-${sku}/?miniapp=supermarket`,
 wildberries:`https://www.wildberries.ru/catalog/${sku}/detail.aspx`,
 lamoda:`https://www.lamoda.ru/p/fixture${sku}/shirt/`,
 aliexpress:`https://aliexpress.ru/item/100500123456700${sku}.html`,
 yandex_market:`https://market.yandex.ru/card/fixture/${sku}`,
 lavka:`https://lavka.yandex.ru/good/fixture-${sku}`,
 samokat:`https://samokat.ru/product/fixture-${sku}`,
})[id];
const price=(text,source='visible_dom')=>({price_text:text,price_source:source,price_candidates:[{text,source}]});

function fixture(store='ozon',{limit=1,max_price,nativeNext=false,scroll=false,items:initial=[1,2,3],priceBySKU={}}={}){
 const url=store==='lavka'?STORES.lavka.root:searchURL(store,query);
 const tab={id:1,url,status:'complete',incognito:false,active:true},tabs=new Map([[1,tab]]);
 const row=sku=>({url:product(store,sku),name:`Fixture ${sku}`,...price(priceBySKU[sku]??ordinary),
  ...(store==='ozon_fresh'?{fresh_offer:{sku:String(sku),delivery_schema:'131',purchase_capacity:10}}:{})});
 let items=initial.map(row),fragment=[],afterAction=null,afterFragment=null,actions=0,reads=0,opened=0,removed=0;
 const page=(pageURL,rows,hasNext=nativeNext)=>({page_url:pageURL,search_query:query,items:rows,
  ...(store==='ozon_fresh'?{fresh_channel_verified:true}:{}),
  ...(store==='lavka'?{lavka_format:'nearby',catalog_signature:rows.map(x=>x.url).join('\n')}:{}),
  search_navigation:{root_present:true,native_next:hasNext,document_visibility:'visible',...(scroll?{tail_sku:String(initial.at(-1))}:{})}});
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{
  get:async id=>({...tabs.get(id)}),create:async options=>{
   opened++;tabs.set(2,{...options,id:2,status:'complete',incognito:false});return {...tabs.get(2)};
  },remove:async id=>{assert.equal(id,2);tabs.delete(id);removed++;},
 },scripting:{executeScript:async ({func,target,args:[args]})=>{
  const response=(result,id=1)=>[{frameId:0,documentId:`doc-${id}`,result}];
  if(func.name==='freshNextPage')return response({page_url:url,next_url:url+'&layout_page_index=2&page=2&paginator_token=1234567&search_page_state='+'a'.repeat(136)+'&start_page_id='+'b'.repeat(32)});
  if(func.name==='scrollOzonSearch'){
   actions++;items=afterAction;return response({page_url:url,attempted:true,outcome:'dispatched'});
  }
  reads++;
  if(args.freshFragment){const fragmentPage=page(tabs.get(target.tabId).url,fragment,false);if(afterFragment)items=afterFragment;return response(fragmentPage,2);}
  return response(page(url,items));
 }}};
 const adapter=new BrowserAdapter(api,[store],{clock:()=>1,sleep:async()=>{}});
 adapter.tab=async()=>({...tab});
 const binding={store,query,contextKey:'context',limit,filter:max_price?{max_price}:undefined};
 const frame=page(url,items),data=validatePageResult(store,frame,url,30),navigation=searchNavigation(store,frame,data.items,'doc-1');
 const search_ref=adapter.searches.create(binding);
 adapter.searches.append({search_ref,...binding,items:data.items,metadata:data,...navigation});
 adapter.searchSnapshots.set(store,{search_ref,contextKey:binding.contextKey,query,tabID:1,documentURL:url,documentId:'doc-1',
  until:600001,fingerprint:JSON.stringify(data.items.map(x=>x.sku)),navigation,lavkaMetadata:store==='lavka'?{lavka_format:'nearby'}:{}});
 for(const item of data.items)adapter.refs.set(store+'|'+item.url,600001);
 adapter.rememberGroceryOffers(store,data.items);
 const first=adapter.searches.page({search_ref,...binding});
 return {row,first,
  change:(index,update)=>{items[index]={...items[index],...update};},append:id=>items.push(row(id)),
  freshPage:rows=>{fragment=rows;},parentAfterFragment:rows=>{afterFragment=rows;},afterScroll:rows=>{afterAction=rows;},
  counts:()=>({actions,reads,opened,removed}),
  next:(cursor=first.next_cursor,extra={})=>adapter.execute('search_browser_products',{store,query,cursor,...extra})};
}

test('cursor rejects a changed amount for a buffered SKU in every native storefront',async()=>{
 for(const store of ['ozon','ozon_fresh','wildberries','lamoda','aliexpress','yandex_market','lavka','samokat']){
  const f=fixture(store);f.change(1,price('120 ₽'));
  await assert.rejects(f.next(),/^Error: SEARCH_CURSOR_EXPIRED$/,store);
  const {reads}=f.counts();
  f.change(1,price(ordinary));
  await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/,store);
  assert.equal(f.counts().reads,reads,store);
 }
});

test('replay rejects drift in payment caption, candidate, provenance, or disappearance with unchanged SKU',async()=>{
 for(const changed of [price(conditional),{price_candidates:price(conditional).price_candidates},price(ordinary,'json_ld'),{price_text:null,price_source:null,price_candidates:[]}]){
  const f=fixture();const second=await f.next();
  assert.deepEqual(await f.next(),second);
  f.change(1,changed);
  await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/);
  await assert.rejects(f.next(second.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 }
});

test('passive tail additions and lazy image hydration preserve exact replay when the price is unchanged',async()=>{
 const f=fixture('ozon',{items:[1,2]});
 f.change(1,{image_url:'https://ir.ozone.ru/fixture.jpg'});f.append(3);
 const second=await f.next(),third=await f.next(second.next_cursor);
 assert.equal(second.items[0].sku,'2');assert.equal(second.items[0].price_text,ordinary);assert.deepEqual(await f.next(),second);
 assert.equal(third.items[0].sku,'3');assert.equal(third.next_cursor,null);assert.equal(f.counts().actions,0);
});

test('post-scroll price drift rejects the cursor even if the same read adds a new tail',async()=>{
 const f=fixture('ozon',{items:[1,2],limit:2,scroll:true});
 f.afterScroll([{...f.row(2),...price(conditional)},f.row(3)]);
 await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/);
 assert.equal(f.counts().actions,1);
 await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/);
 assert.equal(f.counts().actions,1);
});

test('a previously excluded SKU crossing an explicit Fresh price filter expires the cursor',async()=>{
 const f=fixture('ozon_fresh',{max_price:150,priceBySKU:{3:conditional}});
 assert.deepEqual((await f.next()).items.map(row=>row.sku),['2']);
 f.change(2,price(ordinary));
 await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/);
 const g=fixture('ozon_fresh',{max_price:150});
 const second=await g.next(undefined,{max_price:150});
 assert.equal(second.filter_scope,'observed_search_cards');
 assert.deepEqual(await g.next(),second);
 await assert.rejects(g.next(undefined,{max_price:120}),/SEARCH_CURSOR_EXPIRED/);
});

test('Fresh page two rejects a price conflict with the verified parent and closes its temporary tab',async()=>{
 for(const concurrent of [false,true]){
  const f=fixture('ozon_fresh',{items:[1],nativeNext:true});
  const overlap=concurrent?2:1;
  if(concurrent)f.parentAfterFragment([f.row(1),f.row(2)]);
  f.freshPage([{...f.row(overlap),...price(conditional)},f.row(3)]);
  await assert.rejects(f.next(),/SEARCH_CURSOR_EXPIRED/);
  assert.equal(f.counts().opened,1);assert.equal(f.counts().removed,1);
 }
});
