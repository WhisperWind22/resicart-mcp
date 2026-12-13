import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const dir=new URL('../extensions/wb-session-capture/',import.meta.url);
const read=async n=>readFile(new URL(n,dir),'utf8').catch(()=> '');
test('compact popup replaces the old long single-store form',async()=>{
 const manifest=JSON.parse(await read('manifest.json'));assert.equal(manifest.action.default_popup,'popup.html');
 const html=await read('popup.html');assert(html.includes('id="start"'));assert(html.includes('id="browser-source"'));assert(!html.includes('id="context"'));
});
test('all-store screen and popup share local responsive styles',async()=>{
 for(const n of ['popup.html','connect.html']){const html=await read(n);assert(html.includes('oneclick.css'));assert(html.includes('oneclick-ui.mjs'));assert(!html.includes('http://'));}
});
test('debugger permission is required, never incorrectly optional',async()=>{
 const manifest=JSON.parse(await read('manifest.json'));assert(manifest.permissions.includes('debugger'));assert(!manifest.optional_permissions.includes('debugger'));
 assert(manifest.optional_permissions.includes('scripting'));assert.equal(manifest.incognito,'split');
});
import {consumeTicket,TICKET,PREFERENCES,loadBrowserSource} from '../extensions/wb-session-capture/oneclick-ui.mjs';
const jobs=[{store:'ozon',scope:'catalog',context:'home',accountConsent:false,ssoConsent:false}];
const nonce='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
function ticket(value){const state={[TICKET]:value};return {state,get:async k=>({[k]:state[k]}),remove:async k=>delete state[k]};}
test('autostart ticket is consumed once and bound to the saved connections',async()=>{
 const t={version:2,nonce,until:2000,jobs,browserSource:'profile',resume:false};
 const s=ticket(t);assert.deepEqual(await consumeTicket(s,nonce,jobs,'profile',1000),{resume:false});assert(!await consumeTicket(s,nonce,jobs,'profile',1000));
 const changed=[{...jobs[0],store:'lamoda'}];assert(!await consumeTicket(ticket(t),nonce,changed,'profile',1000));
});
test('ticket rejects invented shape, stale time and non-UUID identifiers',async()=>{
 const base={version:2,nonce,until:2000,jobs,browserSource:'profile',resume:false};
 for(const t of [{...base,nonce:'bad'},{...base,until:999},{...base,url:'https://evil.test'},{...base,resume:'yes'},{version:1,nonce,until:2000,jobs}])
  assert.equal(await consumeTicket(ticket(t),t.nonce,jobs,'profile',1000),false);
});
test('launch ticket binds source and preserves resume when changing browser context',async()=>{
 for(const source of ['profile','incognito']){
  const s=ticket({version:2,nonce,until:2000,jobs,browserSource:source,resume:true});
  assert.equal(await consumeTicket(s,nonce,jobs,source==='profile'?'incognito':'profile',1000),false);
  assert.deepEqual(await consumeTicket(s,nonce,jobs,source,1000),{resume:true});
 }
});
test('source preferences default to current profile and reject corrupt stored values',async()=>{
 assert.equal(await loadBrowserSource({get:async()=>({})}),'profile');
 for(const source of ['profile','incognito'])assert.equal(await loadBrowserSource({get:async()=>({[PREFERENCES]:{version:1,browserSource:source}})}),source);
 for(const p of [null,{}, {version:1,browserSource:'guest'}, {version:1,browserSource:false}, {version:1,browserSource:'profile',extra:true}])
  await assert.rejects(loadBrowserSource({get:async()=>({[PREFERENCES]:p})}),/BROWSER_SOURCE_INVALID/);
});
