import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import * as ui from '../extensions/wb-session-capture/oneclick-ui.mjs';
import {CONNECTIONS, JOURNAL} from '../extensions/wb-session-capture/oneclick.mjs';
import * as auto from '../extensions/wb-session-capture/oneclick-auto.mjs';

// These tests fake only browser boundaries. Scheduling, ticket validation, queue
// execution, store capture and native-receipt validation use production modules.
class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    this.classList = {toggle() {}};
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  querySelectorAll() { return []; }
  scrollIntoView() {}
}

const html = await readFile(new URL('../extensions/wb-session-capture/connect.html', import.meta.url), 'utf8');
function documentFixture() {
  const ids = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], new Element()]));
  return {
    body: {dataset: {page: 'dashboard'}},
    createElement: tag => new Element(tag),
    createTextNode: value => ({textContent: value}),
    getElementById: id => ids.get(id),
    ids,
  };
}
const descendants = element => [element, ...(element?.children ?? []).flatMap(descendants)];
const visibleText = doc => [...doc.ids.values()].flatMap(descendants).map(element => element?.textContent ?? '').join(' ');
const job = (store = 'ozon', scope = 'catalog') => ({
  store, scope, context: scope === 'account' ? 'primary' : 'home',
  accountConsent: scope === 'account', ssoConsent: false,
});
const sharedJob = () => ({...job('ozon', 'account'), sharedSession: true, catalogContext: 'home'});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

function browserFixture(jobs, {browserSource = 'profile', busy = false, challenge = false, responder} = {}) {
  const state = {
    [CONNECTIONS]: {version: 1, jobs: structuredClone(jobs)},
    [ui.PREFERENCES]: {version: 1, browserSource},
    [JOURNAL]: {version: 1, rows: []},
  };
  const listeners = new Set();
  const events = [];
  const opened = [], removed = [], sent = [], reads = [], windowsOpened = [], lockRequests = [], permissionRequests = [];
  const alarms = new Map();
  const dashboard = {id: 1000, windowId: 8, incognito: browserSource === 'incognito', status: 'complete'};
  const tabs = new Map([[dashboard.id, dashboard]]);
  let nextTab = 1001, cookieStoreChecks = 0;
  const emit = changes => {
    for (const listener of [...listeners]) {
      const result = listener(structuredClone(changes), 'local');
      if (result?.then) events.push(result);
    }
  };
  const local = {
    async get(keys) {
      if (keys == null) return structuredClone(state);
      const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return Object.fromEntries(names.map(key => [key, structuredClone(state[key])]));
    },
    async set(values) {
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = {oldValue: structuredClone(state[key]), newValue: structuredClone(value)};
        state[key] = structuredClone(value);
      }
      emit(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        if (key in state) {
          changes[key] = {oldValue: structuredClone(state[key])};
          delete state[key];
        }
      }
      if (Object.keys(changes).length) emit(changes);
    },
  };
  const api = {
    extension: {inIncognitoContext: false, isAllowedIncognitoAccess: callback => callback(true)},
    storage: {local, onChanged: {addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener)}},
    permissions: {
      contains: async () => true,
      request: async details => { permissionRequests.push(details); throw new Error('Automatic execution must not request permissions'); },
    },
    alarms: {
      get: async name => alarms.get(name),
      create: async (name, details) => { alarms.set(name, {...details, name}); },
      clear: async name => alarms.delete(name),
    },
    windows: {
      create: async details => { windowsOpened.push({...details}); return {id: dashboard.windowId, ...details}; },
      get: async id => ({id, incognito: browserSource === 'incognito'}),
      getCurrent: async () => ({id: dashboard.windowId, incognito: browserSource === 'incognito'}),
      getAll: async () => [{id: dashboard.windowId, incognito: browserSource === 'incognito', tabs: [...tabs.values()]}],
    },
    tabs: {
      create: async details => {
        const tab = {...details, id: nextTab++, incognito: browserSource === 'incognito', status: 'complete'};
        tabs.set(tab.id, tab); opened.push({...tab}); return {...tab};
      },
      get: async id => {
        if (!tabs.has(id)) throw new Error('Tab does not exist');
        return {...tabs.get(id)};
      },
      getCurrent: async () => ({...dashboard}),
      query: async () => [...tabs.values()].map(tab => ({...tab})),
      remove: async id => { removed.push(id); tabs.delete(id); },
    },
    cookies: {
      getAllCookieStores: async () => {
        cookieStoreChecks++;
        return [{id: browserSource === 'incognito' ? 'private-store' : 'profile-store', tabIds: [...tabs.keys()]}];
      },
      getAll: async details => {
        reads.push({...details});
        return [{name: 'shop', value: 'synthetic-test-cookie', domain: details.domain,
          path: '/', secure: true, httpOnly: true, hostOnly: false, sameSite: 'lax',
          session: true, storeId: details.storeId}];
      },
    },
    scripting: {executeScript: async () => [{result: {challenge, login: false, ready: true}}]},
    runtime: {
      getURL: path => `chrome-extension://runner/${path}`,
      getManifest: () => ({version: '0.10.0'}),
      sendNativeMessage: async (host, request) => {
        sent.push(structuredClone(request));
        const receipt = {
          version: 1, request_id: request.request_id, context_id: request.context_id,
          store: request.snapshot.store, scope: request.snapshot.scope, imported: true,
          live_verified: false, authenticated_verified: false,
          reload_strategy: request.snapshot.scope === 'account' ? 'new_account_reader_per_call' : 'restart_required',
          address_verification_required: false,
        };
        return responder ? responder(request, receipt, api) : receipt;
      },
    },
  };
  let hash = '', ticketUrl = '';
  const historyCalls = [];
  const oldGlobals = new Map();
  function installGlobals() {
    const globals = {
      navigator: {locks: {request: async (name, options, callback) => {
        lockRequests.push({name, options});
        return callback(busy ? null : {});
      }}},
      location: {get hash() { return hash; }, pathname: '/connect.html'},
      history: {replaceState: (...args) => { historyCalls.push(args); hash = ''; }},
      addEventListener() {},
      removeEventListener() {},
    };
    for (const [key, value] of Object.entries(globals)) {
      oldGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
    }
  }
  return {
    api, state, opened, removed, sent, reads, windowsOpened, lockRequests, permissionRequests, historyCalls, dashboard,
    get cookieStoreChecks() { return cookieStoreChecks; },
    get nonce() { return new URL(ticketUrl).hash.slice('#auto-'.length); },
    async prepare() {
      const now = Date.now();
      await auto.setAutoRefresh(api, true, {jobs, browserSource, now: now - auto.PERIOD_MS});
      assert.equal(await auto.createAutoRefresh(api, {now: () => now}).tick(), true);
      assert.equal(windowsOpened.length, 1, 'the scheduler opens exactly one runner window');
      ticketUrl = windowsOpened[0].url;
      hash = new URL(ticketUrl).hash;
      assert.match(hash, /^#auto-[0-9a-f-]{36}$/i);
      dashboard.url = ticketUrl;
      api.extension.inIncognitoContext = browserSource === 'incognito';
      installGlobals();
    },
    replayHash() { hash = new URL(ticketUrl).hash; },
    nextRunner() {ticketUrl=windowsOpened.at(-1).url;hash=new URL(ticketUrl).hash;dashboard.url=ticketUrl;tabs.set(dashboard.id,dashboard);},
    async settle() { for (let index = 0; index < events.length; index++) await events[index]; },
    restore() {
      for (const [key, descriptor] of oldGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

async function withBrowser(jobs, options, run) {
  const fixture = browserFixture(jobs, options);
  try { await fixture.prepare(); await run(fixture); await fixture.settle(); }
  finally { fixture.restore(); }
}

test('automatic mount consumes the scheduler ticket and imports a shared account/catalog capture through the queue', async () => {
  const jobs = [sharedJob()];
  await withBrowser(jobs, {
    responder: async (request, receipt, api) => {
      assert.equal((await auto.loadAutoStatus(api.storage.local)).code, 'RUNNING');
      if (request.snapshot.scope === 'account') {
        api.cookies.getAll = async () => { throw new Error('Shared catalog must reuse the account snapshot'); };
      }
      return receipt;
    },
  }, async fixture => {
    await ui.mount(fixture.api, documentFixture());
    assert.deepEqual(fixture.sent.map(request => [request.snapshot.scope, request.context_id]), [['account', 'primary'], ['catalog', 'home']]);
    assert.equal(fixture.opened.length, 1);
    assert.equal(fixture.cookieStoreChecks, 2);
    assert.ok(fixture.reads.length > 0);
    assert.deepEqual(fixture.permissionRequests, []);
    assert.equal(await auto.consumeAutoTicket(fixture.api, fixture.nonce, jobs, 'profile'), false);
    assert.equal((await auto.loadAutoRefresh(fixture.api.storage.local)).enabled, true);
    assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'SCHEDULED');
    assert.ok(fixture.removed.includes(fixture.opened[0].id));
    assert.ok(fixture.removed.includes(fixture.dashboard.id));
    assert.equal(fixture.historyCalls.length, 1);
    assert.deepEqual(fixture.state[JOURNAL].rows.map(row => row.code), ['IMPORTED_UNVERIFIED', 'IMPORTED_UNVERIFIED']);
  });
});

test('a consumed automatic ticket cannot execute imports again when the dashboard is remounted', async () => {
  await withBrowser([job()], {}, async fixture => {
    await ui.mount(fixture.api, documentFixture());
    const sentBefore = fixture.sent.length, openedBefore = fixture.opened.length;
    fixture.replayHash();
    const replay = documentFixture();
    await ui.mount(fixture.api, replay);
    assert.equal(fixture.sent.length, sentBefore);
    assert.equal(fixture.opened.length, openedBefore);
    assert.match(visibleText(replay), /отменён|устарел/);
    assert.deepEqual(fixture.permissionRequests, []);
  });
});

test('a busy navigator lock skips the automatic queue without capturing or importing', async () => {
  await withBrowser([job()], {busy: true}, async fixture => {
    await ui.mount(fixture.api, documentFixture());
    assert.deepEqual(fixture.opened, []);
    assert.deepEqual(fixture.sent, []);
    assert.deepEqual(fixture.reads, []);
    assert.equal(fixture.cookieStoreChecks, 0);
    assert.deepEqual(fixture.permissionRequests, []);
    assert.deepEqual(fixture.lockRequests, [{name: 'localcart-session-refresh', options: {ifAvailable: true}}]);
    assert.equal((await auto.loadAutoRefresh(fixture.api.storage.local)).enabled, true);
    assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'SKIPPED_BUSY');
    assert.ok(fixture.removed.includes(fixture.dashboard.id));
  });
});

test('unchecking automatic refresh during a native import cancels all following jobs', async () => {
  const entered = deferred(), release = deferred();
  await withBrowser([job('ozon', 'account'), job('lenta')], {
    responder: async (request, receipt) => { entered.resolve(); await release.promise; return receipt; },
  }, async fixture => {
    const doc = documentFixture();
    const mounted = ui.mount(fixture.api, doc);
    try {
      await entered.promise;
      const checkbox = doc.getElementById('auto-refresh');
      assert.equal(checkbox.checked, true);
      assert.equal(checkbox.disabled, false, 'the opt-out remains usable while a run is active');
      checkbox.checked = false;
      await checkbox.onchange();
      release.resolve();
      await mounted;
      assert.equal(fixture.sent.length, 1);
      assert.equal(fixture.opened.length, 1);
      assert.equal((await auto.loadAutoRefresh(fixture.api.storage.local)).enabled, false);
      assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'DISABLED');
      assert.ok(fixture.state[JOURNAL].rows.some(row => row.store === 'lenta' && row.code === 'CANCELLED'));
      assert.ok(!fixture.removed.includes(fixture.dashboard.id));
      assert.deepEqual(fixture.permissionRequests, []);
    } finally { release.resolve(); await mounted; }
  });
});

test('a store challenge pauses automatic refresh and retains the dashboard and store tab for user action', async () => {
  await withBrowser([job()], {challenge: true}, async fixture => {
    const doc = documentFixture();
    await ui.mount(fixture.api, doc);
    assert.equal(fixture.opened.length, 1);
    assert.deepEqual(fixture.sent, []);
    assert.deepEqual(fixture.reads, []);
    assert.equal((await auto.loadAutoRefresh(fixture.api.storage.local)).enabled, false);
    assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'NEEDS_USER');
    assert.equal(doc.getElementById('auto-refresh').checked, true, 'paused automatic intent is still visible');
    assert.match(visibleText(doc), /приостановлено/);
    assert.ok(!fixture.removed.includes(fixture.dashboard.id));
    assert.ok(!fixture.removed.includes(fixture.opened[0].id));
    assert.deepEqual(fixture.permissionRequests, []);
  });
});

test('an unbound native receipt pauses automatic refresh with an unknown outcome and leaves the window open', async () => {
  await withBrowser([job()], {responder: async (request, receipt) => ({...receipt, request_id: 'unrelated-request'})}, async fixture => {
    const doc = documentFixture();
    await ui.mount(fixture.api, doc);
    assert.equal(fixture.sent.length, 1);
    assert.equal((await auto.loadAutoRefresh(fixture.api.storage.local)).enabled, false);
    assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'UNKNOWN_RESULT');
    assert.equal(doc.getElementById('auto-refresh').checked, true);
    assert.ok(!fixture.removed.includes(fixture.dashboard.id));
    assert.ok(!fixture.removed.includes(fixture.opened[0].id));
    assert.equal(fixture.state[JOURNAL].rows[0].code, 'UNKNOWN_RESULT');
    assert.deepEqual(fixture.permissionRequests, []);
  });
});

test('successful automatic incognito capture uses the private cookie store and preserves the last private dashboard', async () => {
  await withBrowser([job()], {browserSource: 'incognito'}, async fixture => {
    await ui.mount(fixture.api, documentFixture());
    assert.equal(fixture.windowsOpened[0].incognito, true);
    assert.equal(fixture.sent.length, 1);
    assert.equal(fixture.sent[0].snapshot.incognito, true);
    assert.equal(fixture.sent[0].snapshot.browser_source, 'incognito');
    assert.ok(fixture.reads.length > 0);
    assert.ok(fixture.reads.every(read => read.storeId === 'private-store'));
    assert.ok(fixture.removed.includes(fixture.opened[0].id));
    assert.ok(!fixture.removed.includes(fixture.dashboard.id));
    assert.equal((await auto.loadAutoStatus(fixture.api.storage.local)).code, 'SCHEDULED');
    assert.deepEqual(fixture.permissionRequests, []);
  });
});

test('lock rejection retries through a new runner capture and native request, never resends the old snapshot',async()=>{
 const realNow=Date.now;let now=realNow();Date.now=()=>now;
 try{
  let attempts=0;
  await withBrowser([job()],{responder:async(request,receipt)=>++attempts===1?{...receipt,imported:false,error:'ADDRESS_STATE_LOCK_TIMEOUT'}:receipt},async f=>{
   await ui.mount(f.api,documentFixture());
   assert.equal((await auto.loadAutoStatus(f.api.storage.local)).code,'RETRY_SCHEDULED');
   const next=(await auto.loadAutoRefresh(f.api.storage.local)).nextAt;
   assert.equal(next,now+20000);assert.equal(f.sent.length,1);const old=f.sent[0];
   now=next;await auto.createAutoRefresh(f.api,{now:()=>now}).tick();f.nextRunner();
   await ui.mount(f.api,documentFixture());
   assert.equal(f.sent.length,2);assert.notEqual(f.sent[1].request_id,old.request_id);
   assert.equal(f.sent[1].snapshot.captured_at,old.snapshot.captured_at+20);
   assert.equal(f.opened.length,2);assert.equal((await auto.loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
   assert.equal(f.state[auto.autoRetryKey(f.state[auto.AUTO_KEY].generation)].count,1);
  });
 }finally{Date.now=realNow;}
});

test('UI binds its emitted opening run before a foreign fresh rejection replaces the journal',async()=>{
 await withBrowser([job()],{responder:async(request,receipt)=>({...receipt,imported:false,error:'ADDRESS_STATE_LOCK_TIMEOUT'})},async f=>{
  const get=f.api.storage.local.get,foreign='11111111-1111-4111-8111-111111111111';let replaced=false;
  f.api.storage.local.get=async keys=>{
   if(keys===JOURNAL&&!replaced&&f.state[JOURNAL].rows[0]?.code==='IMPORT_REJECTED'){
    replaced=true;f.state[JOURNAL].rows[0].run_id=foreign;
   }
   return get(keys);
  };
  await ui.mount(f.api,documentFixture());assert.equal(replaced,true);
  assert.equal((await auto.loadAutoRefresh(f.api.storage.local)).enabled,false);
  assert.equal(f.state[auto.autoRetryKey(f.state[auto.AUTO_KEY].generation)].count,0);
  assert.equal(f.state[JOURNAL].rows[0].run_id,foreign);assert.equal(f.sent.length,1);
 });
});

test('real page waiter timeout in automatic UI schedules a fresh capture in twenty seconds without loosening readiness',async()=>{
 const realNow=Date.now;let now=realNow();Date.now=()=>now;
 try{await withBrowser([job('ozon'),job('lavka')],{},async f=>{
  const get=f.api.tabs.get;let cold=true;
  f.api.tabs.get=async id=>{const tab=await get(id);if(cold&&tab.url==='https://lavka.yandex.ru/'){cold=false;now+=25000;return {...tab,status:'loading'};}return tab;};
  await ui.mount(f.api,documentFixture());
  assert.deepEqual(f.state[JOURNAL].rows.map(r=>r.code),['IMPORTED_UNVERIFIED','TAB_TIMEOUT']);
  assert.equal(f.sent.length,1);const firstOzon=f.sent[0],expiry=now+15*60000,next=(await auto.loadAutoRefresh(f.api.storage.local)).nextAt;
  assert.equal(next,now+20000);assert(next<expiry);assert.equal((await auto.loadAutoStatus(f.api.storage.local)).code,'RETRY_SCHEDULED');
  now=next;await auto.createAutoRefresh(f.api,{now:()=>now}).tick();f.nextRunner();await ui.mount(f.api,documentFixture());
  assert.equal(f.sent.length,3);assert.notEqual(f.sent[1].request_id,firstOzon.request_id);assert(f.sent[1].snapshot.captured_at>firstOzon.snapshot.captured_at);
  assert.deepEqual(f.state[JOURNAL].rows.map(r=>r.code),['IMPORTED_UNVERIFIED','IMPORTED_UNVERIFIED']);assert.equal((await auto.loadAutoStatus(f.api.storage.local)).code,'SCHEDULED');
  assert.equal(f.state[auto.autoPageRetryKey(f.state[auto.AUTO_KEY].generation)].count,1);
 });}finally{Date.now=realNow;}
});

test('unknown store remains untouched while healthy store imports on next automatic cycle',async()=>{
 const realNow=Date.now;let now=realNow();Date.now=()=>now;
 try{await withBrowser([job('ozon'),job('lavka')],{responder:async(request,receipt)=>request.snapshot.store==='ozon'?{...receipt,request_id:'unrelated-request'}:receipt},async f=>{
  await ui.mount(f.api,documentFixture());
  const unknown=structuredClone(f.state[JOURNAL].rows.find(r=>r.store==='ozon'));
  assert.equal(unknown.code,'UNKNOWN_RESULT');assert.equal(f.sent.length,2);
  assert.deepEqual(await auto.loadAutoPausedTargets(f.api.storage.local),['ozon']);
  const next=(await auto.loadAutoRefresh(f.api.storage.local)).nextAt;assert.notEqual(next,null);
  now=next;await auto.createAutoRefresh(f.api,{now:()=>now}).tick();f.nextRunner();await ui.mount(f.api,documentFixture());
  assert.equal(f.sent.length,3);assert.equal(f.sent[2].snapshot.store,'lavka');
  assert.deepEqual(f.state[JOURNAL].rows.find(r=>r.store==='ozon'),unknown);
 });}finally{Date.now=realNow;}
});

for(const code of ['NEEDS_USER','WB_HTTP_BLOCKED'])
test(`automatic subset retains paused ${code} row while refreshing another connection`,async()=>{
 const realNow=Date.now;let now=realNow();Date.now=()=>now;
 try{await withBrowser([job('ozon'),job('lavka')],{},async f=>{
  await ui.mount(f.api,documentFixture());
  const previous=f.state[JOURNAL].rows.find(r=>r.store==='ozon');
  const paused={...previous,code,imported:false};
  f.state[JOURNAL].rows=f.state[JOURNAL].rows.map(r=>r.store==='ozon'?paused:r);
  const next=(await auto.loadAutoRefresh(f.api.storage.local)).nextAt;
  now=next;await auto.createAutoRefresh(f.api,{now:()=>now}).tick();f.nextRunner();await ui.mount(f.api,documentFixture());
  assert.equal(f.sent.length,3);assert.equal(f.sent[2].snapshot.store,'lavka');
  assert.deepEqual(f.state[JOURNAL].rows.find(r=>r.store==='ozon'),paused);
 });}finally{Date.now=realNow;}
});
