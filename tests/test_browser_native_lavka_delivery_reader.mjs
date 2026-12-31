import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';

// Synthetic native roles/testids; no saved addresses, provider HTML or account state.
function fixture({open=true,modalCount=1,foreignModal=false,roots=1,heading='Условия доставки',hidden=false,
 optionExtra='',bodyExtra='',rowExtra='',rootExtra='',modalExtra='',wrongOption=false,duplicateCaption=false,optionHidden=false,selected=-1,
 oversized=false,tariffCount=3,duplicateList=false,duplicateTrigger=false,duplicateButton=false,disabled=false,
 triggerHidden=false,navigates=false,throws=false,store='lavka',challenge=false}={}){
 const prior=Object.fromEntries(['document','location','getComputedStyle'].map(k=>[k,globalThis[k]]));
 const url=store==='lavka'?'https://lavka.yandex.ru/search?text=fixture':'https://www.ozon.ru/search/?text=fixture';let clicks=0;
 const el=(innerText,attrs={},visible=true)=>({innerText,disabled:false,isConnected:true,getAttribute:k=>attrs[k]??null,getClientRects:()=>visible?[{}]:[]});
 const infos=el('Информация о Лавке и партнерах');const infoButton=el(infos.innerText);
 infos.querySelectorAll=s=>s===':scope > button'?[infoButton]:[];
 const optionRows=['on-demand-radio-button','personal-logistic-radio-button'].map((type,i)=>{
  const title=el(i?'Подождать':'Быстрее'),when=el(i?'до 100 мин':'7–30 мин'),cost=el(oversized?'x'.repeat(301):i?'0 ₽':'129 ₽ при заказе');
  const row=el(title.innerText+' '+when.innerText+' · '+cost.innerText+optionExtra,{'data-testid':wrongOption?'address-save-button':type,type:'button',class:i===selected?'button selectedButton__test':'unselectedButton__test'},!optionHidden||i!==0);
  row.click=()=>{throw Error('Mode selection must never execute');};
  row.querySelectorAll=s=>s==='[data-testid="select-radio-button-title"]'?Array(duplicateCaption?2:1).fill(title):s==='[data-testid="select-radio-button-subtitle-left"]'?[when]:s==='[data-testid="select-radio-button-subtitle-right"]'?[cost]:[];
  return row;
 });
 const offers=el(optionRows.map(r=>r.innerText).join(' '));offers.querySelectorAll=s=>s==='button'?optionRows:[];
 const tariffRows=Array.from({length:tariffCount},(_,i)=>{
  const fee=el(i===2?'Бесплатная доставка':'Доставка '+(129-i*20)+' ₽'),total=el((i*1000)+' ₽');
  const item=el(fee.innerText+' '+total.innerText);item.querySelectorAll=s=>s===':scope > span'?[fee,total]:[];
  const row=el(item.innerText+rowExtra);row.querySelectorAll=s=>s===':scope > div[class^="item__"]'?[item]:[];return row;
 });
 const list=el(tariffRows.map(r=>r.innerText).join(' '));list.querySelectorAll=s=>s===':scope > li'?tariffRows:[];
 const body=el(offers.innerText+' '+list.innerText+' '+infos.innerText+bodyExtra);
 body.querySelectorAll=s=>s==='[data-testid="select-offer-radio-buttons"]'?[offers]:s===':scope > ul[class^="conditionsList__"]'?Array(duplicateList?2:1).fill(list):s==='[data-testid="delivery-collapsible-description"]'?[infos]:[];
 const title=el(heading),footer=el('Хорошо');
 const root=el(title.innerText+' '+body.innerText+' '+footer.innerText+rootExtra);
 root.querySelectorAll=s=>s===':scope > h3'?[title]:s===':scope > div[class^="body__"]'?[body]:s===':scope > div[class^="retailFooter__"]'?[footer]:[];
 const modal=el(root.innerText+modalExtra,{'data-testid':'modal',role:'dialog','aria-modal':'true','aria-hidden':'false'},!hidden);
 root.closest=s=>s==='[role="dialog"]'?modal:null;
 modal.querySelectorAll=s=>s==='[data-testid="delivery-conditions"]'?Array(roots).fill(root):[];
 const otherModal=el('Unrelated dialog',{role:'dialog','aria-modal':'true','aria-hidden':'false'});otherModal.querySelectorAll=()=>[];
 const button=el('',{type:'button','data-testid':'about-delivery-conditions-button'},!triggerHidden);button.disabled=disabled;
 button.click=()=>{clicks++;if(navigates)globalThis.location.href=url+'#foreign';if(throws)throw Error('ambiguous action');};
 const trigger=el('7–30 мин, 0–129 ₽',{},!triggerHidden);trigger.querySelectorAll=s=>s==='button[type="button"][data-testid="about-delivery-conditions-button"]'?Array(duplicateButton?2:1).fill(button):[];
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={title:challenge?'Проверка браузера':'Fixture groceries',readyState:'complete',body:{innerText:'Fixture groceries'},querySelectorAll:s=>{
  if(s==='[role="dialog"]')return [...(open?Array(modalCount).fill(modal):[]),...(foreignModal?[otherModal]:[])];
  if(s==='[data-testid="min-cart-delivery-conditions"]')return Array(duplicateTrigger?2:1).fill(trigger);
  if(s==='header[data-testid="headerArea"] [data-testid="header-address-selection-button"]')return [el('Fixture street, 12')];
  return [];
 }};
 return {run:(kind='delivery')=>readPage({store,kind,expectedURL:url}),clicks:()=>clicks,close:()=>{for(const[k,v]of Object.entries(prior))if(v===undefined)delete globalThis[k];else globalThis[k]=v;}};
}
const run=(options,kind='delivery')=>{const f=fixture(options);try{return f.run(kind);}finally{f.close();}};

test('Lavka native delivery terms preserve both fee captions and threshold rows as order-level text',()=>{
 const r=run();assert.equal(r.delivery.terms.source,'lavka_delivery_conditions_modal');assert.equal(r.delivery.terms.title_text,'Условия доставки');
 assert.deepEqual(r.delivery.terms.options,[{method_text:'Быстрее',when_text:'7–30 мин',cost_text:'129 ₽ при заказе'},{method_text:'Подождать',when_text:'до 100 мин',cost_text:'0 ₽'}]);
 assert.deepEqual(r.delivery.terms.tariffs,[{order_total_text:'0 ₽',delivery_cost_text:'Доставка 129 ₽'},{order_total_text:'1000 ₽',delivery_cost_text:'Доставка 109 ₽'},{order_total_text:'2000 ₽',delivery_cost_text:'Бесплатная доставка'}]);
 assert.equal(r.delivery.terms.available,undefined);assert.deepEqual(r.delivery_ui,{prepare_available:false,terms_modal_open:true});
});
test('Lavka reads the selected button without changing the delivery method',()=>{
 assert.deepEqual(run({selected:1}).delivery.terms.options.map(option=>option.selected),[undefined,true]);
});
test('delivery terms reject hidden, foreign, ambiguous or unrecognized native content',()=>{
 for(const options of [{open:false},{hidden:true},{modalCount:2},{foreignModal:true},{roots:2},{heading:'Address selection'},{wrongOption:true},{duplicateCaption:true},{optionHidden:true},{oversized:true},{tariffCount:9},{duplicateList:true},{optionExtra:' Insurance fee'},{bodyExtra:' Insurance fee'},{rowExtra:' Service fee'},{rootExtra:' Additional fee'},{store:'ozon'}])assert.equal(run(options).delivery?.terms,undefined,JSON.stringify(options));
});
test('delivery terms never discard a surcharge outside the terms root within the same modal',()=>{
 assert.equal(run({modalExtra:' Доплата за тяжёлые товары 499 ₽'}).delivery?.terms,undefined);
});
test('delivery prepare clicks only the unique observed info button and never selects a method',()=>{
 const f=fixture({open:false});try{assert.deepEqual(f.run().delivery_ui,{prepare_available:true,terms_modal_open:false});assert.deepEqual(f.run('delivery_prepare').delivery_action,{attempted:true,outcome:'dispatched'});assert.equal(f.clicks(),1);}finally{f.close();}
});
test('an already open delivery modal is observed without another click',()=>{
 const f=fixture();try{assert.deepEqual(f.run('delivery_prepare').delivery_action,{attempted:false,outcome:'already_open'});assert.equal(f.clicks(),0);}finally{f.close();}
});
test('prepare refuses ambiguity, disabled controls, hidden controls and unrelated modals',()=>{
 for(const options of [{open:false,duplicateTrigger:true},{open:false,duplicateButton:true},{open:false,disabled:true},{open:false,triggerHidden:true},{open:false,foreignModal:true},{modalCount:2}]){
  const f=fixture(options);try{const r=f.run('delivery_prepare');assert.equal(r.delivery_action.attempted,false);assert.equal(f.clicks(),0);assert.equal(f.run().delivery_ui.prepare_available,false);}finally{f.close();}
 }
});
test('prepare has no shop action on challenge and reports an unknown outcome after a thrown click or navigation',()=>{
 assert.equal(run({open:false,challenge:true},'delivery_prepare').error,'CHALLENGE_REQUIRED');
 for(const options of [{open:false,throws:true},{open:false,navigates:true}]){const f=fixture(options);try{const r=f.run('delivery_prepare');assert.equal(r.delivery_action.attempted,true);assert.equal(r.delivery_action.outcome,'unknown');assert.equal(f.clicks(),1);assert.ok(r.error);}finally{f.close();}}
});
