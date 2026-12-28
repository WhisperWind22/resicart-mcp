import {addressDigest} from './address-selection.mjs';
import {orderPage} from './order-page.mjs';
import {fail, permissions, plain, productURL, text} from './schema.mjs';

const STORE='vkusvill', CART='https://vkusvill.ru/cart/';
const GUARD='browserMcpOrderGuard', SESSION='browserMcpOrderReview', CONSENT='browserMcpOrderConsent';
const TTL=120_000, PREPARE_MS=75_000, PAGE_MS=8_000, CLICK_MS=6_000, POLL_MS=150;
const CAP=1_000_000, MAX_LINES=5, MAX_QUANTITY=10;
const operations=new WeakMap(), revocations=new WeakMap();
const localErrors=new Set([
 'INVALID_ORDER_LINES','INVALID_ORDER_LIMIT','ORDER_INVALID_NONCE','ORDER_INVALID_ACTION',
 'ORDER_DISABLED','ORDER_BUSY','ORDER_PENDING','ORDER_OUTCOME_UNKNOWN','ORDER_ACCOUNT_CHANGED',
 'ORDER_CART_NOT_EMPTY','ORDER_CART_CHANGED','ORDER_QUOTE_UNAVAILABLE','ORDER_LIMIT_EXCEEDED',
 'ORDER_PAGE_UNAVAILABLE','ORDER_STORAGE_FAILED','ORDER_TIMEOUT','STORE_PERMISSION_REQUIRED','STOPPED',
]);
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const skuText=v=>typeof v==='string'&&/^[1-9][0-9]{0,15}$/.test(v);
const amount=v=>Number.isSafeInteger(v)&&v>=0;
const tabId=v=>Number.isSafeInteger(v)&&v>=0;
const token=v=>typeof v==='string'&&/^[0-9a-f-]{36}$/.test(v);
const accountKey=account=>addressDigest(STORE+'\0'+account);
// chrome.storage does not guarantee object insertion order. Preserve line array order.
const canonical=value=>JSON.stringify(value,(_,v)=>plain(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const reviewKey=record=>addressDigest(canonical(record));
const emptyGuard=()=>({version:1,store:STORE,pending:null});

function requestedLines(lines){
 if(!Array.isArray(lines)||!lines.length||lines.length>MAX_LINES)fail('INVALID_ORDER_LINES');
 const requested=new Map();let total=0;
 for(const line of lines){
  if(!plain(line)||typeof line.url!=='string'||line.url.length>1024||
   !Number.isSafeInteger(line.quantity)||line.quantity<1||(total+=line.quantity)>MAX_QUANTITY)fail('INVALID_ORDER_LINES');
  let url;try{url=productURL(STORE,line.url);}catch{fail('INVALID_ORDER_LINES');}
  const sku=new URL(url).pathname.match(/-([0-9]+)\/?$/)?.[1];
  if(!skuText(sku)||requested.has(sku))fail('INVALID_ORDER_LINES');
  requested.set(sku,{url,sku,quantity:line.quantity});
 }
 return requested;
}

function guardShape(guard){
 if(!plain(guard)||guard.version!==1||guard.store!==STORE)return false;
 const p=guard.pending;
 return p===null||plain(p)&&hex(p.id)&&['preparing','review_required','submitting','failed','unknown'].includes(p.phase)&&
  amount(p.notAfter)&&(p.phase==='review_required'?hex(p.review)&&p.notAfter===0:p.review===null);
}

function readSnapshot(result){
 if(!plain(result)||!hex(result.account)||!hex(result.fingerprint)||typeof result.empty!=='boolean'||
  !Array.isArray(result.lines)||result.empty!==(result.lines.length===0))fail('ORDER_PAGE_UNAVAILABLE');
 if(result.lines.length>MAX_LINES)fail('ORDER_CART_CHANGED');
 const seen=new Set();let total=0;
 const lines=result.lines.map(line=>{
  if(!plain(line)||!skuText(line.sku)||seen.has(line.sku)||!text(line.title,400)||
   !Number.isSafeInteger(line.quantity)||line.quantity<1||!amount(line.unit_minor)||!amount(line.line_minor))fail('ORDER_PAGE_UNAVAILABLE');
  seen.add(line.sku);total+=line.quantity;
  return {sku:line.sku,title:line.title,quantity:line.quantity,unit_minor:line.unit_minor,line_minor:line.line_minor};
 }).sort((a,b)=>a.sku<b.sku?-1:1);
 if(total>MAX_QUANTITY)fail('ORDER_CART_CHANGED');
 const q=result.quote;
 let quote=null;
 if(plain(q)&&amount(q.total_minor)&&amount(q.delivery_minor)&&amount(q.packaging_minor)&&
  text(q.address,500)&&text(q.slot,300)&&text(q.payment,160)&&text(q.seller,300)){
  quote={total_minor:q.total_minor,delivery_minor:q.delivery_minor,packaging_minor:q.packaging_minor,
   address:q.address,slot:q.slot,payment:q.payment,seller:q.seller};
 }
 return {account:result.account,fingerprint:result.fingerprint,empty:result.empty,lines,quote};
}

function hasCounts(snapshot,expected,priorSku,priorQuantity){
 return snapshot.lines.length===expected.size-(priorQuantity===0?1:0)&&
  snapshot.lines.every(line=>(line.sku===priorSku?priorQuantity:expected.get(line.sku))===line.quantity);
}

function checkout(snapshot,limit){
 if(!snapshot.quote)fail('ORDER_QUOTE_UNAVAILABLE');
 if(snapshot.quote.total_minor>limit)fail('ORDER_LIMIT_EXCEEDED');
}

export class OrderService{
 #api;#local;#session;#clock;
 constructor(api,{clock=()=>Date.now()}={}){
  this.#api=api;this.#local=api.storage?.local;this.#session=api.storage?.session;this.#clock=clock;
 }

 async #stored(){
  try{
   await this.#local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
   const saved=await this.#local.get(GUARD);
   if(!plain(saved))fail('ORDER_STORAGE_FAILED');
   const guard=Object.hasOwn(saved,GUARD)?saved[GUARD]:emptyGuard();
   if(!guardShape(guard))fail('ORDER_STORAGE_FAILED');
   const consent=(await this.#session.get(CONSENT))[CONSENT];
   if(consent===undefined)return {...guard,limit_minor:0,account:null};
   if(plain(consent)&&consent.store===STORE&&amount(consent.limit_minor)&&consent.limit_minor>0&&
    consent.limit_minor<=CAP&&hex(consent.account)){
    return {...guard,limit_minor:consent.limit_minor,account:consent.account};
   }
  }catch{}
  fail('ORDER_STORAGE_FAILED');
 }

 async #save(guard){
  try{await this.#local.set({[GUARD]:{version:1,store:STORE,pending:guard.pending}});}
  catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #consent(limit_minor,account=null){
  try{
   if(limit_minor)await this.#session.set({[CONSENT]:{store:STORE,limit_minor,account}});
   else await this.#session.remove(CONSENT);
  }catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #readSession(){
  try{return (await this.#session.get(SESSION))[SESSION];}catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #saveSession(record){
  try{
   if(record)await this.#session.set({[SESSION]:record});
   else await this.#session.remove(SESSION);
  }catch{fail('ORDER_STORAGE_FAILED');}
 }

 async #transition(guard,phase,notAfter=0){
  const next={...guard,pending:phase?{id:guard.pending.id,phase,review:null,notAfter}:null};
  await this.#save(next);return next;
 }

 #state(guard,phase,extra={}){return {state:phase,limit_minor:guard.limit_minor,...extra};}

 async #current(guard){
  let phase=guard.pending?.phase;
  if(!phase)return {guard,view:this.#state(guard,'idle')};
  const stored=await this.#readSession();
  const sameToken=stored?.id===guard.pending.id&&token(stored.nonce);
  if(phase==='review_required'){
   const review=stored?.review, now=this.#clock();
   if(guard.limit_minor>0&&sameToken&&plain(review)&&review.limit_minor===guard.limit_minor&&
    review.account===guard.account&&amount(review.created)&&review.created<=now&&
    review.expires===review.created+TTL&&now<review.expires&&
    await reviewKey(stored)===guard.pending.review&&this.#clock()<review.expires){
    return {guard,review,view:this.#state(guard,phase,{lines:review.snapshot.lines,quote:review.snapshot.quote,
     nonce:stored.nonce,expires:review.expires})};
   }
   phase='failed';guard=await this.#transition(guard,phase);
  }else if(phase==='preparing'||phase==='submitting'){
   // These phases must be persisted before calling executeScript. With no in-flight
   // operation in this worker we cannot distinguish a crash before or after click.
   phase='unknown';guard=await this.#transition(guard,phase,guard.pending.notAfter);
  }
  const nonce=sameToken?stored.nonce:crypto.randomUUID();
  if(!sameToken||stored.review!==null)await this.#saveSession({id:guard.pending.id,nonce,review:null});
  return {guard,view:this.#state(guard,phase,{nonce})};
 }

 async #exclusive(work,{revocation=false}={}){
  if(!this.#local||!this.#session)fail('ORDER_STORAGE_FAILED');
  if(operations.has(this.#local)||!revocation&&revocations.has(this.#local))fail('ORDER_BUSY');
  const active={phase:null,limit_minor:0,revoked:false,done:null};
  operations.set(this.#local,active);
  active.done=Promise.resolve().then(()=>work(active));
  try{return await active.done;}catch(e){fail(localErrors.has(e?.message)?e.message:'ORDER_PAGE_UNAVAILABLE');}
  finally{operations.delete(this.#local);}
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
 async #wait(ctx){await this.#bounded(ctx,()=>new Promise(resolve=>setTimeout(resolve,Math.min(POLL_MS,ctx.deadline-this.#clock()))));}

 async #permitted(ctx){
  if(this.#api.extension?.inIncognitoContext||!await this.#bounded(ctx,()=>this.#api.permissions.contains(permissions([STORE]))))fail('STORE_PERMISSION_REQUIRED');
 }

 async #ready(ctx,id,url){
  for(;;){
   const tab=await this.#bounded(ctx,()=>this.#api.tabs.get(id));
   if(tab?.id!==id||tab.incognito!==false||ctx.owner&&tab.active)fail('ORDER_PAGE_UNAVAILABLE');
   if(tab.status==='complete'&&!tab.pendingUrl){if(tab.url!==url)fail('ORDER_PAGE_UNAVAILABLE');return tab;}
   await this.#wait(ctx);
  }
 }

 async #newTab(ctx,owner){
  const activation=info=>{if(owner.id===info.tabId)owner.activated=true;};
  owner.detach=()=>this.#api.tabs.onActivated?.removeListener(activation);
  this.#api.tabs.onActivated?.addListener(activation);
  await this.#bounded(ctx,async()=>{
   const tab=await this.#api.tabs.create({url:CART,active:false});
   if(!tabId(tab?.id))fail('ORDER_PAGE_UNAVAILABLE');
   owner.id=tab.id;owner.url=CART;owner.activated||=tab.active===true;
   if(owner.finished)await this.#close(owner);
  });
 }

 async #close(owner){
  if(owner.id===undefined||owner.activated)return;
  const ctx={active:{},deadline:this.#clock()+1000};
  try{
   const tab=await this.#bounded(ctx,()=>this.#api.tabs.get(owner.id));
   if(tab?.id===owner.id&&tab.incognito===false&&tab.active===false&&!owner.activated&&
    tab.pinned===false&&tab.status==='complete'&&!tab.pendingUrl&&tab.url===owner.url){
    await this.#bounded(ctx,()=>this.#api.tabs.remove(owner.id));
   }
  }catch{}
 }

 async #navigate(ctx,owner,url){
  const stage=this.#stage(ctx,PAGE_MS);
  await this.#ready(stage,owner.id,owner.url);
  await this.#bounded(stage,()=>{owner.url=url;return this.#api.tabs.update(owner.id,{url});});
  await this.#ready(stage,owner.id,url);
 }

 async #script(ctx,target,command,onDispatch){
  const results=await this.#bounded(ctx,()=>{
   onDispatch?.();
   return this.#api.scripting.executeScript({target,world:'ISOLATED',func:orderPage,args:[command]});
  });
  const result=results?.[0];
  if(!Array.isArray(results)||results.length!==1||result?.frameId!==0||!text(result.documentId,128)||
   target.documentIds&&result.documentId!==target.documentIds[0]||!plain(result.result))fail('ORDER_PAGE_UNAVAILABLE');
  return {documentId:result.documentId,value:result.result};
 }

 async #inspect(ctx,id){
  for(;;){
   await this.#ready(ctx,id,CART);
   const {documentId,value}=await this.#script(ctx,{tabId:id,frameIds:[0]},{op:'inspect'});
   if(!value.error)return {documentId,snapshot:readSnapshot(value)};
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

 async #click(ctx,id,url,doc,command,claim,onDispatch){
  const stage=this.#stage(ctx,CLICK_MS);
  await this.#permitted(stage);
  await this.#ready(stage,id,url);
  await claim(stage.deadline);
  await this.#ready(stage,id,url);
  const target=doc?{tabId:id,documentIds:[doc]}:{tabId:id,frameIds:[0]};
  const ack=await this.#script(stage,target,{...command,notAfter:stage.deadline},onDispatch);
  if(ack.value.clicked===false)onDispatch(false);
  if(ack.value.error||ack.value.clicked!==true)fail('ORDER_PAGE_UNAVAILABLE');
 }

 async prepare(lines,{signal}={}){
  const requested=requestedLines(lines);
  return this.#exclusive(async active=>{
   let guard=await this.#stored();
   if(guard.pending)fail(['preparing','submitting','unknown'].includes(guard.pending.phase)?'ORDER_OUTCOME_UNKNOWN':'ORDER_PENDING');
   if(!guard.limit_minor)fail('ORDER_DISABLED');
   const owner={},ctx={active,signal,owner,deadline:this.#clock()+PREPARE_MS};
   let guarded=false,dirty=false,unconfirmed=false;
   const claim=async notAfter=>{guard=await this.#transition(guard,'preparing',notAfter);};
   const dispatch=(possible=true)=>{unconfirmed=possible;};
   active.phase='preparing';active.limit_minor=guard.limit_minor;
   try{
    await this.#permitted(ctx);await this.#newTab(this.#stage(ctx,PAGE_MS),owner);
    let observed=await this.#inspect(this.#stage(ctx,PAGE_MS),owner.id);
    const account=observed.snapshot.account;
    if(await accountKey(account)!==guard.account)fail('ORDER_ACCOUNT_CHANGED');
    if(!observed.snapshot.empty)fail('ORDER_CART_NOT_EMPTY');
    const nonce=crypto.randomUUID(),id=await addressDigest(nonce);
    this.#check(ctx);
    await this.#saveSession({id,nonce,review:null});
    guard={...guard,pending:{id,phase:'preparing',review:null,notAfter:0}};
    await this.#save(guard);guarded=true;
    const counts=new Map();let previousQuantity=0;
    for(const {url,sku,quantity} of requested.values()){
     for(let n=0;n<quantity;n++){
       if(n===0){
        await this.#navigate(ctx,owner,url);
        await this.#click(ctx,owner.id,url,null,{op:'add',account,sku,quantity:1,url,previousQuantity},claim,dispatch);
        await this.#navigate(ctx,owner,CART);
       }else{
        await this.#click(ctx,owner.id,CART,observed.documentId,{op:'increment',account,sku,fingerprint:observed.snapshot.fingerprint},claim,dispatch);
       }
       counts.set(sku,n+1);
       observed=await this.#cartAfter(ctx,owner.id,account,counts,sku,n);
       dirty=true;unconfirmed=false;previousQuantity++;
      }
     }
    const quoteStage=this.#stage(ctx,PAGE_MS);
    while(!observed.snapshot.quote){
     if(this.#clock()+POLL_MS>=quoteStage.deadline)fail('ORDER_QUOTE_UNAVAILABLE');
     await this.#wait(quoteStage);
     observed=await this.#inspect(quoteStage,owner.id);
     if(observed.snapshot.account!==account)fail('ORDER_ACCOUNT_CHANGED');
     if(!hasCounts(observed.snapshot,counts))fail('ORDER_CART_CHANGED');
    }
    checkout(observed.snapshot,guard.limit_minor);
    const created=this.#clock();
    const record={id,nonce,review:{tabId:owner.id,documentId:observed.documentId,created,expires:created+TTL,
     account:guard.account,limit_minor:guard.limit_minor,snapshot:observed.snapshot}};
    const review=await reviewKey(record);
    this.#check(ctx);
    await this.#saveSession(record);
    this.#check(ctx);
    await this.#save({...guard,pending:{id,phase:'review_required',review,notAfter:0}});
    this.#check(ctx);
    return {state:'review_required',store:STORE};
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

 async #enable(active,guard,limit){
  if(guard.pending)fail(guard.pending.phase==='unknown'?'ORDER_OUTCOME_UNKNOWN':'ORDER_PENDING');
  const owner={},ctx={active,owner,deadline:this.#clock()+PAGE_MS};
  try{
   await this.#permitted(ctx);await this.#newTab(ctx,owner);
   const {snapshot}=await this.#inspect(ctx,owner.id);
   const account=await accountKey(snapshot.account);
   this.#check(ctx);
   await this.#consent(limit,account);
   return this.#state({limit_minor:limit},'idle');
  }finally{
   owner.finished=true;
   try{await this.#close(owner);}finally{owner.detach?.();}
  }
 }

 async #disable(){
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
    const next={...guard,limit_minor:0,account:null,pending:keep?guard.pending:null};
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
  await this.#ready(ctx,review.tabId,CART);
  await this.#bounded(ctx,()=>this.#api.tabs.reload(review.tabId));
  const lines=canonical(review.snapshot.lines);
  let freshDocument;
  for(;;){
   const after=await this.#inspect(ctx,review.tabId);
   if(!freshDocument&&after.documentId!==before.documentId)freshDocument=after.documentId;
   if(freshDocument){
    if(after.documentId!==freshDocument||after.snapshot.account!==review.snapshot.account||
     canonical(after.snapshot.lines)!==lines)fail('ORDER_CART_CHANGED');
    if(after.snapshot.quote){
     if(canonical(after.snapshot)!==expected||
      await accountKey(after.snapshot.account)!==guard.account)fail('ORDER_CART_CHANGED');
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
   await this.#click(ctx,review.tabId,CART,observed.documentId,
    {op:'submit',account:observed.snapshot.account,fingerprint:observed.snapshot.fingerprint},claim,(possible=true)=>{dispatched=possible;});
   acknowledged=true;
  }catch(e){if(e?.message==='ORDER_STORAGE_FAILED')throw e;}
  // A DOM click, even with an acknowledged dispatch, is not a receipt.
  const notAfter=dispatched&&!acknowledged?guard.pending.notAfter:0;
  return (await this.#current(await this.#transition(guard,dispatched?'unknown':'failed',notAfter))).view;
 }

 async control(action,data={}){
  if(action==='order-limit'){
   if(!amount(data.limit_minor)||data.limit_minor>CAP)fail('INVALID_ORDER_LIMIT');
   if(data.limit_minor===0)return this.#disable();
  }
  if(action==='order-view'){
   const active=operations.get(this.#local);
   if(active?.phase)return {state:active.phase,limit_minor:active.limit_minor};
  }
  return this.#exclusive(async active=>{
   const current=await this.#current(await this.#stored());
   const {guard,view,review}=current;
   if(action==='order-view')return view;
   if(action==='order-limit')return this.#enable(active,guard,data.limit_minor);
   if(!['order-submit','order-cancel','order-resolve'].includes(action))fail('ORDER_INVALID_ACTION');
   if(!token(data.nonce)||data.nonce!==view.nonce)fail('ORDER_INVALID_NONCE');
   if(action==='order-submit'){
    if(view.state==='unknown')fail('ORDER_OUTCOME_UNKNOWN');
    if(view.state==='failed')return view;
    return this.#submit(active,guard,review);
   }
   if(action==='order-resolve'?view.state!=='unknown':view.state!=='review_required'&&view.state!=='failed')fail('ORDER_PENDING');
   // An injection may have lost its response while still queued. Do not accept
   // reconciliation until the page-side click deadline has passed.
   if(action==='order-resolve'&&this.#clock()<guard.pending.notAfter)fail('ORDER_BUSY');
   await this.#saveSession(null);const next=await this.#transition(guard,null);
   return this.#state(next,'idle');
  });
 }
}
