import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
const root=new URL('../extensions/resicart-browser-mcp/',import.meta.url);
test('standalone extension needs neither native host nor cookie/debugger access',async()=>{
 const m=JSON.parse(await readFile(new URL('manifest.json',root),'utf8'));
 assert.ok(!m.optional_permissions?.includes('cookies'));
 assert.equal(m.manifest_version,3);for(const p of ['cookies','debugger','nativeMessaging','webRequest'])assert.ok(!m.permissions.includes(p));
 assert.ok(!JSON.stringify(m).includes('<all_urls>'));assert.equal(m.incognito,'not_allowed');assert.ok(!m.action.default_popup);
 assert.deepEqual(m.host_permissions,['https://api.openai.com/*']);
});
test('all entrypoints exist; only packaged JS with restricted connect-src',async()=>{
 const m=JSON.parse(await readFile(new URL('manifest.json',root),'utf8'));
 await readFile(new URL(m.background.service_worker,root));const html=await readFile(new URL('connect.html',root),'utf8');
 assert.ok(html.includes('type="password"'));assert.ok(!html.includes('onclick='));
 // Saving is now an explicit supported choice; interaction tests cover its consent and backend.
 assert.ok(m.content_security_policy.extension_pages.includes('connect-src https://api.openai.com'));
 for(const [,src] of html.matchAll(/src="([^"]+)"/g)){assert.ok(!src.includes('://'));await readFile(new URL(src,root));}
});
test('no cookies, external messages, arbitrary eval, or key persistence in UI',async()=>{
 const ui=await readFile(new URL('connect.mjs',root),'utf8');
 assert.ok(!ui.includes('storage.sync'));assert.ok(!ui.includes('localStorage'));assert.ok(!ui.includes('sendNativeMessage'));
 for(const name of await readdir(root)){if(!name.endsWith('.mjs'))continue;const code=await readFile(new URL(name,root),'utf8');assert.ok(!code.includes('eval('));assert.ok(!code.includes('document.cookie'));}
});
test('background click falls back safely when own-page query is unavailable',async()=>{
 let handler,created;
 globalThis.chrome={runtime:{onMessage:{addListener(){}},getURL:p=>'chrome-extension://fixture/'+p},action:{onClicked:{addListener:fn=>handler=fn}},tabs:{query:async()=>{throw Error('query unavailable');},create:async o=>created=o}};
 try{await import('../extensions/resicart-browser-mcp/background.mjs');await handler();assert.equal(created.url,'chrome-extension://fixture/connect.html');}
 finally{delete globalThis.chrome;}
});

test('browser UI module graph links before any DOM or Chrome API runs',async()=>{
 const {execFileSync}=await import('node:child_process');
 execFileSync(process.execPath,['--experimental-vm-modules','--input-type=module','-e',`
  import {SourceTextModule} from 'node:vm';
  import {readFile} from 'node:fs/promises';
  const cache=new Map();
  async function load(url){
   if(!cache.has(url))cache.set(url,new SourceTextModule(await readFile(new URL(url),'utf8'),{identifier:url}));
   return cache.get(url);
  }
  const entry=await load(process.argv[1]);
  await entry.link((name,parent)=>load(new URL(name,parent.identifier).href));
 `,new URL('connect.mjs',root).href],{stdio:'pipe'});
});
