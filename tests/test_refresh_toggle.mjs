/** Exercise the unchanged production UI module with mocked Chrome/storage ports.
 * Copying it into an isolated temp directory avoids mocking the whole import graph.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const source = new URL('../extensions/wb-session-capture/oneclick-auto-ui.mjs',import.meta.url);
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
async function fixture(t,{running=false}={}){
 const dir=await mkdtemp(join(tmpdir(),'localcart-toggle-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 await writeFile(join(dir,'oneclick-auto-ui.mjs'),await readFile(source));
 await writeFile(join(dir,'oneclick.mjs'),'export const requestedPermissions=jobs=>({permissions:["cookies","scripting"],origins:[]});');
 await writeFile(join(dir,'stores.mjs'),"export const STORES={lavka:{title:'Яндекс Лавка'}};");
 await writeFile(join(dir,'oneclick-auto.mjs'),`export const AUTO_KEY='auto',AUTO_STATUS='status';
 export const loadAutoRefresh=s=>s.loadConfig();export const loadAutoStatus=s=>s.loadStatus();
 export const loadAutoPausedTargets=async()=>[];
 export const setAutoRefresh=(a,e,o)=>a.save(e,o);`);
 const {mountAutoRefresh}=await import(pathToFileURL(join(dir,'oneclick-auto-ui.mjs')));
 const checkbox={checked:false,disabled:false},out={textContent:''};
 let config={enabled:false,generation:null},status=null,listener;
 const api={storage:{local:{loadConfig:async()=>config,loadStatus:async()=>status},
   onChanged:{addListener:f=>{listener=f;}}},permissions:{request:async()=>true},
   extension:{isAllowedIncognitoAccess:f=>f(true)},
   save:async enabled=>{config={enabled,generation:'new'};status={generation:'new',code:enabled?'SCHEDULED':'DISABLED'};}};
 const doc={getElementById:id=>id==='auto-refresh'?checkbox:id==='auto-status'?out:null};
 const ui=await mountAutoRefresh(api,doc,{getJobs:()=>[{store:'lavka'}],getBrowserSource:()=> 'profile',isRunning:()=>running});
 return {api,checkbox,out,ui,change:()=>listener({auto:{}},'local'),getConfig:()=>config};
}

test('schedule can be enabled while a manual refresh is running',async t=>{
 const f=await fixture(t,{running:true});
 assert.equal(f.checkbox.disabled,false);
 f.checkbox.checked=true;await f.checkbox.onchange();
 assert.equal(f.getConfig().enabled,true);
 assert.equal(f.checkbox.disabled,false);
});

test('a storage refresh cannot revert the user gesture while permissions are pending',async t=>{
 const f=await fixture(t),gate=deferred();f.api.permissions.request=()=>gate.promise;
 f.checkbox.checked=true;const saving=f.checkbox.onchange();
 await f.change();f.ui.render();
 const retained=f.checkbox.checked;gate.resolve(true);await saving;
 assert.equal(retained,true);
 assert.equal(f.checkbox.checked,true);
});

test('an old storage response cannot overwrite the saved schedule',async t=>{
 const f=await fixture(t),slow=deferred();let first=true;
 f.api.storage.local.loadConfig=async()=>first?(first=false,slow.promise):f.getConfig();
 const old=f.ui.refresh();
 f.checkbox.checked=true;await f.checkbox.onchange();
 slow.resolve({enabled:false,generation:null});await old;
 assert.equal(f.checkbox.checked,true);
});

test('permission denial leaves the control usable and reports the error',async t=>{
 const f=await fixture(t);f.api.permissions.request=async()=>false;
 f.checkbox.checked=true;await f.checkbox.onchange();
 assert.equal(f.checkbox.checked,false);assert.equal(f.checkbox.disabled,false);
 assert.match(f.out.textContent,/Разрешение не получено/);
});

test('unrelated import renders do not erase the reason enabling failed',async t=>{
 const f=await fixture(t);f.api.permissions.request=async()=>false;
 f.checkbox.checked=true;await f.checkbox.onchange();f.ui.render();
 assert.match(f.out.textContent,/Разрешение не получено/);
});
