import test from 'node:test';
import assert from 'node:assert/strict';
import {mountAutoRefresh,closeAutomaticDashboard,autoStatusText} from '../extensions/wb-session-capture/oneclick-auto-ui.mjs';
import {AUTO_KEY,AUTO_STATUS,autoStatusKey,loadAutoRefresh} from '../extensions/wb-session-capture/oneclick-auto.mjs';
import {CONNECTIONS} from '../extensions/wb-session-capture/oneclick.mjs';
import {PREFERENCES} from '../extensions/wb-session-capture/oneclick-config.mjs';

const job={store:'ozon',scope:'account',context:'primary',accountConsent:true,ssoConsent:false,sharedSession:true,catalogContext:'home'};
function fixture({source='profile',granted=true,incognitoAccess=true,jobs=[job]}={}){
 const values={[CONNECTIONS]:{version:1,jobs},[PREFERENCES]:{version:1,browserSource:source}},calls=[],listeners=[];
 const checkbox={checked:false,disabled:false},status={textContent:''};
 const api={storage:{local:{get:async key=>Object.fromEntries([key].flat().map(k=>[k,values[k]])),set:async data=>Object.assign(values,data),remove:async key=>{for(const k of [key].flat())delete values[k];}},
  onChanged:{addListener:fn=>listeners.push(fn),removeListener:fn=>listeners.splice(listeners.indexOf(fn),1)}},
  extension:{inIncognitoContext:source==='incognito',isAllowedIncognitoAccess:cb=>{calls.push('incognito');cb(incognitoAccess);}},
  permissions:{request:async permissions=>{calls.push(['request',permissions]);return granted;},contains:async()=>granted},
  alarms:{create:async(...args)=>calls.push(['alarm',...args]),clear:async()=>true},
  runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path}};
 const doc={getElementById:id=>id==='auto-refresh'?checkbox:id==='auto-status'?status:null};
 return {api,doc,values,calls,checkbox,status,listeners,getJobs:()=>jobs,getBrowserSource:()=>source};
}

test('automatic refresh starts disabled and enabling requests saved jobs permissions from the click',async()=>{
 const f=fixture();await mountAutoRefresh(f.api,f.doc,f);
 assert.equal(f.checkbox.checked,false);assert.equal(f.calls.length,0);
 f.checkbox.checked=true;const pending=f.checkbox.onchange();
 assert.equal(f.calls[0][0],'request');await pending;
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,true);
 assert.equal(f.checkbox.checked,true);assert.match(f.status.textContent,/30 минут|Следующее/);
 assert(!JSON.stringify(f.values).includes('cookies'));
});

test('permission denial leaves schedule disabled and explains the action',async()=>{
 const f=fixture({granted:false});await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.equal(f.checkbox.checked,false);assert.match(f.status.textContent,/разрешени/i);
});

test('incognito opt-in checks access and never substitutes the regular profile',async()=>{
 const f=fixture({source:'incognito',incognitoAccess:false});await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();
 assert(f.calls.includes('incognito'));assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 assert.match(f.status.textContent,/инкогнито/i);assert.equal(f.values[PREFERENCES].browserSource,'incognito');
});

test('empty selection cannot enable automatic refresh or request optional permissions',async()=>{
 const f=fixture({jobs:[]});await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();
 assert.equal(f.calls.length,0);assert.equal(f.checkbox.checked,false);assert.match(f.status.textContent,/магазин/i);
});

test('disabling and invalidating saved settings needs no new permission prompt',async()=>{
 const f=fixture(),ui=await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();f.calls.length=0;
 f.checkbox.checked=false;await f.checkbox.onchange();assert.equal(f.calls.some(c=>c[0]==='request'),false);
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
 f.checkbox.checked=true;await f.checkbox.onchange();await ui.disable();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});

test('an enabled schedule can be turned off while the queue is running',async()=>{
 const f=fixture();let running=false;
 const ui=await mountAutoRefresh(f.api,f.doc,{...f,isRunning:()=>running});
 f.checkbox.checked=true;await f.checkbox.onchange();running=true;ui.render();
 assert.equal(f.checkbox.disabled,false);f.checkbox.checked=false;await f.checkbox.onchange();
 assert.equal((await loadAutoRefresh(f.api.storage.local)).enabled,false);
});

test('status changes from the worker refresh the mounted schedule',async()=>{
 const f=fixture();await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();
 f.values[autoStatusKey(f.values[AUTO_KEY].generation)]={...f.values[autoStatusKey(f.values[AUTO_KEY].generation)],code:'NEEDS_USER'};
 await Promise.all(f.listeners.map(fn=>fn({[autoStatusKey(f.values[AUTO_KEY].generation)]:{newValue:f.values[autoStatusKey(f.values[AUTO_KEY].generation)]}},'local')));
 assert.match(f.status.textContent,/вход|CAPTCHA/);
});

test('paused opt-in stays selected so one uncheck explicitly releases its ownership',async()=>{
 const f=fixture(),ui=await mountAutoRefresh(f.api,f.doc,f);
 f.checkbox.checked=true;await f.checkbox.onchange();
 f.values[autoStatusKey(f.values[AUTO_KEY].generation)]={...f.values[autoStatusKey(f.values[AUTO_KEY].generation)],code:'NEEDS_USER',nextAt:null};
 await ui.refresh();assert.equal(f.checkbox.checked,true);assert.match(f.status.textContent,/приостановлено/);
 f.checkbox.checked=false;await f.checkbox.onchange();
 assert.equal(f.checkbox.checked,false);assert.equal(f.values[autoStatusKey(f.values[AUTO_KEY].generation)].code,'DISABLED');
});

test('unknown status text never renders raw error payloads',()=>{
 assert(!autoStatusText({enabled:false},{code:'Cookie: secret'}).includes('secret'));
});

test('successful normal refresh closes only its own dashboard tab',async()=>{
 const removed=[],api={tabs:{getCurrent:async()=>({id:9,incognito:false}),remove:async id=>removed.push(id)}};
 await closeAutomaticDashboard(api,'profile');assert.deepEqual(removed,[9]);
});

test('the last incognito dashboard remains open to preserve its browser session',async()=>{
 const removed=[],api={tabs:{getCurrent:async()=>({id:9,incognito:true}),remove:async id=>removed.push(id)},
  windows:{getAll:async()=>[{id:1,incognito:true,tabs:[{id:9}]}]}};
 await closeAutomaticDashboard(api,'incognito');assert.deepEqual(removed,[]);
 api.windows.getAll=async()=>[{id:1,incognito:true,tabs:[{id:9}]},{id:2,incognito:true,tabs:[{id:10}]}];
 await closeAutomaticDashboard(api,'incognito');assert.deepEqual(removed,[9]);
});

test('cleanup does not close an unrelated context or a private tab after enumeration fails',async()=>{
 const removed=[],api={tabs:{getCurrent:async()=>({id:9,incognito:true}),remove:async id=>removed.push(id)},
  windows:{getAll:async()=>{throw Error('unavailable');}}};
 await closeAutomaticDashboard(api,'profile');await closeAutomaticDashboard(api,'incognito');assert.deepEqual(removed,[]);
});

test('partially paused schedule names Ozon and says other connections continue',async()=>{
 const text=autoStatusText({enabled:true,nextAt:100000},{code:'SCHEDULED'},['ozon']);
 assert.match(text,/Приостановлено подключений: 1 \(Ozon\)/);
 assert.match(text,/Остальные подключения продолжат обновляться/);
 assert(!autoStatusText({enabled:true},{code:'SCHEDULED'},['<invalid>']).includes('<invalid>'));
});

test('degraded WB destination message keeps the timer enabled without claiming a successful import',()=>{
 const text=autoStatusText({enabled:true,nextAt:100000},{code:'DEGRADED'});
 assert.match(text,/Каталог Wildberries не обновлён/);
 assert.match(text,/изменилось назначение доставки/);
 assert.match(text,/Автообновление продолжится по обычному расписанию/);
 assert.doesNotMatch(text,/приостановлено|галочку заново/);
});
