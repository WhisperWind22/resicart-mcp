import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {OrderService} from '../extensions/resicart-browser-mcp/order-service.mjs';

const cart='https://vkusvill.ru/cart/';
const sku='103071', other='103072';
const pdp=s=>`https://vkusvill.ru/goods/fixture-${s}/`;
const line=(s=sku,quantity=1)=>({url:pdp(s),quantity});
const key='browserMcpOrderGuard', reviewKey='browserMcpOrderReview';
const lavkaCart='https://lavka.yandex.ru/cart', lavkaCheck='https://lavka.yandex.ru/check';
const salt='a'.repeat(44), snack='b'.repeat(44);
const lavkaLine=(slug='salt-pack',quantity=1,market=false)=>({
 url:`https://lavka.yandex.ru/${market?'supermarket/':''}good/${slug}`,quantity,
});
const marketplaces={
 wildberries:{cart:'https://www.wildberries.ru/lk/basket',sku:'1234567890123456',other:'1234567890123457',
  product:id=>`https://www.wildberries.ru/catalog/${id}/detail.aspx`,
  origins:['https://www.wildberries.ru/*','https://wildberries.ru/*']},
 yandex_market:{cart:'https://market.yandex.ru/my/cart',sku:'12345678901234567890',other:'12345678901234567891',
  product:id=>`https://market.yandex.ru/card/fixture-item/${id}`,origins:['https://market.yandex.ru/*']},
 ozon:{cart:'https://www.ozon.ru/cart/',sku:'1234567890123456',other:'1234567890123457',
  product:id=>`https://www.ozon.ru/product/fixture-item-${id}/`,origins:['https://www.ozon.ru/*','https://ozon.ru/*']},
 aliexpress:{cart:'https://aliexpress.ru/cart',sku:'12345678901234567890',other:'12345678901234567891',
  product:id=>`https://aliexpress.ru/item/${id}.html`,origins:['https://aliexpress.ru/*','https://www.aliexpress.ru/*']},
};
const marketLine=(store,id=marketplaces[store].sku,quantity=1)=>({url:marketplaces[store].product(id),quantity});
const marketVariant=(store,i)=>store==='aliexpress'?`${123456789+i}`:`private-offer-${i}`;
const digest=value=>createHash('sha256').update(value).digest('hex');
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

function fixture({store='vkusvill',shared}={}){
 const lavka=store==='lavka', market=marketplaces[store], cartURL=market?.cart??(lavka?lavkaCart:cart);
 const memory=shared?.memory??{local:{},session:{}};
 const f={memory,now:1_000,account:digest('fixture account A'),permission:true,counts:new Map(),
  details:{address:'Синтетический адрес 10',slot:'Завтра 09:00–11:00',payment:'Карта •• 8801',seller:'Тестовый продавец',delivery_minor:200,packaging_minor:100},
  calls:[],tabCalls:[],tabs:new Map(),submissions:0};
 const products=new Map([
  [salt,{title:'Соль розовая гималайская Из Лавки',amount:'500 г',unit_minor:500}],
  [snack,{title:'Тестовый снек',amount:'35 г',unit_minor:500}],
 ]);
 f.aliases=new Map([['salt-pack',salt],['market-snack',snack]]);
 f.marketProducts=new Map(market?[market.sku,market.other].map((id,i)=>[id,{
  title:`Товар ${i+1}`,unit_minor:500,variant:marketVariant(store,i),
 }]):[]);
 f.marketMarkup=200;
 let doc=0,id=0;
 const navigate=(tab,url)=>Object.assign(tab,{url,status:'complete',documentId:`doc-${++doc}`});
 const storage=name=>({
  setAccessLevel:async()=>{},
  get:async k=>Object.hasOwn(memory[name],k)?{[k]:structuredClone(memory[name][k])}:{},
  set:async values=>{await f.beforeSave?.(name,values);Object.assign(memory[name],structuredClone(values));},
  remove:async k=>{delete memory[name][k];},
 });
 const snapshot=()=>{
  const lines=[...f.counts].map(([sku,quantity])=>{
   const product=market?f.marketProducts.get(sku):lavka?products.get(sku):{title:`Fixture item ${sku}`,unit_minor:500};
   return {sku,quantity,...product,line_minor:product.unit_minor*quantity,
    ...(store==='aliexpress'?{variant:product.variant+':selected'}:{})};
  });
  const products_minor=lines.reduce((sum,item)=>sum+item.line_minor,0);
  const quote=!lines.length?null:market?{products_minor,total_minor:products_minor+f.marketMarkup}:
   lavka?{products_minor,delivery_minor:f.details.delivery_minor,total_minor:products_minor+f.details.delivery_minor,address:f.details.address}:
   {...f.details,total_minor:products_minor+300};
  const data={account:f.account,empty:lines.length===0,lines,quote,...f.external};
  return {...data,fingerprint:digest(JSON.stringify(data))};
 };
 const api={
  storage:shared?.storage??{local:storage('local'),session:storage('session')},
  permissions:{contains:async value=>{
   assert.deepEqual(value,{origins:market?.origins??[lavka?'https://lavka.yandex.ru/*':'https://vkusvill.ru/*']});
   return f.permission;
  }},
  tabs:{
   create:async props=>{
    f.tabCalls.push(['create',props]);
    const tab=navigate({id:++id,active:props.active,pinned:false,incognito:false},props.url);
    f.tabs.set(id,tab);await f.onCreate?.(tab);return {...tab};
   },
   get:async id=>{
    const tab=f.tabs.get(id);if(!tab)throw Error('private arbitrary failure');
    await f.onGet?.(tab);return {...tab};
   },
   update:async(id,props)=>{
    f.tabCalls.push(['update',id,props]);const tab=f.tabs.get(id);
    if(props.url!==undefined)navigate(tab,props.url);
    if(props.active!==undefined)tab.active=props.active;
    if(props.url!==undefined)await f.onNavigate?.(tab);
    return {...tab};
   },
   reload:async id=>{
    f.tabCalls.push(['reload',id]);
    const tab=f.tabs.get(id),previousDocument=tab.documentId;
    navigate(tab,tab.url);await f.onReload?.(tab,previousDocument);
   },
   remove:async id=>{f.tabCalls.push(['remove',id]);f.tabs.delete(id);},
  },
  scripting:{executeScript:async request=>{
   const {target,world,args:[command]}=request;
   assert.equal(world,'ISOLATED');
   assert.equal(command.store,store);
   f.calls.push({target,command});
   const tab=f.tabs.get(target.tabId);
   await f.beforeScript?.(command,tab);
   if(target.documentIds)assert.deepEqual(target.documentIds,[tab.documentId]);else assert.deepEqual(target.frameIds,[0]);
   let result;
   if(command.op==='variants'){
    result=f.variants;
   }else if(command.op==='inspect'){
    assert.equal(tab.url,f.cartAlias??cartURL);
    const observed=snapshot();result=f.onInspect?.(observed,tab)??observed;
   }else{
    assert.equal(command.account,f.account);
    assert.ok(command.notAfter>f.now);
    result={clicked:true};
    if(command.op==='add'){
     assert.equal(command.url,tab.url.split('?')[0]);assert.equal(command.quantity,1);
     assert.equal(command.previousQuantity,[...f.counts.values()].reduce((sum,n)=>sum+n,0));
     if(market){
      assert.equal(command.url,market.product(command.sku));
      assert.equal(f.counts.has(command.sku),false);
      const product=f.marketProducts.get(command.sku);
      if(product.unit_minor>command.remaining_minor)result={clicked:false,error:'ORDER_LIMIT_EXCEEDED'};
      else{
       f.counts.set(command.sku,1);
       result={clicked:true,...product,...f.addProof};
      }
     }else if(lavka){
      assert.equal(command.sku,tab.url.split('/').at(-1));
      const internal=f.aliases.get(command.sku)??command.sku;
      if(f.counts.has(internal))result={clicked:false,error:'ORDER_PAGE_UNAVAILABLE'};
      else{
       const product=products.get(internal);assert.ok(product);
       f.counts.set(internal,1);
       const proof=internal===salt?{...product,title:'Соль розовая гималай\u00adская «Из Лавки» каменная среднего помола',amount:'500\u00a0г'}:product;
       result={clicked:true,...proof,...f.addProof};
      }
     }else{
      assert.equal(tab.url,pdp(command.sku));
      assert.equal(f.counts.has(command.sku),false);f.counts.set(command.sku,1);
     }
    }else{
     assert.equal(tab.url,cartURL);
     assert.equal(command.fingerprint,snapshot().fingerprint);
     if(command.op==='increment')f.counts.set(command.sku,f.counts.get(command.sku)+1);
     else if(command.op==='decrement'&&market)f.counts.set(command.sku,f.counts.get(command.sku)-1);
     else if(command.op==='remove'&&market)f.counts.delete(command.sku);
     else if(command.op==='submit'&&!lavka&&!market)f.submissions++;
     else assert.fail('unexpected action');
    }
   }
   await f.afterScript?.(command,tab);
   return [{frameId:0,documentId:tab.documentId,result}];
  }},
 };
 f.storage=api.storage;
 f.connection='first';
 f.service=()=>new OrderService(api,{clock:()=>f.now,store,connection:()=>f.connection});
 f.order=f.service();
 f.limit=(limit_minor=100_000,allow_existing)=>f.order.control('order-limit',{
  limit_minor,store,...(allow_existing===undefined?{}:{allow_existing}),
 });
 f.view=(order=f.order)=>order.control('order-view',{store});
 f.clicks=()=>f.calls.filter(x=>x.command.op!=='inspect');
 f.confirm=(nonce,order=f.order)=>order.control('order-submit',{nonce});
 f.handoff=(nonce,order=f.order)=>order.control('order-handoff',{store,nonce});
 return f;
}

async function shareCart(f){
 const preview=await f.order.control('cart-preview');
 assert.equal(preview.sharing.approved,false);
 const {nonce}=preview.sharing;
 return f.order.control('cart-share',{nonce});
}
test('sharing needs separate one-time approval, never reveals private state, and cannot enable writes',async()=>{
 const store='wildberries',f=fixture({store}),{sku}=marketplaces[store];
 f.counts.set(sku,2);
 f.external={external:digest('other shop'),external_count:1};
 f.onInspect=s=>{s.quote.delivery_minor=123;s.quote.address='private';};
 const before=await f.order.control('cart-preview');
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await assert.rejects(f.order.control('cart-share',{nonce:crypto.randomUUID()}),/CART_SHARE_REQUIRED/);
 await f.order.control('cart-share',{nonce:before.sharing.nonce});
 assert.deepEqual(await f.order.readCart({max_total_minor:1322}),{
  store,empty:false,scope:'main_shop',currency:'RUB',goods_minor:1200,delivery_minor:123,total_with_delivery_minor:1323,
  items:[{sku,title:'Товар 1',quantity:2,unit_minor:500,line_minor:1000}],within_budget:false,
  checkout_verified:false,stock_verified:false
 });
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await assert.rejects(f.order.prepare([marketLine(store,marketplaces[store].other)]),/ORDER_DISABLED/);
 assert.equal(f.tabs.size,0);assert.equal(f.clicks().length,0);
});
test('read consent expires, is scoped to the connection and can be withdrawn; cart drift consumes it',async()=>{
 const store='ozon',f=fixture({store}),{sku}=marketplaces[store];
 f.counts.set(sku,1);
 await shareCart(f);f.now+=120000;
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);f.connection='second';
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);await f.order.control('cart-discard');
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);f.counts.set(sku,2);
 await assert.rejects(f.order.readCart(),/ORDER_CART_CHANGED/);
 f.counts.set(sku,1);
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);
 const unknown=await f.order.readCart({max_total_minor:999999});
 assert.equal(unknown.delivery_minor,null);assert.equal(unknown.within_budget,null);
 f.onInspect=s=>{s.quote.delivery_minor=0;};
 await shareCart(f);
 assert.equal((await f.order.readCart({max_total_minor:700})).within_budget,true);
});
for(const [store,key,id] of [['wildberries','size','123'],['aliexpress','sku_id','123456789'],['yandex_market','do-waremd5','fixture_0123456789-xYZ'],['ozon',null,marketplaces.ozon.sku]]){
 test(`${store}: bind a verified option to its exact product, session and lifetime`,async()=>{
  const f=fixture({store}),{sku,other}=marketplaces[store];
  f.marketProducts.get(sku).variant=id;
  const line={...marketLine(store),variant_id:id};
  f.variants={selected_id:id,variants:[{id,label:'Синий',private:'never expose'}]};
  await f.limit(5000);
  await assert.rejects(f.order.prepare([line]),/VARIANT_REFERENCE_EXPIRED/);
  const result=await f.order.variants(line.url,{variant_id:id});
  assert.deepEqual(result.variants,[{id,label:'Синий'}]);
  assert.equal(f.tabs.size,0);
  await assert.rejects(f.order.prepare([{...marketLine(store,other),variant_id:id}]),/INVALID_ORDER_LINES|VARIANT_REFERENCE_EXPIRED/);
  f.now+=600000;
  await assert.rejects(f.order.prepare([line]),/VARIANT_REFERENCE_EXPIRED/);
  await f.order.variants(line.url);
  f.connection='other';
  await assert.rejects(f.order.prepare([line]),/VARIANT_REFERENCE_EXPIRED/);
  await f.order.variants(line.url);
  const updates=[];
  f.onNavigate=tab=>updates.push(tab.url);
  assert.equal((await f.order.prepare([line])).state,'review_required');
  assert.equal(updates[0],line.url+(key?`?${key}=${id}`:''));
  assert.equal(f.calls.find(c=>c.command.op==='add').command.variant_id,id);
 });
}
test('a local discard cancels an in-flight cart disclosure before returning the snapshot',async()=>{
 const f=fixture({store:'ozon'});
 await shareCart(f);
 const begun=deferred(),wait=deferred();
 f.beforeScript=async()=>{begun.resolve();await wait.promise;};
 const read=f.order.readCart();
 await begun.promise;
 assert.deepEqual(await f.view(),{state:'reading_cart'});
 const cancel=f.order.control('cart-discard');
 wait.resolve();
 await assert.rejects(read,/STOPPED/);
 await cancel;
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
});
for(const store of ['vkusvill','lavka']){
 const lavka=store==='lavka',id=lavka?salt:sku,otherId=lavka?snack:other;
 test(`${store}: read-only sharing separates goods, delivery and packaging and returns only cart details`,async()=>{
  const f=fixture({store});
  f.counts.set(id,2);f.counts.set(otherId,1);
  f.onInspect=s=>{
   s.lines[0].variant='private variant';
   s.quote.payment=f.details.payment;
   s.quote.slot=f.details.slot;
   s.quote.seller=f.details.seller;
  };
  await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
  f.permission=false;
  await assert.rejects(f.order.control('cart-preview'),/STORE_PERMISSION_REQUIRED/);
  assert.deepEqual(f.tabCalls,[]);
  f.permission=true;
  const {sharing}=await shareCart(f);
  const expected={
   store,empty:false,scope:'cart',currency:'RUB',goods_minor:1500,delivery_minor:200,
   total_with_delivery_minor:lavka?1700:1800,...(lavka?{}:{packaging_minor:100}),
   items:[
    {sku:id,title:lavka?'Соль розовая гималайская Из Лавки':`Fixture item ${id}`,quantity:2,
     unit_minor:500,line_minor:1000,...(lavka?{amount:'500 г'}:{})},
    {sku:otherId,title:lavka?'Тестовый снек':`Fixture item ${otherId}`,quantity:1,
     unit_minor:500,line_minor:500,...(lavka?{amount:'35 г'}:{})},
   ],checkout_verified:false,stock_verified:false
  };
  assert.deepEqual(sharing,{...expected,approved:true,nonce:sharing.nonce,expires:121000,connected:true});
  assert.deepEqual(await f.order.readCart({max_total_minor:expected.total_with_delivery_minor-1}),{...expected,within_budget:false});
  await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
  await assert.rejects(f.order.prepare(lavka?[lavkaLine()]:[line()]),/ORDER_DISABLED/);
  await assert.rejects(f.order.proposeEdit(id,0),/INVALID_ORDER_LINES/);
  for(const action of ['order-cart','order-check','order-plan','order-apply'])
   await assert.rejects(f.order.control(action),/ORDER_INVALID_ACTION/);
  assert.deepEqual(f.memory,{local:{},session:{}});
  assert.equal(f.tabs.size,0);
  assert.deepEqual(f.clicks(),[]);
 });
 test(`${store}: empty baskets and missing optional share details are allowed`,async()=>{
  const f=fixture({store});
  await shareCart(f);
  assert.deepEqual(await f.order.readCart({max_total_minor:1}),{
   store,empty:true,scope:'cart',currency:'RUB',goods_minor:0,delivery_minor:null,
   total_with_delivery_minor:null,items:[],within_budget:null,checkout_verified:false,stock_verified:false,
  });
  f.counts.set(id,1);
  f.onInspect=s=>{
   if(lavka)delete s.lines[0].amount;
   else{
    delete s.quote.packaging_minor;
    s.quote.total_minor-=100;
   }
  };
  await shareCart(f);
  const result=await f.order.readCart({max_total_minor:700});
  assert.equal(result.total_with_delivery_minor,700);
  assert.equal(result.within_budget,true);
  assert.equal(Object.hasOwn(result, 'packaging_minor'),false);
  assert.equal(Object.hasOwn(result.items[0], 'amount'),false);
 });
 test(`${store}: unsafe prices, quantities and inconsistent delivered quotes cannot be shared`,async()=>{
  const f=fixture({store});
  f.counts.set(id,1);f.counts.set(otherId,1);
  for(const [change,error] of [
   [s=>{s.lines[0].quantity=1.5;},'ORDER_PAGE_UNAVAILABLE'],
   [s=>{s.lines[0].quantity=Number.MAX_SAFE_INTEGER+1;},'ORDER_PAGE_UNAVAILABLE'],
   [s=>{s.lines[0].unit_minor=-500;},'ORDER_PAGE_UNAVAILABLE'],
   [s=>{s.lines[0].line_minor+=1;},'ORDER_PAGE_UNAVAILABLE'],
   [s=>{s.lines[0].line_minor=s.lines[0].unit_minor=Number.MAX_SAFE_INTEGER;},'ORDER_QUOTE_UNAVAILABLE'],
   [s=>{s.quote.total_minor+=200;},'ORDER_QUOTE_UNAVAILABLE'],
   [s=>{s.quote.delivery_minor=Number.MAX_SAFE_INTEGER+1;},'ORDER_QUOTE_UNAVAILABLE'],
   lavka?[s=>{s.quote.products_minor+=200;},'ORDER_QUOTE_UNAVAILABLE']:
    [s=>{s.quote.packaging_minor=-100;},'ORDER_QUOTE_UNAVAILABLE'],
   ...(lavka?[[s=>{s.lines[0].amount=f.details.address;},'ORDER_PAGE_UNAVAILABLE']]:[]),
  ]){
   f.onInspect=change;
   await assert.rejects(f.order.control('cart-preview'),{message:error});
   await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
  }
  assert.equal(f.tabs.size,0);
  assert.deepEqual(f.clicks(),[]);
 });
 test(`${store}: sharing a review does not change it; checkout withdraws cart sharing`,async()=>{
  const f=fixture({store});
  const view=await (lavka?preparedLavka(f):prepared(f));
  const saved=structuredClone(f.memory);
  const checkout=()=>lavka?f.handoff(view.nonce):f.confirm(view.nonce);
  await shareCart(f);
  await f.order.readCart();
  assert.deepEqual(await f.view(),view);
  assert.deepEqual(f.memory,saved);

  await shareCart(f);
  const read=f.order.readCart();
  const checkoutWhileReading=checkout();
  await assert.rejects(read,/STOPPED/);
  await assert.rejects(checkoutWhileReading,/ORDER_BUSY/);
  assert.deepEqual(await f.view(),view);

  await shareCart(f);
  if(lavka)assert.equal((await checkout()).handed_off,true);
  else{
   assert.equal((await checkout()).state,'unknown');
   assert.equal(f.submissions,1);
  }
  await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 });
}
test('grocery approval is store-specific, expires, and cannot survive a connection or delivery-context change',async()=>{
 const f=fixture(),lavka=fixture({store:'lavka',shared:f});
 f.counts.set(sku,1);
 await shareCart(f);
 await assert.rejects(lavka.order.readCart(),/CART_SHARE_REQUIRED/);
 f.now+=120000;
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);
 f.connection='second';
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
 await shareCart(f);
 f.details.address='Другой тестовый адрес';
 await assert.rejects(f.order.readCart(),/ORDER_CART_CHANGED/);
 await shareCart(f);
 await assert.rejects(f.order.prepare([line()]),/ORDER_DISABLED/);
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
});
test('discard cancels a grocery preview even before its first read and revokes already approved sharing',async()=>{
 const f=fixture({store:'lavka'}),otherService=f.service();
 const preview=f.order.control('cart-preview');
 const discard=otherService.control('cart-discard');
 await assert.rejects(preview,/STOPPED/);
 await discard;
 assert.deepEqual(f.tabCalls,[]);
 await shareCart(f);
 await otherService.control('cart-discard');
 await assert.rejects(f.order.readCart(),/CART_SHARE_REQUIRED/);
});
test('an Ozon sibling is discoverable only on a matching canonical link, not selectable on the original SKU',async()=>{
 const store='ozon',f=fixture({store}),{sku,other,product}=marketplaces[store];
 const sibling={id:other,label:'Белый',url:product(other)};
 f.variants={selected_id:sku,variants:[{id:sku,label:'Чёрный'},sibling]};
 assert.deepEqual((await f.order.variants(product(sku))).variants[1],sibling);
 await assert.rejects(f.order.variants(product(sku),{variant_id:other}),/INVALID_ORDER_LINES/);
 sibling.url=product(sku);
 await assert.rejects(f.order.variants(product(sku)),/ORDER_PAGE_UNAVAILABLE/);
});
test('unselected sizes without verified IDs are not fabricated',async()=>{
 const store='wildberries',f=fixture({store});
 f.variants={variants:[],selected_id:null};
 assert.deepEqual((await f.order.variants(marketLine(store).url)).variants,[]);
});

test('URL injection, duplicate variant IDs and a changed selection fail before add',async()=>{
 const store='wildberries',f=fixture({store}),{url}=marketLine(store);
 await assert.rejects(f.order.variants(url,{variant_id:'123&size=444'}),/INVALID_ORDER_LINES/);
 assert.equal(f.tabCalls.length,0);
 f.variants={selected_id:'123',variants:[{id:'123',label:'M'},{id:'123',label:'S'}]};
 await assert.rejects(f.order.variants(url),/ORDER_PAGE_UNAVAILABLE/);
 f.variants.variants.pop();
 await assert.rejects(f.order.variants(url,{variant_id:'444'}),/VARIANT_REFERENCE_EXPIRED/);
 assert.ok(f.calls.every(c=>c.command.op==='variants'));
});

test('Ozon accepts only the exact cart slash redirect and closes the owned tab',async()=>{
 for(const suffix of ['','?test=1','#detail','/other']){
  const f=fixture({store:'ozon'});
  f.cartAlias='https://www.ozon.ru/cart'+suffix;
  f.onCreate=tab=>{tab.url=f.cartAlias;};
  if(suffix){
   await assert.rejects(f.limit(),/ORDER_PAGE_UNAVAILABLE/);
   assert.equal(f.calls.length,0);
   assert.equal(f.tabs.size,1);
  }else{
   await f.limit();
   assert.equal(f.tabs.size,0);
  }
 }
});

const applyEdit=(f,view)=>f.order.control('order-apply',{nonce:view.nonce,...view.edit});
const checkEdit=async f=>f.order.control('order-check',{nonce:(await f.view(f.service())).nonce});
test('proposing an absent SKU has the same response even in an empty basket and never inspects it',async()=>{
 const f=fixture({store:'ozon'});
 await f.limit(1000,true);
 const before=f.calls.length;
 assert.deepEqual(await f.order.proposeEdit('12345',0),{store:'ozon',state:'confirmation_required'});
 assert.equal(f.calls.length,before);
 await assert.rejects(checkEdit(f),/ORDER_CART_EMPTY/);
 const view=await f.view();
 await f.order.control('order-cancel',{nonce:view.nonce});
 assert.equal((await f.view()).state,'idle');
});
for(const [store,{sku,other}] of Object.entries(marketplaces)){
 test(`${store}: proposal cannot click, change its target, or replay; local edits preserve the other line`,async()=>{
  const f=fixture({store});
  f.counts.set(sku,1);f.counts.set(other,1);
  await f.limit(2200);
  await assert.rejects(f.order.proposeEdit(sku,2),/ORDER_DISABLED/);
  await f.limit(2200,true);
  assert.deepEqual(await f.order.proposeEdit(sku,2),{store,state:'confirmation_required'});
  const view=await checkEdit(f);
  await assert.rejects(f.order.control('order-apply',{nonce:view.nonce,sku:other,quantity:2}),/ORDER_INVALID_ACTION/);
  await assert.rejects(f.handoff(view.nonce),/ORDER_PENDING/);
  assert.deepEqual(f.clicks(),[]);
  const up=await applyEdit(f,view);
  assert.equal(up.quote.total_minor,1700);
  await assert.rejects(applyEdit(f,view),/ORDER_INVALID_NONCE/);
  const change=async(nonce,quantity)=>applyEdit(f,await f.order.control('order-plan',{nonce,sku,quantity}));
  const down=await change(up.nonce,1);
  assert.equal(down.quote.total_minor,1200);
  const removed=await change(down.nonce,0);
  assert.deepEqual(removed.lines.map(l=>[l.sku,l.quantity]),[[other,1]]);
  assert.deepEqual(f.clicks().map(x=>x.command.op),['increment','decrement','remove']);
  assert.equal(removed.quote.total_minor,700);
 });
}

test('deleting the last multi-unit AliExpress row verifies each decrement and the final empty basket',async()=>{
 const store='aliexpress',f=fixture({store}),{sku}=marketplaces[store];
 f.counts.set(sku,2);await f.limit(1200,true);
 const cart=await f.order.control('order-cart');
 const review=await f.order.control('order-plan',{nonce:cart.nonce,sku,quantity:0});
 assert.equal(f.clicks().length,0);
 const result=await applyEdit(f,review);
 assert.equal(result.emptied,true);
 assert.equal(f.counts.size,0);
 assert.deepEqual(f.clicks().map(c=>c.command.op),['decrement','remove']);
 assert.equal((await f.view()).state,'idle');
});

test('cap, ambiguous fee, changed delivery and lost acknowledgement never authorize extra clicks',async()=>{
 const store='ozon',f=fixture({store}),{sku}=marketplaces[store];
 f.counts.set(sku,1);
 let fee=-1;
 f.onInspect=s=>{s.quote.delivery_minor=fee;};
 await assert.rejects(f.limit(1200,true),/ORDER_QUOTE_UNAVAILABLE/);
 fee=0;await f.limit(1200,true);
 await f.order.proposeEdit(sku,3);
 await assert.rejects(checkEdit(f),/ORDER_LIMIT_EXCEEDED/);
 await f.order.control('order-cancel',{nonce:(await f.view()).nonce});
 await f.order.proposeEdit(sku,2);
 const old=await checkEdit(f);
 assert.equal(old.quote.delivery_minor,0);
 fee=100;
 assert.equal((await applyEdit(f,old)).state,'failed');
 assert.deepEqual(f.clicks(),[]);
 await f.order.control('order-cancel',{nonce:old.nonce});
 await f.limit(3000,true);
 await f.order.proposeEdit(sku,4);
 f.afterScript=cmd=>{if(cmd.op==='increment')throw Error('lost response');};
 const lost=await applyEdit(f,await checkEdit(f));
 assert.equal(lost.state,'unknown');
 assert.equal((await f.view(f.service())).state,'unknown');
 assert.equal(f.counts.get(sku),2);
 assert.equal(f.clicks().length,1);
});

async function prepared(f,lines=[line()]){
 await f.limit();
 assert.deepEqual(await f.order.prepare(lines),{state:'review_required',store:'vkusvill'});
 return f.view();
}

test('only local opt-in enables exact unit additions and a private quote; one reviewed submit is terminal until reconciliation',async()=>{
 const f=fixture();
 await assert.rejects(f.order.prepare([line()]),/ORDER_DISABLED/);
 assert.deepEqual(f.tabCalls,[]);
 const view=await prepared(f,[line(sku,2),line(other,1)]);
 assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku,c.previousQuantity]),[['add',sku,0],['increment',sku,undefined],['add',other,2]]);
 assert.deepEqual(view.lines.map(({sku,quantity})=>[sku,quantity]),[[sku,2],[other,1]]);
 assert.deepEqual(view.quote,{...f.details,total_minor:1800});
 assert.deepEqual([...f.tabs.values()].map(({url,active})=>[url,active]),[[cart,false]]);
 const durable=JSON.stringify(f.memory.local);
 for(const privateValue of [f.account,view.nonce,view.lines[0].title,f.details.address,f.details.slot,f.details.payment,f.details.seller]){
  assert.ok(!durable.includes(privateValue));
 }
 assert.doesNotMatch(durable,/"(?:lines|quote|sku|address|tabId|payment|nonce)"/);
 assert.deepEqual(f.memory.session[reviewKey].review.snapshot.quote,view.quote);
 await assert.rejects(f.confirm('x'.repeat(36)),/ORDER_INVALID_NONCE/);
 const restarted=f.service();
 const stored=f.memory.session[reviewKey];
 stored.review.snapshot.quote=Object.fromEntries(Object.entries(stored.review.snapshot.quote).reverse());
 assert.deepEqual(await f.view(restarted),view);
 const outcome=await f.confirm(view.nonce,restarted);
 assert.equal(outcome.state,'unknown');assert.equal(f.submissions,1);
 assert.equal(f.tabCalls.filter(([op])=>op==='reload').length,1);
 assert.equal(f.memory.session[reviewKey].review,null);
 await assert.rejects(f.confirm(view.nonce),/ORDER_OUTCOME_UNKNOWN/);
 await assert.rejects(f.order.prepare([line()]),/ORDER_OUTCOME_UNKNOWN/);
 await assert.rejects(f.order.control('order-cancel',{nonce:outcome.nonce}),/ORDER_PENDING/);
 assert.equal((await f.order.control('order-resolve',{nonce:outcome.nonce})).state,'idle');
 assert.equal(f.submissions,1);
});

test('deny invalid lines and caps, and never touch a nonempty or different-account cart',async()=>{
 const f=fixture();
 for(const cap of [-1,1_000_001,1.5,'500'])await assert.rejects(f.limit(cap),/INVALID_ORDER_LIMIT/);
 f.permission=false;
 await assert.rejects(f.limit(),/STORE_PERMISSION_REQUIRED/);
 f.permission=true;
 await f.limit(1_000_000);
 for(const lines of [[],[line(sku,11)],[line(sku,6),line(other,5)],[line(),line(sku,2)],
  Array.from({length:6},(_,n)=>line(String(+sku+n))),[{url:cart,quantity:1}],
  [{url:pdp(sku).replace('vkusvill.ru','vkusvill.ru.invalid'),quantity:1}]]){
  await assert.rejects(f.order.prepare(lines),/INVALID_ORDER_LINES/);
 }
 f.account=digest('different synthetic account');
 await assert.rejects(f.order.prepare([line()]),/ORDER_ACCOUNT_CHANGED/);
 f.account=digest('fixture account A');f.counts.set(other,1);
 await assert.rejects(f.order.prepare([line()]),/ORDER_CART_NOT_EMPTY/);
 assert.deepEqual(f.clicks(),[]);
 assert.deepEqual([...f.counts],[[other,1]]);
});

test('over-cap preparation fails without publishing a quote or clearing additions',async()=>{
 const f=fixture();await f.limit(799);
 await assert.rejects(f.order.prepare([line()]),/ORDER_LIMIT_EXCEEDED/);
 const view=await f.view();
 assert.equal(view.state,'failed');assert.equal(view.quote,undefined);
 assert.equal((await f.confirm(view.nonce)).state,'failed');
 assert.equal((await f.order.control('order-cancel',{nonce:view.nonce})).state,'idle');
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
 assert.equal(f.counts.get(sku),1);
});

test('expiry, mismatched session, replaced tab and material changes on fresh reload prohibit submit',async()=>{
 for(const variant of ['expired','sessionLost','sessionMixed','document','freshPrice','freshAddress','revoked','activeTab']){
  const f=fixture(),view=await prepared(f);
  if(variant==='expired')f.now=view.expires;
  if(variant==='sessionLost')delete f.memory.session[reviewKey];
  if(variant==='sessionMixed')f.memory.session[reviewKey].review.snapshot.quote.total_minor++;
  if(variant==='document')[...f.tabs.values()][0].documentId='foreign-document';
  if(variant==='activeTab')[...f.tabs.values()][0].active=true;
  if(variant==='freshPrice')f.onReload=()=>{f.details.delivery_minor++;};
  if(variant==='freshAddress')f.onReload=()=>{f.details.address='Другой синтетический адрес';};
  if(variant==='revoked')assert.equal((await f.limit(0)).state,'idle');
  const restarted=f.service();
  if(variant==='sessionLost'||variant==='revoked')await assert.rejects(f.confirm(view.nonce,restarted),/ORDER_INVALID_NONCE/);
  else assert.equal((await f.confirm(view.nonce,restarted)).state,'failed',variant);
  assert.equal(f.submissions,0,variant);
  assert.equal(f.clicks().length,1,variant);
 }
});

test('fresh quote may hydrate in the same reloaded document; another document cannot inherit it',async()=>{
 for(const replaced of [false,true]){
  const f=fixture(),view=await prepared(f);
  let reads=0;
  f.onReload=()=>{f.onInspect=snapshot=>++reads===1?{...snapshot,quote:null}:snapshot;};
  // A replacement is introduced after the first fresh result was captured.
  if(replaced)f.onGet=tab=>{if(reads===1)tab.documentId='second-fresh-document';};
  const result=await f.confirm(view.nonce);
  assert.equal(result.state,replaced?'failed':'unknown');
  assert.equal(f.submissions,replaced?0:1);
 }
});

test('missing Chrome storage fails closed on use, not while constructing the idle connection',async()=>{
 const order=new OrderService({});
 await assert.rejects(order.control('order-view'),/ORDER_STORAGE_FAILED/);
 await assert.rejects(order.control('order-limit',{limit_minor:0}),/ORDER_STORAGE_FAILED/);
 await assert.rejects(order.prepare([line()]),/ORDER_STORAGE_FAILED/);
});

test('dispatch timeout never repeats and a lost session cannot erase the durable unknown guard',async()=>{
 const f=fixture(),view=await prepared(f);
 f.afterScript=command=>{if(command.op==='submit')f.now=command.notAfter;};
 const outcome=await f.confirm(view.nonce);
 assert.equal(outcome.state,'unknown');assert.equal(f.submissions,1);
 delete f.memory.session[reviewKey];
 const restarted=f.service();
 const recovered=await f.view(restarted);
 assert.equal(recovered.state,'unknown');assert.notEqual(recovered.nonce,view.nonce);
 await assert.rejects(f.confirm(view.nonce,restarted),/ORDER_INVALID_NONCE/);
 assert.equal((await restarted.control('order-limit',{limit_minor:0})).state,'unknown');
 assert.equal((await restarted.control('order-resolve',{nonce:recovered.nonce})).state,'idle');
 await assert.rejects(restarted.prepare([line()]),/ORDER_DISABLED/);
 assert.equal(f.submissions,1);
});

test('browser restart clears account opt-in while preserving unknown until fresh local reconciliation',async()=>{
 const f=fixture(),view=await prepared(f);
 assert.equal((await f.confirm(view.nonce)).state,'unknown');
 for(const k of Object.keys(f.memory.session))delete f.memory.session[k];
 const restarted=f.service(),current=await f.view(restarted);
 assert.equal(current.state,'unknown');assert.equal(current.limit_minor,0);
 await assert.rejects(restarted.prepare([line()]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual(await restarted.control('order-resolve',{nonce:current.nonce}),{state:'idle',limit_minor:0});
 await assert.rejects(restarted.prepare([line()]),/ORDER_DISABLED/);
});

test('a restarted worker never resumes durable submitting or preparing claims',async()=>{
 for(const interrupted of ['preparing','submitting']){
  const f=fixture(),oldView=await prepared(f);
  const journal=f.memory.local[key];
  journal.pending={...journal.pending,phase:interrupted,review:null};
  const restarted=f.service();
  assert.equal((await f.view(restarted)).state,'unknown');
  assert.equal(f.memory.session[reviewKey].review,null);
  await assert.rejects(f.confirm(oldView.nonce,restarted),/ORDER_OUTCOME_UNKNOWN/);
  assert.equal(f.submissions,0);
 }
});

test('parallel confirmations and preparations cannot dispatch twice; revoke waits for a guarded in-flight action',async()=>{
 const f=fixture(),view=await prepared(f);
 const entered=deferred(),release=deferred();
 f.beforeScript=async command=>{if(command.op==='submit'){entered.resolve();await release.promise;}};
 const submit=f.confirm(view.nonce);
 await entered.promise;
 assert.equal((await f.view()).state,'submitting');
 await assert.rejects(f.confirm(view.nonce,f.service()),/ORDER_BUSY/);
 await assert.rejects(f.service().prepare([line()]),/ORDER_BUSY/);
 const revoke=f.limit(0);
 release.resolve();
 assert.equal((await submit).state,'unknown');
 assert.equal((await revoke).state,'unknown');
 assert.equal((await f.view()).limit_minor,0);
 assert.equal(f.submissions,1);
});

test('a dedicated tab taken over by the user is no longer safe to automate or close',async()=>{
 const f=fixture();await f.limit();
 f.onCreate=tab=>{tab.active=true;};
 await assert.rejects(f.order.prepare([line()]),/STOPPED/);
 assert.deepEqual(f.clicks(),[]);
 assert.deepEqual([...f.tabs.values()].map(({active})=>active),[true]);
});

test('abort or expired load before a dispatch cannot touch the cart; a failed guard write cannot dispatch submit',async()=>{
 const f=fixture();await f.limit();
 const controller=new AbortController();
 f.onNavigate=()=>controller.abort();
 await assert.rejects(f.order.prepare([line()],{signal:controller.signal}),/STOPPED/);
 assert.deepEqual(f.clicks(),[]);
 f.onNavigate=null;
 f.onGet=()=>{f.now+=8000;};
 await assert.rejects(f.order.prepare([line()]),/ORDER_TIMEOUT/);
 assert.deepEqual(f.clicks(),[]);
 f.onGet=null;
 const view=await prepared(f);
 f.beforeSave=(area,values)=>{
  if(area==='local'&&values[key]?.pending?.phase==='submitting')throw Error('synthetic write failure');
 };
 await assert.rejects(f.confirm(view.nonce),/ORDER_STORAGE_FAILED/);
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
});

test('lost cart mutation acknowledgement cannot be replayed or mistaken for a reviewable quote',async()=>{
 const f=fixture();await f.limit();
 f.afterScript=command=>{if(command.op==='add')throw Error('synthetic lost acknowledgement');};
 await assert.rejects(f.order.prepare([line(sku,2)]),/ORDER_OUTCOME_UNKNOWN/);
 const view=await f.view();
 assert.equal(view.state,'unknown');assert.equal(view.quote,undefined);
 assert.deepEqual(f.clicks().map(x=>x.command.op),['add']);
 assert.equal(f.counts.get(sku),1);
 assert.equal(f.tabs.size,1);
 await assert.rejects(f.order.control('order-resolve',{nonce:view.nonce}),/ORDER_BUSY/);
 f.now=f.clicks()[0].command.notAfter;
 assert.equal((await f.order.control('order-resolve',{nonce:view.nonce})).state,'idle');
});

async function preparedLavka(f,lines=[lavkaLine()]){
 await f.limit();
 assert.deepEqual(await f.order.prepare(lines),{state:'review_required',store:'lavka'});
 return f.view();
}

test('Lavka resolves PDP slugs to exact cart SKUs, then hands off a freshly verified cart without clicking Pay',async()=>{
 const f=fixture({store:'lavka'});
 const view=await preparedLavka(f,[lavkaLine('salt-pack',2),lavkaLine('market-snack',1,true)]);
 assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku,c.previousQuantity]),[
  ['add','salt-pack',0],['increment',salt,undefined],['add','market-snack',2],
 ]);
 assert.deepEqual(view.lines.map(({sku,quantity,amount})=>[sku,quantity,amount]),[[salt,2,'500 г'],[snack,1,'35 г']]);
 assert.deepEqual(view.quote,{total_minor:1700,delivery_minor:200,products_minor:1500});
 assert.deepEqual([...f.tabs.values()].map(({url,active})=>[url,active]),[[lavkaCart,false]]);
 const restarted=f.service(), tab=[...f.tabs.values()][0];
 assert.deepEqual(await f.view(restarted),view);
 assert.deepEqual(await restarted.control('order-handoff',{store:'lavka',nonce:view.nonce}),
  {state:'idle',limit_minor:100_000,handed_off:true});
 assert.deepEqual(f.tabCalls.slice(-2),[['reload',tab.id],['update',tab.id,{url:lavkaCheck,active:true}]]);
 assert.deepEqual([tab.url,tab.active],[lavkaCheck,true]);
 assert.deepEqual(await f.view(),{state:'idle',limit_minor:100_000});
 await assert.rejects(restarted.control('order-handoff',{store:'lavka',nonce:view.nonce}),/ORDER_INVALID_NONCE/);
 assert.deepEqual(f.clicks().map(({command})=>command.op),['add','increment','add']);
});

test('Lavka reloads stale cart readback without repeating the add',async()=>{
 const f=fixture({store:'lavka'});
 f.onInspect=s=>s.lines.length?{...s,empty:true,lines:[],quote:null}:s;
 f.onReload=()=>{f.onInspect=null;};
 const view=await preparedLavka(f);
 assert.deepEqual(f.clicks().map(({command})=>[command.op,command.sku]),[['add','salt-pack']]);
 assert.equal(f.tabCalls.filter(([op])=>op==='reload').length,1);
 assert.equal(view.lines[0].quantity,1);
});

test('an internal SKU in the requested Lavka URL cannot resolve to another cart SKU',async()=>{
 const f=fixture({store:'lavka'});await f.limit();
 f.aliases.set(salt,snack);
 await assert.rejects(f.order.prepare([lavkaLine(salt,2)]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual(f.clicks().map(({command})=>[command.op,command.sku]),[['add',salt]]);
 assert.equal((await f.view()).state,'unknown');
});

test('Lavka rejects unconfirmed optimistic increments instead of repeating them or moving on',async()=>{
 const f=fixture({store:'lavka'});await f.limit();
 let reads=0;
 f.onReload=()=>{
  // The optimistic value in the original document was 2. The reloaded
  // server state still shows 1, then the readback deadline elapses.
  f.counts.set(salt,1);
  f.onInspect=s=>{if(++reads===2)f.now+=8_000;return s;};
 };
 await assert.rejects(f.order.prepare([lavkaLine('salt-pack',3)]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual(f.clicks().map(({command})=>[command.op,command.sku]),[['add','salt-pack'],['increment',salt]]);
 assert.equal(f.tabCalls.filter(([op])=>op==='reload').length,2);
 assert.equal((await f.view()).state,'unknown');
});

test('Lavka refuses ambiguous readback before another click and persists unknown outcomes',async()=>{
 for(const variant of ['price','title','partialWord','package','quantity','sku','extraLine','priorChanged','priorQuantityChanged','missingProof']){
  const f=fixture({store:'lavka'});
  await f.limit();
  if(variant==='missingProof')f.addProof={amount:undefined};
  f.onInspect=s=>{
   if(!s.lines.length)return s;
   const first=s.lines[0];
   if(variant==='price')first.unit_minor++;
   if(variant==='title')first.title='Другой товар';
   if(variant==='partialWord')first.title='Соль розов';
   if(variant==='package')first.amount='250 г';
   if(variant==='quantity')first.quantity++;
   if(variant==='sku')first.sku='salt-pack';
   if(variant==='extraLine')s.lines.push({...first,sku:snack});
   if(variant==='priorChanged'&&s.lines.length===2)first.title+=' изменён';
   if(variant==='priorQuantityChanged'&&s.lines.length===2){first.quantity++;s.lines.pop();}
   return s;
  };
  const second=['priorChanged','priorQuantityChanged'].includes(variant);
  const lines=second?[lavkaLine(),lavkaLine('market-snack',2,true)]:[lavkaLine('salt-pack',2)];
  await assert.rejects(f.order.prepare(lines),/ORDER_OUTCOME_UNKNOWN/,variant);
  assert.deepEqual(f.clicks().map(({command})=>command.op),second?['add','add']:['add'],variant);
  const restarted=f.service(),view=await f.view(restarted);
  assert.equal(view.state,'unknown',variant);
  assert.equal(view.quote,undefined,variant);
  await assert.rejects(restarted.control('order-handoff',{store:'lavka',nonce:view.nonce}),/ORDER_OUTCOME_UNKNOWN/);
 }
});

test('Lavka URL aliases cannot re-add an already known SKU',async()=>{
 const f=fixture({store:'lavka'});await f.limit();
 const url=lavkaLine().url;
 for(const invalid of [url+'/',url+'?tracking=1',url+'#x',url+'\n',url.replace('/good/','/item/'),
  url.replace('lavka.yandex.ru','lavka.yandex.ru.invalid'),url.replace('salt-pack','%73alt-pack')]){
  await assert.rejects(f.order.prepare([{url:invalid,quantity:1}]),/INVALID_ORDER_LINES/);
 }
 await assert.rejects(f.order.prepare([lavkaLine(),lavkaLine('salt-pack',1,true)]),/INVALID_ORDER_LINES/);
 assert.deepEqual(f.clicks(),[]);
 await assert.rejects(f.order.prepare([lavkaLine(),lavkaLine(salt,1,true)]),/ORDER_CART_CHANGED/);
 assert.deepEqual([...f.counts],[[salt,1]]);
 assert.deepEqual(f.clicks().map(({command})=>command.op),['add']);

 const alias=fixture({store:'lavka'});await alias.limit();
 alias.aliases.set('other-slug',salt);
 await assert.rejects(alias.order.prepare([lavkaLine(),lavkaLine('other-slug',2,true)]),/ORDER_PAGE_UNAVAILABLE/);
 assert.deepEqual([...alias.counts],[[salt,1]]);
 assert.equal((await alias.view()).state,'failed');
});

test('Lavka and Vkusvill have independent local consent, reviews and allowed actions',async()=>{
 const vv=fixture(), lavka=fixture({store:'lavka',shared:vv});
 const vvView=await prepared(vv);
 await assert.rejects(lavka.order.prepare([lavkaLine()]),/ORDER_DISABLED/);
 assert.deepEqual(lavka.tabCalls,[]);
 const lavkaView=await preparedLavka(lavka);
 for(const [service,action,data,error] of [
  [vv.order,'order-handoff',{nonce:vvView.nonce},'ORDER_INVALID_ACTION'],
  [lavka.order,'order-submit',{store:'lavka',nonce:lavkaView.nonce},'ORDER_INVALID_ACTION'],
  [lavka.order,'order-limit',{store:'vkusvill',limit_minor:0},'ORDER_INVALID_ACTION'],
  [vv.order,'order-cancel',{store:'lavka',nonce:vvView.nonce},'ORDER_INVALID_ACTION'],
  [lavka.order,'order-handoff',{store:'lavka',nonce:vvView.nonce},'ORDER_INVALID_NONCE'],
  [vv.order,'order-submit',{nonce:lavkaView.nonce},'ORDER_INVALID_NONCE'],
  [lavka.order,'order-resolve',{store:'lavka',nonce:vvView.nonce},'ORDER_INVALID_NONCE'],
 ]){
  await assert.rejects(service.control(action,data),{message:error});
 }
 assert.equal(vv.submissions,0);assert.equal(lavka.clicks().length,1);
 assert.deepEqual(await vv.view(),vvView);
 assert.deepEqual(await lavka.view(),lavkaView);
 assert.deepEqual(await lavka.limit(0),{state:'idle',limit_minor:0});
 assert.deepEqual(await vv.view(),vvView);
});

test('Lavka handoff blocks stale or substituted carts and changed fresh quotes',async()=>{
 for(const variant of ['expired','account','products','amount','document','staleReload','swappedAfterFresh']){
  const f=fixture({store:'lavka'}),view=await preparedLavka(f);
  if(variant==='expired')f.now=view.expires;
  if(variant==='document')[...f.tabs.values()][0].documentId='unreviewed-document';
  f.onReload=(tab,previousDocument)=>{
   if(variant==='account')f.account=digest('second Lavka account');
   if(variant==='products')f.onInspect=s=>({...s,quote:{...s.quote,products_minor:499}});
   if(variant==='amount')f.onInspect=s=>{s.lines[0].amount='250 г';return s;};
   if(variant==='staleReload'){
    tab.documentId=previousDocument;
    let reads=0;
    f.onInspect=s=>{if(++reads===2)f.now+=8_000;return s;};
   }
   if(variant==='swappedAfterFresh'){
    let read=false;
    f.onInspect=s=>{read=true;return s;};
    f.onGet=tab=>{if(read)tab.documentId='unexpected-next-document';};
   }
  };
  const result=await f.order.control('order-handoff',{store:'lavka',nonce:view.nonce});
  assert.equal(result.state,'failed',variant);
  assert.ok(!f.tabCalls.some(([op,,props])=>op==='update'&&props.url===lavkaCheck),variant);
  if(variant==='staleReload')assert.ok(!f.calls.some(({target})=>target.documentIds));
  assert.deepEqual(f.clicks().map(({command})=>command.op),['add'],variant);
 }
});

for(const [store,market] of Object.entries(marketplaces)){
 test(`${store}: exact fresh cart, conservative cap and local activation without checkout navigation`,async()=>{
  const f=fixture({store});
  const lines=[marketLine(store,market.sku,2),marketLine(store,market.other)];
  await assert.rejects(f.order.prepare(lines),/ORDER_DISABLED/);
  await f.limit(1700);
  assert.deepEqual(await f.order.prepare(lines),{state:'review_required',store});
  const view=await f.view(), tab=[...f.tabs.values()][0];
  assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku,c.remaining_minor]),[
   ['add',market.sku,1700],['increment',market.sku,1000],['add',market.other,500],
  ]);
  assert.deepEqual(view.lines,[
   {sku:market.sku,title:'Товар 1',quantity:2,unit_minor:500,line_minor:1000},
   {sku:market.other,title:'Товар 2',quantity:1,unit_minor:500,line_minor:500},
  ]);
  assert.deepEqual(view.quote,{total_minor:1700,products_minor:1500});
  assert.equal(f.tabCalls.filter(([op])=>op==='reload').length,1);
  assert.deepEqual([tab.url,tab.active],[market.cart,false]);
  await assert.rejects(f.confirm(view.nonce),/ORDER_INVALID_ACTION/);
  await assert.rejects(f.handoff(crypto.randomUUID()),/ORDER_INVALID_NONCE/);
  assert.deepEqual(await f.handoff(view.nonce,f.service()),{state:'idle',limit_minor:1700,handed_off:true});
  assert.deepEqual(f.tabCalls.slice(-2),[['reload',tab.id],['update',tab.id,{active:true}]]);
  assert.deepEqual([tab.url,tab.active],[market.cart,true]);
  await assert.rejects(f.handoff(view.nonce),/ORDER_INVALID_NONCE/);
  assert.deepEqual(f.clicks().map(({command})=>command.op),['add','increment','add']);
 });

 test(`${store}: reject inexact URL identities, duplicate SKUs and changed account or prefilled cart`,async()=>{
  const f=fixture({store}), good=marketLine(store);
  await assert.rejects(f.limit(1_000_001),/INVALID_ORDER_LIMIT/);
  await f.limit();
  for(const url of [market.cart,good.url+'?opt=1',good.url+'#x',good.url+'\n',good.url+'/',
   good.url.replace('https://','http://'),good.url.replace('https://','https://user@'),
   good.url.replace(market.sku,market.sku+'0'),good.url.replace(market.sku,'0'),
   good.url.replace(/^https:\/\/[^/]+/,'https://not-the-store.invalid')]){
   await assert.rejects(f.order.prepare([{url,quantity:1}]),/INVALID_ORDER_LINES/,url);
  }
  const alias={...good,url:good.url.replace('fixture-item','different-slug')};
  await assert.rejects(f.order.prepare([good,alias]),/INVALID_ORDER_LINES/);
  await assert.rejects(f.order.prepare([marketLine(store,market.sku,10),marketLine(store,market.other,1)]),/INVALID_ORDER_LINES/);
  const account=f.account;
  f.account=digest('other synthetic marketplace account');
  await assert.rejects(f.order.prepare([good]),/ORDER_ACCOUNT_CHANGED/);
  f.account=account;f.counts.set(market.other,1);
  await assert.rejects(f.order.prepare([good]),/ORDER_CART_NOT_EMPTY/);
  assert.deepEqual(f.clicks(),[]);
  assert.deepEqual([...f.counts],[[market.other,1]]);
 });
}

test('marketplaces gate each mutation by remaining conservative total and refuse an over-cap review',async()=>{
 const store='wildberries', {sku,other}=marketplaces[store];
 for(const variant of ['firstAdd','increment','secondAdd','finalCart']){
  const f=fixture({store});
  const cap={firstAdd:499,increment:1199,secondAdd:1199,finalCart:699}[variant];
  await f.limit(cap);
  const lines=variant==='secondAdd'?[marketLine(store),marketLine(store,other)]:
   [marketLine(store,sku,variant==='increment'?2:1)];
  await assert.rejects(f.order.prepare(lines),/ORDER_LIMIT_EXCEEDED/,variant);
  const view=await f.view();
  assert.equal(view.state,variant==='firstAdd'?'idle':'failed',variant);
  assert.equal(view.quote,undefined,variant);
  assert.deepEqual([...f.counts],variant==='firstAdd'?[]:[[sku,1]],variant);
  assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.remaining_minor]),
   variant==='secondAdd'?[['add',cap],['add',499]]:[['add',cap]],variant);
 }
});

test('marketplaces block further writes when a cart offer or a quote differs from exact readback requirements',async()=>{
 const store='yandex_market',{sku,other}=marketplaces[store];
 for(const variant of ['sku','title','variant','quantity','price','subtotal','total','missingProof','oversizedVariant','priorOffer']){
  const f=fixture({store});await f.limit();
  if(variant==='missingProof')f.addProof={variant:undefined};
  if(variant==='oversizedVariant')f.addProof={variant:'x'.repeat(161)};
  f.onInspect=s=>{
   if(!s.lines.length)return s;
   const first=s.lines[0];
   if(variant==='sku')first.sku=other;
   if(variant==='title')first.title+=' другой';
   if(variant==='variant')first.variant='different-offer';
   if(variant==='quantity'){
    first.quantity++;first.line_minor+=first.unit_minor;
    s.quote.products_minor+=first.unit_minor;s.quote.total_minor+=first.unit_minor;
   }
   if(variant==='price'){first.unit_minor--;first.line_minor--;}
   if(variant==='subtotal')s.quote.products_minor=first.line_minor-1;
   if(variant==='total')s.quote.total_minor=first.line_minor-1;
   if(variant==='priorOffer'&&s.lines.length===2)first.variant='different-existing-offer';
   return s;
  };
  const lines=variant==='priorOffer'?[marketLine(store),marketLine(store,other,2)]:[marketLine(store,sku,2)];
  await assert.rejects(f.order.prepare(lines),/ORDER_OUTCOME_UNKNOWN/,variant);
  const view=await f.view();
  assert.equal(view.state,'unknown',variant);
  assert.equal(view.quote,undefined,variant);
  await assert.rejects(f.handoff(view.nonce),/ORDER_OUTCOME_UNKNOWN/,variant);
  assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku]),
   variant==='priorOffer'?[['add',sku],['add',other]]:[['add',sku]],variant);
 }
});

test('a marketplace acknowledgement above the PDP budget cannot authorize any further cart writes',async()=>{
 const store='wildberries',{sku}=marketplaces[store],f=fixture({store});
 await f.limit(999);
 f.addProof={unit_minor:1000};
 await assert.rejects(f.order.prepare([marketLine(store,sku,2)]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual([...f.counts],[[sku,1]]);
 assert.deepEqual(f.clicks().map(({command:c})=>c.op),['add']);
 assert.equal((await f.view()).state,'unknown');
});

test('marketplaces cannot use an optimistic increment as confirmation of a cart write',async()=>{
 const store='wildberries',{sku}=marketplaces[store],f=fixture({store});
 await f.limit();
 let reads=0;
 f.onReload=()=>{
  f.counts.set(sku,1);
  f.onInspect=s=>{if(++reads===2)f.now+=8000;return s;};
 };
 await assert.rejects(f.order.prepare([marketLine(store,sku,3)]),/ORDER_OUTCOME_UNKNOWN/);
 assert.deepEqual([...f.counts],[[sku,1]]);
 assert.deepEqual(f.clicks().map(({command:c})=>c.op),['add','increment']);
 assert.equal((await f.view()).state,'unknown');
});

test('marketplace handoff refuses an expired review, changed offer, raised total or replaced tab',async()=>{
 const store='yandex_market',{sku,cart}=marketplaces[store];
 for(const variant of ['expired','price','offer','total','account','replacement','redirect','pendingNavigation']){
  const f=fixture({store});await f.limit(700);await f.order.prepare([marketLine(store)]);
  const view=await f.view(), tab=[...f.tabs.values()][0];
  if(variant==='expired')f.now=view.expires;
  if(variant==='replacement')tab.documentId='unreviewed-document';
  f.onReload=()=>{
   const product=f.marketProducts.get(sku);
   if(variant==='price')product.unit_minor--;
   if(variant==='offer')product.variant='different-offer';
   if(variant==='total')f.marketMarkup++;
   if(variant==='account')f.account=digest('another synthetic account');
   if(variant==='redirect')tab.url=cart+'/checkout';
  };
  if(variant==='pendingNavigation')f.afterScript=(command,current)=>{
   if(command.op==='inspect'&&f.calls.at(-1).target.documentIds)current.pendingUrl=cart+'/checkout';
  };
  assert.equal((await f.handoff(view.nonce)).state,'failed',variant);
  assert.ok(!f.tabCalls.some(([op,,props])=>op==='update'&&props.active),variant);
  assert.equal(tab.active,false,variant);
  assert.deepEqual(f.clicks().map(({command:c})=>c.op),['add'],variant);
 }
});

test('the marketplaces keep separate consent and cannot act on each other’s reviews',async()=>{
 const wb=fixture({store:'wildberries'}),ym=fixture({store:'yandex_market',shared:wb});
 await wb.limit();await wb.order.prepare([marketLine('wildberries')]);
 const view=await wb.view();
 await assert.rejects(ym.order.prepare([marketLine('yandex_market')]),/ORDER_DISABLED/);
 await ym.limit();await ym.order.prepare([marketLine('yandex_market')]);
 await assert.rejects(ym.handoff(view.nonce),/ORDER_INVALID_NONCE/);
 await assert.rejects(wb.order.control('order-handoff',{store:'yandex_market',nonce:view.nonce}),/ORDER_INVALID_ACTION/);
 assert.deepEqual(await wb.view(),view);
});

for(const [store,{sku,other,cart}] of Object.entries(marketplaces)){
 test(`${store}: local opt-in binds pre-existing items and only activates the reviewed cart`,async()=>{
  const f=fixture({store});
  f.counts.set(other,2);
  assert.deepEqual(await f.limit(2200,true),{state:'idle',limit_minor:2200,allow_existing:true});
  const restarted=f.service();
  const result=await restarted.prepare([marketLine(store,sku,2)]);
  assert.deepEqual(result,{state:'review_required',store});
  const view=await f.view(restarted);
  assert.equal(view.allow_existing,true);
  assert.deepEqual(view.lines,[
   {sku,title:'Товар 1',quantity:2,unit_minor:500,line_minor:1000},
   {sku:other,title:'Товар 2',quantity:2,unit_minor:500,line_minor:1000,existing:true},
  ]);
  assert.deepEqual(view.quote,{total_minor:2200,products_minor:2000});
  assert.deepEqual(f.clicks().map(({command:c})=>[c.op,c.sku,c.previousQuantity,c.remaining_minor]),[
   ['add',sku,2,1000],['increment',sku,undefined,500],
  ]);
  assert.deepEqual(await f.handoff(view.nonce,restarted),{state:'idle',limit_minor:2200,allow_existing:true,handed_off:true});
  const tab=[...f.tabs.values()][0];
  assert.deepEqual([tab.url,tab.active],[cart,true]);
  await assert.rejects(restarted.prepare([marketLine(store)]),/ORDER_CART_CHANGED/);
  assert.equal(f.clicks().length,2);
  assert.deepEqual(await f.limit(0),{state:'idle',limit_minor:0});
 });
}

test('only a local marketplace limit can opt in to the existing cart, and the flag defaults off',async()=>{
 for(const store of ['vkusvill','lavka']){
  const f=fixture({store});
  await assert.rejects(f.limit(1000,true),/ORDER_INVALID_ACTION/);
  assert.deepEqual(f.tabCalls,[]);
 }
 const store='wildberries',f=fixture({store});
 await assert.rejects(f.limit(1000,'true'),/ORDER_INVALID_ACTION/);
 await assert.rejects(f.order.control('order-view',{allow_existing:true}),/ORDER_INVALID_ACTION/);
 assert.deepEqual(f.tabCalls,[]);
 f.counts.set(marketplaces[store].other,1);
 await f.limit(3000,true);
 assert.deepEqual(await f.limit(3000,false),{state:'idle',limit_minor:3000});
 await assert.rejects(f.order.prepare([marketLine(store)]),/ORDER_CART_NOT_EMPTY/);
 assert.deepEqual(f.clicks(),[]);
});

test('baseline drift, duplicate SKU, and combined cart limits fail before dispatch',async()=>{
 const store='wildberries',{sku,other}=marketplaces[store];
 for(const variant of ['account','title','selection','price','products','total','quantity','missing','duplicate','quantityLimit','lineLimit','lastPreflight']){
  const f=fixture({store});
  f.counts.set(other,variant==='quantityLimit'?10:1);
  if(variant==='lineLimit'){
   for(const id of ['1','2','3','4']){
    f.marketProducts.set(id,{title:`Товар ${id}`,unit_minor:500,variant:`offer-${id}`});
    f.counts.set(id,1);
   }
  }
  await f.limit(10_000,true);
  switch(variant){
   case 'account':f.account=digest('other account');break;
   case 'title':f.marketProducts.get(other).title+=' изменён';break;
   case 'selection':f.marketProducts.get(other).variant+='-unselected';break;
   case 'price':f.marketProducts.get(other).unit_minor++;break;
   case 'products':f.onInspect=s=>({...s,quote:{...s.quote,products_minor:s.quote.products_minor+1}});break;
   case 'total':f.marketMarkup++;break;
   case 'quantity':f.counts.set(other,2);break;
   case 'missing':f.counts.delete(other);break;
   case 'lastPreflight':f.beforeSave=(where,values)=>{
    if(where==='local'&&Object.values(values)[0]?.pending?.phase==='preparing')f.marketMarkup++;
   };break;
  }
  const lines=[marketLine(store,sku)];
  if(variant==='duplicate')lines.push(marketLine(store,other));
  await assert.rejects(f.order.prepare(lines),variant==='account'?/ORDER_ACCOUNT_CHANGED/:/ORDER_CART_CHANGED/,variant);
  assert.deepEqual(f.clicks(),[],variant);
  assert.equal((await f.view()).state,'idle',variant);
 }
});

test('existing active line total must be known, and cannot be spent on new items',async()=>{
 const store='wildberries',{other}=marketplaces[store],f=fixture({store});
 f.counts.set(other,1);
 f.onInspect=s=>({...s,quote:null});
 await assert.rejects(f.limit(1199,true),/ORDER_QUOTE_UNAVAILABLE/);
 f.onInspect=null;
 await assert.rejects(f.limit(699,true),/ORDER_LIMIT_EXCEEDED/);
 assert.deepEqual(await f.view(),{state:'idle',limit_minor:0});
 await f.limit(1199,true);
 await assert.rejects(f.order.prepare([marketLine(store)]),/ORDER_LIMIT_EXCEEDED/);
 assert.equal(f.clicks()[0]?.command.remaining_minor,499);
 assert.deepEqual([...f.counts],[[other,1]]);
 assert.equal((await f.view()).state,'idle');
});

test('WB external seller counts require local consent and stay separate from the active cart quantity',async()=>{
 const store='wildberries',{sku}=marketplaces[store],f=fixture({store});
 f.external={external:digest('external active offers'),external_count:12};
 await f.limit(700);
 await assert.rejects(f.order.prepare([marketLine(store)]),/ORDER_CART_NOT_EMPTY/);
 assert.deepEqual(f.clicks(),[]);
 await f.limit(700,true);
 await f.order.prepare([marketLine(store)]);
 const [{command}]=f.clicks();
 assert.deepEqual([command.previousQuantity,command.external,command.external_count],
  [0,f.external.external,f.external.external_count]);
 const view=await f.view();
 assert.deepEqual(view.lines,[{sku,title:'Товар 1',quantity:1,unit_minor:500,line_minor:500}]);
 assert.equal(view.external,undefined);
 assert.equal(view.external_count,undefined);
 assert.equal((await f.handoff(view.nonce)).handed_off,true);
});

test('WB refuses malformed or changed external seller state before any write',async()=>{
 const store='wildberries';
 for(const external of [{external:digest('offers')},{external_count:1},{external:'a'.repeat(63)+'\n',external_count:1},
  {external:digest('offers'),external_count:0},{external:digest('offers'),external_count:1.5},{external:digest('offers'),external_count:1000}]){
  const f=fixture({store});
  f.external=external;
  await assert.rejects(f.limit(1000,true),/ORDER_PAGE_UNAVAILABLE/);
  assert.deepEqual(f.clicks(),[]);
 }
 for(const next of [undefined,{external:digest('other offers'),external_count:2},{external:digest('offers'),external_count:3}]){
  const f=fixture({store});
  f.external={external:digest('offers'),external_count:2};
  await f.limit(1000,true);
  f.external=next;
  await assert.rejects(f.order.prepare([marketLine(store)]),/ORDER_CART_CHANGED/);
  assert.deepEqual(f.clicks(),[]);
 }
});

test('WB external drift stops the mutation sequence and invalidates fresh handoff',async()=>{
 const store='wildberries';
 for(const when of ['ack','reload','final']){
  const f=fixture({store});
  f.external={external:digest('offers'),external_count:2};
  await f.limit(1200,true);
  const drift=()=>{f.external={...f.external,external:digest('changed offers')};};
  if(when==='ack'){
   f.afterScript=command=>{if(command.op==='add')drift();};
   await assert.rejects(f.order.prepare([marketLine(store,undefined,2)]),/ORDER_OUTCOME_UNKNOWN/);
   assert.equal((await f.view()).state,'unknown');
  }else{
   await f.order.prepare([marketLine(store)]);
   const view=await f.view();
   if(when==='reload')f.onReload=drift;
   else f.beforeScript=command=>{if(command.op==='inspect'&&f.calls.at(-1).target.documentIds)drift();};
   assert.equal((await f.handoff(view.nonce)).state,'failed');
   assert.ok(!f.tabCalls.some(([op,,props])=>op==='update'&&props.active));
  }
  assert.deepEqual(f.clicks().map(({command:c})=>c.op),['add']);
 }
});

test('new marketplaces accept only the supported same-product PDP redirects',async()=>{
 for(const store of ['ozon','aliexpress']){
  const {sku,other,product}=marketplaces[store];
  const good=product(sku),wanted=store==='ozon'?`https://www.ozon.ru/product/${sku}/`:good;
  const accepted=good+(store==='ozon'?'?sh=abcdefghij':'?sku_id=123456789');
  for(const settled of [accepted,product(other),accepted+'#x',accepted+'&other=1',accepted.replace('https://','https://invalid.')]){
   const f=fixture({store});
   await f.limit();
   f.onNavigate=tab=>{if(tab.url===wanted)tab.url=settled;};
   const preparing=f.order.prepare([{url:wanted,quantity:1}]);
   if(settled===accepted){
    await preparing;
    assert.equal(f.clicks()[0].command.url,good);
   }else{
    await assert.rejects(preparing,/ORDER_PAGE_UNAVAILABLE/);
    assert.deepEqual(f.clicks(),[]);
   }
  }
 }
});
