import test from 'node:test';
import assert from 'node:assert/strict';
import {SearchState} from '../extensions/resicart-browser-mcp/search-state.mjs';
import {searchFilters} from '../extensions/resicart-browser-mcp/search-filters.mjs';
import {groceryNavigationTail,grocerySearchAction,grocerySearchProof,preservesSearchOrder,scrollGrocerySearch} from '../extensions/resicart-browser-mcp/search-grocery-navigation.mjs';
import {scrollOzonSearch} from '../extensions/resicart-browser-mcp/search-navigation.mjs';

const freshPage='https://www.ozon.ru/category/supermarket-25000/?miniapp=supermarket&text=milk';
const lavkaPage='https://lavka.yandex.ru/search?text=milk';
const freshURL=id=>`https://www.ozon.ru/product/milk-${id}/?miniapp=supermarket`;
const lavkaURL=(id,format)=>`https://lavka.yandex.ru/${format==='large'?'supermarket/':''}good/milk-${id}`;
const metadata={source:'browser_dom',observed_at:'2026-01-01T00:00:00Z'};
const tailId=(id,format)=>new URL(lavkaURL(id,format)).pathname;
const row=(url,name,price='100 ₽',source='visible_dom',candidates=[{text:price,source}])=>({url,name,price_text:price,price_source:source,price_candidates:candidates,
 ...(url.includes('miniapp=supermarket')?{fresh_offer:{sku:url.match(/(\d+)\/\?/)[1],delivery_schema:'131',purchase_capacity:4}}:{})});

function registry(store,filterArgs){
 let token=0;
 const state=new SearchState({tokenFactory:()=>String(++token)});
 const base={store,query:'milk',contextKey:'bound',limit:2};
 const filter=searchFilters(store,filterArgs);
 const ref=state.create({...base,filter});
 const bound={...base,search_ref:ref};
 return {state,bound,base,append:(items,navigation)=>state.append({...bound,items,metadata,...navigation}),page:()=>state.page(bound)};
}

test('local title and visible-price bounds ignore uncertain prices and preserve cursor conditions',()=>{
 const f=registry('ozon_fresh',{title_contains:'  ТЁПЛОЕ   молоко ',min_price:100,max_price:100.01});
 f.append([
  row(freshURL(1),'Теплое молоко'),
  row(freshURL(2),'Тёплое молоко','100,01 ₽'),
  row(freshURL(3),'Тёплое молоко','100,02 ₽'),
  row(freshURL(4),'Тёплое молоко','100 ₽ / л'),
  row(freshURL(5),'Тёплое молоко','100 ₽','json_ld'),
  row(freshURL(6),'Тёплое молоко','100 ₽ с картой'),
  row(freshURL(7),'Тёплое молоко','100 ₽','visible_dom',[{text:'100 ₽',source:'visible_dom'},{text:'110 ₽',source:'visible_dom'}]),
  row(freshURL(8),'Холодное молоко'),
 ],{next_step:'load_more'});
 const page=f.page();
 assert.deepEqual(page.items.map(x=>x.sku),['1','2']);
 assert.equal(page.filter_scope,'observed_search_cards');assert.equal(page.complete,false);
 const cursor={...f.base,cursor:page.next_cursor};
 assert.throws(()=>f.state.next({...cursor,filter:{max_price:100.01}}),/SEARCH_CURSOR_EXPIRED/);
 assert.equal(f.state.next(cursor).needs_navigation,true);
 const next=f.state.complete({...cursor,items:[row(freshURL(9),'Тёплое молоко')],metadata});
 assert.deepEqual(next.items.map(x=>x.sku),['9']);assert.equal(next.has_more,null);
 assert.deepEqual(next.filters,{title_contains:'теплое молоко',min_price:100,max_price:100.01});
});

test('zero local matches can continue, but nonmatches consume the shared raw observation budget',()=>{
 for(const format of ['nearby','large']){
  const f=registry('lavka',{title_contains:'молоко'});
  f.append([row(lavkaURL(0,format),'Кефир')],{next_step:'load_more'});
  const page=f.page(),cursor={...f.base,cursor:page.next_cursor};
  assert.equal(page.returned,0);assert.equal(page.has_more,true);
  assert.equal(f.state.next(cursor).needs_navigation,true);
  const items=Array.from({length:499},(_,i)=>row(lavkaURL(i+1,format),'Кефир'));
  const capped=f.state.complete({...cursor,items,metadata,next_step:'load_more'});
  assert.equal(capped.returned,0);assert.equal(capped.next_cursor,null);assert.equal(capped.has_more,null);
  assert.equal(capped.continuation_limited,'SEARCH_BUFFER_LIMIT');assert.equal(capped.filter_scope,'observed_search_cards');
 }
 for(const args of [{min_price:20,max_price:10},{max_price:0},{min_price:1.001},{max_price:'100'},{title_contains:'  '}]){
  assert.throws(()=>searchFilters('lavka',args),/INVALID_ARGUMENTS/);
 }
 assert.throws(()=>searchFilters('ozon',{max_price:100}),/INVALID_ARGUMENTS/);
});

function dom({store='ozon_fresh',format='nearby',page,query='milk',catalogIds=[1,2],mixed=false,offer=true,duplicateRoot=false,visible=true,dialog=false,rawState,scrollError=false}={},run){
 const saved=new Map(['document','location','getComputedStyle'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 const current=page??(store==='ozon_fresh'?freshPage:store==='ozon'?'https://www.ozon.ru/search/?text=milk':lavkaPage);
 const scrolled=[];
 const node=(props={})=>({getClientRects:()=>[{}],closest:()=>null,isConnected:true,...props});
 const anchor=href=>node({href,getAttribute:()=>href,scrollIntoView:()=>{scrolled.push(href);if(scrollError)throw Error();}});
 const state=value=>({getAttribute:()=>JSON.stringify(value)});
 const priceOffer=sku=>({sku,action:{link:freshURL(sku)},multiButton:{expressButton:{type:'addToCart',addToCart:{skuId:String(sku),
  actionButton:{common:{testInfo:{automatizationId:'freshAddToCart'},action:{id:'addToCart',params:{id:String(sku),selectedDeliverySchema:'131'}}}},
  theme:{styleWrapper:{style:'DEFAULT_FRESH'}},quantityButton:{maxItems:4}}}}});
 const cards=catalogIds.map(id=>node({closest:selector=>selector==='[data-widget="tileGridDesktop"]'?{}:null,
  querySelectorAll:()=>[anchor(store==='ozon'?freshURL(id).replace('?miniapp=supermarket',''):freshURL(id)),...(mixed?[anchor(freshURL(id).replace('?miniapp=supermarket',''))]:[])],
  scrollIntoView:()=>{scrolled.push(id);if(scrollError)throw Error();}}));
 const links=catalogIds.map(id=>anchor(lavkaURL(id,format)));
 if(mixed)links.splice(1,0,anchor(lavkaURL('mixed',format==='nearby'?'large':'nearby')));
 const root=node({querySelectorAll:()=>store==='lavka'?links:cards});
 const radio=(id,checked)=>node({control:{type:'radio',name:'depot',form:null,checked},innerText:id,contains:()=>true});
 const nearby=radio('Лавка у дома',format==='nearby'),large=radio('Большая Лавка',format==='large');
 const switcher=node({querySelectorAll:selector=>selector.includes('-regular')?[nearby]:[large]});
 const bar=state({context:{contextTitle:'Ozon Fresh',link:'/category/supermarket-25000/?miniapp=supermarket&text={value}'},text:query});
 const grid=rawState?{getAttribute:()=>rawState}:state({items:offer?catalogIds.map(priceOffer):[]});
 globalThis.location={href:current};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={visibilityState:visible?'visible':'hidden',readyState:'complete',title:'Milk',body:{innerText:''},querySelectorAll:selector=>{
  if(selector.startsWith('#paginator')||selector.startsWith('main '))return duplicateRoot?[root,root]:[root];
  if(selector.startsWith('[id^="state-searchBarDesktop'))return [bar];
  if(selector.startsWith('[id^="state-tileGridDesktop'))return [grid];
  if(selector.startsWith('header'))return [switcher];
  if(selector.startsWith('input[type="search"]'))return [node({value:query})];
  if(selector==='[role="dialog"],dialog[open]'&&dialog)return [node()];
  return [];
 }};
 try{
  const id=catalogIds.at(-1),snapshot={documentURL:current,query:'milk',documentId:'fixture',lavkaMetadata:{lavka_format:format}};
  const args={store,expectedURL:current,expectedQuery:'milk',expectedFormat:format,expectedTailSKU:store==='lavka'?tailId(id,format):String(id)};
  return run({args,snapshot,scrolled,action:override=>scrollGrocerySearch({...args,...override})});
 }finally{for(const [key,descriptor] of saved)if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}
}

test('only the exact proven Fresh tail and both Lavka format tails scroll; ordinary Ozon keeps its action',()=>{
 for(const [store,format,expected] of [['ozon_fresh','nearby',2],['lavka','nearby',lavkaURL(2,'nearby')],['lavka','large',lavkaURL(2,'large')]]){
  dom({store,format},({args,snapshot,scrolled})=>{
   const operation=grocerySearchAction(store,snapshot,args.expectedTailSKU);
   assert.equal(operation.func(...operation.args).outcome,'dispatched');assert.deepEqual(scrolled,[expected]);
   assert.throws(()=>grocerySearchAction(store,{...snapshot,documentId:null},args.expectedTailSKU),/SEARCH_CURSOR_EXPIRED/);
  });
 }
 dom({store:'ozon'},({args,scrolled})=>{assert.equal(scrollOzonSearch(args).outcome,'dispatched');assert.deepEqual(scrolled,[2]);});
});

test('drift, mixed results, missing proof and visible blockers do not scroll',()=>{
 for(const [config,override,error,refusal] of [
  [{},{expectedURL:'https://example.org/'},'PAGE_CHANGED','url_changed'],
  [{},{expectedTailSKU:'1'},'PAGE_CHANGED','tail_changed'],
  [{query:'yogurt'},{},'SEARCH_QUERY_UNVERIFIED'],
  [{page:freshPage+'&miniapp=supermarket'},{},'FRESH_CHANNEL_UNVERIFIED'],
  [{mixed:true},{},'FRESH_OFFER_UNVERIFIED'],
  [{offer:false},{},'FRESH_OFFER_UNVERIFIED'],
  [{duplicateRoot:true},{},'CATALOG_NOT_READY'],
  [{visible:false},{},'CATALOG_NOT_READY'],
  [{store:'lavka',format:'large'},{expectedFormat:'nearby'},'LAVKA_FORMAT_UNVERIFIED'],
  [{store:'lavka',mixed:true},{},'LAVKA_FORMAT_UNVERIFIED'],
  [{store:'lavka',query:'different'},{},'SEARCH_QUERY_UNVERIFIED'],
  [{store:'lavka',dialog:true},{},'CATALOG_NOT_READY'],
 ])dom(config,({action,scrolled})=>{
  const ack=action(override);
  assert.deepEqual([ack.error,ack.attempted,ack.refusal],[error,false,refusal]);assert.equal(scrolled.length,0);
 });
});

test('bounded reads refuse overflow; an uncertain dispatch is not a safe retry',()=>{
 for(const config of [
  {catalogIds:Array.from({length:501},(_,i)=>i+1)},
  {store:'lavka',catalogIds:Array.from({length:501},(_,i)=>i+1)},
  {store:'lavka',catalogIds:Array(2501).fill(2)},
 ])dom(config,({action,scrolled})=>{assert.equal(action().error,'SEARCH_BUFFER_LIMIT');assert.equal(scrolled.length,0);});
 dom({rawState:' '.repeat(524289)},({action,scrolled})=>{assert.equal(action().error,'FRESH_OFFER_UNVERIFIED');assert.equal(scrolled.length,0);});
 dom({scrollError:true},({action,scrolled})=>{const ack=action();assert.equal(ack.outcome,'unknown');assert.equal(ack.attempted,true);assert.equal(scrolled.length,1);});
});

test('a navigation descriptor must match the tail and native channel/format, and readback must preserve old ordered identities',()=>{
 const url=lavkaURL(2,'large'),id=tailId(2,'large'),items=[{url}];
 const result={search_query:'milk',catalog_signature:url,lavka_format:'large',items,search_navigation:{tail_sku:id}};
 assert.equal(groceryNavigationTail('lavka',result,items,[id]),id);
 assert.equal(groceryNavigationTail('lavka',{...result,lavka_format:null},items,[id]),null);
 assert.equal(groceryNavigationTail('lavka',result,items,['/supermarket/good/other']),null);
 assert.throws(()=>grocerySearchProof('lavka',{...result,catalog_signature:url+'\n'+lavkaURL(3,'nearby')},'milk','large'),/LAVKA_FORMAT_UNVERIFIED/);
 assert.throws(()=>grocerySearchProof('lavka',result,'yogurt','large'),/SEARCH_QUERY_UNVERIFIED/);
 const fresh={search_query:'milk',fresh_channel_verified:true,search_navigation:{tail_sku:'2'}};
 assert.equal(groceryNavigationTail('ozon_fresh',fresh,[{url:freshURL(2)}],['2']),null);
 assert.equal(groceryNavigationTail('ozon_fresh',fresh,[{url:freshURL(2),fresh_offer:{sku:'2'}}],['2']),'2');
 assert.equal(preservesSearchOrder(['1','2'],['1','3','2','4']),true);
 assert.equal(preservesSearchOrder(['1','2'],['2','1','3']),false);
 assert.equal(preservesSearchOrder(['1','2'],['2','3']),false);
});
