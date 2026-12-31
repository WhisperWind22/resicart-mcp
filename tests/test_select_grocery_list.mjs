import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const store='vkusvill';
function fixture(){
 let now=0,granted=true;
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>granted}},[store],{clock:()=>now});
 const mcp=new MCP(adapter);
 let id=100;
 function add(name,brand,price_text,units=10){
  const url=`https://vkusvill.ru/goods/milk-${++id}/`;
  const row={url,name,brand,price_text,price_source:'visible_dom',price_candidates:[{text:price_text,source:'visible_dom'}],storefront:{stock:'count',units}};
  const {items}=validatePageResult(store,{page_url:url,items:[row]},url,1);
  adapter.refs.set(store+'|'+url,600000);adapter.rememberGroceryOffers(store,items);
  return url;
 }
 async function select(groups,extra={}){
  const r=await mcp.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'select_grocery_list',arguments:{store,groups,...extra}}});
  return r.error??r.result.structuredContent;
 }
 return {add,select,expire(){now=600000;},revoke(){granted=false;}};
}
const need={amount:2000,unit:'ml'};
const dairy={labels:['lactose_free']};
test('hard constraints precede price, whole-pack cost and explicit preferred brand premium',async()=>{
 const {add,select}=fixture();
 const regular=add('Молоко 1 л','Обычное','40 ₽');
 const excluded=add('Молоко безлактозное 1 л','Бета','45 ₽');
 const small=add('Молоко безлактозное 930 мл','Альфа','89 ₽');
 const large=add('Молоко безлактозное 1 л','Гамма','105 ₽');
 const urls=[regular,excluded,small,large];
 const groups=[{rules:dairy,lines:[{need,urls,preferred_brands:['Альфа']}]}];
 const out=await select(groups,{rules:{excluded_brands:['Бета']},detail:'full'});
 const [line]=out.lines;
 assert.equal(line.cheapest.url,large);assert.equal(out.goods_minor,21000);
 assert.equal(line.preferred.url,small);assert.equal(line.preferred.quantity,3);
 assert.equal(line.preferred.excess,790);assert.equal(line.premium_minor,5700);
 assert.equal(line.candidates[0].status,'unverified');assert.equal(line.candidates[1].status,'incompatible');
 assert.ok(line.candidates[2].checks.length);assert.equal(out.cart_changed,false);assert.equal(out.delivery_minor,null);
 const strict=await select([{rules:dairy,lines:[{need,urls,rules:{brands:['Альфа']}}]}]);
 assert.equal(strict.goods_minor,26700);
});
test('ten eggs are one ten-pack, not ten packs or a count inferred from grade or stock',async()=>{
 const {add,select}=fixture();
 const ten=add('Яйца куриные С1 10 шт.',null,'110 ₽',1);
 const six=add('Яйца куриные С1, 6 штук',null,'60 ₽');
 const ambiguous=['С1','от 10 шт','5–10 шт','2 × 10 шт','в наличии 10 шт','5 шт + 5 шт'].map(label=>add(`Яйца ${label}`,null,'1 ₽'));
 const quote=async(amount,unit)=>select([{lines:[{need:{amount,unit},urls:[ten,six,...ambiguous]}]}]);
 const out=await quote(10,'pieces');
 assert.equal(out.goods_minor,11000);assert.equal(out.lines[0].cheapest.quantity,1);
 assert.equal(out.lines[0].cheapest.url,ten);
 for(const candidate of out.lines[0].candidates.slice(2))assert.equal(candidate.issue,'unknown_or_incompatible_pack');
 const more=await quote(11,'pieces');
 assert.equal(more.goods_minor,12000);assert.equal(more.lines[0].cheapest.excess,1);
 const packs=await select([{lines:[{need:{amount:2,unit:'pcs'},urls:[six]}]}]);
 assert.equal(packs.goods_minor,12000);
});

test('dairy fat and lactose rules must both hold; nutrition is not a pack size',async()=>{
 const {add,select}=fixture();
 const milk=add('Молоко безлактозное 3,2% 1 л',null,'105 ₽');
 const lean=add('Молоко безлактозное 1% 1 л',null,'45 ₽');
 const unknown=add('Молоко безлактозное 1 л',null,'35 ₽');
 const yogurt=add('Йогурт, 20 г белка',null,'90 ₽');
 const out=await select([{rules:dairy,lines:[{need,urls:[milk,lean,unknown],rules:{fat_min_pct:2.5,fat_max_pct:3.2}}]},
  {lines:[{need:{unit:'g',amount:100},urls:[yogurt]}]}]);
 assert.equal(out.lines[0].cheapest.url,milk);
 assert.equal(out.known_goods_minor,21000);assert.equal(out.goods_minor,null);
 assert.equal(out.lines[1].candidates[0].issue,'unknown_or_incompatible_pack');
});

test('no substitute, missing composition, insufficient units and conflicting scopes leave a partial quote',async()=>{
 const {add,select}=fixture();
 const milk=add('Молоко 1 л','Альфа','100 ₽');
 const low=add('Молоко 1 л','Бета','50 ₽',1);
 const exact=add('Кофе 1 кг','Гамма','1 000 ₽');
 const coffee={lines:[{need:{amount:1,unit:'pcs'},urls:[exact],rules:{allowed_urls:[exact]}}]};
 for(const rules of [{allowed_urls:[low]},{excluded_ingredients:['арахис']},{brands:['Бета']}]){
  const out=await select([coffee,{rules:{brands:['Альфа']},lines:[{need,urls:[milk,low],rules}]}]);
  assert.equal(out.known_goods_minor,100000);assert.equal(out.goods_minor,null);
  assert.equal(out.lines[1].cheapest,null);assert.equal(out.lines[1].candidates[1].issue,'insufficient_displayed');
 }
});
test('Lenta card prices require explicit consent and remain labeled',async()=>{
 const store='lenta',url='https://lenta.com/product/moloko-012345/';
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>true}},[store],{clock:()=>0});
 const price_text='89 ₽ С Картой №1',source='visible_dom';
 const row={url,name:'Молоко 1 л',price_text,price_source:source,price_candidates:[{source,text:price_text}]};
 adapter.refs.set(store+'|'+url,600000);
 adapter.rememberGroceryOffers(store,validatePageResult(store,{page_url:url,items:[row]},url,1).items);
 const rpc=new MCP(adapter);
 const select=async extra=>(await rpc.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{
  name:'select_grocery_list',arguments:{store,groups:[{lines:[{need,urls:[url]}]}],...extra}}})).result.structuredContent;
 assert.equal((await select()).goods_minor,null);
 const card=await select({payment:'store_card'});
 assert.equal(card.payment,'store_card');assert.equal(card.goods_minor,17800);
 assert.equal(card.lines[0].candidates[0].price_text,price_text);
});

test('cannot inject evidence or reuse another line, stale URL or revoked permission',async()=>{
 const f=fixture(),urls=[f.add('Молоко 1 л','Альфа','99 ₽')];
 const line={need,urls},groups=[{lines:[line]}];
 for(const extra of [{price_minor:1},{brand:'Альфа'},{ingredients:'молоко'},{rules:{labels:['organic']}}]){
  assert.equal((await f.select([{lines:[{...line,...extra}]}])).code,-32602);
 }
 assert.equal((await f.select([...groups,...groups])).error,'INVALID_ARGUMENTS');
 f.expire();assert.equal((await f.select(groups)).error,'PRODUCT_REFERENCE_EXPIRED');
 f.revoke();assert.equal((await f.select(groups)).error,'STORE_PERMISSION_REQUIRED');
});
