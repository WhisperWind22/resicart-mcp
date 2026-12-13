import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {capture, eligible} from '../extensions/wb-session-capture/capture.mjs';
const now = 1800000000000;
function entry() { return {startedDateTime:new Date(now).toISOString(),
 request:{method:'GET',url:'https://www.wildberries.ru/__internal/search/exactmatch/ru/common/v18/search?query=secret-query&dest=-1',
 headers:Object.entries({Authorization:'Bearer fixture-token-123456789',deviceid:'fixture-device','x-userid':'1',
 'x-spa-version':'1.2.3','user-agent':'Fixture Browser',Cookie:'fixture=private', 'x-unwanted':'exclude'})
 .map(([name,value])=>({name,value}))},response:{status:200,content:{mimeType:'application/json'}}}; }
test('exports one exact successful request without query, response body or unrelated headers',()=>{
 const e=entry();const data=capture(e,'{"data":{"products":[{"id":9876543}]}}',{now});
 assert.equal(data.headers.authorization,'Bearer fixture-token-123456789');
 assert.equal(data.dest,'-1');assert.equal(data.captured_at,now/1000);
 const out=JSON.stringify(data);assert.ok(!out.includes('secret-query'));assert.ok(!out.includes('x-unwanted'));assert.ok(!out.includes('9876543'));
});
for(const url of ['https://evil.test/__internal/search/exactmatch/ru/common/v18/search?dest=-1',
 'https://www.wildberries.ru@evil.test/__internal/search/exactmatch/ru/common/v18/search?dest=-1',
 'https://www.wildberries.ru/account/orders','https://www.wildberries.ru/__internal/u-auth/refresh',
 'https://www.wildberries.ru:444/__internal/search/exactmatch/ru/common/v18/search?dest=-1']){
 test('reject destination '+url,()=>{const e=entry();e.request.url=url;assert.equal(eligible(e),false);});
}
test('no authorization substitution when browser omits header',()=>{
 const e=entry();e.request.headers=e.request.headers.filter(x=>x.name!=='Authorization');
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_NOT_EXPOSED/);
});
test('reject challenge even when status 200',()=>{assert.throws(()=>capture(entry(),'{"captcha":true}',{now}),/PRODUCTS_UNVERIFIED/);});
test('reject stale or duplicate or missing destination',()=>{
 const e=entry();assert.throws(()=>capture(e,'{"products":[]}',{now:now+70000}),/FRESH/);
 e.request.url+='&dest=-2';assert.throws(()=>capture(e,'{"products":[]}',{now}),/DEST/);
});
test('reject injected or duplicate header',()=>{
 const e=entry();e.request.headers.push({name:'authorization',value:'second'});
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_INVALID/);
});
test('manifest declares debugger without automatic host access, content scripts or remote connections',async()=>{
 const manifest=JSON.parse(await readFile(new URL('../extensions/wb-session-capture/manifest.json',import.meta.url),'utf8'));
 for(const k of ['host_permissions','content_scripts']) assert.equal(manifest[k],undefined);
 assert.deepEqual(manifest.permissions,['storage','nativeMessaging','activeTab','alarms','debugger']);
 assert.deepEqual(manifest.optional_permissions,['cookies','scripting']);
 assert.deepEqual(manifest.background,{service_worker:'catalog-background.mjs',type:'module'});
 assert.equal(manifest.incognito,'split');assert.ok(manifest.content_security_policy.extension_pages.includes("connect-src 'none'"));
});

for (const path of ['/__internal/u-search/exactmatch/ru/common/v18/search','/__internal/u-card/cards/v4/detail']) {
 test('captures observed exact current route '+path,()=>{
  const e=entry();e.request.url='https://www.wildberries.ru'+path+'?dest=-1';
  assert.equal(eligible(e),true);
  assert.equal(capture(e,'{"products":[]}',{now}).source_path,path);
 });
}
for (const path of ['/__internal/u-search/exactmatch/ru/common/v19/search','/__internal/u-card/cards/v4/list','/__internal/u-card/cards/v4/detail/']) {
 test('current route aliases remain exact '+path,()=>{const e=entry();e.request.url='https://www.wildberries.ru'+path+'?dest=-1';assert.equal(eligible(e),false);});
}

for (const path of ['/__internal/u-search/exactmatch/ru/common/v18/search','/__internal/u-card/cards/v4/detail']) {
 test('current catalogue text/plain still requires parsed JSON products '+path,()=>{
  const e=entry();e.request.url='https://www.wildberries.ru'+path+'?dest=-1';
  e.response.content.mimeType='text/plain; charset=UTF-8';
  assert.equal(eligible(e),true);
  const snapshot=capture(e,'{"products":[{"id":1}]}',{now});
  assert.equal(snapshot.source_path,path);assert.equal(snapshot.content_type,'application/json');
  assert.throws(()=>capture(e,'<html>challenge</html>',{now}),/RESPONSE_NON_JSON/);
  assert.throws(()=>capture(e,'{"captcha":true}',{now}),/PRODUCTS_UNVERIFIED/);
 });
}
test('observed legacy search text/plain requires valid JSON products and full bearer headers',()=>{
 const e=entry();e.response.content.mimeType='text/plain';
 assert.equal(eligible(e),true);
 const snapshot=capture(e,'{"products":[{"id":1}]}',{now});
 assert.equal(snapshot.content_type,'application/json');
 assert.equal(snapshot.source_path,'/__internal/search/exactmatch/ru/common/v18/search');
 assert.throws(()=>capture(e,'<html>challenge</html>',{now}),/RESPONSE_NON_JSON/);
 assert.throws(()=>capture(e,'{"captcha":true}',{now}),/PRODUCTS_UNVERIFIED/);
 e.request.headers=e.request.headers.filter(x=>x.name!=='Authorization');
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_NOT_EXPOSED/);
});
test('text/plain does not broaden legacy card or unrelated routes',()=>{
 for (const path of ['/__internal/card/cards/v4/detail','/__internal/u-card/cards/v4/list']) {
  const e=entry();e.request.url='https://www.wildberries.ru'+path+'?dest=-1';e.response.content.mimeType='text/plain';
  assert.equal(eligible(e),false);
 }
});

test('missing capture headers report allowlisted names without values',()=>{
 const e=entry();e.request.headers=e.request.headers.filter(x=>!['Authorization','Cookie'].includes(x.name));
 let error;try {capture(e,'{"products":[]}',{now});} catch (err) {error=err;}
 assert.equal(error.message,'WB_HEADERS_NOT_EXPOSED');
 assert.deepEqual(error.missing,['authorization','cookie']);
 const out=JSON.stringify(error);assert.ok(!out.includes('fixture-device'));assert.ok(!out.includes('Bearer'));assert.ok(!out.includes('secret-query'));
});

test('current observed route permits explicit guest headers without invented bearer',()=>{
 const e=entry();e.request.url='https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1';
 e.request.headers=e.request.headers.filter(x=>x.name!=='Authorization');
 const data=capture(e,'{"products":[]}',{now});assert.equal(Object.hasOwn(data.headers,'authorization'),false);
 e.request.headers=e.request.headers.filter(x=>x.name!=='Cookie');
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_NOT_EXPOSED/);
});

test('missing card metadata reports bearer presence and fixed route kind without values',()=>{
 for(const present of [true,false]) {
  const e=entry();e.request.url='https://www.wildberries.ru/__internal/u-card/cards/v4/detail?dest=-1';
  e.request.headers=e.request.headers.filter(x=>!['x-userid','deviceid'].includes(x.name) && (present || x.name!=='Authorization'));
  let error;try{capture(e,'{"products":[]}',{now});}catch(err){error=err;}
  assert.equal(error.message,'WB_HEADERS_NOT_EXPOSED');assert.deepEqual(error.missing,present ? ['deviceid','x-userid'] : ['deviceid']);
  assert.equal(error.authorization_present,present);assert.equal(error.route_kind,'current_card');
  assert.ok(!JSON.stringify(error).includes('fixture-token'));assert.ok(!JSON.stringify(error).includes('secret-query'));
 }
});

test('only current card guest capture may omit x-userid without fabricating it',()=>{
 const e=entry();e.request.url='https://www.wildberries.ru/__internal/u-card/cards/v4/detail?dest=-1';
 e.request.headers=e.request.headers.filter(x=>!['Authorization','x-userid'].includes(x.name));
 const data=capture(e,'{"products":[]}',{now});assert.equal(Object.hasOwn(data.headers,'x-userid'),false);assert.equal(Object.hasOwn(data.headers,'authorization'),false);
 e.request.url='https://www.wildberries.ru/__internal/u-search/exactmatch/ru/common/v18/search?dest=-1';
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_NOT_EXPOSED/);
 e.request.url='https://www.wildberries.ru/__internal/u-card/cards/v4/detail?dest=-1';e.request.headers.push({name:'authorization',value:'Bearer fixture-token-123456789'});
 assert.throws(()=>capture(e,'{"products":[]}',{now}),/HEADERS_NOT_EXPOSED/);
});
