import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {collectSession, sendSession, validateToken, IMPORT_URL, storeForTab, STORES} from "../extensions/ozon-session/session.mjs";
function fake({incognito=true,url="https://www.ozon.ru/",partition=false}={}) {
  let query;
  const cookie={name:"fake",value:"SYNTHETIC",domain:".ozon.ru",path:"/",hostOnly:false,
    httpOnly:true,secure:true,sameSite:"lax",storeId:"private",expirationDate:2000000000};
  if(partition) cookie.partitionKey={topLevelSite:"https://ozon.ru"};
  return {get query(){return query;},tabs:{query:async()=>[{id:10,url,incognito}]},
    cookies:{getAllCookieStores:async()=>[{id:"normal",tabIds:[20]},{id:"private",tabIds:[10]}],
      getAll:async q=>{query=q;return [cookie,{...cookie,name:"other",domain:"account.ozon.ru"}];}}};
}
test('legacy Kuper registry accepts only the observed exact additional web host',async()=>{
 assert.equal(storeForTab({id:1,incognito:true,url:'https://web.kuper.ru/'}),'kuper');
 const active=await import('../extensions/wb-session-capture/stores.mjs');
 assert.deepEqual(STORES.kuper.hosts,active.STORES.kuper.hosts);
 assert.equal(STORES.kuper.permission,'https://*.kuper.ru/*');
 for(const host of ['web.kuper.ru.evil.test','other.web.kuper.ru','api.kuper.ru'])
  assert.throws(()=>storeForTab({id:1,incognito:true,url:`https://${host}/`}));
});
test("reads only the active incognito store and supported Ozon domains",async()=>{
  const api=fake();const p=await collectSession(api);
  assert.deepEqual(api.query,{domain:"ozon.ru",storeId:"private"});assert.equal(p.cookies.length,1);
  assert.equal(p.cookies[0].expires,2000000000);assert.equal(p.cookies[0].httpOnly,true);
  assert.equal("storeId" in p.cookies[0],false);
});
test("refuses normal browser tabs",async()=>{await assert.rejects(collectSession(fake({incognito:false})));});
test("refuses other origins and lookalikes",async()=>{
  for(const url of ["https://ozon.ru.evil.test/","http://www.ozon.ru/","https://www.ozon.ru:444/","https://user@www.ozon.ru/"])
    await assert.rejects(collectSession(fake({url})));
});
test("does not flatten partition keys",async()=>{await assert.rejects(collectSession(fake({partition:true})));});
test("refuses ambiguous stores",async()=>{
  const api=fake();api.cookies.getAllCookieStores=async()=>[{id:"a",tabIds:[10]},{id:"b",tabIds:[10]}];
  await assert.rejects(collectSession(api));
});
test("token validation",()=>{
  assert.equal(validateToken("a".repeat(43)),"a".repeat(43));
  for(const v of ["",null,"a".repeat(42),"a".repeat(42)+"\n","a".repeat(43)+"\n"]) assert.throws(()=>validateToken(v));
});
test("only fixed loopback destination and no ambient credentials",async()=>{
  const p=await collectSession(fake());let called=false;
  const result=await sendSession(p,"a".repeat(43),async(url,opts)=>{
    called=true;assert.equal(url,IMPORT_URL);assert.equal(opts.credentials,"omit");
    assert.equal(opts.redirect,"error");assert.equal(opts.cache,"no-store");
    assert.equal(opts.headers.Authorization,"Bearer "+"a".repeat(43));
    return {ok:true,json:async()=>({ok:true,imported:1,restart_required:true})};
  });assert.ok(called);assert.equal(result.imported,1);
});
test("network error does not reflect secret exception details",async()=>{
  await assert.rejects(sendSession({store:"ozon"},"a".repeat(43),async()=>{throw new Error("LEAK-ME");}),e=>!e.message.includes("LEAK-ME"));
});
test("HTTP rejection does not read or display response body",async()=>{
  await assert.rejects(sendSession({store:"ozon"},"a".repeat(43),async()=>({ok:false,status:401,json:()=>{throw new Error("LEAK");}})),/Ключ/);
});
test("manifest has no all-sites permission, scripts or background process",()=>{
  const manifest=JSON.parse(readFileSync(new URL("../extensions/ozon-session/manifest.json",import.meta.url)));
  assert.equal(manifest.incognito,"split");assert.equal(manifest.background,undefined);
  assert.equal(manifest.content_scripts,undefined);assert.equal(manifest.externally_connectable,undefined);
  assert.deepEqual(manifest.permissions,["activeTab","cookies","storage"]);
  assert.deepEqual(manifest.optional_host_permissions,["https://*.ozon.ru/*","https://*.samokat.ru/*","https://lavka.yandex.ru/*","https://*.kuper.ru/*","https://*.lenta.com/*","https://*.perekrestok.ru/*","https://*.5ka.ru/*","https://*.magnit.ru/*","https://*.dixy.ru/*","https://*.wildberries.ru/*","https://*.lamoda.ru/*","https://*.aliexpress.ru/*"]);
});
