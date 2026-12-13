import test from 'node:test';
import assert from 'node:assert/strict';
import {STORES, collectSession, validateContextId, storeForTab} from '../extensions/ozon-session/session.mjs';
for (const [store,spec] of Object.entries(STORES)) {
  test(`${store}: explicit context-bound export`, async () => {
    const api={tabs:{query:async()=>[{id:7,incognito:true,url:`https://${spec.hosts[0]}/`}]},
      cookies:{getAllCookieStores:async()=>[{id:'private',tabIds:[7]}],getAll:async ({domain,storeId})=>{
        assert.equal(domain,spec.domain);assert.equal(storeId,'private');
        return [{name:'test',value:'SYNTHETIC',domain:spec.hosts[0],path:'/',storeId:'private',hostOnly:true,httpOnly:true,secure:true}];}}};
    const result=await collectSession(api,store,'home');
    assert.equal(result.version,2);assert.equal(result.context_id,'home');assert.equal(result.store,store);
  });
}
test('Ozon origin alone never proves Fresh',()=>{
  assert.equal(storeForTab({id:1,incognito:true,url:'https://www.ozon.ru/'}),'ozon');
});
test('context ID rejects path traversal',()=>{
  for(const value of ['../home','home/x','HOME','', 'a'.repeat(33)]) assert.throws(()=>validateContextId(value));
  assert.equal(validateContextId('home-2'),'home-2');
});
test('cannot turn another store into Fresh', async()=>{
  const api={tabs:{query:async()=>[{id:1,incognito:true,url:'https://samokat.ru/'}]}};
  await assert.rejects(()=>collectSession(api,'ozon_fresh','home'));
});
