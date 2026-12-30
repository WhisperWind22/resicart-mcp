import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const price=(amount,kind='unknown')=>({amount,currency:'RUB',kind,source:'visible_dom'});
const card=(sku,amount=100,fields={})=>({sku,name:`Молоко ${sku}`,prices:amount===null?[]:[price(amount)],
 rating:{value:4.8,count:9},brand:'Омега',...fields});
const fixtures=(rows,{clock=()=>0,until=900000}={})=>{
 const stores=Object.keys(rows),calls=[],permitted=[];
 let granted=true;
 const adapter=new BrowserAdapter({extension:{inIncognitoContext:false},permissions:{contains:async()=>granted}},stores,{clock});
 const permit=adapter.permitted.bind(adapter);
 adapter.permitted=async store=>{permitted.push(store);await permit(store);};
 adapter.execute=async(name,args)=>{
  calls.push([name,args]);
  const found=rows[args.store];
  if(found instanceof Error)throw found;
  return {items:found.map(item=>{
   const url=`https://${args.store==='ozon'?'www.ozon.ru':args.store+'.ru'}/product/${item.sku}/`;
   adapter.refs.set(`${args.store}|${url}`,until);
   return {...item,url};
  })};
 };
 const mcp=new MCP(adapter),base={stores,query:'молоко'};
 const search=async args=>{
  const response=await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_marketplaces',arguments:{...base,...args}}});
  assert.equal(response.error,undefined,JSON.stringify(response));
  return response.result.structuredContent;
 };
 return {adapter,calls,permitted,search,revoke:()=>{granted=false;}};
};
const skus=page=>page.items.map(row=>row.sku);

test('a new delivery context cannot revive a previous market snapshot with the same URLs',async()=>{
 const {adapter,search}=fixtures({ozon:[card('123'),card('456')]});
 const {next_cursor}=await search({limit:1});
 adapter.invalidateDeliveryReferences('ozon');
 await search({limit:1});
 assert.equal((await search({cursor:next_cursor})).error,'SEARCH_CURSOR_EXPIRED');
});

test('marketplace pages preserve eligible relevance positions, stable replay and store failures',async()=>{
 const stores={samokat:[{...card('no'),name:'Лимонад'},card('1'),card('1'),card('2',100,{available:true,stock_verified:true,
  delivery:{status:'observed',to_text:'Test private destination',available:true,stock_verified:true}}),card('3')],
  ozon:[card('1'),card('2'),card('3')],lamoda:new Error('CHALLENGE_REQUIRED')};
 const {search,calls,permitted}=fixtures(stores);
 const first=await search({limit:2,detail:'full'});
 const second=await search({cursor:first.next_cursor,detail:'full'});
 const third=await search({cursor:second.next_cursor,limit:2,detail:'full'});
 assert.deepEqual([first,second,third].map(page=>page.items.map(item=>`${item.store}:${item.sku}`)),[
  ['samokat:1','ozon:1'],['samokat:2','ozon:2'],['samokat:3','ozon:3']]);
 assert.deepEqual(await search({cursor:first.next_cursor,detail:'full'}),second);
 assert.deepEqual(await search({cursor:second.next_cursor,detail:'full'}),third);
 assert.deepEqual([first,second,third].map(page=>[page.returned,page.observed_match_count,page.has_more,page.complete,page.stock_verified]),[
  [2,6,true,false,false],[2,6,true,false,false],[2,6,false,false,false]]);
 assert.deepEqual(third.errors,[{store:'lamoda',error:'CHALLENGE_REQUIRED'}]);
 assert.equal(third.next_cursor,null);
 assert.equal(second.items[0].available,null);
 assert.equal(second.items[0].stock_verified,false);
 assert.equal(second.items[0].delivery.to_text,undefined);
 assert.deepEqual(calls,[['search_browser_products',{store:'samokat',query:'молоко',limit:30}],
  ['search_browser_products',{store:'ozon',query:'молоко',limit:30}],['search_browser_products',{store:'lamoda',query:'молоко',limit:30}]]);
 assert.deepEqual(permitted,Array.from({length:5},()=>Object.keys(stores)).flat());
});

test('marketplace continuation binds order, size, filters, payment and query and rechecks access',async()=>{
 const {search,calls,revoke}=fixtures({ozon:[card('a'),card('b')],wildberries:[card('c')]});
 const first=await search({limit:1,sort:'price_desc',payment:'ordinary',min_price:90,max_price:110,min_reviews:5,min_rating:4,brand:'омега'});
 assert.ok(first.next_cursor);
 const cursor=first.next_cursor;
 for(const drift of [{query:'чай'},{stores:['wildberries','ozon']},{stores:['ozon']},{limit:2},{sort:'rating'},
  {payment:'wallet'},{min_price:91},{max_price:111},{min_reviews:6},{min_rating:4.1},{brand:'other'},{pack_unit:'ml'},{cursor:'unrecognized'}])
  assert.equal((await search({cursor,...drift})).error,'SEARCH_CURSOR_EXPIRED',JSON.stringify(drift));
 assert.deepEqual(skus(await search({cursor})),['b']);
 revoke();
 assert.equal((await search({cursor})).error,'STORE_PERMISSION_REQUIRED');
 assert.equal(calls.length,2);
});

test('marketplace cursors cannot outlive the adapter or their exact product references',async()=>{
 let now=0;
 const rows={ozon:[card('a'),card('b')]};
 const origin=fixtures(rows,{clock:()=>now});
 const cursor=(await origin.search({limit:1})).next_cursor;
 now=599999;
 assert.deepEqual(skus(await origin.search({cursor})),['b']);
 now=600000;
 assert.equal((await origin.search({cursor})).error,'SEARCH_CURSOR_EXPIRED');
 assert.equal(origin.calls.length,1);

 const short=fixtures(rows,{clock:()=>now,until:now+100});
 const shortCursor=(await short.search({limit:1})).next_cursor;
 now+=100;
 for(const key of short.adapter.refs.keys())short.adapter.refs.set(key,now+600000);
 assert.equal((await short.search({cursor:shortCursor})).error,'SEARCH_CURSOR_EXPIRED');
 assert.equal(short.calls.length,1);

 const invalidated=fixtures(rows);
 const page=await invalidated.search({limit:1});
 invalidated.adapter.refs.delete(`ozon|${page.items[0].url}`);
 assert.equal((await invalidated.search({cursor:page.next_cursor})).error,'SEARCH_CURSOR_EXPIRED');
 assert.equal(invalidated.calls.length,1);

 const closed=fixtures(rows),replacement=fixtures(rows);
 const closedCursor=(await closed.search({limit:1})).next_cursor;
 await replacement.search({limit:1});
 assert.equal((await replacement.search({cursor:closedCursor})).error,'SEARCH_CURSOR_EXPIRED');
 closed.adapter.close();
 assert.equal((await closed.search({cursor:closedCursor})).error,'SEARCH_CURSOR_EXPIRED');
 assert.equal(closed.calls.length,1);
 assert.equal(replacement.calls.length,1);
});

test('marketplace price and review filters require observed values and match brand exactly',async()=>{
 const {search}=fixtures({ozon:[card('a',150.25),card('b',300,{brand:'ОМЕГА'}),card('c',250,{brand:'Омега Плюс'}),
  card('d',400),card('e',100),card('f',200,{rating:{value:4.8,count:null}}),card('g',null),
  card('h',null,{prices:[price(200,'wallet')]}),card('i',200,{rating:{value:4.8,count:0}})]});
 assert.deepEqual(skus(await search({sort:'price_desc',limit:30})),['d','b','c','f','i','a','e','g','h']);
 const filters={sort:'price_desc',brand:'оМеГА',min_price:150.25,max_price:300};
 assert.deepEqual(skus(await search({...filters,min_reviews:9})),['b','a']);
 assert.deepEqual(skus(await search({...filters,min_reviews:0})),['b','i','a']);
});

test('marketplace unit sorting compares explicit ordinary prices in exactly one dimension',async()=>{
 const unit=(sku,amount,denomination,minor,size=500)=>card(sku,amount,{pack:{unit:denomination,amount:size},price_per_base_minor:minor});
 const {search,calls}=fixtures({ozon:[unit('mass-high',60,'g',12000),unit('volume',20,'ml',4000),
  unit('mass-low',100,'g',10000,1000),unit('mass-unknown',20,'g',undefined),card('unknown',10)]});
 assert.equal((await search({sort:'unit_price'})).error,'INVALID_ARGUMENTS');
 assert.equal((await search({sort:'unit_price',pack_unit:'g',payment:'wallet'})).error,'INVALID_ARGUMENTS');
 assert.deepEqual(calls,[]);
 const first=await search({sort:'unit_price',pack_unit:'g',limit:1});
 assert.deepEqual(skus(first),['mass-low']);
 assert.equal(first.items[0].price_per_base_minor,10000);
 assert.equal((await search({cursor:first.next_cursor,pack_unit:'ml'})).error,'SEARCH_CURSOR_EXPIRED');
 assert.deepEqual(skus(await search({cursor:first.next_cursor})),['mass-high']);
 assert.deepEqual(skus(await search({sort:'unit_price',pack_unit:'ml'})),['volume']);
 assert.equal(calls.length,2);
});

test('marketplace continuation stops at the local 30-card limit',async()=>{
 const {search,calls}=fixtures({ozon:Array.from({length:31},(_,index)=>card(String(index+1)))});
 const first=await search({limit:28});
 const second=await search({cursor:first.next_cursor});
 assert.deepEqual([...skus(first),...skus(second)],Array.from({length:30},(_,index)=>String(index+1)));
 assert.equal(second.next_cursor,null);
 assert.equal(second.complete,false);
 assert.equal(calls.length,1);
});

test('marketplace cursors retain recent snapshots without retaining unbounded searches',async()=>{
 const {search,calls}=fixtures({ozon:[card('a'),card('b')]});
 const first=await search({limit:1});
 let recent;
 for(let i=0;i<20;i++)recent=await search({limit:1,query:`молоко ${i}`});
 assert.equal((await search({cursor:first.next_cursor})).error,'SEARCH_CURSOR_EXPIRED');
 assert.deepEqual(skus(await search({cursor:recent.next_cursor,query:'молоко 19'})),['b']);
 assert.equal(calls.length,21);
});
