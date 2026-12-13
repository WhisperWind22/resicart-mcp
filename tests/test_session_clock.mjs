import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {makeStamp, tokenExpiry, validStamp, clockState, clockText, saveStamp, readStamp, storageKey} from '../extensions/wb-session-capture/session-clock.mjs';
const now = 1800000000000;
const token = exp => `Bearer ${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({exp})).toString('base64url')}.fixtureSignature`;
const snap = auth => ({captured_at: now/1000, headers: {authorization: auth ?? 'Bearer opaque-fixture-token', cookie: 'SECRET_COOKIE'}, dest: '-1'});
const sample = () => makeStamp(snap(), now);

test('opaque token keeps one-hour snapshot limit, not a vendor lifetime claim', () => {
 const s = sample(); assert.equal(s.valid_until, now/1000+3600); assert.equal(s.deadline_kind, 'snapshot_policy');
 assert.equal(clockState(s, now).state, 'fresh'); assert.match(clockText(s, now), /Импорт на сервер не подтверждён/);
});
test('jwt exp only shortens', () => {
 const s = makeStamp(snap(token(now/1000+600)), now);
 assert.equal(s.valid_until, now/1000+570); assert.equal(s.deadline_kind, 'jwt_exp');
 assert.equal(makeStamp(snap(token(now/1000+100000)), now).valid_until, now/1000+3600);
});
for (const value of [null, true, '123', -1, 1e15, [], {}]) {
 test('ignore invalid exp '+JSON.stringify(value), () => { assert.equal(tokenExpiry(token(value)), null); });
}
test('invalid jwt is never treated as verified', () => {
 for (const v of [null, '', 'Bearer opaque', 'Bearer a.*.c', 'Bearer a.eA.c']) assert.equal(tokenExpiry(v), null);
});
test('expired capture not saved anew', () => {
 assert.throws(() => makeStamp(snap(), now+3600000), /EXPIRED/);
 assert.throws(() => makeStamp(snap(token(now/1000+20)), now), /EXPIRED/);
});
test('import or viewing later does not rejuvenate capture', () => {
 assert.deepEqual(makeStamp(snap(), now+120000), sample());
 assert.equal(clockState(sample(), now+3300000).state, 'expiring');
});
test('expiry evaluated from absolute timestamp, including sleep', () => {
 assert.equal(clockState(sample(), now+3600000).state, 'expired');
 assert.equal(clockState(sample(), now+86400000).remaining_seconds, 0);
 assert.match(clockText(sample(), now+3600000), /MCP отклонит этот снимок/);
});
test('backward clock jump does not show a healthy session', () => {
 assert.equal(clockState(sample(), now-31000).state, 'clock_changed');
});
test('reject malformed metadata and secret properties', () => {
 for (const s of [null, [], {...sample(), cookies:'secret'}, {...sample(), valid_until:Infinity}, {...sample(), version:true}]) {
  assert.ok(!validStamp(s)); assert.equal(clockState(s,now).state,'unknown');
 }
});
test('only timings persisted, context-scoped, survives reopening', async () => {
 const database = {};
 const storage={set: async d=>Object.assign(database,d),get:async k=>({[k]:database[k]})};
 await saveStamp(storage,'home',sample());
 const text=JSON.stringify(database); assert.ok(!/SECRET|Bearer|cookie|authorization|dest/.test(text));
 assert.deepEqual(await readStamp(storage,'home'),sample()); assert.equal(await readStamp(storage,'work'),null);
 assert.equal(clockState(await readStamp(storage,'home'),now+3600000).state,'expired');
 await assert.rejects(()=>saveStamp(storage,'home',{...sample(),headers:{authorization:'secret'}}),/INVALID/);
});
test('invalid context cannot choose a storage namespace', () => {
 for (const c of ['', '../x', '__proto__', 'home/work', 'HOME', null]) assert.throws(()=>storageKey(c),/CONTEXT/);
});
test('session UI declares one-click permissions and optional store access', async () => {
 const m=JSON.parse(await readFile(new URL('../extensions/wb-session-capture/manifest.json',import.meta.url),'utf8'));
 assert.deepEqual(m.permissions,['storage','nativeMessaging','activeTab','alarms','debugger']); assert.equal(m.action.default_popup,'popup.html');
 assert.deepEqual(m.optional_permissions,['cookies','scripting']);
 assert.deepEqual(m.background,{service_worker:'catalog-background.mjs',type:'module'});
 for (const k of ['content_scripts','host_permissions']) assert.equal(m[k],undefined);
 assert.ok(m.content_security_policy.extension_pages.includes("connect-src 'none'"));
});
