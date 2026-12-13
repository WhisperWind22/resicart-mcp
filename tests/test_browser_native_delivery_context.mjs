import test from 'node:test';
import assert from 'node:assert/strict';
import {DeliveryContext} from '../extensions/resicart-browser-mcp/delivery-context.mjs';
const fixture=()=>{let sequence=0;return new DeliveryContext({tokenFactory:()=>`00000000-0000-4000-8000-${String(++sequence).padStart(12,'0')}`});};

test('initial unknown and repeated missing, empty or hidden labels do not create false changes',()=>{
 const context=fixture(),first=context.observe({store:'ozon',label:null});
 assert.equal(first.changed,false);
 for(const label of [undefined,null,'',' \t\n\u00a0 '])assert.deepEqual(context.observe({store:'ozon',label}),first);
 assert.deepEqual(Object.keys(first).sort(),['changed','context_revision']);
});
test('only whitespace is normalized; distinct house/corpus and exact label spelling remain distinct',()=>{
 const context=fixture(),first=context.observe({store:'ozon',label:'  Fixture   street, 24 к. 3\n'});
 assert.equal(first.changed,false);
 assert.deepEqual(context.observe({store:'ozon',label:'Fixture street, 24 к. 3'}),first);
 for(const label of ['Fixture street, 24 к. 1','Fixture street, 24','Fixture street, 24 корпус 3','fixture street, 24 корпус 3']){
  const next=context.observe({store:'ozon',label});assert.equal(next.changed,true);assert.notEqual(next.context_revision,first.context_revision);
 }
});
test('loss of an observed label revokes that revision once, with stable unknown thereafter',()=>{
 const context=fixture(),selected=context.observe({store:'lavka',label:'Fixture street 24'});
 const unknown=context.observe({store:'lavka',label:null});assert.equal(unknown.changed,true);assert.notEqual(unknown.context_revision,selected.context_revision);
 assert.deepEqual(context.observe({store:'lavka'}),{...unknown,changed:false});
 const returned=context.observe({store:'lavka',label:'Fixture street 24'});assert.equal(returned.changed,true);assert.notEqual(returned.context_revision,selected.context_revision);
});
test('all six stores are isolated and labels never appear in the returned state',()=>{
 const context=fixture(),states=new Map();
 for(const store of ['ozon','ozon_fresh','wildberries','lamoda','lavka','aliexpress'])states.set(store,context.observe({store,label:'PRIVATE_FIXTURE_LABEL'}));
 assert.equal(new Set([...states.values()].map(row=>row.context_revision)).size,6);
 context.observe({store:'ozon',label:'Different fixture'});
 for(const store of ['ozon_fresh','wildberries','lamoda','lavka','aliexpress'])assert.deepEqual(context.observe({store,label:'PRIVATE_FIXTURE_LABEL'}),states.get(store));
 assert.ok(!JSON.stringify([...states.values()]).includes('PRIVATE_FIXTURE_LABEL'));
});
test('invalid labels and stores refuse before replacing a known observation',()=>{
 const context=fixture(),first=context.observe({store:'ozon',label:'Fixture'});
 for(const label of ['x'.repeat(301),'\u0000','\u001b','\u007f','\ud800',1,{},[]])assert.throws(()=>context.observe({store:'ozon',label}),/INVALID_ARGUMENTS/);
 for(const store of ['unknown','__proto__',null,{}])assert.throws(()=>context.observe({store,label:'Fixture'}),/INVALID_ARGUMENTS/);
 assert.deepEqual(context.observe({store:'ozon',label:'Fixture'}),first);
 assert.doesNotThrow(()=>context.observe({store:'ozon',label:'x'.repeat(300)}));
});
test('invalidate affects one store and close clears and stops the tracker',()=>{
 const context=fixture(),ozon=context.observe({store:'ozon',label:'Fixture'}),lavka=context.observe({store:'lavka',label:'Other fixture'});
 assert.equal(context.invalidate('ozon'),true);assert.equal(context.invalidate('ozon'),false);
 const fresh=context.observe({store:'ozon',label:'Fixture'});assert.equal(fresh.changed,false);assert.notEqual(fresh.context_revision,ozon.context_revision);
 assert.deepEqual(context.observe({store:'lavka',label:'Other fixture'}),lavka);
 assert.throws(()=>context.invalidate('foreign'),/INVALID_ARGUMENTS/);
 context.close();context.close();assert.throws(()=>context.observe({store:'ozon',label:'Fixture'}),/STOPPED/);
 assert.equal(context.invalidate('ozon'),false);
});
test('invalid or duplicate revision generation cannot overwrite an existing observation',()=>{
 let token='00000000-0000-4000-8000-000000000001';const context=new DeliveryContext({tokenFactory:()=>token});
 const first=context.observe({store:'ozon',label:'Fixture'});
 assert.throws(()=>context.observe({store:'ozon',label:'Changed'}),/INVALID_ARGUMENTS/);
 token='not-a-uuid';assert.throws(()=>context.observe({store:'lavka',label:'Other'}),/INVALID_ARGUMENTS/);
 assert.deepEqual(context.observe({store:'ozon',label:'Fixture'}),first);
});
