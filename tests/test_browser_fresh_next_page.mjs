import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {freshNextPage,validFreshNext} from '../extensions/resicart-browser-mcp/search-fresh-page.mjs';

const origin='https://www.ozon.ru';
const path='/category/supermarket-molochnye-produkty-i-yaytsa-9276000/';
const query='молоко 2,5%';
const current=origin+path+'?miniapp=supermarket&text='+encodeURIComponent(query)+'&from_global=true&category_was_predicted=true&filter=1&filter=2';
const additions='&layout_page_index=2&page=2&paginator_token=1000001&search_page_state='+('A._~=-z'.repeat(20)).slice(0,136)+'&start_page_id='+'m'.repeat(32);
const exactNext=current+additions;
const relative=exactNext.slice(origin.length);

function read({states=[JSON.stringify({nextPage:relative})],url=current,expectedURL=current,expectedQuery=query,drift}={}){
 const location={href:url};
 let reads=0;
 const document={querySelectorAll(selector){
  assert.equal(selector,'[id^="state-infiniteVirtualPaginator-"][data-state]');
  reads++;
  return states.map(raw=>({getAttribute(key){
   assert.equal(key,'data-state');
   if(drift)location.href=drift;
   return raw;
  }}));
 }};
 // Execute exactly the serialized function, without importing any helpers in
 // this world. A fetch, mutation, or other selector would fail the fixture.
 const isolated=runInNewContext('('+freshNextPage.toString()+')',{document,location,URL});
 return {result:{...isolated({expectedURL,expectedQuery})},reads};
}

test('the sole native nextPage resolves without changing query or opaque values',()=>{
 assert.deepEqual(read(),{result:{page_url:current,next_url:exactNext},reads:1});
 assert.deepEqual(read({states:[JSON.stringify({nextPage:exactNext,prevPage:'https://example.test/'})]}).result,{page_url:current,next_url:exactNext});
 assert.equal(validFreshNext(current,exactNext,query),true);
 assert.equal(validFreshNext(current,relative,query),true);
 assert.equal(validFreshNext(current,exactNext.replace('category_was_predicted=true&filter=1&filter=2','filter=1&category_was_predicted=true&filter=2'),query),true);
});

test('unavailable, ambiguous, oversized, stale or malformed widget state never authorizes a link',()=>{
 for(const states of [[],[JSON.stringify({prevPage:relative})],['{'],['null'],['[]'],['"'+relative+'"'],
  [JSON.stringify({nextPage:null})],[JSON.stringify({nextPage:[relative]})],[' '.repeat(524289)],
  [JSON.stringify({nextPage:relative}),JSON.stringify({nextPage:relative})]]){
  assert.deepEqual(read({states}).result,{page_url:current,next_url:null});
 }
 const drift=current.replace('from_global=true','from_global=false');
 assert.deepEqual(read({url:drift}),{result:{page_url:drift,next_url:null},reads:0});
 assert.deepEqual(read({drift}),{result:{page_url:drift,next_url:null},reads:1});
 assert.deepEqual(read({expectedQuery:'хлеб'}),{result:{page_url:current,next_url:null},reads:0});
});

test('worker rejects origin, credentials, path, channel, search, existing flags and repeats drift',()=>{
 const mutations=[
  exactNext.replace('www.ozon.ru','ozon.ru'),exactNext.replace('www.ozon.ru','www.ozon.ru.example.test'),
  exactNext.replace('https:','http:'),exactNext.replace('www.ozon.ru','www.ozon.ru:443'),
  exactNext.replace('www.ozon.ru','user@www.ozon.ru'),exactNext.replace('https:',''),
  exactNext.replace(path,'/search/'),exactNext.replace(path,path.slice(0,-1)),exactNext.replace(path,'/redirect/..'+path),
  exactNext+'#',exactNext+'#info',exactNext.replace('from_global=true','from_global=false'),
  exactNext.replace('&category_was_predicted=true',''),exactNext.replace('miniapp=supermarket','miniapp=marketplace'),
  exactNext.replace('text='+encodeURIComponent(query),'text=milk'),
  exactNext.replace('filter=1&filter=2','filter=2&filter=1'),exactNext.replace('&filter=1',''),
  exactNext.replace('filter=1','filter=2'),exactNext.replace('&filter=2','&unexpected=2'),exactNext+'&text=milk',
 ];
 for(const [index,next] of mutations.entries()){
  assert.equal(validFreshNext(current,next,query),false,`mutation ${index}`);
  assert.equal(read({states:[JSON.stringify({nextPage:next})]}).result.next_url,null,`isolated mutation ${index}`);
 }
 for(const base of [current+'&paginator_token=1000001',current+'&page=1',current+'&miniapp=supermarket',current+'&text='+encodeURIComponent(query),
  current.replace(path,'/category/marketplace/'),current.replace(origin,'https://@www.ozon.ru')]){
  assert.equal(validFreshNext(base,base+additions,query),false);
 }
});

test('only the five native pagination keys, once each with observed shapes, may be added',()=>{
 const mutations=[
  exactNext.replace('page=2','page=3'),exactNext.replace('page=2','page=02'),exactNext.replace('page=2','page=2%0A'),
  exactNext.replace('layout_page_index=2','layout_page_index=x'),exactNext.replace('&layout_page_index=2',''),
  exactNext.replace('&layout_page_index=2','&page=2'),exactNext+'&page=2',exactNext+'&page[]=2',
  exactNext.replace('paginator_token=1000001','paginator_token=123456'),exactNext.replace('paginator_token=1000001','paginator_token=12345678'),
  exactNext.replace('paginator_token=1000001','paginator_token=100%FF01'),
  exactNext.replace(/search_page_state=[^&]+/,'search_page_state='+'A'.repeat(135)),
  exactNext.replace(/start_page_id=[^&]+/,'start_page_id='+'m'.repeat(31)),
  exactNext.replace(/start_page_id=[^&]+/,'start_page_id='+'m'.repeat(31)+'%2F'),
  exactNext.replace(/start_page_id=[^&]+/,'unexpected='+'m'.repeat(32)),
  exactNext+'&tracking=1',exactNext+'&garbage=%xy',exactNext+'x'.repeat(32768),null,{},undefined,
 ];
 for(const [index,next] of mutations.entries())assert.equal(validFreshNext(current,next,query),false,`pagination mutation ${index}`);
});
