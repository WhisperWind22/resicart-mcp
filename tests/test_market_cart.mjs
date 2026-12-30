import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {prepare, ownedPage, countCard} from '../scripts/market-cart.mjs';

test('paired count omits other rows and refuses a changed relay or snapshot', async()=>{
  const cdp={instance:'selected'};
  const pin=createHash('sha256').update(JSON.stringify(cdp.instance)).digest('hex');
  const read=async()=>({rows:[row('8'),row('2',4)]});
  await assert.rejects(countCard(cdp,'other','2',()=>assert.fail()),/RELAY_CHANGED/);
  assert.deepEqual(await countCard(cdp,pin,'2',read),{status:'count',id:'2',quantity:4});
  assert.equal((await countCard(cdp,pin,'1',read)).quantity,0);
  let n=0;
  await assert.rejects(countCard(cdp,pin,'2',async()=>({rows:[row('8',++n)]})),/CART_CHANGED/);
  await assert.rejects(countCard(cdp,pin,'2',async()=>({rows:[{...row('2',null),selected:null,unavailable:true}]})),/ITEM_UNAVAILABLE/);
});

const row = (id, qty=1) => ({id, variant:'sku'+id, qty, selected:false});
function session(opts={}) {
  const db = {rows:[row('9',3)], calls:[], locked:false, open:0};
  const product = {id:'2', variant:'sku2', title:'Lamp', price:100};
  const run = (overrides={}) => prepare({id:'2',quantity:3,inspect:false,
    confirm:async plan => { db.calls.push(plan); return true; },
    claim() { if (db.locked) throw Error('pending'); db.locked=true; return () => {db.locked=false;}; },
    async open(kind) {
      db.open++;
      opts.beforeRead?.(db,kind);
      const read = () => structuredClone(kind==='cart' ? {rows:db.rows} : product);
      const value = read();
      return {value, refresh:read, close:()=>{db.open--;}, async click(action) {
        db.calls.push(action);
        if (action==='add') db.rows.push(row('2'));
        else db.rows.find(v=>v.id==='2').qty++;
        opts.after?.(db);
      }};
    },...overrides});
  return {db,run,product};
}

test('add and increase to absolute target, preserve unrelated items; replay makes no click',async()=>{
  const {run,db}=session();
  assert.equal((await run()).status,'verified');
  assert.deepEqual(db.rows,[row('9',3),row('2',3)]);
  assert.equal((await run()).status,'already_present');
  assert.deepEqual(db.calls.slice(1),['add','increment','increment']);
  assert.equal(db.locked,false); assert.equal(db.open,0);
});

test('WB can learn a single size after add but cannot silently switch it on increment',async()=>{
  const s=session({after(db){db.rows[1].variant=db.rows[1].qty===1 ? '12345' : '67890';}});
  s.product.variant='';
  await assert.rejects(s.run({store:'wildberries'}),/UNKNOWN_RECONCILE_CART/);
  assert.deepEqual(s.db.calls.slice(1),['add','increment']);
  assert.equal(s.db.locked,true);
});

test('preview, refusal, ambiguous variants and reductions never write',async()=>{
  const {run,db}=session();
  assert.equal((await run({inspect:true})).to,3);
  await assert.rejects(run({confirm:()=>false}),/NOT_CONFIRMED/);
  db.rows.push(row('2',4));
  await assert.rejects(run(),/DECREASE_REFUSED/);
  db.rows.push(row('2'));
  await assert.rejects(run(),/INCOMPLETE_CART/);
  assert.deepEqual(db.calls,[]); assert.equal(db.locked,false);
});

test('changes after preview invalidate consent before any action',async()=>{
  for (const change of [s=>s.db.rows.push(row('4')),s=>s.product.price++]) {
    const s=session();
    await assert.rejects(s.run({confirm:()=>{change(s);return true;}}),/CHANGED/);
    assert.equal(s.db.locked,false); assert.deepEqual(s.db.calls,[]);
  }
});

test('unknown outcome after first click blocks automatic repetition and compensation',async()=>{
  for (const after of [d=>d.rows[0].qty++,d=>d.rows[0].selected=true,d=>d.rows.shift(),d=>d.rows[1].qty++,
                       d=>d.rows[1].variant='wrong',()=>{throw Error('relay lost');}]) {
    const {db,run}=session({after});
    await assert.rejects(run(),/UNKNOWN_RECONCILE_CART/);
    assert.equal(db.locked,true); assert.equal(db.open,0);
    await assert.rejects(run(),/pending/);
    assert.deepEqual(db.calls.filter(a=>typeof a==='string'),['add']);
  }
});

test('a change on the next step reports the last confirmed quantity without another click',async()=>{
  let reads=0;
  const {db,run}=session({beforeRead(db,kind){
    if (kind==='cart' && db.rows.length===2 && ++reads===3) db.rows[0].qty++;
  }});
  assert.deepEqual(await run(),{status:'partial',id:'2',lastVerified:1,requested:3});
  assert.equal(db.locked,false);
  assert.deepEqual(db.calls.slice(1),['add']);
});

test('unavailable rows stay protected but never become increment targets',async()=>{
  const unavailable = {id:'8',variant:'size1',qty:null,selected:null,unavailable:true};
  const {run,db}=session({after(db){db.rows.splice(1,1);}});
  db.rows.push(unavailable);
  await assert.rejects(run({id:'8'}),/ITEM_UNAVAILABLE/);
  assert.deepEqual(db.calls,[]);
  await assert.rejects(run(),/UNKNOWN_RECONCILE_CART/);
  assert.equal(db.locked,true);
});

test('inconsistent fresh tabs after a click leave the operation pending',async()=>{
  let reads=0;
  const {db,run}=session({beforeRead(db,kind){
    if (kind==='cart' && db.rows.length===2 && ++reads===2) db.rows.pop();
  }});
  await assert.rejects(run(),/UNKNOWN_RECONCILE_CART/);
  assert.equal(db.locked,true);
  assert.deepEqual(db.calls.slice(1),['add']);
});

test('Market refuses a product without an exact offer even for a preview',async()=>{
  const {db,run,product}=session();
  product.variant='';
  await assert.rejects(run({store:'yandex_market',inspect:true}),/AMBIGUOUS_PRODUCT/);
  assert.deepEqual(db.calls,[]);
});

test('a dialog in the isolated context stops verification and closes the owned tab',async()=>{
  const url='https://market.yandex.ru/my/cart';
  const called=[];
  const rpc={
    'Target.createTarget':{targetId:'mine'},
    'Target.attachToTarget':{sessionId:'s'},
    'Page.navigate':{loaderId:'l',frameId:'f'},
    'Page.getFrameTree':{frameTree:{frame:{id:'f',loaderId:'l',url}}},
    'Page.createIsolatedWorld':{executionContextId:42},
    'Runtime.evaluate':{result:{value:{blocked:'DIALOG_OPEN'}}},
    'Target.closeTarget':{success:true},
  };
  const cdp={async request(method,params){
    if(method==='Runtime.evaluate') assert.equal(params.contextId,42);
    if(method==='Target.closeTarget') assert.equal(params.targetId,'mine');
    called.push(method); return rpc[method];
  }};
  await assert.rejects(ownedPage(cdp,url,()=>null,'cart','2'),/DIALOG_OPEN/);
  assert.equal(called.at(-1),'Target.closeTarget');
});

test('initial blank document is never evaluated while navigation commits',async()=>{
  let blank=true;
  const url='https://market.yandex.ru/my/cart';
  const cdp={async request(method){
    switch(method){
      case 'Target.createTarget':return {targetId:'own'};
      case 'Target.attachToTarget':return {sessionId:'s'};
      case 'Page.navigate':return {frameId:'f',loaderId:'l'};
      case 'Page.getFrameTree':
        if(blank){blank=false;return {frameTree:{frame:{id:'f',loaderId:'initial',url:'about:blank'}}};}
        return {frameTree:{frame:{id:'f',loaderId:'l',url}}};
      case 'Page.createIsolatedWorld':return {executionContextId:1};
      case 'Runtime.evaluate':return {result:{value:{blocked:'DIALOG_OPEN'}}};
      case 'Target.closeTarget':return {};
      default:assert.fail(method);
    }
  }};
  await assert.rejects(ownedPage(cdp,url,()=>null,'cart','2'),/DIALOG_OPEN/);
});

test('only owned target closed on changed document, no evaluation on redirect',async()=>{
  const closed=[];
  const cdp={async request(method,params){
    switch(method){
      case 'Target.createTarget':return {targetId:'own'};
      case 'Target.attachToTarget':return {sessionId:'s'};
      case 'Page.navigate':return {frameId:'f',loaderId:'l'};
      case 'Page.getFrameTree':return {frameTree:{frame:{id:'f',loaderId:'other',url:'https://example.org/'}}};
      case 'Target.closeTarget':closed.push(params.targetId);return {};
      default:assert.fail(method);
    }
  }};
  await assert.rejects(ownedPage(cdp,'https://www.wildberries.ru/lk/basket',()=>null,'cart','2'),/PAGE_CHANGED/);
  assert.deepEqual(closed,['own']);
});

test('a pipe cannot grant write access, even with a valid store and URL',()=>{
  const cli=fileURLToPath(new URL('../scripts/market-cart.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[cli,'apply','5555','wildberries','https://www.wildberries.ru/catalog/123/detail.aspx','1'],{encoding:'utf8',input:'yes\n'});
  assert.equal(result.status,1); assert.equal(JSON.parse(result.stderr).error,'LOCAL_TTY_REQUIRED');
});
