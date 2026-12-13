import assert from 'node:assert/strict';
import test from 'node:test';
import {diagnose, diagnosticSummary, eligible} from '../extensions/wb-session-capture/capture.mjs';
const make=(path,status=200,mime='application/json',method='GET')=>({request:{method,url:'https://www.wildberries.ru'+path+'?query=SECRET&dest=PRIVATE',headers:[{name:'Authorization',value:'Bearer SECRET'}]},response:{status,content:{mimeType:mime}}});
test('known catalogue refusals explain status without becoming eligible',()=>{
 const e=make('/__internal/card/cards/v4/detail',498);
 assert.deepEqual(diagnose(e),{kind:'catalog_http',status:498});assert.equal(eligible(e),false);
});
test('catalog JSON and unknown versions are distinguished without expanding capture',()=>{
 assert.deepEqual(diagnose(make('/__internal/search/exactmatch/ru/common/v18/search')),{kind:'catalog_ready',status:200});
 const e=make('/__internal/search/exactmatch/ru/common/v19/search');
 assert.deepEqual(diagnose(e),{kind:'catalog_version',status:200});assert.equal(eligible(e),false);
 assert.deepEqual(diagnose(make('/__internal/card/cards/v4/detail',200,'text/html')),{kind:'catalog_non_json',status:200});
});
test('suggestions and antibot observations remain distinct and never eligible',()=>{
 for(const [path,method,kind] of [['/__internal/u-suggests/suggests/api/v9/hint','GET','suggests_http'],['/__internal/antibot/api/v1/create-token','POST','antibot_http']]){
  const e=make(path,498,'application/json',method);assert.deepEqual(diagnose(e),{kind,status:498});assert.equal(eligible(e),false);
 }
});
test('ignore other sites, unrelated WB requests, malformed metadata and spoofing',()=>{
 for(const url of ['https://evil.test/__internal/card/cards/v4/detail','https://www.wildberries.ru:444/__internal/card/cards/v4/detail','https://www.wildberries.ru@evil.test/__internal/card/cards/v4/detail','http://www.wildberries.ru/__internal/card/cards/v4/detail','https://www.wildberries.ru/account/orders']){
  const e=make('/');e.request.url=url;assert.equal(diagnose(e),null);
 }
 assert.equal(diagnose({}),null);assert.equal(diagnose(make('/__internal/card/cards/v4/detail','SECRET')),null);
});
test('summary contains only fixed diagnostics and actionable timeout advice',()=>{
 const observations=[diagnose(make('/__internal/card/cards/v4/detail',498)),diagnose(make('/__internal/u-suggests/suggests/api/v9/hint',498))];
 const s=diagnosticSummary(observations,true);assert.match(s,/498/);assert.match(s,/каталог/i);assert.ok(!s.includes('SECRET'));assert.ok(!s.includes('PRIVATE'));assert.ok(!s.includes('http'));
 assert.match(diagnosticSummary([],true),/новый поиск/i);
 assert.match(diagnosticSummary([{kind:'catalog_version',status:200}],true),/верси/i);
});
