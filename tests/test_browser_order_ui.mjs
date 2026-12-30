import test from 'node:test';
import assert from 'node:assert/strict';
import {STORES,VERSION,permissions} from '../extensions/resicart-browser-mcp/schema.mjs';
import {imagePermissions} from '../extensions/resicart-browser-mcp/product-image.mjs';

const trusted={isTrusted:true},synthetic={isTrusted:false};
const idle=(limit_minor=0)=>({state:'idle',limit_minor});
const review=(nonce,expires=Date.now()+60_000)=>({state:'review_required',nonce,expires,limit_minor:100_000,
 lines:[{sku:'85123',title:'Напиток <strong>ягодный</strong>',quantity:2,unit_minor:19995,line_minor:39990}],
 quote:{total_minor:46512,delivery_minor:5000,packaging_minor:1522,address:'Тестовый дом, 7',slot:'17:00–19:00',payment:'Карта •••• 9876',seller:'Тестовый продавец'}});
const lavkaReview=(nonce,expires=Date.now()+60_000)=>({state:'review_required',nonce,expires,limit_minor:70_000,
 lines:[{sku:'berryA28',title:'Ягоды',amount:'250 г',quantity:3,unit_minor:12050,line_minor:36150}],
 quote:{products_minor:36150,delivery_minor:9900,total_minor:46050}});
const cartReview=(nonce,expires=Date.now()+60_000)=>({state:'review_required',nonce,expires,limit_minor:70_000,
 lines:[{sku:'35123',title:'Футболка',quantity:2,unit_minor:12050,line_minor:24100,variant:'private-cart-variant'}],
 quote:{products_minor:24100,total_minor:27990}});
test('marketplace confirmation separates known delivery from the goods cap and sends only the displayed change',async()=>{
 const v=cartReview('exact-edit');
 v.allow_existing=true;v.quote.delivery_minor=5000;
 v.edit={sku:'35123',quantity:0};
 await withUI({wildberries:v},async f=>{
  await f.selectStore('wildberries');
  assert.match(f.get('order-quote').text,/329,90 ₽/);
  assert.match(f.get('order-change').textContent,/35123.*2 шт.*удалена/);
  assert.equal(f.get('order-handoff').hidden,true);
  const old=f.get('order-approval').children[0];
  f.setView({...v,nonce:'second'},'wildberries');await f.poll();
  await old.onclick(trusted);
  const apply=f.get('order-approval').children[0];
  await apply.onclick(synthetic);
  assert.equal(f.messages.some(m=>m.action==='order-apply'),false);
  await apply.onclick(trusted);
  const [cmd]=f.messages.filter(m=>m.action==='order-apply');
  assert.deepEqual([cmd.store,cmd.nonce,cmd.sku,cmd.quantity],['wildberries','second','35123',0]);
 });
});

class Element{
 value='';checked=false;disabled=false;hidden=true;textContent='';children=[];
 append(...children){this.children.push(...children);}
 replaceChildren(...children){this.children=children;}
 get text(){return this.textContent+this.children.map(child=>child.text??child).join(' ');}
}
let instance=0;
async function withUI({view=idle(),lavka=idle(),wildberries=idle(),yandex_market=idle(),active=false,allowed=true}={},run){
 const elements=new Map(),permissionsRequested=[],messages=[],listeners=new Map(),inputs=[];
 const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
 get('order-store').value='vkusvill';
 const views={vkusvill:view,lavka,wildberries,yandex_market,ozon:idle(),aliexpress:idle()};
 const saved={saved:true,enabled:true,can_forget:true,storage:'browser',stores:['ozon']};
 let connection={active,code:active?'CONNECTED':'STOPPED',stores:['ozon'],remembered:saved};
 let tick,orderHandler,viewHandler;
 const globals=['document','window','chrome','setInterval','clearInterval'];
 const descriptors=new Map(globals.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const drain=()=>new Promise(resolve=>setImmediate(resolve));
 try{
  globalThis.document={visibilityState:'visible',getElementById:get,querySelector:()=>get('order-panel'),
   createElement:tag=>{const e=new Element();if(tag==='input')inputs.push(e);return e;},createTextNode:text=>text,
   addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
  globalThis.window={addEventListener(){}};
  globalThis.setInterval=fn=>{tick=fn;return 1;};globalThis.clearInterval=()=>{};
  globalThis.chrome={storage:{local:{get:async()=>({browserMcpPreferences:{stores:['ozon']}})}},
   permissions:{request:async request=>{permissionsRequested.push(request);return allowed;}},
   runtime:{sendMessage:async message=>{
    messages.push(message);
    const {action,stores}=message;
    if(action==='stop')connection={...connection,active:false,code:'STOPPED'};
    if(action==='reconnect')connection={...connection,active:true,code:'CONNECTED',stores};
    if(action.startsWith('order-')||action.startsWith('cart-')){
     const store=message.store??'vkusvill';
     if(action==='order-view')return {ok:true,data:structuredClone(viewHandler?await viewHandler(message):views[store])};
     const result=await orderHandler?.(message);
     if(result)return result;
     if(action==='order-limit')views[store]=idle(message.limit_minor);
     if(action==='order-cancel'||action==='order-resolve')views[store]=idle(views[store].limit_minor);
     if(action==='order-handoff'){
      views[store]=idle(views[store].limit_minor);
      return {ok:true,data:{...views[store],handed_off:true}};
     }
     return {ok:true,data:structuredClone(views[store])};
    }
    return {ok:true,version:VERSION,data:connection};
   }}};
  await import('../extensions/resicart-browser-mcp/connect.mjs?order-ui='+ ++instance);
  await drain();
  await run({get,messages,permissionsRequested,inputs,setView:(v,store='vkusvill')=>{views[store]=v;},
   onOrder:fn=>{orderHandler=fn;},onView:fn=>{viewHandler=fn;},
   selectStore:store=>{const selector=get('order-store');selector.value=store;return selector.onchange();},
   poll:async()=>{tick();await drain();},visibility:async value=>{
    document.visibilityState=value;listeners.get('visibilitychange')();await drain();
   }});
 }finally{for(const [k,v] of descriptors)if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
}

const enter=(input,value,event=trusted)=>{input.value=value;input.oninput(event);};
const requests=(f,action)=>f.messages.filter(message=>message.action===action);
const control=(action,data)=>({target:'localcart-control',uiVersion:VERSION,action,...data});

test('cart preview requires an explicit click on the still visible one-shot grant',()=>withUI({},async f=>{
 const store='ozon',sharing={items:[],empty:true,nonce:'one',connected:true,approved:false,expires:Date.now()+50000};
 f.setView({...idle(),sharing},store);await f.selectStore(store);
 const button=f.get('order-grant').children[0];
 await button.onclick(synthetic);
 f.setView({...idle(),sharing:{...sharing,nonce:'two'}},store);await f.poll();
 await button.onclick(trusted);
 assert.deepEqual(requests(f,'cart-share'),[]);
 await f.get('order-grant').children[0].onclick(trusted);
 assert.deepEqual(requests(f,'cart-share'),[control('cart-share',{store,nonce:'two'})]);
 assert.deepEqual(requests(f,'order-limit'),[]);
}));

test('VkusVill local budget includes packaging, never grants write access or sends the local budget',()=>withUI({},async f=>{
 const sharing={items:[],nonce:'cart-only',empty:false,approved:false,connected:true,expires:Date.now()+60000,
  goods_minor:5000,delivery_minor:14900,packaging_minor:800,total_with_delivery_minor:20700};
 f.setView({...idle(),sharing});await f.poll();
 assert.match(f.get('order-total').textContent,/Упаковка: 8,00 ₽.*207,00 ₽/);
 const budget=f.get('order-budget'),balance=f.get('order-balance');
 for(const [value,re] of [['206,99',/Сверх бюджета: 0,01 ₽/],['207',/совпадает/],['208.50',/Останется 1,50 ₽/],['-10',/Введите/]]){
  enter(budget,value);assert.match(balance.textContent,re);
 }
 await f.get('order-grant').children[0].onclick(trusted);
 assert.deepEqual(requests(f,'cart-share'),[control('cart-share',{nonce:'cart-only'})]);
 assert.deepEqual(requests(f,'order-limit'),[]);
 await f.selectStore('lavka');assert.equal(budget.value,'');assert.equal(balance.textContent,'');
 f.setView({...idle(),sharing:{...sharing,packaging_minor:undefined,items:lavkaReview('sample').lines,
  nonce:'next',delivery_minor:null,total_with_delivery_minor:null}},'lavka');
 await f.poll();enter(budget,'300');
 assert.match(f.get('order-basket').text,/Ягоды · 250 г/);
 assert.match(balance.textContent,/итог с доставкой не подтверждён/);
}));

test('a poll during a slow disclosure keeps revocation usable without other order controls',()=>withUI({view:review('cart')},async f=>{
 f.setView({state:'reading_cart'});await f.poll();
 assert.equal(f.get('order-summary').hidden,false);
 assert.equal(f.get('order-budget-fields').hidden,true);
 for(const id of ['enable','preview','submit','handoff','cancel'])assert.equal(f.get('order-'+id).disabled,true);
 assert.equal(f.get('order-grant').children.length,0);
 await f.get('order-discard').onclick(trusted);
 assert.deepEqual(requests(f,'cart-discard'),[control('cart-discard',{})]);
}));

test('opt-in uses an exact ruble cap and revokes locally without a permission request',()=>withUI({},async f=>{
 const cap=f.get('order-cap'),enable=f.get('order-enable');
 for(const rejected of ['0','-2','10000.01','10,001','1e2','1 000','NaN']){
  enter(cap,rejected);assert.equal(enable.disabled,true,rejected);await enable.onclick(trusted);
 }
 assert.deepEqual(requests(f,'order-limit'),[]);
 enter(cap,'9999,99');await enable.onclick(synthetic);
 assert.deepEqual(requests(f,'order-limit'),[]);
 await enable.onclick(trusted);
 assert.deepEqual(requests(f,'order-limit'),[control('order-limit',{limit_minor:999999})]);
 assert.match(f.get('order-state').textContent,/Лимит: 9\s999,99 ₽/);
 await f.get('order-revoke').onclick(trusted);
 assert.deepEqual(requests(f,'order-limit').at(-1),control('order-limit',{limit_minor:0}));
 assert.equal(f.get('order-revoke').disabled,true);
 assert.deepEqual(f.permissionsRequested,[]);
}));

test('a refreshed quote displays all material details and exact amount applies only to the displayed nonce',()=>withUI({},async f=>{
 const amount=f.get('order-amount'),submit=f.get('order-submit');
 f.setView(review('first'));await f.poll();
 assert.equal(f.get('order-details').hidden,false);
 for(const text of ['Напиток <strong>ягодный</strong>','85123','2','199,95 ₽','399,90 ₽'])assert.ok(f.get('order-lines').text.includes(text));
 for(const text of ['Тестовый продавец','50,00 ₽','15,22 ₽','Тестовый дом, 7','17:00–19:00','Карта •••• 9876','465,12 ₽','Подтвердить до'])assert.ok(f.get('order-quote').text.includes(text));
 enter(amount,'465,1');assert.equal(submit.disabled,true);
 enter(amount,'465,12',synthetic);assert.equal(submit.disabled,true);
 enter(amount,'465.12');await submit.onclick(synthetic);
 assert.equal(requests(f,'order-submit').length,0);
 await f.poll();assert.equal(submit.disabled,false);
 f.setView(review('different-quote'));await f.poll();
 assert.equal(amount.value,'');assert.equal(submit.disabled,true);
 enter(amount,'465,12');
 f.onOrder(message=>{f.setView({state:'unknown',nonce:message.nonce,limit_minor:100_000});});
 await submit.onclick(trusted);await submit.onclick(trusted);
 assert.deepEqual(requests(f,'order-submit'),[control('order-submit',{nonce:'different-quote'})]);
 assert.equal(f.get('order-unknown').hidden,false);
 const checked=f.get('order-checked'),resolve=f.get('order-resolve');
 checked.checked=true;checked.onchange(synthetic);await resolve.onclick(trusted);
 assert.equal(requests(f,'order-resolve').length,0);
 checked.onchange(trusted);await resolve.onclick(synthetic);
 assert.equal(requests(f,'order-resolve').length,0);
 f.onOrder(null);await resolve.onclick(trusted);
 assert.deepEqual(requests(f,'order-resolve'),[control('order-resolve',{nonce:'different-quote'})]);
 assert.equal(f.get('order-details').hidden,true);
}));

test('expiry blocks submission at the click, tab switch clears details and input, and cancel uses the current nonce',()=>withUI({},async f=>{
 const amount=f.get('order-amount'),submit=f.get('order-submit');
 const expires=Date.now()+60_000;
 f.setView(review('near-expiry',expires));await f.poll();enter(amount,'465,12');
 const now=Date.now;
 try{Date.now=()=>expires;await submit.onclick(trusted);}finally{Date.now=now;}
 assert.equal(requests(f,'order-submit').length,0);
 assert.equal(submit.disabled,true);
 f.setView(review('current'));await f.poll();enter(amount,'465,12');
 await f.visibility('hidden');
 assert.equal(amount.value,'');assert.equal(f.get('order-quote').text,'');
 const polls=requests(f,'order-view').length;
 await f.poll();assert.equal(requests(f,'order-view').length,polls);
 await f.visibility('visible');assert.equal(f.get('order-details').hidden,false);assert.equal(submit.disabled,true);
 await f.get('order-cancel').onclick(trusted);
 assert.deepEqual(requests(f,'order-cancel'),[control('order-cancel',{nonce:'current'})]);
}));

test('ambiguous send failure never re-enables the same submission or exposes error contents in diagnostics',()=>withUI({view:review('uncertain')},async f=>{
 f.onOrder(()=>({ok:false,error:'Тестовый дом, 7; Камера; private checkout details'}));
 enter(f.get('order-amount'),'465,12');await f.get('order-submit').onclick(trusted);
 assert.match(f.get('order-error').textContent,/Не повторяйте/);
 assert.match(f.get('order-state').textContent,/Не повторяйте/);
 assert.doesNotMatch(f.get('order-error').textContent,/Тестовый дом|private checkout/);
 enter(f.get('order-amount'),'465,12');assert.equal(f.get('order-submit').disabled,true);
 await f.get('order-submit').onclick(trusted);assert.equal(requests(f,'order-submit').length,1);
 await f.get('copy-diagnostics').onclick();
 assert.equal(JSON.parse(f.get('diagnostic-output').value).version,VERSION);
 assert.doesNotMatch(f.get('diagnostic-output').value,/Тестовый дом|private checkout|85123|9876|uncertain/);
}));

test('Lavka renders its cart calculation and hands off only on a fresh trusted click',()=>withUI({lavka:lavkaReview('lavka-quote')},async f=>{
 await f.selectStore('lavka');
 const amount=f.get('order-amount'),submit=f.get('order-submit'),handoff=f.get('order-handoff');
 assert.deepEqual(requests(f,'order-view').at(-1),control('order-view',{store:'lavka'}));
 assert.equal(f.get('order-vkusvill-help').hidden,true);
 assert.equal(f.get('order-lavka-help').hidden,false);
 assert.equal(f.get('order-package-label').hidden,false);
 assert.deepEqual(f.get('order-lines').children[0].children.map(cell=>cell.textContent),
  ['Ягоды','berryA28','250 г',3,'120,50 ₽','361,50 ₽']);
 const quote=f.get('order-quote').text;
 assert.match(quote,/Товары 361,50 ₽ Доставка 99,00 ₽ Итого 460,50 ₽/);
 assert.doesNotMatch(quote,/Продавец|Способ оплаты|Адрес|Упаковка/);
 assert.equal(amount.hidden,true);
 assert.equal(submit.hidden,true);
 assert.equal(handoff.hidden,false);
 assert.equal(handoff.disabled,false);
 enter(amount,'460,50');await submit.onclick(trusted);
 await handoff.onclick(synthetic);
 assert.deepEqual(requests(f,'order-submit'),[]);
 assert.deepEqual(requests(f,'order-handoff'),[]);
 const expires=Date.now()+60_000;
 f.setView(lavkaReview('near-expiry',expires),'lavka');await f.poll();
 const now=Date.now;
 try{Date.now=()=>expires;await handoff.onclick(trusted);}finally{Date.now=now;}
 assert.deepEqual(requests(f,'order-handoff'),[]);
 f.setView(lavkaReview('fresh-lavka'),'lavka');await f.poll();
 await handoff.onclick(trusted);await handoff.onclick(trusted);await f.poll();
 assert.deepEqual(requests(f,'order-handoff'),[control('order-handoff',{store:'lavka',nonce:'fresh-lavka'})]);
 assert.match(f.get('order-state').textContent,/оплатите заказ самостоятельно/);
 assert.equal(f.get('order-details').hidden,true);
 assert.equal(handoff.hidden,true);
 assert.deepEqual(f.permissionsRequested,[]);
}));

test('existing cart permission needs a trusted choice per store and per grant',()=>withUI({},async f=>{
 const box=f.get('order-existing'),enable=f.get('order-enable');
 const grant=async()=>{enter(f.get('order-cap'),'200');await enable.onclick(trusted);};
 await f.selectStore('ozon');
 box.checked=true;box.onchange(synthetic);await grant();
 assert.deepEqual(requests(f,'order-limit').at(-1),control('order-limit',{store:'ozon',limit_minor:20000}));
 box.checked=true;box.onchange(trusted);await f.selectStore('aliexpress');
 assert.equal(box.checked,false);
 await grant();
 assert.deepEqual(requests(f,'order-limit').at(-1),control('order-limit',{store:'aliexpress',limit_minor:20000}));
 box.checked=true;box.onchange(trusted);await grant();
 assert.deepEqual(requests(f,'order-limit').at(-1),control('order-limit',{store:'aliexpress',limit_minor:20000,allow_existing:true}));
 assert.equal(box.checked,false);
 const v=cartReview('signed-cart');v.allow_existing=true;v.lines[0].existing=true;
 f.setView(v,'aliexpress');await f.poll();
 assert.match(f.get('order-lines').text,/Уже в корзине: Футболка/);
 assert.equal(box.disabled,true);
 await f.selectStore('lavka');assert.equal(f.get('order-existing-options').hidden,true);
}));

for(const store of ['wildberries','yandex_market','ozon','aliexpress']){
 test(`${store} sets a cart-only limit and opens only the fresh reviewed cart on a trusted click`,()=>withUI({},async f=>{
  await f.selectStore(store);
  assert.deepEqual(requests(f,'order-view').at(-1),control('order-view',{store}));
  assert.equal(f.get('order-vkusvill-help').hidden,true);
  assert.equal(f.get('order-lavka-help').hidden,true);
  assert.equal(f.get('order-cart-help').hidden,false);
  assert.match(f.get('order-cap-label').textContent,/корзины без доставки/);
  enter(f.get('order-cap'),'700');await f.get('order-enable').onclick(trusted);
  assert.deepEqual(requests(f,'order-limit'),[control('order-limit',{store,limit_minor:70_000})]);

  const expires=Date.now()+60_000;
  f.setView(cartReview('expires-on-click',expires),store);await f.poll();
  assert.equal(f.get('order-package-label').hidden,true);
  assert.deepEqual(f.get('order-lines').children[0].children.map(cell=>cell.textContent),
   ['Футболка','35123',2,'120,50 ₽','241,00 ₽']);
  assert.deepEqual(f.get('order-quote').children.slice(0,-1).map(cell=>cell.textContent),
   ['Товары','241,00 ₽','Сумма корзины для лимита (без доставки)','279,90 ₽','Доставка','Не подтверждена — уточните при оформлении','Открыть корзину до (местное время)']);
  const amount=f.get('order-amount'),submit=f.get('order-submit'),handoff=f.get('order-handoff');
  assert.equal(amount.hidden,true);
  assert.equal(f.get('order-amount-label').hidden,true);
  assert.equal(f.get('order-amount-help').hidden,true);
  assert.equal(submit.hidden,true);
  assert.equal(handoff.textContent,'Открыть корзину');
  assert.equal(handoff.hidden,false);
  assert.equal(handoff.disabled,false);
  enter(amount,'279,90');await submit.onclick(trusted);
  await handoff.onclick(synthetic);
  const now=Date.now;
  try{Date.now=()=>expires;await handoff.onclick(trusted);}finally{Date.now=now;}
  assert.deepEqual(requests(f,'order-submit'),[]);
  assert.deepEqual(requests(f,'order-handoff'),[]);
  assert.equal(handoff.disabled,true);
  await f.get('order-cancel').onclick(trusted);
  assert.deepEqual(requests(f,'order-cancel'),[control('order-cancel',{store,nonce:'expires-on-click'})]);

  f.setView(cartReview('fresh-cart'),store);await f.poll();
  await handoff.onclick(trusted);await handoff.onclick(trusted);await f.poll();
  assert.deepEqual(requests(f,'order-handoff'),[control('order-handoff',{store,nonce:'fresh-cart'})]);
  assert.match(f.get('order-state').textContent,/оформите заказ самостоятельно на сайте/);
  assert.equal(f.get('order-details').hidden,true);
  assert.equal(handoff.hidden,true);
  await f.get('order-revoke').onclick(trusted);
  assert.deepEqual(requests(f,'order-limit').at(-1),control('order-limit',{store,limit_minor:0}));
  assert.deepEqual(f.permissionsRequested,[]);
 }));
}

test('uncertain cart handoff blocks repeating the nonce only for that store',()=>withUI({
 wildberries:cartReview('same-nonce'),yandex_market:cartReview('same-nonce')
},async f=>{
 const handoff=f.get('order-handoff');
 await f.selectStore('wildberries');
 f.onOrder(()=>({ok:false,error:'private tab data'}));
 await handoff.onclick(trusted);
 assert.match(f.get('order-error').textContent,/Проверьте вкладку магазина/);
 assert.doesNotMatch(f.get('order-error').textContent,/private tab data/);
 assert.equal(handoff.disabled,true);
 await handoff.onclick(trusted);
 f.onOrder(null);
 await f.selectStore('yandex_market');
 assert.equal(handoff.disabled,false);
 await handoff.onclick(trusted);
 await f.selectStore('wildberries');
 assert.equal(handoff.disabled,true);
 assert.deepEqual(requests(f,'order-handoff'),[
  control('order-handoff',{store:'wildberries',nonce:'same-nonce'}),
  control('order-handoff',{store:'yandex_market',nonce:'same-nonce'})
 ]);

 f.setView({state:'unknown',nonce:'unknown-cart',limit_minor:70_000},'wildberries');await f.poll();
 const checked=f.get('order-checked'),resolve=f.get('order-resolve');
 assert.match(f.get('order-unknown-help').textContent,/Проверьте корзину магазина/);
 checked.checked=true;checked.onchange(synthetic);await resolve.onclick(trusted);
 assert.deepEqual(requests(f,'order-resolve'),[]);
 checked.onchange(trusted);await resolve.onclick(trusted);
 assert.deepEqual(requests(f,'order-resolve'),[control('order-resolve',{store:'wildberries',nonce:'unknown-cart'})]);
}));

test('Lavka limits, cancellation and reconciliation are scoped to Lavka',()=>withUI({view:idle(50_000)},async f=>{
 enter(f.get('order-cap'),'720,50');await f.selectStore('lavka');
 assert.equal(f.get('order-cap').value,'');
 assert.equal(f.get('order-revoke').disabled,true);
 enter(f.get('order-cap'),'720,50');await f.get('order-enable').onclick(trusted);
 await f.get('order-revoke').onclick(trusted);
 assert.deepEqual(requests(f,'order-limit'),[
  control('order-limit',{store:'lavka',limit_minor:72050}),control('order-limit',{store:'lavka',limit_minor:0})
 ]);
 f.setView(lavkaReview('cancel-lavka'),'lavka');await f.poll();
 await f.get('order-cancel').onclick(trusted);
 assert.deepEqual(requests(f,'order-cancel'),[control('order-cancel',{store:'lavka',nonce:'cancel-lavka'})]);
 f.setView({state:'unknown',nonce:'unknown-lavka',limit_minor:72050},'lavka');await f.poll();
 assert.match(f.get('order-unknown-help').textContent,/корзину Лавки/);
 assert.doesNotMatch(f.get('order-unknown-help').textContent,/ВкусВилл/);
 const checked=f.get('order-checked'),resolve=f.get('order-resolve');
 checked.checked=true;checked.onchange(synthetic);await resolve.onclick(trusted);
 assert.deepEqual(requests(f,'order-resolve'),[]);
 checked.onchange(trusted);await resolve.onclick(trusted);
 assert.deepEqual(requests(f,'order-resolve'),[control('order-resolve',{store:'lavka',nonce:'unknown-lavka'})]);
 await f.selectStore('vkusvill');
 assert.match(f.get('order-state').textContent,/Лимит: 500,00 ₽/);
 assert.deepEqual(f.permissionsRequested,[]);
}));

test('late responses from the other store cannot replace the displayed quote or carry confirmation across',()=>withUI({
 view:review('same-nonce'),lavka:lavkaReview('same-nonce')
},async f=>{
 const amount=f.get('order-amount'),submit=f.get('order-submit'),handoff=f.get('order-handoff');
 enter(amount,'465,12');assert.equal(submit.disabled,false);
 const stale=Promise.withResolvers();
 f.onView(message=>message.store==='lavka'?lavkaReview('same-nonce'):stale.promise);
 await f.poll();
 await f.selectStore('lavka');
 stale.resolve(review('late-vkusvill'));await f.poll();
 assert.match(f.get('order-lines').text,/berryA28/);
 assert.equal(amount.value,'');
 await submit.onclick(trusted);
 assert.deepEqual(requests(f,'order-submit'),[]);
 const mutation=Promise.withResolvers();
 f.onOrder(()=>mutation.promise);
 const pending=handoff.onclick(trusted);
 f.onView(null);await f.selectStore('vkusvill');
 await handoff.onclick(trusted);
 assert.equal(requests(f,'order-handoff').length,1);
 mutation.resolve({ok:true,data:{...idle(70_000),handed_off:true}});await pending;
 assert.match(f.get('order-lines').text,/85123/);
 assert.doesNotMatch(f.get('order-state').textContent,/Лавк/);
 assert.equal(amount.value,'');
 assert.equal(submit.disabled,true);
 enter(amount,'465,12');assert.equal(submit.disabled,false);
}));

test('all-stores button requests shops and photos together, leaves active tunnel alone and preserves selection for saved reconnect',()=>withUI({active:true},async f=>{
 const button=f.get('enable-all-stores');
 assert.deepEqual(f.permissionsRequested,[]);
 await button.onclick(synthetic);assert.deepEqual(f.permissionsRequested,[]);
 await button.onclick(trusted);
 const ids=Object.keys(STORES);
 assert.equal(ids.length,26);
 const expected={origins:[...new Set([...permissions(ids).origins,...imagePermissions(ids,true).origins])]};
 assert.deepEqual(f.permissionsRequested,[expected]);
 assert.match(f.get('all-stores-status').textContent,/Отключить.+Подключить сохранённое/);
 assert.deepEqual(f.messages.filter(m=>!['order-view','status'].includes(m.action)),[]);
 await f.poll();assert.equal(f.inputs.filter(input=>input.checked).length,ids.length);
 await f.get('disconnect').onclick();await f.get('reconnect-saved').onclick();
 assert.deepEqual(requests(f,'reconnect'),[control('reconnect',{stores:ids})]);
 assert.deepEqual(f.permissionsRequested,[expected,expected]);
 assert.equal(requests(f,'forget').length,0);
}));

test('local reading asks for one selected grocery store and its own photo hosts in one request',()=>withUI({allowed:false},async f=>{
 const ids=Object.keys(STORES);
 f.inputs.forEach((box,i)=>{box.checked=['magnit','vkusvill'].includes(ids[i]);});
 f.get('test-store').value='magnit';
 await f.get('test').onclick();
 assert.deepEqual(f.permissionsRequested,[{origins:['https://magnit.ru/*','https://images-foodtech.magnit.ru/*','https://ugc-media.prod.ya.magnit.ru/*']}]);
 assert.deepEqual(requests(f,'test'),[]);
}));

test('declining all store permissions leaves selected stores and saved tunnel unchanged',()=>withUI({allowed:false},async f=>{
 await f.get('enable-all-stores').onclick(trusted);
 assert.equal(f.inputs.filter(input=>input.checked).length,1);
 assert.match(f.get('all-stores-status').textContent,/не изменились/);
 assert.deepEqual(f.messages.filter(m=>!['status','order-view'].includes(m.action)),[]);
}));
