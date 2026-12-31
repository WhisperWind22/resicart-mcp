import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter,validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const offers=[
 {store:'ozon',url:'https://www.ozon.ru/product/phone-123/'},
 {store:'wildberries',url:'https://www.wildberries.ru/catalog/123/detail.aspx'},
 {store:'yandex_market',url:'https://market.yandex.ru/card/phone/456'}
];
const target={product_type:'Смартфон',model:'iPhone 15',storage_gb:128,color:'черный'};
function phone(price,storage=128){
 return {name:'Смартфон Apple iPhone 15',brand:'Apple',price_text:price,price_source:'visible_dom',
  price_candidates:[{text:price,source:'visible_dom'}],characteristics:[
   {name:'Модель',value:'iPhone 15'},{name:'Тип',value:'Смартфон'},
   {name:'Объём встроенной памяти',value:`${storage} ГБ`},{name:'Цвет',value:'Чёрный'}]};
}
function fixture(rows){
 let granted=true,now=0;
 const reads=[];
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>granted}},
  offers.map(o=>o.store),{clock:()=>now});
 for(const {store,url} of offers){
  adapter.refs.set(store+'|'+url,600000);
  adapter.deliveryContexts.observe({store,label:'initial'});
 }
 adapter.read=async(method,{store,url})=>{
  reads.push(store);
  assert.equal(method,'get_browser_product');
  const row=rows[reads.length-1];
  if(row instanceof Error)throw row;
  return validatePageResult(store,{page_url:url,items:[{url,...row}]},url,1);
 };
 const mcp=new MCP(adapter);
 const compare=async (args={},signal)=>{
  const reply=await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'compare_market_offers',
   arguments:{offers:offers.slice(0,rows.length),target,...args}}},{signal});
  return reply.error??reply.result.structuredContent;
 };
 return {compare,adapter,reads,revoke(){granted=false;},expire(){now=600000;}};
}

test('ordinary exact prices only; retain restrictions, provenance, ties and cross-store SKU collisions',async()=>{
 const first=phone('50 000 ₽ с картой 55 000 ₽ без карты');
 const wb=phone('55 000 ₽');wb.price_candidates.push({source:'visible_dom',text:'49 999 ₽ с WB кошельком'});
 const {compare}=fixture([first,wb,phone('40 000 ₽',256)]);
 const out=await compare({alternatives:[{...target,storage_gb:256}]});
 assert.deepEqual(out.items.map(i=>i.match),['exact','exact','alternative']);
 assert.equal(out.lowest_ordinary_rub,55000);
 assert.deepEqual(out.lowest_offers,offers.slice(0,2));
 assert.equal(out.items[0].prices[0].kind,'store_card');
 assert.equal(out.items[1].prices[1].kind,'wallet');
 for(const [i,item] of out.items.entries()){
  assert.equal(item.url,offers[i].url);assert.equal(item.source,'browser_dom');
  assert.ok(Number.isFinite(Date.parse(item.observed_at)));
 }
 assert.equal(out.stock_verified,false);assert.equal(out.price_verified,false);
});

test('a four-tire set cannot compete with a single tire without mass or volume',async()=>{
 const tire=(count,price)=>({...phone(price),name:'Шина Winter X',characteristics:[
  {name:'Тип',value:'Шина'},{name:'Модель',value:'Winter X'},
  {name:'Количество штук в упаковке',value:count}]});
 const {compare}=fixture([tire('1','1000 ₽'),tire('4','3000 ₽')]);
 const out=await compare({target:{product_type:'Шина',model:'Winter X'}});
 assert.deepEqual(out.items.map(item=>item.match),['exact','unverified']);
 assert.ok(out.items[1].reasons.includes('pack_unverified'));
 assert.equal(out.lowest_ordinary_rub,null);
 assert.deepEqual(out.lowest_offers,[]);
});

test('do not rank unknown, conditional, conflicting, markup-only or unbound variant prices',async()=>{
 const markup={...phone('100 RUB'),price_source:'json_ld',price_candidates:[{text:'100 RUB',source:'json_ld'}]};
 const conflict=phone('100 ₽');conflict.price_candidates.push({source:'visible_dom',text:'200 ₽'});
 const unbound={...phone('100 ₽'),selected_variant:{id:'black',color:'Чёрный',size:null,label:'Чёрный',source:'visible_dom'}};
 const nearby={...phone('90 ₽ с WB кошельком'),selected_variant:unbound.selected_variant,price_variant_id:'black'};
 nearby.price_candidates.push({source:'visible_dom',text:'100 ₽'});
 for(const item of [markup,conflict,unbound,nearby,{...phone('100 ₽'),variant_unresolved:true},
                    phone('100 ₽ с WB кошельком'),phone('100 ₽ по промокоду'),phone('100 ₽ по подписке')]){
  const out=await fixture([phone('300 ₽'),item]).compare();
  assert.equal(out.items[1].ordinary_price_rub,null);
  assert.ok(out.items[1].price_issue);assert.equal(out.lowest_ordinary_rub,null);
  assert.deepEqual(out.lowest_offers,[]);
 }
});

test('a cheaper accessory, title alone or an unspecified different storage size cannot win',async()=>{
 const cover=phone('200 ₽');cover.name='Чехол для Apple iPhone 15';cover.characteristics[1].value='Чехол';
 const missing={...phone('300 ₽'),characteristics:[]};
 const out=await fixture([phone('60000 ₽'),cover,missing]).compare();
 assert.equal(out.items[1].match,'incompatible');assert.ok(out.items[1].reasons.length);
 assert.equal(out.items[2].match,'unverified');assert.equal(out.lowest_ordinary_rub,null);
 const mixed=await fixture([phone('60000 ₽'),phone('50000 ₽',256)]).compare({target:{model:target.model,product_type:target.product_type}});
 assert.equal(mixed.lowest_ordinary_rub,null);assert.equal(mixed.reason,'different_or_missing_storage_gb');
});

test('different RAM configurations cannot compete even if storage matches',async()=>{
 const rows=[8,12].map(gb=>{
  const row=phone(`${gb} 000 ₽`);
  row.characteristics.push({name:'Оперативная память',value:`${gb} ГБ`});
  return row;
 });
 const mixed=await fixture(rows).compare();
 assert.equal(mixed.reason,'different_or_missing_ram_gb');assert.deepEqual(mixed.lowest_offers,[]);
 const chosen=await fixture(rows).compare({target:{...target,ram_gb:12}});
 assert.deepEqual(chosen.items.map(i=>i.match),['incompatible','exact']);
});

test('all references and permissions are checked before navigation; input cannot supply its own price',async()=>{
 const f=fixture([phone('100 ₽'),phone('200 ₽')]);
 for(const args of [{offers:[offers[0]]},{offers:[offers[0],{...offers[1],price:1}]},
  {offers:[offers[0],{...offers[1],store:'lamoda'}]},{target:{...target,storage_gb:0}},{target:{...target,pack:{amount:1}}}]){
  assert.equal((await f.compare(args)).code,-32602);
 }
 assert.equal((await f.compare({offers:[...offers,offers[0]]})).error,'INVALID_ARGUMENTS');
 assert.equal((await f.compare({offers:[offers[0],{...offers[1],url:offers[1].url+'?id=example'}]})).error,'INVALID_ARGUMENTS');
 f.revoke();assert.equal((await f.compare()).error,'STORE_PERMISSION_REQUIRED');
 const expired=fixture([phone('100 ₽'),phone('200 ₽')]);expired.expire();
 assert.equal((await expired.compare()).error,'PRODUCT_REFERENCE_EXPIRED');
 assert.deepEqual(f.reads,[]);assert.deepEqual(expired.reads,[]);
});

test('context changes and challenges stop a batch; a missing page is not an offer',async()=>{
 const a=fixture([phone('100 ₽'),phone('200 ₽')]);
 const read=a.adapter.read;
 a.adapter.read=async(...args)=>{
  const data=await read(...args);
  if(a.reads.length===2)a.adapter.deliveryContexts.observe({store:'ozon',label:'changed'});
  return data;
 };
 assert.equal((await a.compare()).error,'PRODUCT_REFERENCE_EXPIRED');
 const b=fixture([Error('CHALLENGE_REQUIRED'),phone('200 ₽')]);
 assert.equal((await b.compare()).error,'CHALLENGE_REQUIRED');assert.deepEqual(b.reads,['ozon']);
 const partial=await fixture([phone('100 ₽'),Error('CATALOG_NOT_READY')]).compare();
 assert.equal(partial.all_requested_read,false);assert.equal(partial.lowest_ordinary_rub,null);
 assert.deepEqual(partial.errors,[{...offers[1],error:'CATALOG_NOT_READY'}]);
});
