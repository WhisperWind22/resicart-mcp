import test from 'node:test';
import assert from 'node:assert/strict';
import {JOURNAL, runConnections} from '../extensions/wb-session-capture/oneclick.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {promise, resolve};
};
const job = store => ({store, scope: 'catalog', context: 'home', accountConsent: false, ssoConsent: false});
function fixture() {
  const state = {}, sent = [];
  // Chrome's split processes have independent runners, but share storage.local.
  const storage = {
    get: async key => ({[key]: structuredClone(state[key])}),
    set: async values => Object.assign(state, structuredClone(values))
  };
  const runner = (source, store, succeeds) => {
    const incognito = source === 'incognito', windowId = incognito ? 2 : 1;
    const waiting = deferred(), ready = deferred();
    let tab;
    const api = {
      extension: {inIncognitoContext: incognito}, storage: {local: storage},
      windows: {get: async id => ({id, incognito})}, permissions: {contains: async () => true},
      tabs: {
        create: async options => (tab = {...options, id: windowId + 10, incognito}),
        get: async () => ({...tab}), remove: async () => {}
      }
    };
    const result = runConnections(api, [job(store)], {
      windowId, browserSource: source,
      wait: async () => {waiting.resolve(); await ready.promise; return 'READY';},
      collectSession: async () => ({}),
      sendSession: async () => {
        sent.push({source, store});
        if (!succeeds) throw Error('NATIVE_TIMEOUT');
        return {imported: true};
      }
    });
    return {result, waiting: waiting.promise, proceed: () => ready.resolve()};
  };
  return {state, sent, runner};
}

test('concurrent sources cannot both dispatch when a newer run owns the same destination', {timeout: 2000}, async () => {
  const f = fixture();
  const first = f.runner('profile', 'lavka', false), second = f.runner('incognito', 'lavka', true);
  await Promise.race([first.waiting, second.waiting]);
  first.proceed();second.proceed();
  await Promise.all([first.result, second.result]);
  assert.equal(f.sent.length, 1);
  assert(['UNKNOWN_RESULT','IMPORTED_UNVERIFIED'].includes(f.state[JOURNAL].rows[0].code));
});

test('a different source finishing another store preserves a newer unresolved destination', {timeout: 2000}, async () => {
  const f = fixture();
  const first = f.runner('profile', 'ozon', false), second = f.runner('incognito', 'lavka', true);
  await Promise.all([first.waiting, second.waiting]);
  first.proceed();
  assert.equal((await first.result)[0].code, 'UNKNOWN_RESULT');
  second.proceed();
  assert.equal((await second.result)[0].code, 'IMPORTED_UNVERIFIED');
  assert.equal(f.sent.length, 2);
  const rows = f.state[JOURNAL].rows;
  assert.equal(rows.find(row => row.store === 'ozon')?.code, 'UNKNOWN_RESULT');
  assert.equal(rows.find(row => row.store === 'ozon')?.imported, null);
  assert.equal(rows.find(row => row.store === 'lavka')?.code, 'IMPORTED_UNVERIFIED');
});
