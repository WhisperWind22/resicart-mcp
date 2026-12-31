import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const milk={query:'молоко',need:{amount:2000,unit:'ml'},rules:{labels:['lactose_free']}};
const eggs={query:'яйцо С1',need:{amount:10,unit:'pieces'}};
const dairy=[['milk','Молоко 900 мл','10 ₽'],['safe','Молоко безлактозное 930 мл','100 ₽'],
 ['offer','Молоко безлактозное 1 л','70 ₽ по карте'],['dry','Молоко сухое 1 л','1 ₽']];
function fixture(pages){
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},['samokat'],{clock:()=>1});
 const mcp=new MCP(adapter);
 adapter.execute=async(name,{store,query})=>{
  assert.equal(name,'search_browser_products');
  const page=pages.shift();if(page instanceof Error)throw page;
  const page_url='https://samokat.ru/search?value='+encodeURIComponent(query);
  const items=page.rows.map(([id,name,price_text])=>({name,url:'https://samokat.ru/product/'+id,
   price_text,price_source:'visible_dom',price_candidates:[{source:'visible_dom',text:price_text}]}));
  const data=validatePageResult(store,{items,page_url,guest_catalog:page.guest},page_url,20);
  for(const item of data.items)adapter.refs.set(store+'|'+item.url,600001);
  adapter.rememberGroceryOffers(store,data.items);return data;
 };
 return async(lines,extra={})=>{
  const result=await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_grocery_list',arguments:{store:'samokat',lines,...extra}}});
  return result.error??result.result.structuredContent;
 };
}

test('draft ranks eligible packs per line, excludes unrelated titles and does not finalize an order',async()=>{
 const search=fixture([{rows:dairy,guest:true},{rows:[['eggs','Яйцо куриное С1, 10 шт','129 ₽']],guest:true}]);
 const out=await search([milk,eggs],{guest_only:true,detail:'full'});
 assert.equal(out.review_required,true);assert.equal(out.cart_changed,false);
 assert.deepEqual(out.lines.map(l=>l.cheapest.goods_minor),[30000,12900]);
 assert.deepEqual(out.lines.map(l=>l.cheapest.quantity),[3,1]);
 assert.equal(out.lines[0].cheapest.url,'https://samokat.ru/product/safe');
 assert.ok(out.lines[0].candidates.every(c=>!c.name.includes('сухое')));
 assert.equal(out.lines[0].candidates.find(c=>c.url.endsWith('/offer')).issue,'unknown_price');
});

test('guest evidence and title failures are distinct; global requirements cannot be overridden',async()=>{
 const search=fixture([{rows:dairy},{rows:dairy},{rows:dairy}]);
 const guest=await search([milk,eggs],{guest_only:true});
 assert.equal(guest.lines[0].cheapest,null);
 assert.equal(guest.lines[0].candidates[0].issue,'guest_catalog_unverified');
 assert.equal(guest.lines[1].reason,'no_title_match');
 assert.equal((await search([milk],{rules:{brands:['Другой']}})).lines[0].cheapest,null);
});

test('a later signed-out observation cannot promote an earlier unknown session at the same price',async()=>{
 const search=fixture([{rows:dairy},{rows:dairy,guest:true}]);
 const {lines}=await search([milk,milk],{guest_only:true});
 assert.equal(lines[0].reason,'product_reference_expired');
 assert.equal(lines[0].cheapest,null);
 assert.equal(lines[1].cheapest.goods_minor,30000);
});
test('timeout is isolated when the batch still has time to search the next line',async()=>{
 const search=fixture([{rows:dairy},new Error('BROWSER_TIMEOUT'),{rows:[['eggs','Яйцо куриное С1, 10 шт','129 ₽']]}]);
 const {lines}=await search([milk,milk,eggs]);
 assert.equal(lines[0].cheapest.goods_minor,30000);
 assert.equal(lines[1].reason,'browser_timeout');
 assert.equal(lines[2].cheapest.goods_minor,12900);
});
test('do not continue past a challenge, reuse a changed price, or start malformed batches',async()=>{
 const pages=[new Error('CHALLENGE_REQUIRED'),{rows:dairy},{rows:[['safe',dairy[1][1],'200 ₽']]}];
 const search=fixture(pages);
 assert.equal((await search([milk,{...eggs,query:' '}])).error,'INVALID_ARGUMENTS');
 assert.equal((await search(Array(6).fill(milk))).code,-32602);
 assert.equal((await search([milk,eggs])).error,'CHALLENGE_REQUIRED');
 const {lines}=await search([milk,milk]);
 assert.equal(lines[0].reason,'product_reference_expired');
 assert.equal(lines[1].cheapest.goods_minor,60000);
});
