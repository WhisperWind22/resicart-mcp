import assert from 'node:assert/strict';
import test from 'node:test';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';

const product='https://www.ozon.ru/product/moloko-fixture-123/';
const photo=(i,j)=>`https://ir.ozone.ru/s3/multimedia-${i}/ugc/review/${String(i).padStart(8,'0')}-e45c-4c54-b399-ff61727fd1c0-${j}.jpg`;
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
function fixture(store='ozon'){
 const product_url=store==='ozon_fresh'?`${product}?miniapp=supermarket`:product;
 const data={store,product_url,returned:10,complete:false,scope:'loaded_reviews_variant_unknown',
  next_cursor:'review_cursor_fixed',has_more:true,continuation_limited:null,sort:'rating_desc',photos_only:false,
  observed_at:'2026-01-01T00:00:00Z',note:'Only the loaded snapshot; variant and purchase unknown.',
  reviews:Array.from({length:10},(_,i)=>({review_id:i===0?null:`native-id-${i}`,review_ref:i===0?null:`review_ref-${i}`,
   text:`Отзыв ${i}: вкус и фасовка соответствуют описанию, беру повторно.`,rating:i%5+1,
   date_text:'2026-01-01',variant_text:i%2?'500 г':null,scope:'unknown',purchase_verified:false,
   image_urls:Array.from({length:i%5},(_,j)=>photo(i,j))}))};
 const calls=[];
 const mcp=new MCP({execute:async(name,args)=>{calls.push({name,args});return data;}});
 const call=(name,args)=>mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
 return {data,product_url,calls,call};
}

function assertBrief(response,data){
 const {result}=response;
 assert.equal(result.isError,false,JSON.stringify(response));
 const {reviews,...meta}=result.structuredContent;
 const {reviews:observed,...original}=data;
 assert.deepEqual(meta,original);
 assert.deepEqual(reviews,observed.map(({image_urls,...review})=>({...review,photo_count:image_urls.length})));
 assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
 assert.ok(!JSON.stringify(response).includes(photo(1,0)));
}

test('Ozon and Fresh brief review pages retain all evidence but remove photo URLs from both JSON views',async t=>{
 for(const store of ['ozon','ozon_fresh']){
  const {call,data,product_url,calls}=fixture(store);
  const args={store,url:product_url,cursor:'review_cursor_request'};
  const brief=await call('get_browser_reviews',args);
  const full=await call('get_browser_reviews',{...args,detail:'full'});
  assertBrief(brief,data);
  assert.equal(full.result.isError,false);
  assert.deepEqual(full.result.structuredContent,data);
  assert.deepEqual(JSON.parse(full.result.content[0].text),data);
  assert.deepEqual(calls,[{name:'get_browser_reviews',args},{name:'get_browser_reviews',args}]);
  assert.equal(data.reviews[1].image_urls.length,1);
  const before=bytes(full),after=bytes(brief),beforePayload=bytes(full.result.structuredContent),afterPayload=bytes(brief.result.structuredContent);
  assert.ok(after<before&&afterPayload<beforePayload);
  t.diagnostic(`${store}: 10 identical reviews; structured JSON ${beforePayload} -> ${afterPayload} B; JSON-RPC ${before} -> ${after} B`);
 }
});

test('both review aliases default to brief, and detail never reaches the adapter',async()=>{
 for(const [name,store] of [['get_reviews','ozon'],['get_store_reviews','aliexpress']]){
  const {call,data,calls}=fixture(store);
  const args={product:'123',limit:2,...(name==='get_store_reviews'?{store}:{})};
  assertBrief(await call(name,args),data);
  assert.deepEqual((await call(name,{...args,detail:'full'})).result.structuredContent,data);
  assert.deepEqual(calls,Array.from({length:2},()=>({name:'get_browser_reviews',args:{store,url:'123',limit:2}})));
 }
});

test('grocery reviews keep URLs private even in full mode and for aliases',async()=>{
 for(const store of ['lavka','vkusvill','magnit','lenta','auchan','metro','samokat']){
  const {call,data,product_url}=fixture(store);
  assertBrief(await call('get_browser_reviews',{store,url:product_url,detail:'full'}),data);
  assertBrief(await call('get_store_reviews',{store,product:product_url,detail:'full'}),data);
 }
});
