 import {addressDigest} from './address-selection.mjs';
 import {aliexpressOrderPage} from './aliexpress-order-page.mjs';
 import {lavkaOrderPage} from './lavka-order-page.mjs';
 import {marketplaceOrderPage} from './marketplace-order-page.mjs';
 import {ozonOrderPage} from './ozon-order-page.mjs';
import {orderPage} from './order-page.mjs';
import {fail, permissions, plain, productURL, text} from './schema.mjs';

const LAVKA_ORIGIN='https://lavka.yandex.ru', LAVKA_CHECK=LAVKA_ORIGIN+'/check';
function settings(cart,page,suffix='',product){
 return {cart,page,product,guard:'browserMcpOrderGuard'+suffix,session:'browserMcpOrderReview'+suffix,
  consent:'browserMcpOrderConsent'+suffix,operations:new WeakMap(),revocations:new WeakMap(),shares:new WeakMap()};
}
const stores={
 vkusvill:settings('https://vkusvill.ru/cart/',orderPage),
 lavka:settings(LAVKA_ORIGIN+'/cart',lavkaOrderPage,'Lavka'),
 wildberries:settings('https://www.wildberries.ru/lk/basket',marketplaceOrderPage,'Wildberries',
  /^https:\/\/www\.wildberries\.ru\/catalog\/([1-9][0-9]{0,15})\/detail\.aspx$/),
 yandex_market:settings('https://market.yandex.ru/my/cart',marketplaceOrderPage,'YandexMarket',
  /^https:\/\/market\.yandex\.ru\/card\/[a-z0-9-]+\/([1-9][0-9]{0,19})$/),
 ozon:settings('https://www.ozon.ru/cart/',ozonOrderPage,'Ozon',
  /^https:\/\/www\.ozon\.ru\/product\/(?:[a-zA-Z0-9-]+-)?([1-9][0-9]{0,15})\/$/),
 ozon_fresh:settings('https://www.ozon.ru/cart/',ozonOrderPage,'OzonFresh',
  /^https:\/\/(?:www\.)?ozon\.ru\/product\/(?:[a-zA-Z0-9-]+-)?([1-9][0-9]{0,15})\/?\?miniapp=supermarket$/),
 aliexpress:settings('https://aliexpress.ru/cart',aliexpressOrderPage,'Aliexpress',
  /^https:\/\/aliexpress\.ru\/item\/([1-9][0-9]{8,19})\.html$/),
};
// Both Ozon channels use the same physical /cart. Their consent and reviews do
// not cross channels, but their basket operations cannot race in this profile.
const ozonBasketOperations=new WeakSet();
const ozonBasket=store=>store==='ozon'||store==='ozon_fresh';
const freshSchema=v=>typeof v==='string'&&/^[1-9][0-9]{0,99}$/.test(v);
const TTL=120_000, PREPARE_MS=75_000, PAGE_MS=8_000, CLICK_MS=6_000, POLL_MS=150;
const CAP=1_000_000, MAX_LINES=5, MAX_QUANTITY=10;
const localErrors=new Set([
 'INVALID_ORDER_LINES','INVALID_ORDER_LIMIT','ORDER_INVALID_NONCE','ORDER_INVALID_ACTION','ORDER_CART_EMPTY',
 'CART_SHARE_REQUIRED','VARIANT_REFERENCE_EXPIRED',
 'ORDER_DISABLED','ORDER_BUSY','ORDER_PENDING','ORDER_OUTCOME_UNKNOWN','ORDER_ACCOUNT_CHANGED',
 'ORDER_CART_NOT_EMPTY','ORDER_CART_CHANGED','ORDER_QUOTE_UNAVAILABLE','ORDER_LIMIT_EXCEEDED',
 'ORDER_PAGE_UNAVAILABLE','ORDER_STORAGE_FAILED','ORDER_TIMEOUT','STORE_PERMISSION_REQUIRED','STOPPED',
]);
const hex=v=>typeof v==='string'&&v.length===64&&!/[^a-f0-9]/.test(v);
const skuText=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$/.test(v);
const lavkaSku=v=>typeof v==='string'&&v.length===44&&/^[a-f0-9]+$/.test(v);
const marketSku=v=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/.test(v);
const aliSku=v=>typeof v==='string'&&/^[1-9][0-9]{8,19}$/.test(v);
const lavkaURL=/^https:\/\/lavka\.yandex\.ru\/(?:supermarket\/)?good\/([A-Za-z0-9_-]+)$/;
const amount=v=>Number.isSafeInteger(v)&&v>=0;
const positive=v=>amount(v)&&v>0;
const variantText=v=>text(v,160)&&v.trim().length>0;
const packageText=v=>text(v,160)&&/^\d+(?:[.,]\d+)?\s*(г|кг|мл|л|шт\.?|уп\.?)$/iu.test(v);
const tabId=v=>Number.isSafeInteger(v)&&v>=0;
const token=v=>typeof v==='string'&&/^[0-9a-f-]{36}$/.test(v);
const accountKey=(store,account)=>addressDigest(store+'\0'+account);
// chrome.storage does not guarantee object insertion order. Preserve line array order.
const canonical=value=>JSON.stringify(value,(_,v)=>plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const reviewKey=record=>addressDigest(canonical(record));
const emptyGuard=store=>({version:1,store,pending:null});
const productId=(pattern,url)=>{
 if(typeof url!=='string')return undefined;
 const match=pattern?.exec(url);
 return match?.[0]===url?match[1]:undefined;
};
const externalFields=({external,external_count})=>external===undefined?{}:{external,external_count};
const sameExternal=(a,b)=>a.external===b.external&&a.external_count===b.external_count;
const baselineKey=({account,lines,quote,external,external_count})=>reviewKey({account,lines,quote,external,external_count});

function productRedirect(store,requested,settled){
 if(typeof settled!=='string')return false;
 const pattern=stores[store].product,sku=productId(pattern,requested);
 if(!sku)return false;
 if(store==='ozon_fresh')return productId(pattern,settled)===sku;
 const q=settled.indexOf('?');
 const url=q<0?settled:settled.slice(0,q),query=q<0?'':settled.slice(q);
 if(store==='ozon')return productId(pattern,url)===sku&&(!query||/^\?sh=[A-Za-z0-9_-]{10}$/.test(query));
 if(url!==requested)return false;
 return store==='aliexpress'?/^\?sku_id=[1-9][0-9]{0,19}$/.test(query):
  store==='yandex_market'&&/^\?do-waremd5=[\w-]{22}$/.test(query);
}

const optionKeys={wildberries:'size',aliexpress:'sku_id',yandex_market:'do-waremd5'};
function validOption(store,id,sku){
 if(typeof id!=='string')return false;
 if(store==='ozon')return id===sku;
 if(store==='yandex_market')return /^[\w-]{22}$/.test(id);
 return store==='wildberries'?skuText(id):store==='aliexpress'&&marketSku(id);
}
function optionURL(store,url,id){
 return id&&optionKeys[store]?`${url}?${optionKeys[store]}=${id}`:url;
}

function requestedLines(lines,store){
 if(!Array.isArray(lines)||!lines.length||lines.length>MAX_LINES)fail('INVALID_ORDER_LINES');
 const product=store==='lavka'?lavkaURL:stores[store].product;
 const requested=new Map();let total=0;
 for(const line of lines){
  if(!plain(line)||typeof line.url!=='string'||line.url.length>1024||
   !Number.isSafeInteger(line.quantity)||line.quantity<1||(total+=line.quantity)>MAX_QUANTITY)fail('INVALID_ORDER_LINES');
  let url,sku;
  if(product){
   url=line.url;sku=productId(product,url);
   if(!sku)fail('INVALID_ORDER_LINES');
  }else{
   try{url=productURL(store,line.url);}catch{fail('INVALID_ORDER_LINES');}
   sku=new URL(url).pathname.match(/-([0-9]+)\/?$/)?.[1];
   if(!skuText(sku))fail('INVALID_ORDER_LINES');
  }
  const identity=store==='lavka'&&lavkaSku(sku.toLowerCase())?sku.toLowerCase():sku;
  if(requested.has(identity))fail('INVALID_ORDER_LINES');
  if(line.variant_id!==undefined&&!validOption(store,line.variant_id,sku))fail('INVALID_ORDER_LINES');
  const fresh=store==='ozon_fresh';
  if(fresh&&!freshSchema(line.delivery_schema))fail('INVALID_ORDER_LINES');
  requested.set(identity,{url,sku,quantity:line.quantity,variant_id:line.variant_id,
   ...(fresh?{delivery_schema:line.delivery_schema}:{})});
 }
 return requested;
}

function guardShape(guard,store){
 if(!plain(guard)||guard.version!==1||guard.store!==store)return false;
 const p=guard.pending;
 return p===null||plain(p)&&hex(p.id)&&['preparing','proposal','review_required','submitting','failed','unknown'].includes(p.phase)&&
  amount(p.notAfter)&&(['review_required','proposal'].includes(p.phase)?hex(p.review)&&p.notAfter===0:p.review===null);
}

function readSnapshot(result,store,cartRead){
 if(!plain(result)||!hex(result.account)||!hex(result.fingerprint)||typeof result.empty!=='boolean'||
  !Array.isArray(result.lines)||result.empty!==(result.lines.length===0))fail('ORDER_PAGE_UNAVAILABLE');
 if(result.lines.length>MAX_LINES)fail('ORDER_CART_CHANGED');
 const lavka=store==='lavka',market=!!stores[store].product;
 const validSKU=lavka?lavkaSku:store==='yandex_market'?marketSku:store==='aliexpress'?aliSku:skuText;
 const {external,external_count}=result;
 if((Object.hasOwn(result,'external')||Object.hasOwn(result,'external_count'))&&
  (store!=='wildberries'||!hex(external)||!positive(external_count)||external_count>999))fail('ORDER_PAGE_UNAVAILABLE');
 const seen=new Set();let total=0,subtotal=0;
 const lines=result.lines.map(line=>{
  if(!plain(line)||!validSKU(line.sku)||seen.has(line.sku)||!text(line.title,400)||
   !Number.isSafeInteger(line.quantity)||line.quantity<1||!amount(line.unit_minor)||!amount(line.line_minor)||
   lavka&&(cartRead?Object.hasOwn(line,'amount')&&!packageText(line.amount):!text(line.amount,160))||
   (market||cartRead)&&(!positive(line.unit_minor)||line.line_minor!==line.quantity*line.unit_minor)||
   market&&!variantText(line.variant)||store==='ozon_fresh'&&!freshSchema(line.variant))fail('ORDER_PAGE_UNAVAILABLE');
  seen.add(line.sku);total+=line.quantity;
  const item={sku:line.sku,title:line.title,quantity:line.quantity,unit_minor:line.unit_minor,line_minor:line.line_minor};
  if(lavka&&line.amount!==undefined)item.amount=line.amount;
  if(market){item.variant=line.variant;subtotal+=line.line_minor;}
  return item;
 }).sort((a,b)=>a.sku<b.sku?-1:1);
 if(total>MAX_QUANTITY)fail('ORDER_CART_CHANGED');
 const q=result.quote;
 let quote=null;
 if(market){
  if(!result.empty&&q!=null){
   if(!plain(q)||!positive(q.total_minor)||!positive(q.products_minor)||
    q.total_minor<subtotal||q.products_minor<subtotal||q.total_minor<q.products_minor)fail('ORDER_QUOTE_UNAVAILABLE');
   quote={total_minor:q.total_minor,products_minor:q.products_minor};
   if(Object.hasOwn(q,'delivery_minor')){
    if(!amount(q.delivery_minor)||!amount(q.total_minor+q.delivery_minor))fail('ORDER_QUOTE_UNAVAILABLE');
    quote.delivery_minor=q.delivery_minor;
   }
   }
  if(store==='ozon_fresh'&&(result.empty?q!==null:quote?.total_minor!==subtotal||quote.products_minor!==subtotal))
   fail('ORDER_QUOTE_UNAVAILABLE');
 }else if(cartRead){
  if(!result.empty&&plain(q)&&amount(q.total_minor)&&amount(q.delivery_minor)&&
   (lavka?amount(q.products_minor):!Object.hasOwn(q,'packaging_minor')||amount(q.packaging_minor))){
   quote={total_minor:q.total_minor,delivery_minor:q.delivery_minor,
    ...(lavka?{products_minor:q.products_minor}:Object.hasOwn(q,'packaging_minor')?{packaging_minor:q.packaging_minor}:{})};
  }
 }else if(lavka){
  if(plain(q)&&amount(q.total_minor)&&amount(q.delivery_minor)&&amount(q.products_minor)){
   quote={total_minor:q.total_minor,delivery_minor:q.delivery_minor,products_minor:q.products_minor};
  }
 }else if(plain(q)&&amount(q.total_minor)&&amount(q.delivery_minor)&&amount(q.packaging_minor)&&
  text(q.address,500)&&text(q.slot,300)&&text(q.payment,160)&&text(q.seller,300)){
  quote={total_minor:q.total_minor,delivery_minor:q.delivery_minor,packaging_minor:q.packaging_minor,
   address:q.address,slot:q.slot,payment:q.payment,seller:q.seller};
 }
 return {account:result.account,fingerprint:result.fingerprint,empty:result.empty,lines,quote,...externalFields(result)};
}

function cartPrices({empty,lines,quote},grocery){
 if(empty)return {goods_minor:0,delivery_minor:null,total_with_delivery_minor:null};
 const {delivery_minor,packaging_minor,total_minor,products_minor}=quote;
 if(!grocery)return {goods_minor:total_minor,delivery_minor:delivery_minor??null,
  total_with_delivery_minor:delivery_minor===undefined?null:total_minor+delivery_minor};
 const goods_minor=lines.reduce((sum,line)=>sum+line.line_minor,0);
 if(!amount(goods_minor)||products_minor!==undefined&&products_minor!==goods_minor||
  total_minor!==goods_minor+delivery_minor+(packaging_minor??0))fail('ORDER_QUOTE_UNAVAILABLE');
 return {goods_minor,delivery_minor,total_with_delivery_minor:total_minor,
  ...(packaging_minor===undefined?{}:{packaging_minor})};
}

function hasCounts(snapshot,expected,priorSku,priorQuantity){
 return snapshot.lines.length===expected.size-(priorQuantity===0?1:0)&&
  snapshot.lines.every(line=>(line.sku===priorSku?priorQuantity:expected.get(line.sku))===line.quantity);
}

function sameOfferLine(line,prior,increment=0){
 return !!line&&line.sku===prior.sku&&line.quantity===prior.quantity+increment&&
  line.title===prior.title&&line.amount===prior.amount&&line.variant===prior.variant&&line.unit_minor===prior.unit_minor&&
  line.line_minor===prior.line_minor+increment*prior.unit_minor;
}

const normalized=value=>value.normalize('NFKC').toLowerCase().replace(/[\u00ad«»“”"]/gu,'').replace(/\s+/gu,' ').trim();
function matchesAdded(line,sku,proof,store){
 if(line.quantity!==1||line.unit_minor!==proof.unit_minor||line.line_minor!==proof.unit_minor)return false;
 if(store!=='lavka'){
  return line.sku===sku&&line.title===proof.title&&(store==='aliexpress'?
   marketSku(proof.variant)&&(line.variant===proof.variant+':selected'||line.variant===proof.variant+':unselected'):
   line.variant===proof.variant);
 }
 if(lavkaSku(sku.toLowerCase())&&line.sku!==sku)return false;
 const packageAmount=normalized(proof.amount).replaceAll(' ','');
 if(!packageAmount||normalized(line.amount).replaceAll(' ','')!==packageAmount)return false;
 const cartTitle=normalized(line.title),pdpTitle=normalized(proof.title);
 return !!cartTitle&&pdpTitle.startsWith(cartTitle)&&
  (pdpTitle.length===cartTitle.length||/[\s\p{P}]/u.test(pdpTitle[cartTitle.length]));
}

function checkout(snapshot,limit){
 if(!snapshot.quote)fail('ORDER_QUOTE_UNAVAILABLE');
 if(snapshot.quote.total_minor>limit)fail('ORDER_LIMIT_EXCEEDED');
}

function planEdit(snapshot,sku,quantity,limit){
 const line=snapshot.lines.find(item=>item.sku===sku);
 if(!line||!amount(quantity)||quantity>MAX_QUANTITY||quantity===line.quantity)fail('INVALID_ORDER_LINES');
 const delta=quantity-line.quantity;
 const count=snapshot.lines.reduce((n,l)=>n+l.quantity,0);
 if(count+delta>MAX_QUANTITY)fail('INVALID_ORDER_LINES');
 if(snapshot.quote.total_minor+delta*line.unit_minor>limit)fail('ORDER_LIMIT_EXCEEDED');
 return {sku,quantity};
}

export class OrderService{
 #api;#local;#session;#clock;#store;#settings;
 #connection;#options=new Map();
 constructor(api,{clock=()=>Date.now(),store='vkusvill',connection=()=>null}={}){
  this.#connection=connection;
  if(typeof store!=='string'||!Object.hasOwn(stores,store))fail('ORDER_INVALID_ACTION');
  this.#api=api;this.#local=api.storage?.local;this.#session=api.storage?.session;this.#clock=clock;
  this.#store=store;this.#settings=stores[store];
 }

 async #stored(){
  const {guard:key,consent:sessionKey}=this.#settings;
  try{
   await this.#local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
   const saved=await this.#local.get(key);
   if(!plain(saved))fail('ORDER_STORAGE_FAILED');
   const guard=Object.hasOwn(saved,key)?saved[key]:emptyGuard(this.#store);
   if(!guardShape(guard,this.#store))fail('ORDER_STORAGE_FAILED');
   const consent=(await this.#session.get(sessionKey))[sessionKey];
   if(consent===undefined)return {...guard,limit_minor:0,account:null};
   if(plain(consent)&&consent.store===this.#store&&amount(consent.limit_minor)&&consent.limit_minor>0&&
    consent.limit_minor<=CAP&&hex(consent.account)&&
    (consent.baseline===undefined||this.#allowsExisting()&&hex(consent.baseline))){
    return {...guard,limit_minor:consent.limit_minor,account:consent.account,baseline:consent.baseline};
   }
  }catch{}
  fail('ORDER_STORAGE_FAILED');
 }

 #allowsExisting(){return !!this.#settings.product&&this.#store!=='ozon_fresh';}

 async #checkOzonPeer(){
  if(!ozonBasket(this.#store))return;
  const peer=this.#store==='ozon'?'ozon_fresh':'ozon', key=stores[peer].guard;
  let saved;
  try{saved=await this.#local.get(key);}catch{fail('ORDER_STORAGE_FAILED');}
  if(!plain(saved))fail('ORDER_STORAGE_FAILED');
  if(!Object.hasOwn(saved,key))return;
  const guard=saved[key];
  if(!guardShape(guard,peer))fail('ORDER_STORAGE_FAILED');
  if(guard.pending)fail(['preparing','submitting','unknown'].includes(guard.pending.phase)?'ORDER_OUTCOME_UNKNOWN':'ORDER_PENDING');
 }

 async #save(guard){
  try{await this.#local.set({[this.#settings.guard]:{version:1,store:this.#store,pending:guard.pending}});}
  catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #consent(limit_minor,account=null,baseline){
  const key=this.#settings.consent;
  try{
   if(limit_minor)await this.#session.set({[key]:{store:this.#store,limit_minor,account,...(baseline?{baseline}:{})}});
   else await this.#session.remove(key);
  }catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #readSession(){
  const key=this.#settings.session;
  try{return (await this.#session.get(key))[key];}catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #saveSession(record){
  const key=this.#settings.session;
  try{
   if(record)await this.#session.set({[key]:record});
   else await this.#session.remove(key);
  }catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #transition(guard,phase,notAfter=0){
  const next={...guard,pending:phase?{id:guard.pending.id,phase,review:null,notAfter}:null};
  await this.#save(next);return next;
 }

 #state(guard,phase,extra={}){
  return {state:phase,limit_minor:guard.limit_minor,...(guard.baseline?{allow_existing:true}:{}),...extra};
 }

 async #current(guard,{reconcile=true}={}){
  let phase=guard.pending?.phase;
  if(!phase)return {guard,view:this.#state(guard,'idle')};
  const stored=await this.#readSession();
  const sameToken=stored?.id===guard.pending.id&&token(stored.nonce);
  if(phase==='proposal'){
   if(guard.baseline&&sameToken&&stored.expires>this.#clock()&&stored.baseline===guard.baseline&&
    await reviewKey(stored)===guard.pending.review)
    return {guard,view:this.#state(guard,phase,{proposal:stored.proposal,nonce:stored.nonce})};
   phase='failed';
  }
  if(phase==='review_required'){
   const review=stored?.review, now=this.#clock();
   if(guard.limit_minor>0&&sameToken&&plain(review)&&review.limit_minor===guard.limit_minor&&
    review.account===guard.account&&review.baseline===guard.baseline&&amount(review.created)&&review.created<=now&&
    review.expires===review.created+TTL&&now<review.expires&&
    await reviewKey(stored)===guard.pending.review&&this.#clock()<review.expires){
    const lines=this.#settings.product?review.snapshot.lines.map(({variant,...line})=>
     review.existing?.includes(line.sku)?{...line,existing:true}:line):review.snapshot.lines;
    return {guard,review,view:this.#state(guard,phase,{lines,quote:review.snapshot.quote,nonce:stored.nonce,expires:review.expires,
     ...(review.edit?{edit:review.edit}:{}),...(review.edited?{edited:true}:{})})};
   }
   phase='failed';
  }else if(phase==='preparing'||phase==='submitting'){
   // With no in-flight operation we cannot distinguish a crash before or after click.
   phase='unknown';
  }
  if(!reconcile)return {guard,view:this.#state(guard,phase,
   sameToken&&stored.review===null?{nonce:stored.nonce}:{})};
  if(phase!==guard.pending.phase)guard=await this.#transition(guard,phase,phase==='unknown'?guard.pending.notAfter:0);
  const nonce=sameToken?stored.nonce:crypto.randomUUID();
  if(!sameToken||stored.review!==null)await this.#saveSession({id:guard.pending.id,nonce,review:null});
  return {guard,view:this.#state(guard,phase,{nonce})};
 }

 async #exclusive(work,{revocation=false,cartRead=false}={}){
  const {operations,revocations}=this.#settings;
  if(!this.#local||!this.#session)fail('ORDER_STORAGE_FAILED');
  const shared=ozonBasket(this.#store)&&!revocation;
  if(operations.has(this.#local)||!revocation&&revocations.has(this.#local)||shared&&ozonBasketOperations.has(this.#local))fail('ORDER_BUSY');
  if(shared)ozonBasketOperations.add(this.#local);
  const active={phase:null,limit_minor:0,revoked:false,cartRead,done:null};
  operations.set(this.#local,active);
  active.done=Promise.resolve().then(()=>work(active));
  try{return await active.done;}catch(e){fail(localErrors.has(e?.message)?e.message:'ORDER_PAGE_UNAVAILABLE');}
  finally{operations.delete(this.#local);if(shared)ozonBasketOperations.delete(this.#local);}
 }

 #check(ctx){
  if(ctx.signal?.aborted||ctx.active.revoked||ctx.owner?.activated)fail('STOPPED');
  if(this.#clock()>=ctx.deadline)fail('ORDER_TIMEOUT');
 }

 async #bounded(ctx,work){
  this.#check(ctx);
  let timer,onAbort;
  const interrupted=new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(new Error('ORDER_TIMEOUT')),ctx.deadline-this.#clock());
   if(ctx.signal){onAbort=()=>reject(new Error('STOPPED'));ctx.signal.addEventListener('abort',onAbort,{once:true});}
  });
  try{
   const result=await Promise.race([Promise.resolve().then(()=>{this.#check(ctx);return work();}),interrupted]);
   this.#check(ctx);return result;
  }finally{clearTimeout(timer);if(onAbort)ctx.signal.removeEventListener('abort',onAbort);}
 }

 #stage(ctx,ms){return {...ctx,deadline:Math.min(ctx.deadline,this.#clock()+ms)};}
 async #wait(ctx,ms=POLL_MS){await this.#bounded(ctx,()=>new Promise(resolve=>setTimeout(resolve,Math.min(ms,ctx.deadline-this.#clock()))));}

 async #permitted(ctx){
  if(this.#api.extension?.inIncognitoContext||!await this.#bounded(ctx,()=>this.#api.permissions.contains(permissions([this.#store]))))fail('STORE_PERMISSION_REQUIRED');
 }

 #samePage(actual,expected){
  return actual===expected||ozonBasket(this.#store)&&expected===this.#settings.cart&&actual==='https://www.ozon.ru/cart';
 }

 async #ready(ctx,id,url,{wait=true,redirect=false}={}){
  for(;;){
   const tab=await this.#bounded(ctx,()=>this.#api.tabs.get(id));
   if(tab?.id!==id||tab.incognito!==false||ctx.owner&&tab.active)fail('ORDER_PAGE_UNAVAILABLE');
   if(tab.status==='complete'&&!tab.pendingUrl){
    if(!this.#samePage(tab.url,url)&&!(redirect&&productRedirect(this.#store,url,tab.url)))fail('ORDER_PAGE_UNAVAILABLE');
    return tab;
   }
   if(!wait)fail('ORDER_PAGE_UNAVAILABLE');
   await this.#wait(ctx);
  }
 }

 #watch(owner){
  const activation=info=>{if(owner.id===info.tabId)owner.activated=true;};
  this.#api.tabs.onActivated?.addListener(activation);
  return ()=>this.#api.tabs.onActivated?.removeListener(activation);
 }

 async #newTab(ctx,owner,url=this.#settings.cart){
  owner.detach=this.#watch(owner);
  await this.#bounded(ctx,async()=>{
   const tab=await this.#api.tabs.create({url,active:false});
   if(!tabId(tab?.id))fail('ORDER_PAGE_UNAVAILABLE');
   owner.id=tab.id;owner.url=url;owner.activated||=tab.active===true;
   if(owner.finished)await this.#close(owner);
  });
 }

 async #close(owner){
  if(owner.id===undefined||owner.activated)return;
  const ctx={active:{},deadline:this.#clock()+1000};
  try{
   const tab=await this.#bounded(ctx,()=>this.#api.tabs.get(owner.id));
   if(tab?.id===owner.id&&tab.incognito===false&&tab.active===false&&!owner.activated&&
    tab.pinned===false&&tab.status==='complete'&&!tab.pendingUrl&&this.#samePage(tab.url,owner.url)){
    await this.#bounded(ctx,()=>this.#api.tabs.remove(owner.id));
   }
  }catch{}
 }

 async #navigate(ctx,owner,url){
  const stage=this.#stage(ctx,PAGE_MS);
  await this.#ready(stage,owner.id,owner.url);
  await this.#bounded(stage,()=>{owner.url=url;return this.#api.tabs.update(owner.id,{url});});
  const tab=await this.#ready(stage,owner.id,url,{redirect:true});
  owner.url=tab.url;
  return tab.url;
 }

 async #script(ctx,target,command,onDispatch){
  const results=await this.#bounded(ctx,()=>{
   onDispatch?.();
   return this.#api.scripting.executeScript({target,world:'ISOLATED',func:this.#settings.page,args:[{...command,store:this.#store}]});
  });
  const result=results?.[0];
  if(!Array.isArray(results)||results.length!==1||result?.frameId!==0||!text(result.documentId,128)||
   target.documentIds&&result.documentId!==target.documentIds[0]||!plain(result.result))fail('ORDER_PAGE_UNAVAILABLE');
  return {documentId:result.documentId,value:result.result};
 }

 async #inspect(ctx,id,doc,cartRead=false){
  for(;;){
   await this.#ready(ctx,id,this.#settings.cart);
   const target=doc?{tabId:id,documentIds:[doc]}:{tabId:id,frameIds:[0]};
   const {documentId,value}=await this.#script(ctx,target,{op:'inspect'});
   if(!value.error)return {documentId,snapshot:readSnapshot(value,this.#store,cartRead)};
   if(this.#store==='ozon_fresh'&&value.error==='ORDER_ACCOUNT_CHANGED')fail('ORDER_ACCOUNT_CHANGED');
   if(value.error!=='ORDER_PAGE_UNAVAILABLE')fail('ORDER_PAGE_UNAVAILABLE');
   await this.#wait(ctx);
  }
 }

 async #cartAfter(ctx,id,account,expected,sku,priorQuantity){
  const stage=this.#stage(ctx,PAGE_MS);
  for(;;){
   const observed=await this.#inspect(stage,id),s=observed.snapshot;
   if(s.account!==account)fail('ORDER_ACCOUNT_CHANGED');
   if(hasCounts(s,expected))return observed;
   if(!hasCounts(s,expected,sku,priorQuantity))fail('ORDER_CART_CHANGED');
   await this.#wait(stage);
  }
 }

 async #reloadCart(ctx,id,delay=0){
  if(delay)await this.#wait(ctx,delay);
  await this.#ready(ctx,id,this.#settings.cart);
  await this.#bounded(ctx,()=>this.#api.tabs.reload(id));
 }

 async #offerAfter(ctx,id,prior,{sku,proof,market,delta=1}){
  const stage=this.#stage(ctx,PAGE_MS);
  const increment=!proof,previousLines=prior.snapshot.lines;
  let staleDocument=market?prior.documentId:undefined,retried=false;
  if(increment){
   // The increment button can update its own document optimistically. Only a
   // new document can confirm the quantity before another mutation or review.
   staleDocument=prior.documentId;
   await this.#reloadCart(stage,id,800);
  }
  for(;;){
   const observed=await this.#inspect(stage,id),{lines,account}=observed.snapshot;
   if(account!==prior.snapshot.account)fail('ORDER_ACCOUNT_CHANGED');
   if(!sameExternal(observed.snapshot,prior.snapshot))fail('ORDER_CART_CHANGED');
   if(observed.documentId===staleDocument){await this.#wait(stage);continue;}
   let changed=false;
   for(const item of previousLines){
    const line=lines.find(line=>line.sku===item.sku);
    if(increment&&sku===item.sku&&(item.quantity+delta===0?!line:sameOfferLine(line,item,delta)))changed=true;
    else if(!sameOfferLine(line,item))fail('ORDER_CART_CHANGED');
   }
   if(increment){
    const removed=changed&&!lines.some(line=>line.sku===sku);
    if(lines.length!==previousLines.length-Number(removed))fail('ORDER_CART_CHANGED');
    if(changed)return observed;
   }else if(lines.length!==previousLines.length){
    if(lines.length!==previousLines.length+1)fail('ORDER_CART_CHANGED');
    const added=lines.find(line=>!previousLines.some(item=>item.sku===line.sku));
    if(!added||!matchesAdded(added,sku,proof,this.#store))fail('ORDER_CART_CHANGED');
    return {...observed,sku:added.sku};
   }
   if(!retried){
    // A newly loaded cart can still show the previously verified quantities.
    await this.#reloadCart(stage,id,800);
    staleDocument=observed.documentId;retried=true;
   }else await this.#wait(stage);
  }
 }

 async #click(ctx,id,url,doc,command,claim,onDispatch,freshCart){
  if(this.#store==='ozon_fresh'&&command.op==='add'&&!freshCart)fail('ORDER_CART_CHANGED');
  const stage=this.#stage(ctx,CLICK_MS);
  await this.#permitted(stage);
  await this.#ready(stage,id,url);
  await claim(stage.deadline);
  await this.#ready(stage,id,url);
  if(freshCart){
   const {cartOwner:owner,prior}=freshCart,cartStage={...stage,owner};
   // A separate tab keeps the PDP ready while a new cart document proves
   // exact rows, offers and prices after navigation, just before dispatch.
   await this.#inspect(cartStage,owner.id,prior.documentId);
   await this.#reloadCart(cartStage,owner.id);
   for(;;){
    const current=await this.#inspect(cartStage,owner.id);
    if(current.snapshot.account!==prior.snapshot.account)fail('ORDER_ACCOUNT_CHANGED');
    if(canonical(current.snapshot)!==canonical(prior.snapshot))fail('ORDER_CART_CHANGED');
    if(current.documentId!==prior.documentId)break;
    await this.#wait(cartStage);
   }
   this.#check(cartStage);
  }
  const target=doc?{tabId:id,documentIds:[doc]}:{tabId:id,frameIds:[0]};
  const ack=await this.#script(stage,target,{...command,notAfter:stage.deadline},onDispatch);
  if(ack.value.clicked===false){
   onDispatch(false);
   if(this.#settings.product&&ack.value.error==='ORDER_LIMIT_EXCEEDED')fail('ORDER_LIMIT_EXCEEDED');
   if(this.#store==='ozon_fresh'&&ack.value.error==='ORDER_ACCOUNT_CHANGED')fail('ORDER_ACCOUNT_CHANGED');
  }
  if(ack.value.error||ack.value.clicked!==true)fail('ORDER_PAGE_UNAVAILABLE');
  return ack.value;
 }

 async #freshAdd(ctx,cartOwner,url,command,prior,claim,dispatch){
  const owner={},pdp={...ctx,owner};
  let possible=false;
  const track=(value=true)=>{possible=value;dispatch(value);};
  try{
   const stage=this.#stage(pdp,PAGE_MS);
   await this.#newTab(stage,owner,url);
   const tab=await this.#ready(stage,owner.id,url,{redirect:true});
   owner.url=tab.url;
   const proof=await this.#click(pdp,owner.id,tab.url,null,{...command,url:tab.url,account:prior.snapshot.account},
    claim,track,{cartOwner,prior});
   possible=false;
   return proof;
  }finally{
   owner.finished=true;
   try{if(!possible)await this.#close(owner);}finally{owner.detach?.();}
  }
 }

 async variants(url,{signal,variant_id}={}){
  if(this.#store==='ozon_fresh')fail('ORDER_INVALID_ACTION');
  const sku=productId(this.#settings.product,url);
  if(!sku||variant_id!==undefined&&!validOption(this.#store,variant_id,sku))fail('INVALID_ORDER_LINES');
  const target=optionURL(this.#store,url,variant_id);
  return this.#exclusive(async active=>{
   this.#options.delete(url);
   const owner={},ctx={owner,active,signal,deadline:this.#clock()+PAGE_MS};
   try{
    await this.#permitted(ctx);await this.#newTab(ctx,owner,target);
    const tab=await this.#ready(ctx,owner.id,target,{redirect:true});
    owner.url=tab.url;
    const {value}=await this.#script(ctx,{tabId:owner.id,frameIds:[0]},{
     op:'variants',url:this.#store==='ozon'?tab.url.split('?')[0]:url,sku,variant_id,notAfter:ctx.deadline});
    if(!Array.isArray(value.variants)||value.variants.length>40)fail('ORDER_PAGE_UNAVAILABLE');
    const ids=new Set();
    const variants=value.variants.map(option=>{
     const alternative=this.#store==='ozon'&&skuText(option?.id)&&option.id!==sku;
     if(!plain(option)||!(alternative||validOption(this.#store,option.id,sku))||ids.has(option.id)||
      !text(option.label,120)||!option.label.trim()||/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(option.label))fail('ORDER_PAGE_UNAVAILABLE');
     ids.add(option.id);
     if(alternative){
      if(productId(this.#settings.product,option.url)!==option.id||option.url.length>1024)fail('ORDER_PAGE_UNAVAILABLE');
      return {id:option.id,label:option.label,url:option.url};
     }
     return {id:option.id,label:option.label};
    });
    if(value.selected_id!==null&&!ids.has(value.selected_id))fail('ORDER_PAGE_UNAVAILABLE');
    if(variant_id&&value.selected_id!==variant_id||this.#store==='ozon'&&value.selected_id!==sku)fail('VARIANT_REFERENCE_EXPIRED');
    // AliExpress may append the active offer during hydration.
    const final=await this.#ready(ctx,owner.id,target,{wait:false,redirect:true});
    if(final.url!==tab.url&&(this.#store!=='aliexpress'||final.url!==optionURL(this.#store,url,value.selected_id)))
     fail('ORDER_PAGE_UNAVAILABLE');
    owner.url=final.url;
    if(this.#options.size>=40)this.#options.delete(this.#options.keys().next().value);
    this.#options.set(url,{ids,expires:this.#clock()+600_000,session:this.#connection()});
    return {store:this.#store,url,sku,variants,selected_id:value.selected_id,complete:false,stock_verified:false};
   }finally{
    owner.finished=true;
    try{await this.#close(owner);}finally{owner.detach?.();}
   }
  });
 }

 #checkOption(url,id){
  if(!id)return;
  const options=this.#options.get(url);
  if(!options?.ids.has(id)||options.expires<=this.#clock()||options.session!==this.#connection())fail('VARIANT_REFERENCE_EXPIRED');
 }

 // No write consent is required for a local preview. A connection may
 // consume only the identical snapshot explicitly approved in Chrome.
 async #readCart(active,signal){
  const owner={},ctx={owner,active,signal,deadline:this.#clock()+PAGE_MS};
  try{
   await this.#permitted(ctx);await this.#newTab(ctx,owner);
   const {snapshot}=await this.#inspect(ctx,owner.id,undefined,true);
   if(!snapshot.empty&&!snapshot.quote)fail('ORDER_QUOTE_UNAVAILABLE');
   return snapshot;
  }finally{
   owner.finished=true;
   try{await this.#close(owner);}finally{owner.detach?.();}
  }
 }

 #sharing(){
  const {shares}=this.#settings,share=shares.get(this.#local);
  if(share?.service!==this)return null;
  if(share.session===this.#connection()&&this.#clock()<share.expires)return share;
  shares.delete(this.#local);
  return null;
 }

 #revokeShare(){
  const {operations,shares}=this.#settings;
  shares.delete(this.#local);
  const active=operations.get(this.#local);
  if(active?.cartRead)active.revoked=true;
  return active;
 }

 #shareKey(snapshot){
  // Grocery fingerprints also bind the private delivery context without retaining it in the view.
  return this.#settings.product?baselineKey(snapshot):reviewKey(snapshot);
 }

 async #preview(active){
  const {shares,product}=this.#settings;
  shares.delete(this.#local);
  const session=this.#connection(),snapshot=await this.#readCart(active);
  const {empty,lines}=snapshot;
  const view={store:this.#store,empty,scope:this.#store==='wildberries'?'main_shop':'cart',
   items:lines.map(({sku,title,quantity,unit_minor,line_minor,amount})=>({sku,title,quantity,unit_minor,line_minor,
    ...(amount===undefined?{}:{amount})})),
   currency:'RUB',...cartPrices(snapshot,!product),checkout_verified:false,stock_verified:false};
  const key=await this.#shareKey(snapshot);
  if(active.revoked||session!==this.#connection())fail('STOPPED');
  shares.set(this.#local,{service:this,session,key,view,nonce:crypto.randomUUID(),expires:this.#clock()+TTL,approved:false});
 }

 async readCart({signal,max_total_minor}={}){
  if(this.#store==='ozon_fresh')fail('ORDER_INVALID_ACTION');
  return this.#exclusive(async active=>{
   if(active.revoked)fail('STOPPED');
   const share=this.#sharing();
   if(!share?.approved||!share.session)fail('CART_SHARE_REQUIRED');
   this.#settings.shares.delete(this.#local);
   const snapshot=await this.#readCart(active,signal);
   const key=await this.#shareKey(snapshot);
   this.#check({active,signal,deadline:share.expires});
   if(share.session!==this.#connection()||share.key!==key)fail('ORDER_CART_CHANGED');
   const view=share.view,total=view.total_with_delivery_minor;
   return max_total_minor===undefined?view:{...view,within_budget:total===null?null:total<=max_total_minor};
  },{cartRead:true});
 }

 async prepare(lines,{signal}={}){
  this.#revokeShare();
  const {cart,product}=this.#settings,market=!!product,lavka=this.#store==='lavka',fresh=this.#store==='ozon_fresh';
  const requested=requestedLines(lines,this.#store);
  return this.#exclusive(async active=>{
   let guard=await this.#stored();
   if(guard.pending)fail(['preparing','submitting','unknown'].includes(guard.pending.phase)?'ORDER_OUTCOME_UNKNOWN':'ORDER_PENDING');
   if(!guard.limit_minor)fail('ORDER_DISABLED');
   await this.#checkOzonPeer();
   for(const {url,variant_id} of requested.values())this.#checkOption(url,variant_id);
   const owner={},ctx={active,signal,owner,deadline:this.#clock()+PREPARE_MS};
   let guarded=false,dirty=false,unconfirmed=false;
   const claim=async notAfter=>{guard=await this.#transition(guard,'preparing',notAfter);};
   const dispatch=(possible=true)=>{unconfirmed=possible;};
   active.phase='preparing';active.limit_minor=guard.limit_minor;active.baseline=guard.baseline;
   try{
    await this.#permitted(ctx);await this.#newTab(this.#stage(ctx,PAGE_MS),owner);
    let observed=await this.#inspect(this.#stage(ctx,PAGE_MS),owner.id);
    const account=observed.snapshot.account;
    if(await accountKey(this.#store,account)!==guard.account)fail('ORDER_ACCOUNT_CHANGED');
    const initial=observed.snapshot;
    if(guard.baseline){
     if(await baselineKey(initial)!==guard.baseline)fail('ORDER_CART_CHANGED');
     if(!initial.empty)checkout(initial,guard.limit_minor);
    }else if(!initial.empty||initial.external!==undefined)fail('ORDER_CART_NOT_EMPTY');
    const counts=new Map();
    let previousQuantity=0;
    for(const {sku,quantity} of initial.lines){counts.set(sku,quantity);previousQuantity+=quantity;}
    let finalQuantity=previousQuantity;
    if(counts.size+requested.size>MAX_LINES)fail('ORDER_CART_CHANGED');
    for(const {sku,quantity} of requested.values()){
     if(counts.has(sku)||(finalQuantity+=quantity)>MAX_QUANTITY)fail('ORDER_CART_CHANGED');
    }
    const nonce=crypto.randomUUID(),id=await addressDigest(nonce);
    this.#check(ctx);
    await this.#saveSession({id,nonce,review:null});
    guard={...guard,pending:{id,phase:'preparing',review:null,notAfter:0}};
    await this.#save(guard);guarded=true;
    for(const {url,sku:slug,quantity,variant_id,delivery_schema} of requested.values()){
     let sku=slug;
     if(counts.has(lavka?sku.toLowerCase():sku))fail('ORDER_CART_CHANGED');
     for(let n=0;n<quantity;n++){
      const prior=observed;
      let proof,budget;
      if(market){
       // Recheck the budget and all existing offers in the same cart document before each write.
       if(!fresh||n>0){
        const {snapshot}=await this.#inspect(this.#stage(ctx,PAGE_MS),owner.id,prior.documentId);
        if(snapshot.account!==account)fail('ORDER_ACCOUNT_CHANGED');
        if(canonical(snapshot)!==canonical(prior.snapshot))fail('ORDER_CART_CHANGED');
       }
       if(!prior.snapshot.empty&&!prior.snapshot.quote)fail('ORDER_QUOTE_UNAVAILABLE');
       const remaining_minor=guard.limit_minor-(prior.snapshot.quote?.total_minor??0);
       if(remaining_minor<=0||n>0&&prior.snapshot.lines.find(line=>line.sku===sku).unit_minor>remaining_minor)fail('ORDER_LIMIT_EXCEEDED');
       budget={remaining_minor};
      }
      if(n===0){
       if(fresh){
        proof=await this.#freshAdd(ctx,owner,url,{op:'add',sku,quantity:1,previousQuantity,
         delivery_schema,requestedQuantity:quantity,...budget},prior,claim,dispatch);
       }else{
        const settled=await this.#navigate(ctx,owner,optionURL(this.#store,url,variant_id));
        this.#checkOption(url,variant_id);
        proof=await this.#click(ctx,owner.id,settled,null,{op:'add',account,sku,quantity:1,...(variant_id?{variant_id}:{}),
         url:this.#store==='ozon'?settled.split('?')[0]:url,previousQuantity,
         ...(market?{previousLines:prior.snapshot.lines.length}:{}),...budget,...externalFields(prior.snapshot)},claim,dispatch);
       }
       if(lavka&&(!text(proof.title,400)||!amount(proof.unit_minor)||!text(proof.amount,160))||
        market&&(!text(proof.title,400)||!positive(proof.unit_minor)||!variantText(proof.variant)))fail('ORDER_PAGE_UNAVAILABLE');
       if(variant_id&&proof.variant!==variant_id||fresh&&proof.variant!==delivery_schema)fail('ORDER_CART_CHANGED');
       if(market&&proof.unit_minor*(fresh?quantity:1)>budget.remaining_minor)fail('ORDER_LIMIT_EXCEEDED');
       if(fresh)await this.#reloadCart(this.#stage(ctx,PAGE_MS),owner.id);
       else await this.#navigate(ctx,owner,cart);
      }else{
       await this.#click(ctx,owner.id,cart,prior.documentId,{op:'increment',account,
        sku,fingerprint:prior.snapshot.fingerprint,...(fresh?{delivery_schema}:{}),...budget},claim,dispatch);
      }
      if(lavka||market){
       observed=await this.#offerAfter(ctx,owner.id,prior,{sku,proof,market});
       if(n===0)sku=observed.sku;
      }
      counts.set(sku,n+1);
      if(!lavka&&!market)observed=await this.#cartAfter(ctx,owner.id,account,counts,sku,n);
      dirty=true;unconfirmed=false;previousQuantity++;
     }
    }
    const verified=observed.snapshot.lines;
    const quoteStage=this.#stage(ctx,PAGE_MS);
    while(!observed.snapshot.quote){
     if(this.#clock()+POLL_MS>=quoteStage.deadline)fail('ORDER_QUOTE_UNAVAILABLE');
     await this.#wait(quoteStage);
     observed=await this.#inspect(quoteStage,owner.id);
     if(observed.snapshot.account!==account)fail('ORDER_ACCOUNT_CHANGED');
     if(!sameExternal(observed.snapshot,initial)||!hasCounts(observed.snapshot,counts)||
      (lavka||market)&&!observed.snapshot.lines.every((line,i)=>sameOfferLine(line,verified[i])))fail('ORDER_CART_CHANGED');
    }
    checkout(observed.snapshot,guard.limit_minor);
    const created=this.#clock();
    const record={id,nonce,review:{tabId:owner.id,documentId:observed.documentId,created,expires:created+TTL,
     account:guard.account,limit_minor:guard.limit_minor,snapshot:observed.snapshot,
     ...(guard.baseline?{baseline:guard.baseline,existing:initial.lines.map(line=>line.sku)}:{})}};
    const review=await reviewKey(record);
    this.#check(ctx);
    await this.#saveSession(record);
    this.#check(ctx);
    await this.#save({...guard,pending:{id,phase:'review_required',review,notAfter:0}});
    this.#check(ctx);
    return {state:'review_required',store:this.#store};
   }catch(e){
    if(guarded){
     if(unconfirmed){
      await this.#current(await this.#transition(guard,'unknown',guard.pending.notAfter));
      fail('ORDER_OUTCOME_UNKNOWN');
     }
     if(dirty)await this.#current(await this.#transition(guard,'failed'));
     else{await this.#saveSession(null);await this.#transition(guard,null);}
    }
    throw e;
   }finally{
    owner.finished=true;
    try{if(!dirty&&!unconfirmed)await this.#close(owner);}
    finally{owner.detach?.();}
   }
  });
 }

 // Only the local settings page sees the cart and nonce. An MCP proposal
 // may stage a review, but never reaches a mutation in the store.
 async proposeEdit(sku,quantity,{signal}={}){
  if(!this.#allowsExisting())fail('INVALID_ORDER_LINES');
  this.#revokeShare();
  if(!marketSku(sku)||!amount(quantity)||quantity>MAX_QUANTITY)fail('INVALID_ORDER_LINES');
  return this.#exclusive(async active=>{
   // Never look up a proposed SKU on the MCP path: even a different error
   // for an absent SKU would disclose basket membership.
   const guard=await this.#stored();
   if(guard.pending)fail('ORDER_PENDING');
   if(!guard.baseline)fail('ORDER_DISABLED');
   const nonce=crypto.randomUUID(),id=await addressDigest(nonce);
   const record={nonce,id,proposal:{sku,quantity},baseline:guard.baseline,expires:this.#clock()+TTL};
   const review=await reviewKey(record);
   this.#check({active,signal,deadline:record.expires});
   await this.#saveSession(record);
   await this.#save({...guard,pending:{id,phase:'proposal',notAfter:0,review}});
   return {store:this.#store,state:'confirmation_required'};
  });
 }

 async #reviewCart(ctx,guard,observed,extra){
  const nonce=crypto.randomUUID(),id=await addressDigest(nonce),created=this.#clock();
  const record={id,nonce,review:{tabId:ctx.owner.id,documentId:observed.documentId,created,expires:created+TTL,
   account:guard.account,limit_minor:guard.limit_minor,baseline:guard.baseline,snapshot:observed.snapshot,...extra}};
  const review=await reviewKey(record);
  this.#check(ctx);
  await this.#saveSession(record);
  const next={...guard,pending:{id,phase:'review_required',review,notAfter:0}};
  await this.#save(next);
  return (await this.#current(next)).view;
 }

 async #openCart(active,guard,proposal){
  if(guard.pending&&!proposal)fail('ORDER_PENDING');
  if(!guard.baseline)fail('ORDER_DISABLED');
  const owner={},ctx={active,owner,deadline:this.#clock()+PAGE_MS};
  let keep=false;
  try{
   await this.#permitted(ctx);await this.#newTab(ctx,owner);
   const observed=await this.#inspect(ctx,owner.id),s=observed.snapshot;
   if(await accountKey(this.#store,s.account)!==guard.account)fail('ORDER_ACCOUNT_CHANGED');
   if(await baselineKey(s)!==guard.baseline)fail('ORDER_CART_CHANGED');
   if(s.empty)fail('ORDER_CART_EMPTY');
   checkout(s,guard.limit_minor);
   const edit=proposal?planEdit(s,proposal.sku,proposal.quantity,guard.limit_minor):null;
   const view=await this.#reviewCart(ctx,guard,observed,{edit,existing:s.lines.map(l=>l.sku)});
   keep=true;return view;
  }finally{
   owner.finished=true;
   try{if(!keep)await this.#close(owner);}finally{owner.detach?.();}
  }
 }

 async #applyEdit(active,guard,review){
  await this.#checkOzonPeer();
  const {sku,quantity}=review.edit;
  const owner={id:review.tabId,url:this.#settings.cart};
  const ctx={active,owner,deadline:Math.min(review.expires,this.#clock()+PREPARE_MS)};
  const detach=this.#watch(owner);
  active.phase='preparing';active.limit_minor=guard.limit_minor;active.baseline=guard.baseline;
  let dispatched=false;
  const claim=async until=>{guard=await this.#transition(guard,'preparing',until);};
  try{
   let observed=await this.#fresh(this.#stage(ctx,PAGE_MS),guard,review);
   planEdit(observed.snapshot,sku,quantity,guard.limit_minor);
   for(;;){
    const prior=observed,{snapshot:s}=prior,line=s.lines.find(l=>l.sku===sku);
    // These two shops expose row removal only at one unit.
    const remove=quantity===0&&(line.quantity===1||!['aliexpress','yandex_market'].includes(this.#store));
    const delta=remove?-line.quantity:Math.sign(quantity-line.quantity);
    const op=remove?'remove':delta===1?'increment':'decrement';
    const remaining_minor=guard.limit_minor-s.quote.total_minor;
    if(delta>0&&line.unit_minor>remaining_minor)fail('ORDER_LIMIT_EXCEEDED');
    await this.#click(ctx,owner.id,owner.url,prior.documentId,
     {op,sku,account:s.account,fingerprint:s.fingerprint,remaining_minor},claim,(possible=true)=>{dispatched=possible;});
    observed=await this.#offerAfter(ctx,owner.id,prior,{sku,market:true,delta});
    dispatched=false;
    if(!observed.snapshot.empty)checkout(observed.snapshot,guard.limit_minor);
    if(line.quantity+delta===quantity)break;
   }
   if(observed.snapshot.empty){
    await this.#saveSession(null);
    const next=await this.#transition(guard,null);
    await this.#close(owner);
    return this.#state(next,'idle',{emptied:true});
   }
   return await this.#reviewCart(ctx,guard,observed,{existing:review.existing,edited:true});
  }catch(e){
   if(e?.message==='ORDER_STORAGE_FAILED')throw e;
   const phase=dispatched?'unknown':'failed';
   return (await this.#current(await this.#transition(guard,phase,dispatched?guard.pending.notAfter:0))).view;
  }finally{detach();}
 }

 async #enable(active,guard,limit,allowExisting){
  if(guard.pending)fail(guard.pending.phase==='unknown'?'ORDER_OUTCOME_UNKNOWN':'ORDER_PENDING');
  const owner={},ctx={active,owner,deadline:this.#clock()+PAGE_MS};
  try{
   await this.#permitted(ctx);await this.#newTab(ctx,owner);
   const {snapshot}=await this.#inspect(ctx,owner.id);
   if(this.#store==='ozon_fresh'&&!snapshot.empty)fail('ORDER_CART_NOT_EMPTY');
   const account=await accountKey(this.#store,snapshot.account);
   let baseline;
   if(allowExisting){
    if(!snapshot.empty)checkout(snapshot,limit);
    baseline=await baselineKey(snapshot);
   }
   this.#check(ctx);
   await this.#consent(limit,account,baseline);
   return this.#state({limit_minor:limit,baseline},'idle');
  }finally{
   owner.finished=true;
   try{await this.#close(owner);}finally{owner.detach?.();}
  }
 }

 async #disable(){
  this.#revokeShare();
  const {operations,revocations}=this.#settings;
  if(!this.#local||!this.#session)fail('ORDER_STORAGE_FAILED');
  const inFlight=revocations.get(this.#local);
  if(inFlight)return inFlight;
  const active=operations.get(this.#local);
  if(active)active.revoked=true;
  const revoke=Promise.resolve().then(async()=>{
   if(active)await active.done.catch(()=>{});
   return this.#exclusive(async()=>{
    const guard=await this.#stored();
    const keep=['preparing','submitting','unknown'].includes(guard.pending?.phase);
    const next={...guard,limit_minor:0,account:null,baseline:undefined,pending:keep?guard.pending:null};
    await this.#consent(0);
    if(!next.pending){await this.#saveSession(null);await this.#save(next);}
    return (await this.#current(next)).view;
   },{revocation:true});
  });
  revocations.set(this.#local,revoke);
  try{return await revoke;}finally{revocations.delete(this.#local);}
 }

 async #fresh(ctx,guard,review){
  await this.#permitted(ctx);
  const before=await this.#inspect(ctx,review.tabId);
  const expected=canonical(review.snapshot);
  if(before.documentId!==review.documentId||canonical(before.snapshot)!==expected)fail('ORDER_CART_CHANGED');
  await this.#reloadCart(ctx,review.tabId);
  const lines=canonical(review.snapshot.lines);
  let freshDocument;
  for(;;){
   const after=await this.#inspect(ctx,review.tabId);
   if(!sameExternal(after.snapshot,review.snapshot))fail('ORDER_CART_CHANGED');
   if(!freshDocument&&after.documentId!==before.documentId)freshDocument=after.documentId;
   if(freshDocument){
    if(after.documentId!==freshDocument||after.snapshot.account!==review.snapshot.account||
     canonical(after.snapshot.lines)!==lines)fail('ORDER_CART_CHANGED');
    if(after.snapshot.quote){
     if(canonical(after.snapshot)!==expected||
      await accountKey(this.#store,after.snapshot.account)!==guard.account)fail('ORDER_CART_CHANGED');
     checkout(after.snapshot,guard.limit_minor);return after;
    }
   }
   await this.#wait(ctx);
  }
 }

 async #submit(active,guard,review){
  active.phase='submitting';active.limit_minor=guard.limit_minor;
  const ctx={active,owner:{id:review.tabId},deadline:Math.min(review.expires,this.#clock()+PAGE_MS)};
  let observed;
  try{observed=await this.#fresh(ctx,guard,review);this.#check(ctx);}
  catch{return (await this.#current(await this.#transition(guard,'failed'))).view;}
  let dispatched=false,acknowledged=false;
  const claim=async notAfter=>{guard=await this.#transition(guard,'submitting',notAfter);};
  try{
   await this.#click(ctx,review.tabId,this.#settings.cart,observed.documentId,
    {op:'submit',account:observed.snapshot.account,fingerprint:observed.snapshot.fingerprint},claim,(possible=true)=>{dispatched=possible;});
   acknowledged=true;
  }catch(e){if(e?.message==='ORDER_STORAGE_FAILED')throw e;}
  // A DOM click, even with an acknowledged dispatch, is not a receipt.
  const notAfter=dispatched&&!acknowledged?guard.pending.notAfter:0;
  return (await this.#current(await this.#transition(guard,dispatched?'unknown':'failed',notAfter))).view;
 }

 async #handoff(active,guard,review){
  const owner={id:review.tabId};
  const ctx={active,owner,deadline:Math.min(review.expires,this.#clock()+PAGE_MS)};
  const detach=this.#watch(owner);
  try{
   const fresh=await this.#fresh(ctx,guard,review);
   // Verify the same reloaded document immediately before activating the tab.
   const final=await this.#inspect(ctx,owner.id,fresh.documentId);
   if(canonical(final.snapshot)!==canonical(review.snapshot))fail('ORDER_CART_CHANGED');
   const market=!!this.#settings.product, destination=market?this.#settings.cart:LAVKA_CHECK;
   if(market)await this.#ready(ctx,owner.id,destination,{wait:false});
   const handoff={...ctx,owner:null};
   await this.#bounded(handoff,()=>{
    this.#check(ctx);
    return this.#api.tabs.update(owner.id,market?{active:true}:{url:destination,active:true});
   });
   const tab=await this.#ready(handoff,owner.id,destination);
   if(tab.active!==true)fail('ORDER_PAGE_UNAVAILABLE');
  }catch{return (await this.#current(await this.#transition(guard,'failed'))).view;}
  finally{detach();}
  await this.#saveSession(null);
  return this.#state(await this.#transition(guard,null),'idle',{handed_off:true});
 }

 async control(action,data={}){
  const storeAction=this.#store==='vkusvill'?'order-submit':'order-handoff';
  const cartAction=['cart-preview','cart-share','cart-discard'].includes(action),existing=this.#allowsExisting();
  if(data.store!==undefined&&data.store!==this.#store||cartAction&&this.#store==='ozon_fresh'||
   Object.hasOwn(data,'allow_existing')&&(action!=='order-limit'||!existing||typeof data.allow_existing!=='boolean')||
   !(action===storeAction||cartAction||['order-view','order-limit','order-cancel','order-resolve'].includes(action)||
     existing&&['order-cart','order-check','order-plan','order-apply'].includes(action)))fail('ORDER_INVALID_ACTION');
  if(action===storeAction||['order-check','order-plan','order-apply'].includes(action))this.#revokeShare();
  if(action==='order-limit'){
   if(!amount(data.limit_minor)||data.limit_minor>CAP)fail('INVALID_ORDER_LIMIT');
   if(data.limit_minor===0)return this.#disable();
  }
  if(action==='cart-discard'){
   const active=this.#revokeShare();
   if(active)await active.done.catch(()=>{});
  }
  if(action==='order-view'){
   const active=this.#settings.operations.get(this.#local);
   if(active?.cartRead)return {state:'reading_cart'};
   if(active?.phase)return this.#state(active,active.phase);
  }
  return this.#exclusive(async active=>{
   const current=await this.#current(await this.#stored(),{reconcile:!cartAction});
   const {guard,view,review}=current;
   if(action==='cart-discard')return view;
   if(action==='cart-preview')await this.#preview(active);
   if(action==='cart-share'){
    const share=this.#sharing();
    if(!share?.session||share.approved||data.nonce!==share.nonce)fail('CART_SHARE_REQUIRED');
    share.approved=true;
   }
   if(['order-view','cart-preview','cart-share'].includes(action)){
    const share=this.#sharing();
    return share?{...view,sharing:{...share.view,approved:share.approved,expires:share.expires,
     nonce:share.nonce,connected:!!share.session}}:view;
   }
   if(action==='order-limit')return this.#enable(active,guard,data.limit_minor,data.allow_existing===true);
   if(action==='order-cart')return this.#openCart(active,guard);
   if(!token(data.nonce)||data.nonce!==view.nonce)fail('ORDER_INVALID_NONCE');
   if(view.state==='proposal'){
    if(action==='order-check')return this.#openCart(active,guard,view.proposal);
    if(action!=='order-cancel')fail('ORDER_INVALID_ACTION');
   }else if(action==='order-check')fail('ORDER_INVALID_ACTION');
   if(action==='order-plan'||action==='order-apply'){
    if(!review||!guard.baseline)fail('ORDER_INVALID_ACTION');
    if(action==='order-apply'){
     if(!review.edit||data.sku!==review.edit.sku||data.quantity!==review.edit.quantity)fail('ORDER_INVALID_ACTION');
     return this.#applyEdit(active,guard,review);
    }
    if(review.edit)fail('ORDER_INVALID_ACTION');
    const edit=planEdit(review.snapshot,data.sku,data.quantity,guard.limit_minor);
    const owner={id:review.tabId},ctx={active,owner,deadline:Math.min(review.expires,this.#clock()+PAGE_MS)};
    const detach=this.#watch(owner);
    try{
     const observed=await this.#fresh(ctx,guard,review);
     return await this.#reviewCart(ctx,guard,observed,{edit,existing:review.existing});
    }catch(e){
     if(e?.message==='ORDER_STORAGE_FAILED')throw e;
     return (await this.#current(await this.#transition(guard,'failed'))).view;
    }finally{detach();}
   }
   if(action===storeAction){
    if(view.state==='unknown')fail('ORDER_OUTCOME_UNKNOWN');
    if(view.state==='failed')return view;
    if(review?.edit)fail('ORDER_PENDING');
    return action==='order-handoff'?this.#handoff(active,guard,review):this.#submit(active,guard,review);
   }
   if(action==='order-resolve'?view.state!=='unknown':!['review_required','proposal','failed'].includes(view.state))fail('ORDER_PENDING');
   // An injection may have lost its response while still queued. Do not accept
   // reconciliation until the page-side click deadline has passed.
   if(action==='order-resolve'&&this.#clock()<guard.pending.notAfter)fail('ORDER_BUSY');
   await this.#saveSession(null);const next=await this.#transition(guard,null);
   return this.#state(next,'idle');
  },{cartRead:action==='cart-preview'});
 }
}
