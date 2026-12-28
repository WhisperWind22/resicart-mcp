import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {inspectDeliveryAddress} from '../extensions/resicart-browser-mcp/browser-delivery.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
import {addressUI,canonicalDeliveryBuilding,matchDeliveryBuilding} from '../extensions/resicart-browser-mcp/address-selection.mjs';

const address='Проспект Примеров, 10 корпус 2';
const journalKey='browserMcpAddressSelection';
const url='https://lavka.yandex.ru/';
function setup(store='lavka'){
 const data={},steps=[];
 const tab={id:9,incognito:false,url:store==='lavka'?url:'https://www.ozon.ru/'};
 let clock=0;
 const controls={observe:'waiting',open:'dispatched',candidate:'ready',commit:'dispatched'};
 const api={
  extension:{inIncognitoContext:false},
  permissions:{contains:async()=>true},
  tabs:{create:async()=>tab,get:async()=>tab,update:async()=>tab},
  storage:{local:{
   async setAccessLevel({accessLevel}){assert.equal(accessLevel,'TRUSTED_CONTEXTS');},
   async get(){return structuredClone(data);},
   async set(values){Object.assign(data,structuredClone(values));}
  }},
  scripting:{async executeScript({func,target,args:[{step}]}){
   assert.equal(func,addressUI);
   assert.equal(target.tabId,tab.id);
   steps.push(step);
   if(step==='commit')assert.equal(data[journalKey][store].status,'unknown');
   const entry=controls[step];
   const state=Array.isArray(entry)?entry.shift():entry;
   if(state instanceof Error)throw state;
   return [{frameId:0,documentId:'fixture-doc',result:typeof state==='string'?{state}:state}];
  }}
 };
 return {data,steps,controls,adapter:()=>new BrowserAdapter(api,[store],{clock:()=>clock,sleep:async ms=>{clock+=ms;}})};
}
const set=(adapter,store='lavka',value=address)=>adapter.execute('set_browser_delivery_address',{store,address:value});
const status=adapter=>adapter.execute('get_browser_delivery_operation',{store:'lavka'});
test('Lavka map suggestions do not apply a typo; only the bound fresh building can be confirmed once',async()=>{
 const f=setup(),a=f.adapter(),m=new MCP(a);
 const building='Санкт-Петербург, Тестовый проспект, 28';
 Object.assign(f.controls,{map_open:'dispatched',map_input:'dispatched',map_list:{state:'suggestions',candidates:[{address:building}]},
  map_select:'dispatched',map_ready:'ready',map_accept:'dispatched',observe:'observed'});
 const find=async()=>{const r=await m.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'find_lavka_address',arguments:{address:'Тестовй проспект 28'}}});return r.result.structuredContent.candidates[0];};
 const put=choice=>a.execute('set_browser_delivery_address',{store:'lavka',...choice});
 const old=await find(),choice=await find();
 assert.equal(choice.address,building);assert.equal((await status(a)).status,'none');
 await assert.rejects(put(old),/ADDRESS_CHOICE_EXPIRED/);
 await assert.rejects(put({...choice,address:building+'А'}),/ADDRESS_CHOICE_EXPIRED/);
 assert.ok(!f.steps.includes('map_select'));
 assert.equal((await put(choice)).status,'observed');
 await assert.rejects(put(choice),/ADDRESS_CHOICE_EXPIRED/);
 assert.equal(f.steps.filter(s=>s==='map_accept').length,1);
 const expired=await find();await a.sleep(300001);
 await assert.rejects(put(expired),/ADDRESS_CHOICE_EXPIRED/);
});
test('address operation status needs no merchant UI',async()=>{
 const fixture=setup(),adapter=fixture.adapter();
 assert.equal((await status(adapter)).status,'none');
 assert.deepEqual(fixture.steps,[]);
});
test('ambiguous saved address does not click or start a durable operation',async()=>{
 const fixture=setup(),adapter=fixture.adapter();
 fixture.controls.candidate='ambiguous';
 await assert.rejects(set(adapter),{message:'ADDRESS_AMBIGUOUS'});
 assert.equal((await status(adapter)).status,'none');
 assert.deepEqual(fixture.steps.slice(-2),['open','candidate']);
});
test('lost commit response persists across adapters and identical retry only observes',async()=>{
 const fixture=setup();
 fixture.controls.commit=new Error('tab closed after click');
 const first=await set(fixture.adapter());
 assert.equal(first.status,'unknown');
 const adapter=fixture.adapter();
 assert.deepEqual(await status(adapter),first);
 assert.equal((await set(adapter,'lavka','Проспект Примеров, 11')).status,'unknown');
 assert.deepEqual(fixture.steps,['observe','open','candidate','commit']);
 fixture.controls.observe='observed';
 assert.equal((await set(adapter)).status,'observed');
 assert.deepEqual(fixture.steps,['observe','open','candidate','commit','observe']);
 assert.equal((await status(adapter)).operation_id,first.operation_id);
 assert.ok(!JSON.stringify(fixture.data).includes(address));
});
test('a named Lavka selection requires a unique saved house and stable header, including reconciliation',async()=>{
 for(const outcome of ['observed','ambiguous','not_found']){
  const f=setup(),a=f.adapter(),run=()=>a.execute('set_browser_delivery_address',{store:'lavka',address,saved_name:'Тест'});
  f.controls.observe=['waiting','named','named'];f.controls.verify_named=outcome;
  const first=await run();
  assert.equal(first.status,outcome==='observed'?'observed':'unknown');
  if(first.status==='unknown'){
   f.controls.observe='named';f.controls.verify_named='observed';
   const verified=await run();
   assert.equal(verified.verification_source,'unique_saved_name_and_building');
   assert.equal(verified.operation_id,first.operation_id);
  }
  assert.equal(f.steps.filter(s=>s==='commit').length,1);
 }
});
test('Lavka rechecks a named header against the requested building without selecting any row',async()=>{
 for(const [entry,expected] of [[{state:'saved',building:address},'match'],[{state:'saved',building:'Проспект Примеров, 10'},'mismatch'],['ambiguous','unverified']]){
  const f=setup(),a=f.adapter();a.tabs.set('lavka',9);
  Object.assign(f.controls,{open:'dismissed',open_after_terms:'dispatched',read_named:entry,observe:'named'});
  const check=await inspectDeliveryAddress(a,'lavka',{before:{id:9,url},frame:{documentId:'fixture-doc'},label:'Дом',expected:address,deadline:10000});
  assert.equal(check.status,expected);assert.ok(!f.steps.includes('commit'));
 }
});
test('Ozon address already observed on selected courier row needs no write',async()=>{
 const fixture=setup('ozon');
 fixture.controls.observe='observed';
 assert.equal((await set(fixture.adapter(),'ozon')).status,'already_selected');
 assert.deepEqual(fixture.steps,['open','observe']);
 assert.equal(fixture.data[journalKey],undefined);
});
test('Ozon awaits the existing courier selection as the address book mounts before opening the wizard',async()=>{
 const fixture=setup('ozon');
 fixture.controls.observe=['waiting','waiting','observed'];
 assert.equal((await set(fixture.adapter(),'ozon')).status,'already_selected');
 assert.deepEqual(fixture.steps,['open','observe','observe','observe']);
 assert.equal(fixture.data[journalKey],undefined);
});
test('RPC rejects unsupported stores and model-supplied confirmation',async()=>{
 const mcp=new MCP({execute:async()=>assert.fail('Invalid call reached the browser')});
 for(const args of [{store:'ozon_fresh',address},{store:'lavka',address,confirmed:true}]){
  const request={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_browser_delivery_address',arguments:args}};
  assert.equal((await mcp.handle(request)).error.code,-32602);
 }
});

test('Ozon opens the unset-address control without clicking the separate city button',()=>{
 const href='https://www.ozon.ru/';
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const clicks=[];
 const node=(innerText,querySelectorAll=()=>[])=>({innerText,isConnected:true,getClientRects:()=>[{}],closest:()=>null,
  getAttribute:()=>null,querySelectorAll,click:()=>clicks.push(innerText)});
 const unset=node('Укажите адрес');
 const city=node('Санкт-Петербург');
 const header=node('Санкт-Петербург • Укажите адрес',s=>s.includes('button')?[city,unset]:[]);
 globalThis.location={href};
 globalThis.document=node('',s=>s.includes('addressBookBarWeb')?[header]:[]);
 globalThis.getComputedStyle=()=>({visibility:'visible'});
 try{
  assert.deepEqual(addressUI({store:'ozon',expectedURL:href,step:'open',address}),{state:'dispatched'});
  assert.deepEqual(clicks,['Укажите адрес']);
 }finally{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});

test('Ozon waits for mounting wizard and courier controls and refuses duplicates',()=>{
 const href='https://www.ozon.ru/';
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const actions=[];
 const node=(innerText,querySelectorAll=()=>[])=>({innerText,isConnected:true,getClientRects:()=>[{}],closest:()=>null,
  classList:{contains:()=>false},getAttribute:()=>null,querySelectorAll,click:()=>actions.push(innerText)});
 const wizardLabel='Выбрать другой адрес доставки, пункт выдачи, постамат';
 const wizard=node(wizardLabel),courier=node('Курьером');
 let controls=[];
 const book=node('',s=>s==='button'?controls:[]);
 const selector=node('',s=>s==='[tabindex="0"]'?controls:[]);
 const panel=node('',s=>s==='[data-widget="addressEditSelector"]'?[selector]:[]);
 let root=book;
 globalThis.location={href};
 globalThis.document=node('',s=>s===(root===book?'[data-widget="commonAddressBook"]':'[data-widget="addressEditLayoutLeft"]')?[root]:[]);
 globalThis.getComputedStyle=()=>({visibility:'visible'});
 const read=step=>addressUI({store:'ozon',expectedURL:href,step,address}).state;
 try{
  for(const [step,widget,control] of [['wizard',book,wizard],['courier',panel,courier]]){
   root=widget;controls=[];
   assert.equal(read(step),'waiting',step);
   controls=[control,control];
   assert.equal(read(step),'unavailable',step);
   controls=[control];
   assert.equal(read(step),'dispatched',step);
  }
  assert.deepEqual(actions,[wizardLabel,'Курьером']);
 }finally{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});

test('an incomplete or mistyped address returns sanitized alternatives without committing',async()=>{
 for(const id of ['ozon','lavka']){
  const fixture=setup(id),adapter=fixture.adapter();
  Object.assign(fixture.controls,{wizard:'ready',courier:'ready',input:'dispatched',
   candidate:{state:'suggestions',candidates:[{address,apartment:'private'}]}});
  const result=await set(adapter,id,'Санкт-Петербург, проспект Примеро');
  assert.deepEqual(result,{store:id,status:'suggestions',operation_id:null,scope:'building',stock_verified:false,candidates:[{address}]});
  assert.equal(fixture.data[journalKey],undefined);
  assert.equal(fixture.steps.includes('select'),false);
  assert.equal(fixture.steps.includes('commit'),false);
 }
});

test('a request with apartment text fails before opening the merchant form',async()=>{
 const fixture=setup('ozon');
 for(const value of [address+', кв. 45','Проспект Примеров, 10, 45']){
  await assert.rejects(set(fixture.adapter(),'ozon',value),{message:'INVALID_ARGUMENTS'});
 }
 assert.deepEqual(fixture.steps,[]);
});

function addressDOM(store,select,work){
 const expectedURL=store==='ozon'?'https://www.ozon.ru/':'https://lavka.yandex.ru/';
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const clicks=[];
 const node=(innerText='')=>({innerText,isConnected:true,getClientRects:()=>[{}],closest:()=>null,
  getAttribute:()=>null,querySelectorAll:()=>[],click:()=>clicks.push(innerText)});
 globalThis.location={href:expectedURL};
 globalThis.document={...node(),querySelectorAll:selector=>select(selector,node)};
 globalThis.getComputedStyle=()=>({visibility:'visible'});
 try{return work((step,address)=>addressUI({store,expectedURL,step,address}),clicks);}
 finally{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
}

test('Ozon alternatives retain the city and hide private sub-addresses',()=>{
 let query='Санкт-Петербург, Тестовскй проспект';
 const building='Санкт-Петербург, Тестовский проспект, 24 корпус 3';
 addressDOM('ozon',(selector,node)=>{
  if(selector.startsWith('body >')){
   return [building,building+', кв. 45',building+', 45'].map(label=>({...node(label),querySelectorAll:()=>[node(label)]}));
  }
  if(selector!=='[data-widget="addressEditLayoutLeft"]')return [];
  const courier={...node('Курьером'),classList:{contains:()=>true}},field={...node(),value:query};
  const selectorWidget={...node(),querySelectorAll:()=>[courier]},form={...node(),querySelectorAll:()=>[field]};
  return [{...node(),querySelectorAll:s=>s.includes('addressEditSelector')?[selectorWidget]:s.includes('addressEditForm')?[form]:[]}];
 },(read,clicks)=>{
  assert.deepEqual(read('candidate',query),{state:'suggestions',candidates:[{address:building}]});
  assert.deepEqual(read('select',query),{state:'waiting'});
  assert.deepEqual(clicks,[]);
  query='Санкт-Петербург, Тестовский пр-т., д. 24 к. 3';
  assert.deepEqual(read('candidate',query),{state:'ready'});
  assert.deepEqual(read('select',query),{state:'dispatched'});
  assert.deepEqual(clicks,[building]);
 });
});

test('Lavka dismisses only delivery information once, never an unrelated confirmation',()=>{
 let heading='Подтвердить заказ';
 addressDOM('lavka',(selector,node)=>selector.startsWith('[role="dialog"]')?[{
  ...node(),matches:()=>true,querySelectorAll:s=>s.includes('delivery-conditions')?[node(heading)]:s.includes('modal-close-button')?[node('Close')]:[]
 }]:[],(read,clicks)=>{
  assert.equal(read('open',address).state,'blocked');
  heading='Условия доставки';
  assert.equal(read('open',address).state,'dismissed');
  assert.equal(read('open_after_terms',address).state,'waiting');
  assert.deepEqual(clicks,['Close']);
 });
});
test('Lavka suggests matching saved buildings but omits apartment details and unrelated addresses',()=>{
 const street='Тестовский проспект',building=street+', 24 корпус 3';
 addressDOM('lavka',(selector,node)=>{
  if(!selector.includes('my-addresses-modal'))return [];
  const rows=[[street,', 24 корпус 3, кв. 45'],[street,', 26, кв. 7'],['Садовая улица',', 24, кв. 4']].map(([name,suffix])=>{
   const streetNode={...node(name),nextElementSibling:{...node(suffix),matches:()=>true}};
   const button={...node(name),querySelectorAll:s=>s.includes('street-or-fallback')?[streetNode]:[]};
   return {...node(),querySelectorAll:()=>[button]};
  });
  const list={...node(),querySelectorAll:()=>rows};
  return [{...node(),querySelectorAll:()=>[list]}];
 },(read,clicks)=>{
  for(const request of ['Тестовскй проспект','Тестосвкий проспект','Тестовский проспект, 24','Тестовскй 24','Тестовский 24к3','Тестовский проспект, 24к9']){
   assert.deepEqual(read('candidate',request),{state:'suggestions',candidates:[{address:building},{address:street+', 26'}]});
   assert.deepEqual(read('commit',request),{state:'not_found'});
  }
  assert.deepEqual(read('candidate','Литейный проспект'),{state:'not_found'});
  assert.deepEqual(clicks,[]);
  assert.deepEqual(read('commit','Тестовский проспект, 24к3'),{state:'dispatched'});
  assert.deepEqual(clicks,[street]);
 });
});

test('an observed address field without a geocoder choice reports no match before any commit',async()=>{
 const fixture=setup('ozon');
 Object.assign(fixture.controls,{wizard:'ready',courier:'ready',input:'dispatched',
  candidate:{state:'waiting',query_observed:true}});
 await assert.rejects(set(fixture.adapter(),'ozon','Несуществующий проспект, 10'),{message:'ADDRESS_NOT_FOUND'});
 assert.equal(fixture.data[journalKey],undefined);
 assert.equal(fixture.steps.includes('select'),false);
 assert.equal(fixture.steps.includes('commit'),false);
});

test('Ozon selected address opens through the action wrapper around the displayed caption',()=>{
 const href='https://www.ozon.ru/';
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 let clicks=0;
 const node=(querySelectorAll=()=>[])=>({isConnected:true,getClientRects:()=>[{}],closest:()=>null,
  getAttribute:()=>null,querySelectorAll,click:()=>clicks++});
 const action=node();
 const header=node(s=>s.includes('.checkout_ar4[action]:has(> .checkout_a4r[data-content])')?[action]:[]);
 globalThis.location={href};
 globalThis.document=node(s=>s.includes('addressBookBarWeb')?[header]:[]);
 globalThis.getComputedStyle=()=>({visibility:'visible'});
 try{
  const r=addressUI({store:'ozon',expectedURL:href,step:'open',address});
  assert.equal(r.state,'dispatched');
  assert.equal(clicks,1);
 }finally{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});

test('building matching keeps locality and corpus distinct',()=>{
 const expected='Россия, г. Санкт-Петербург, Проспект Примеров, 10 корпус 2';
 assert.deepEqual(canonicalDeliveryBuilding(expected),{city:'санкт-петербург',street:'проспект примеров',house:'10к2'});
 assert.equal(matchDeliveryBuilding(expected,'Санкт-Петербург, пр-кт Примеров, д.10 к2'),'match');
 assert.equal(matchDeliveryBuilding(expected,'Москва, пр-кт Примеров, 10к2'),'mismatch');
 assert.equal(matchDeliveryBuilding(expected,'пр-кт Примеров, 10к2'),'unverified');
 assert.equal(matchDeliveryBuilding(expected,'Санкт-Петербург, пр-кт Примеров, 10'),'mismatch');
 assert.equal(matchDeliveryBuilding('Учебный пр-кт, 24','Учебный проспект, 24к3'),'mismatch');
 assert.equal(matchDeliveryBuilding('Учебный пр-кт, д. 24, корпус 3','Учебный проспект, 24к3'),'match');
 assert.equal(matchDeliveryBuilding('Гатчина, Учебная улица, 24','Атчина, Учебная улица, 24'),'mismatch');
 assert.equal(matchDeliveryBuilding(expected,expected+', кв. 6'),'unverified');
 assert.equal(canonicalDeliveryBuilding('Учебная улица'),null);
});

test('read-only courier verification needs one visible selected row and a matching display',()=>{
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 let clicks=0,mode='Доставка по адресу',selected='Санкт-Петербург, Проспект Примеров, 10 корпус 2',display='пр-кт Примеров, 10к2';
 let bookOpen=false,selectedCount=1,selectedHidden=false,unset=false,panelOpen=false;
 const node=(innerText='',querySelectorAll=()=>[])=>({innerText,isConnected:true,getClientRects:()=>[{}],closest:()=>null,
  getAttribute:()=>null,querySelectorAll,click:()=>clicks++});
 const action=node();
 const row=node('',selector=>selector.startsWith('header')?[node(mode)]:[node(selected)]);
 const book=node('',()=>selectedHidden?[]:Array(selectedCount).fill(row));
 const header=node('',selector=>selector==='.checkout_a4r[data-content]'?[node(display)]:
  selector==='.checkout_a4r button'?(unset?[node('Укажите адрес')]:[]):[action]);
 globalThis.document=node('',selector=>selector.includes('addressBookBarWeb')?[header]:
  selector.includes('commonAddressBook')?(bookOpen?[book]:[]):
  selector.includes('addressEditLayoutLeft')&&panelOpen?[node()]:[]);
 globalThis.getComputedStyle=()=>({visibility:'visible'});
 const read=(step,store='ozon',href='https://www.ozon.ru/')=>{
  globalThis.location={href};
  return addressUI({store,expectedURL:href,step});
 };
 try{
  assert.deepEqual(read('read_selected'),{state:'waiting'});
  assert.deepEqual(read('read_open'),{state:'dispatched'});
  assert.equal(clicks,1);
  bookOpen=true;
  assert.deepEqual(read('read_open'),{state:'ready'});
  assert.deepEqual(read('read_selected'),{state:'selected',building:selected,header:display,mode:'courier'});
  assert.deepEqual(read('read_selected','ozon_fresh','https://www.ozon.ru/?miniapp=supermarket'),
   {state:'selected',building:selected,header:display,mode:'courier'});
  assert.deepEqual(read('read_selected','ozon_fresh'),{state:'wrong_page'});
  assert.deepEqual(read('read_selected','ozon_fresh','https://www.ozon.ru/?miniapp=supermarket&miniapp=supermarket'),{state:'wrong_page'});
  mode='Пункт выдачи';
  assert.deepEqual(read('read_selected'),{state:'unavailable'});
  mode='Доставка по адресу';selectedCount=2;
  assert.deepEqual(read('read_selected'),{state:'waiting'});
  selectedCount=1;selectedHidden=true;
  assert.deepEqual(read('read_selected'),{state:'waiting'});
  selectedHidden=false;selected+=', кв. 6';
  assert.deepEqual(read('read_selected'),{state:'waiting'});
  selected='Санкт-Петербург, Проспект Примеров, 10';
  assert.deepEqual(read('read_selected'),{state:'waiting'});
  unset=true;bookOpen=false;
  assert.deepEqual(read('read_open'),{state:'waiting'});
  display='Укажите адрес';
  assert.deepEqual(read('read_open'),{state:'not_selected'});
  assert.equal(clicks,1);
  unset=false;panelOpen=true;
  assert.deepEqual(read('read_open'),{state:'waiting'});
 }finally{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;
 }
});
