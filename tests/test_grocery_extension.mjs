import test from 'node:test';
import assert from 'node:assert/strict';
import {STORES,storeForTab,collectSession,sendSession} from '../extensions/ozon-session/session.mjs';
const token='a'.repeat(43);
function fake(store,other=[]) {
  const spec=STORES[store];
  return {tabs:{query:async()=>[{id:7,incognito:true,url:`https://${spec.hosts[0]}/`}]},
    cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:[7]}],
      getAll:async()=>[{name:'s',value:'SYNTHETIC',domain:'.'+spec.domain,path:'/',hostOnly:false,httpOnly:true,secure:true,storeId:'private'},...other]}};
}
for (const store of ['samokat','lavka']) {
  test(`${store}: exact store identified and envelope`,async()=>{
    const p=await collectSession(fake(store),store);assert.equal(p.store,store);assert.equal(p.cookies.length,1);
  });
  test(`${store}: store-specific loopback route`,async()=>{
    const p=await collectSession(fake(store));await sendSession(p,token,async(url,opts)=>{
      assert.equal(url,`http://127.0.0.1:18765/v1/${store}/import`);assert.equal(opts.redirect,'error');
      assert.equal(JSON.parse(opts.body).store,store);return {ok:true,json:async()=>({ok:true,imported:1})};
    });
  });
}
test('Lavka never exports shared Yandex/passport/mail cookies',async()=>{
  const p=await collectSession(fake('lavka',[{name:'Session_id',value:'PRIVATE',domain:'.yandex.ru'},
    {name:'mail',value:'PRIVATE',domain:'mail.yandex.ru'},{name:'oid',value:'PRIVATE',domain:'.ozon.ru'}]));
  assert.equal(p.cookies.length,1);assert.ok(!JSON.stringify(p).includes('PRIVATE'));
});
test('reject lookalikes and unsupported Yandex origins',()=>{
  for(const url of ['https://lavka.yandex.ru.evil.test/','https://yandex.ru/','https://mail.yandex.ru/','https://samokat.ru.evil.test/'])
    assert.throws(()=>storeForTab({id:7,incognito:true,url}));
});
test('active store changed after popup permission request',async()=>{
  await assert.rejects(collectSession(fake('samokat'),'lavka'),/изменился/);
});
test('unknown store never becomes a destination',async()=>{
  for(const store of ['__proto__','constructor','../other','https://evil.test'])
    await assert.rejects(sendSession({store},token,()=>{throw new Error('MUST NOT FETCH');}),/Неизвестный/);
});
test('requests only store cookie domain',async()=>{
  const api=fake('lavka');let q;const original=api.cookies.getAll;
  api.cookies.getAll=async query=>{q=query;return original();};await collectSession(api);
  assert.deepEqual(q,{domain:'lavka.yandex.ru',storeId:'private'});
});
