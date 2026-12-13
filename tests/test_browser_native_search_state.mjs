import test from 'node:test';
import assert from 'node:assert/strict';
import {SearchState} from '../extensions/resicart-browser-mcp/search-state.mjs';
const stamp='2026-11-23T09:00:00.000Z',later='2026-11-23T09:01:00.000Z';
const meta=(observed_at=stamp)=>({source:'browser_dom',observed_at,note:'Loaded cards',address_verified:true,complete:true,cookie:'PRIVATE_MARKER'});
const row=id=>({url:'https://www.ozon.ru/product/fixture-'+id+'/',name:'Product '+id,price_text:'100 ₽',price_source:'visible_dom',price_candidates:[{text:'100 ₽',source:'visible_dom'}],cookie:'PRIVATE_MARKER',variant_verified:true,available:true});
function fixture(limit=10){let now=0,seq=0;const state=new SearchState({clock:()=>now,tokenFactory:()=>String(++seq)}),binding={store:'ozon',query:'fixture',contextKey:'doc1',limit};const ref=state.create(binding);return {state,ref,binding,advance:ms=>now+=ms};}
const namedRow=(id,name)=>({...row(id),name});
function queryFixture(query,limit=10,store='ozon'){
 const state=new SearchState();
 const binding={store,query,contextKey:'doc1',limit};
 return {state,ref:state.create(binding),binding};
}
const append=(f,items,extra={})=>f.state.append({search_ref:f.ref,...f.binding,items,metadata:meta(),...extra});
const first=f=>f.state.page({search_ref:f.ref,...f.binding});
const next=(f,cursor,extra={})=>f.state.next({cursor,...f.binding,...extra});

test('30 observed rows are delivered as three chunks without dropping the tail',()=>{
 const f=fixture();append(f,Array.from({length:30},(_,i)=>row(i+1)));
 const a=first(f),b=next(f,a.next_cursor),c=next(f,b.next_cursor);
 assert.deepEqual([...a.items,...b.items,...c.items].map(x=>x.sku),Array.from({length:30},(_,i)=>String(i+1)));
 assert.equal(c.returned,10);assert.equal(c.next_cursor,null);assert.equal(c.has_more,null);assert.equal(c.observed_end,false);assert.equal(c.complete,false);
 assert.deepEqual(first(f),a); // The initial result is replayable too.
});
test('cached cursor replay is isolated and does not consume another chunk',()=>{
 const f=fixture(1);append(f,[row(1),row(2),row(3)]);const a=first(f),b=next(f,a.next_cursor),again=next(f,a.next_cursor);
 assert.deepEqual(again,b);b.items[0].name='changed';assert.equal(next(f,a.next_cursor).items[0].name,'Product 2');assert.equal(next(f,again.next_cursor).items[0].sku,'3');
});
test('omitted continuation limit inherits the initial size; changing it fails before consumption',()=>{
 const f=fixture(2);append(f,[row(1),row(2),row(3)]);const a=first(f);
 assert.throws(()=>next(f,a.next_cursor,{limit:1}),/SEARCH_CURSOR_EXPIRED/);
 const b=next(f,a.next_cursor,{limit:undefined});assert.equal(b.returned,1);assert.equal(b.items[0].sku,'3');
});
test('overflow is consumed before navigation and batches keep their own observation time',()=>{
 const f=fixture(2);append(f,[row(1),row(2),row(3)],{next_step:'load_more'});const a=first(f),b=next(f,a.next_cursor);
 assert.equal(b.returned,1);assert.equal(b.observed_at,stamp);assert.equal(b.needs_navigation,undefined);
 const step=next(f,b.next_cursor);assert.deepEqual(step,{needs_navigation:true,next_step:'load_more',search_ref:f.ref});
 assert.throws(()=>next(f,b.next_cursor),/SEARCH_CURSOR_PENDING/);
 const c=f.state.complete({cursor:b.next_cursor,...f.binding,nextContextKey:'doc2',items:[row(3),row(4),row(5)],metadata:meta(later),next_step:null,observed_end:true});
 assert.deepEqual(c.items.map(x=>x.sku),['4','5']);assert.equal(c.observed_at,later);assert.equal(c.observed_end,true);assert.equal(c.has_more,false);assert.equal(c.complete,false);
 assert.deepEqual(f.state.complete({cursor:b.next_cursor,...f.binding,nextContextKey:'doc2',items:[],metadata:meta()}),c);
 assert.throws(()=>next(f,b.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 assert.deepEqual(next(f,b.next_cursor,{contextKey:'doc2'}),c);
});
test('a short earlier batch is returned before a later batch rather than mixing timestamps',()=>{
 const f=fixture(2);append(f,[row(1)],{next_step:'next_page'});append(f,[row(2),row(3)],{metadata:meta(later)});
 const a=first(f),b=next(f,a.next_cursor);assert.equal(a.returned,1);assert.equal(a.observed_at,stamp);assert.equal(b.observed_at,later);assert.deepEqual(b.items.map(x=>x.sku),['2','3']);
});
test('duplicates use canonical product identity within and across source batches',()=>{
 const f=fixture(3);append(f,[row(1),{...row(1),url:'https://ozon.ru/product/other-slug-1/'},row(2)]);append(f,[row(2),row(3)]);
 const a=first(f),b=next(f,a.next_cursor);assert.deepEqual(a.items.map(x=>x.sku),['1','2']);assert.deepEqual(b.items.map(x=>x.sku),['3']);
});
test('foreign store/query/document/reference is refused without consuming a valid cursor',()=>{
 const f=fixture(1);append(f,[row(1),row(2)]);const a=first(f);
 for(const extra of [{store:'lamoda'},{query:'other'},{contextKey:'manual-navigation'}])assert.throws(()=>next(f,a.next_cursor,extra),/SEARCH_CURSOR_EXPIRED/);
 assert.throws(()=>f.state.page({search_ref:'search_unknown',...f.binding}),/SEARCH_REFERENCE_EXPIRED/);
 assert.equal(next(f,a.next_cursor).items[0].sku,'2');
});
test('expiry is fixed at creation and new observations do not extend it',()=>{
 const f=fixture(1);append(f,[row(1),row(2)]);const a=first(f);f.advance(599999);append(f,[row(3)]);f.advance(1);
 assert.throws(()=>next(f,a.next_cursor),/SEARCH_CURSOR_EXPIRED/);assert.throws(()=>first(f),/SEARCH_REFERENCE_EXPIRED/);assert.equal(f.state.searches.size,0);assert.equal(f.state.cursors.size,0);
});
test('explicit invalidation and the 20-search capacity remove all associated cursors',()=>{
 const f=fixture(1);append(f,[row(1),row(2)]);const a=first(f);
 for(let i=0;i<20;i++)f.state.create({...f.binding,query:'search '+i});
 assert.equal(f.state.searches.size,20);assert.throws(()=>next(f,a.next_cursor),/SEARCH_CURSOR_EXPIRED/);
 f.state.invalidate('ozon');assert.equal(f.state.searches.size,0);assert.equal(f.state.cursors.size,0);
});
test('500 identities are retained, all buffered rows can be read, and further navigation is explicit budget refusal',()=>{
 const f=fixture(30);append(f,Array.from({length:500},(_,i)=>row(i+1)),{next_step:'next_page'});
 let page=first(f),total=page.returned;while(page.next_cursor){page=next(f,page.next_cursor);total+=page.returned;}
 assert.equal(total,500);assert.equal(page.continuation_limited,'SEARCH_BUFFER_LIMIT');assert.equal(page.has_more,null);assert.equal(page.observed_end,false);assert.equal(page.complete,false);
});
test('an over-capacity batch is refused whole, preserving the previously buffered tail',()=>{
 const f=fixture(30);append(f,Array.from({length:495},(_,i)=>row(i+1)),{next_step:'load_more'});
 const accepted=append(f,Array.from({length:6},(_,i)=>row(i+496)),{next_step:'load_more'});assert.deepEqual(accepted,{accepted:0,continuation_limited:'SEARCH_BUFFER_LIMIT'});
 let page=first(f),total=page.returned;while(page.next_cursor){page=next(f,page.next_cursor);total+=page.returned;}
 assert.equal(total,495);assert.equal(page.continuation_limited,'SEARCH_BUFFER_LIMIT');assert.equal(page.complete,false);
});
test('invalid batches and metadata fail before changing buffer or navigation state',()=>{
 const f=fixture();
 for(const extra of [{items:Array.from({length:501},()=>row(1))},{next_step:'https://evil.test/'},{next_step:{selector:'button'}},{observed_end:true,next_step:'next_page'},{metadata:meta('not a date')},{metadata:{...meta(),source:'server'}},{items:[{...row(1),url:'https://evil.test/product/1/'}]}])assert.throws(()=>append(f,[row(1)],extra),/INVALID_ARGUMENTS/);
 assert.equal(f.state.searches.get(f.ref).seen.size,0);assert.throws(()=>first(f),/CATALOG_NOT_READY/);
});
test('metadata and items cannot manufacture verification or copy arbitrary private fields',()=>{
 const f=fixture();append(f,[row(1)]);const a=first(f);assert.equal(a.address_verified,false);assert.equal(a.complete,false);assert.equal(a.items[0].available,null);assert.equal(a.items[0].variant_verified,false);assert.ok(!JSON.stringify(a).includes('PRIVATE_MARKER'));assert.equal(a.source,'browser_dom');
});
test('only explicit observed end produces has_more false, without complete true',()=>{
 for(const observed_end of [false,true]){const f=fixture();append(f,[],{observed_end});const a=first(f);assert.equal(a.has_more,observed_end?false:null);assert.equal(a.observed_end,observed_end);assert.equal(a.complete,false);}
});
test('long package-qualified Ozon searches omit unrelated and auxiliary products',()=>{
 for(const [query,names,expected] of [
  ['морковь мини очищенная беби 250 г',['Корм для собак с морковью','Крем морковный для лица','Морковь очищенная мини 250 г'],['3']],
  ['помидоры черри 500 г огурцы мини 450 г',['Парник для помидоров черри','Семена помидоров черри','Огурец мини 450 г','Помидоры черри 500 г','Сушеные помидоры черри 500 г'],['3','4']],
  ['желе готовое без сахара десерт 150 г',['Агар-агар для готового желе без сахара','Кондитерский желатин','Десерт желе без сахара 150 г'],['3']],
  ['протеиновое печенье рекс пай 40 г ProteinRex',['ProteinRex Печенье Рекс Пай 0,04 кг','Чёрный чай','Печенье Рекс Пай ProteinRex, 8 шт по 30 г'],['1']],
  ['семена помидоров черри 20 г',['Семена помидоров черри','Чёрный чай'],['1']],
 ]){
  const f=queryFixture(query);append(f,names.map((name,i)=>namedRow(i+1,name)));
  const result=first(f);
  assert.deepEqual(result.items.map(x=>x.sku),expected);
  assert.equal(result.relevance_scope,'title_terms');
  assert.equal(result.relevance_filtered,names.length-expected.length);
  assert.equal(result.address_verified,false);
 }
});
test('Fresh applies title relevance only after validating native offer evidence',()=>{
 const f=queryFixture('морковь мини очищенная беби 250 г',10,'ozon_fresh');
 const namedFresh=(id,name)=>({...namedRow(id,name),url:row(id).url+'?miniapp=supermarket',fresh_offer:{sku:String(id),delivery_schema:'3',purchase_capacity:2}});
 assert.throws(()=>append(f,[{...namedFresh(1,'Крем морковный для лица'),fresh_offer:null}]),/FRESH_OFFER_UNVERIFIED/);
 append(f,[namedFresh(1,'Крем морковный для лица'),namedFresh(2,'Морковь мини')]);
 const result=first(f);
 assert.deepEqual(result.items.map(x=>x.sku),['2']);
 assert.equal(result.items[0].fresh_channel_verified,true);
 assert.equal(result.items[0].stock_verified,false);
});
test('a filtered empty batch preserves the native continuation and stays partial',()=>{
 const f=queryFixture('морковь мини очищенная беби 250 г');
 append(f,[namedRow(1,'Крем морковный для лица')],{next_step:'load_more'});
 const a=first(f);assert.equal(a.returned,0);assert.equal(a.relevance_filtered,1);assert.equal(a.complete,false);
 assert.deepEqual(next(f,a.next_cursor),{needs_navigation:true,next_step:'load_more',search_ref:f.ref});
 const b=f.state.complete({cursor:a.next_cursor,...f.binding,items:[namedRow(1,'Крем морковный для лица'),namedRow(2,'Морковь мини')],metadata:meta(later)});
 assert.equal(b.items[0].sku,'2');
 assert.equal(b.relevance_filtered,0);
});
test('short, SKU and other store searches keep their original result order',()=>{
 for(const query of ['Рекс пай','2498097233','желе 150 г']){
  const f=queryFixture(query);
  append(f,[row(1),row(2)]);
  assert.deepEqual(first(f).items.map(x=>x.sku),['1','2']);
  assert.equal(first(f).relevance_scope,undefined);
 }
 const f=queryFixture('кроссовки белые мужские 150 г',10,'lamoda');
 append(f,[{...row(1),url:'https://www.lamoda.ru/p/fixture1/shoes/'}]);
 assert.equal(first(f).returned,1);
 assert.equal(first(f).relevance_scope,undefined);
});
test('invalid or stale completion cannot replay a retailer step or overwrite its pending state',()=>{
 const f=fixture(1);append(f,[row(1)],{next_step:'next_page'});const a=first(f);next(f,a.next_cursor);
 assert.throws(()=>f.state.complete({cursor:a.next_cursor,...f.binding,contextKey:'manual-change',nextContextKey:'doc2',items:[row(2)],metadata:meta()}),/SEARCH_CURSOR_EXPIRED/);
 assert.throws(()=>f.state.complete({cursor:a.next_cursor,...f.binding,nextContextKey:'doc2',items:[row(2)],metadata:meta('bad')}),/INVALID_ARGUMENTS/);
 assert.throws(()=>next(f,a.next_cursor),/SEARCH_CURSOR_PENDING/);
 assert.throws(()=>append(f,[row(2)]),/SEARCH_CURSOR_PENDING/);
 const b=f.state.complete({cursor:a.next_cursor,...f.binding,nextContextKey:'doc2',items:[row(2)],metadata:meta(later)});assert.equal(b.items[0].sku,'2');
});
