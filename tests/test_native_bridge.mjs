import assert from 'node:assert/strict';
import test from 'node:test';
import {createSender, HOST, validateReceipt, receiptText, rememberIdentity, rememberReceipt, readReceipt, identityKey, receiptKey, forgetReceipt} from '../extensions/wb-session-capture/native-bridge.mjs';
import {makeStamp} from '../extensions/wb-session-capture/session-clock.mjs';
const now = 1800000000000;
const id = '12345678-1234-4234-8234-123456789abc';
const second = '12345678-1234-4234-8234-123456789abd';
const snapshot = () => ({captured_at:now/1000,headers:{authorization:'Bearer SECRET',cookie:'SECRET_COOKIE'}});
const stamp = () => makeStamp(snapshot(),now);
const request = () => ({request_id:id, context_id:'home', snapshot:snapshot()});
const good = r => ({version:1,request_id:r.request_id,context_id:r.context_id,captured_at:r.snapshot.captured_at,
 imported:true,live_verified:false,auth_context_valid:true,reload_strategy:'new_reader_per_request'});
function memory() {const data={};return {data,storage:{get:async k=>({[k]:data[k]}),set:async v=>Object.assign(data,v),remove:async ks=>{for(const k of Array.isArray(ks)?ks:[ks])delete data[k];}}};}
function sender(runtime, clock=()=>now) {return createSender(runtime,{now:clock,uuid:()=>id});}
test('explicit single native attempt uses fixed host and exact capture',async()=>{
 let count=0;const s=sender({sendNativeMessage:async(h,r)=>{count++;assert.equal(h,HOST);assert.deepEqual(Object.keys(r).sort(),['context_id','operation','request_id','snapshot','version']);assert.equal(r.operation,'import_wb');assert.equal(r.snapshot.headers.cookie,'SECRET_COOKIE');return good(r);}});
 s.setCapture(snapshot(),'home',stamp());const result=await s.send();assert.equal(result.receipt.imported,true);assert.equal(result.receipt.live_verified,false);
 await assert.rejects(()=>s.send(),/UNAVAILABLE/);assert.equal(count,1);
});
test('duplicate click while pending cannot create another write',async()=>{
 let finish;const s=sender({sendNativeMessage:(h,r)=>new Promise(resolve=>{finish=()=>resolve(good(r));})});s.setCapture(snapshot(),'home',stamp());const pending=s.send();await assert.rejects(()=>s.send(),/UNAVAILABLE/);finish();assert.equal((await pending).receipt.imported,true);
});
test('old callback cannot confirm new capture even with same timestamp',async()=>{
 let finish;const s=sender({sendNativeMessage:(h,r)=>new Promise(resolve=>{finish=()=>resolve(good(r));})});s.setCapture(snapshot(),'home',stamp());const pending=s.send();s.setCapture(snapshot(),'home',stamp());finish();assert.equal(await pending,null);
});
test('navigation/expiry invalidates pending confirmation',async()=>{
 let finish;const s=sender({sendNativeMessage:(h,r)=>new Promise(resolve=>{finish=()=>resolve(good(r));})});s.setCapture(snapshot(),'home',stamp());const pending=s.send();s.invalidate();finish();assert.equal(await pending,null);
});
test('no attempt for expired capture; reply after expiry stays unconfirmed',async()=>{
 let current=now,finish,count=0;const s=sender({sendNativeMessage:(h,r)=>{count++;return new Promise(resolve=>{finish=()=>resolve(good(r));});}},()=>current);
 s.setCapture(snapshot(),'home',stamp());current+=3600000;await assert.rejects(()=>s.send(),/EXPIRED/);assert.equal(count,0);
 current=now;s.setCapture(snapshot(),'home',stamp());const pending=s.send();current+=3600000;finish();assert.equal(await pending,null);
});
test('missing host or unknown malformed reply is uncertain without retry or raw error leak',async()=>{
 for(const behavior of [async()=>{throw new Error('secret path SECRET');},async()=>({raw:'SECRET'}),async()=>({...good(request()),request_id:second})]){
  const s=sender({sendNativeMessage:behavior});s.setCapture(snapshot(),'home',stamp());const result=await s.send();assert.equal(result.receipt.imported,null);assert.ok(!JSON.stringify(result.receipt).includes('SECRET'));assert.match(receiptText(result.receipt),/неизвестен/);await assert.rejects(()=>s.send(),/UNAVAILABLE/);
 }
});
test('receipt rejects arbitrary extra data, live claims and invalid success',()=>{
 for(const r of [{...good(request()),headers:{authorization:'SECRET'}},{...good(request()),live_verified:true},{...good(request()),context_id:'work'},{...good(request()),captured_at:0},{...good(request()),imported:null},{...good(request()),auth_context_valid:false},{...good(request()),error:'SECRET = 123'}])assert.equal(validateReceipt(r,request()),null);
 const r={version:1,request_id:id,context_id:'home',captured_at:now/1000,imported:null,live_verified:false,error:'WB_REMOTE_IMPORT_FAILED'};assert.deepEqual(validateReceipt(r,request()),r);
});
test('only whitelisted receipt metadata persists and old late receipt cannot confirm new snapshot',async()=>{
 const {data,storage}=memory();const s=stamp();await rememberIdentity(storage,'home',id,s);
 const result={capture_id:id,context:'home',stamp:s,receipt:good(request())};await rememberReceipt(storage,result);assert.equal((await readReceipt(storage,'home',s,now)).imported,true);
 assert.ok(!/SECRET|Bearer|cookie|headers|authorization/.test(JSON.stringify(data)));
 await rememberIdentity(storage,'home',second,s);await rememberReceipt(storage,result);assert.equal(await readReceipt(storage,'home',s,now),null);
 assert.equal(await readReceipt(storage,'work',s,now),null);
});
test('receipt expires and is removed, forget removes identity and its receipt',async()=>{
 const {data,storage}=memory();const s=stamp();await rememberIdentity(storage,'home',id,s);await rememberReceipt(storage,{capture_id:id,context:'home',stamp:s,receipt:good(request())});
 assert.equal(await readReceipt(storage,'home',s,now+3600000),null);assert.equal(data[receiptKey('home',id)],undefined);
 await forgetReceipt(storage,'home');assert.equal(data[identityKey('home')],undefined);
});
test('new capture removes old receipt and late storage cannot restore it',async()=>{
 const {data,storage}=memory(),s=stamp(),old={capture_id:id,context:'home',stamp:s,receipt:good(request())};
 await rememberIdentity(storage,'home',id,s);await rememberReceipt(storage,old);
 await rememberIdentity(storage,'home',second,s);assert.equal(data[receiptKey('home',id)],undefined);
 await rememberReceipt(storage,old);assert.equal(data[receiptKey('home',id)],undefined);
});
test('identity changing during receipt write is cleaned without confirming new capture',async()=>{
 const {data,storage}=memory(),s=stamp();await rememberIdentity(storage,'home',id,s);
 const set=storage.set;storage.set=async value=>{
  if (receiptKey('home',id) in value) await rememberIdentity({...storage,set},'home',second,s);
  await set(value);
 };
 await rememberReceipt(storage,{capture_id:id,context:'home',stamp:s,receipt:good(request())});
 assert.equal(data[receiptKey('home',id)],undefined);assert.equal(await readReceipt(storage,'home',s,now),null);
});
test('unknown import receipt exposes safe reason without arbitrary error text',()=>{
 assert.match(receiptText({imported:null,error:'WB_DESTINATION_CHANGED'}),/WB_DESTINATION_CHANGED/);
 assert.ok(!receiptText({imported:null,error:'secret\nBearer private'}).includes('Bearer'));
});
