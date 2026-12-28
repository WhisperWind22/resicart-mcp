import {catalogURL,selected,text,plain,fail,CODES} from './schema.mjs';
import {readPage} from './page-reader.mjs';
import {addressDigest,addressOperation,addressQuery,addressUI,canonicalDeliveryBuilding,matchDeliveryBuilding} from './address-selection.mjs';
import {abort,pageClass} from './browser-observations.mjs';

export async function checkDeliverySnapshot(adapter,id,before,documentId,signal,code){
  if(!adapter.deliveryObserved.has(id))return;
  abort(signal);await adapter.permitted(id);
  const values=await adapter.api.scripting.executeScript({target:{tabId:before.id,frameIds:[0]},world:'ISOLATED',func:readPage,args:[{store:id,kind:'delivery',expectedURL:before.url}]});
  abort(signal);if(adapter.closed)fail('STOPPED');await adapter.permitted(id);
  const frame=values?.find(x=>x.frameId===0),after=await adapter.tab(id),result=frame?.result;
  if(after.id!==before.id||after.url!==before.url||after.pendingUrl||documentId&&frame?.documentId!==documentId)fail(code);
  if(!plain(result)||result.page_url!==before.url)fail('BROWSER_REQUEST_FAILED');
  if(result.error&&result.error!=='DELIVERY_NOT_OBSERVED')fail(CODES.has(result.error)?result.error:'BROWSER_REQUEST_FAILED');
  const context=adapter.observeDeliveryResult(id,result,before.url);if(!context)fail('BROWSER_REQUEST_FAILED');
  if(context.changed)fail(code);
 }
export async function inspectDeliveryAddress(adapter,id,{before,frame,label,expected,signal,deadline}){
  const unknown={status:'unverified',scope:'building',source:null};
  const match=observed=>expected===undefined?'selected':matchDeliveryBuilding(expected,observed);
  if(id==='lavka'&&canonicalDeliveryBuilding(label)){
   return {status:expected===undefined?'displayed':match(label),scope:'building',source:'visible_delivery_label'};
  }
  const named=id==='lavka'&&expected!==undefined&&text(label,60);
  if(!named&&!['ozon','ozon_fresh'].includes(id)||!text(frame?.documentId,200))return unknown;
  const bound=tab=>tab.id===before.id&&tab.url===before.url&&!tab.pendingUrl;
  const run=async step=>{
   adapter.stage(id,'address_'+step);abort(signal);await adapter.permitted(id);abort(signal);
   if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
   if(!bound(await adapter.tab(id)))fail('PAGE_CHANGED');
   abort(signal);if(adapter.closed)fail('STOPPED');if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
   let frames;
   try{frames=await adapter.api.scripting.executeScript({target:{tabId:before.id,documentIds:[frame.documentId]},world:'ISOLATED',
    func:addressUI,args:[{store:id,expectedURL:before.url,step,...(named?{address:expected,saved_name:label}:{})}]});}catch{fail('BROWSER_REQUEST_FAILED');}
   abort(signal);await adapter.permitted(id);abort(signal);
   const observed=frames?.find(x=>x.frameId===0),current=await adapter.tab(id);
   abort(signal);if(adapter.closed)fail('STOPPED');
   if(!bound(current)||observed?.documentId!==frame.documentId)fail('PAGE_CHANGED');
   if(observed.result?.state==='wrong_page')fail('PAGE_CHANGED');
   return observed.result;
  };
  if(named){
   const waitFor=async step=>{
    for(let n=0;n<15;n++){
     const r=await run(step);
     if(r?.state!=='waiting')return r;
     await adapter.sleep(200,signal);
    }
    return null;
   };
   let open=await run('open');
   if(open?.state==='dismissed'){await adapter.sleep(800,signal);open=await waitFor('open_after_terms');}
   if(!['ready','dispatched'].includes(open?.state))return unknown;
   const entry=await waitFor('read_named');
   if(entry?.state!=='saved'||!canonicalDeliveryBuilding(entry.building)||(await waitFor('observe'))?.state!=='named')return unknown;
   return {status:match(entry.building),scope:'building',source:'unique_saved_name_and_building'};
  }
  let evidence=await run('read_selected');
  if(evidence?.state==='waiting'&&canonicalDeliveryBuilding(label)){
   const opened=await run('read_open');
   if(['ready','dispatched'].includes(opened?.state)){
    const end=Math.min(deadline,adapter.clock()+2200);
    while(adapter.clock()<end){
     evidence=await run('read_selected');
     if(evidence?.state!=='waiting')break;
     await adapter.sleep(Math.min(200,end-adapter.clock()),signal);
    }
   }
  }
  if(evidence?.state==='not_selected')return {...unknown,status:'not_selected',source:'native_address_prompt'};
  if(evidence?.state==='waiting'&&typeof label==='string'&&/(?:^|[\s·•.])Уточнить адрес(?=$|[\s·•.])/.test(label))
   return {...unknown,status:'needs_address',source:'visible_delivery_label'};
  if(evidence?.state!=='selected'||evidence.mode!=='courier'||!canonicalDeliveryBuilding(evidence.building)||
   matchDeliveryBuilding(evidence.header,label)!=='match'||matchDeliveryBuilding(evidence.header,evidence.building)!=='match')return unknown;
  return {status:match(evidence.building),scope:'building',source:'native_selected_courier'};
 }
export async function changeAddress(adapter,id,args,{signal,deadline,readOnly}){
  if(!['ozon','lavka'].includes(id))fail('INVALID_ARGUMENTS');
  return addressOperation(adapter.api,id,async journal=>{
   const result=(status,operation_id=null)=>({store:id,status,operation_id,scope:'building',stock_verified:false});
   if(readOnly)return result(journal.current?.status??'none',journal.current?.operation_id);
   if(!addressQuery(args.address)||
    args.saved_name!==undefined&&(id!=='lavka'||!text(args.saved_name,60)))fail('INVALID_ARGUMENTS');
   const preview=args.find===true,choice=args.choice_id;
   if((preview||choice!==undefined)&&(id!=='lavka'||args.saved_name!==undefined||preview&&choice!==undefined))fail('INVALID_ARGUMENTS');
   const digest=await addressDigest(JSON.stringify([args.address,args.saved_name??null,...(choice!==undefined?[choice]:[])]));
   if(journal.current?.status==='unknown'&&(preview||journal.current.digest!==digest))
    return result('unknown',journal.current.operation_id);
   const guard=()=>{abort(signal);if(adapter.closed)fail('STOPPED');if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');};
   const permission=async()=>{guard();await adapter.permitted(id);guard();};
   const selection=choice!==undefined&&journal.current?.status!=='unknown'?adapter.lavkaChoices?.get(choice):null;
   if(choice!==undefined&&journal.current?.status!=='unknown'&&(!selection||selection.until<=adapter.clock()||selection.address!==args.address))fail('ADDRESS_CHOICE_EXPIRED');
   if(id==='lavka')adapter.lavkaChoices=null;
   const query=preview?args.address:selection?.query;
   await permission();
   await adapter.open(id,false);
   let previous=selection?.document??null,candidateChoices,candidateQueryObserved=false,termsDismissed=false,checking=false;
   let savedName=args.saved_name;
   const run=async step=>{
    adapter.stage(id,'address_'+step);
    await permission();
    const tab=await adapter.tab(id,{pending:true});guard();
    if(step==='candidate')candidateQueryObserved=false;
    if(tab.pendingUrl||!catalogURL(id,tab.url)&&pageClass(id,tab.url)!=='product')return 'waiting';
    if(previous&&(previous.tabId!==tab.id||previous.url!==tab.url))fail('PAGE_CHANGED');
    const target=previous?{tabId:tab.id,documentIds:[previous.documentId]}:{tabId:tab.id,frameIds:[0]};
    let frames;
    try{frames=await adapter.api.scripting.executeScript({target,world:'ISOLATED',func:addressUI,
     args:[{store:id,expectedURL:tab.url,step:termsDismissed&&step==='open'?'open_after_terms':step,address:args.address,saved_name:savedName,readback:checking,query}]});}
    catch{fail('BROWSER_REQUEST_FAILED');}
    guard();
    const frame=frames?.find(frame=>frame.frameId===0);
    if(!text(frame?.documentId,200)||previous&&frame.documentId!==previous.documentId)fail('PAGE_CHANGED');
    previous={tabId:tab.id,url:tab.url,documentId:frame.documentId};
    const state=frame.result?.state;
    if(step==='candidate'&&state==='waiting'&&frame.result.query_observed===true)candidateQueryObserved=true;
    if(id==='lavka'&&step==='open'&&state==='dismissed'&&!termsDismissed){
     termsDismissed=true;
     // The site's slide-out still intercepts the address button after aria-hidden changes.
     await adapter.sleep(1200,signal);return 'waiting';
    }
    if(id==='lavka'&&step==='observe'&&state==='named'){
     if(checking&&!savedName&&text(frame.result.name,60))savedName=frame.result.name;
     if(savedName)return state;
    }
    if(state==='blocked')fail('ADDRESS_UI_BLOCKED');
    if(state==='wrong_page')fail('PAGE_CHANGED');
    if(state==='suggestions'){
     const candidates=frame.result.candidates;
     if(!['candidate','map_list'].includes(step)||!Array.isArray(candidates)||!candidates.length||candidates.length>5||
      candidates.some(candidate=>!plain(candidate)||!addressQuery(candidate.address)))fail('BROWSER_REQUEST_FAILED');
     candidateChoices=candidates.map(({address})=>({address}));
    }else if(!['ready','waiting','dispatched','observed','ambiguous','not_found','unavailable'].includes(state))fail('BROWSER_REQUEST_FAILED');
    return state;
   };
   const until=async(step,seconds)=>{
    const start=adapter.clock(),end=Math.min(deadline,start+seconds*1000);
    let previousChoices=null;
    while(adapter.clock()<end){
     const state=await run(step);
     if((id==='ozon'||step==='map_list')&&state==='suggestions'){
      // The native address input is debounced. Wait for stable alternatives.
      const choices=JSON.stringify(candidateChoices);
      if(previousChoices===choices&&adapter.clock()-start>=(step==='map_list'?1200:600))return state;
      previousChoices=choices;
     }else{
      if(state!=='waiting')return state;
      previousChoices=null;
     }
     await adapter.sleep(Math.min(200,Math.max(0,end-adapter.clock())),signal);
    }
    return step==='candidate'&&candidateQueryObserved?'not_found':'waiting';
   };
   const ready=async(step,seconds)=>{
    const state=await until(step,seconds);
    if(state==='ready'||state==='dispatched'||step==='candidate'&&state==='suggestions')return state;
    fail(state==='ambiguous'?'ADDRESS_AMBIGUOUS':state==='not_found'?'ADDRESS_NOT_FOUND':'ADDRESS_UI_UNAVAILABLE');
   };
   let namedMatch=false;
   const readback=async()=>{
    checking=true;
    if(id==='ozon')await ready('open',5);
    const state=await until('observe',5);
    if(state!=='named')return state==='observed';
    termsDismissed=false;
    await ready('open',5);
    if(await until('verify_named',5)!=='observed')return false;
    // Wait for the chooser to close, then verify the same active nickname.
    namedMatch=await until('observe',3)==='named';
    return namedMatch;
   };
   const observed=op=>({...result('observed',op.operation_id),...(namedMatch?{verification_source:'unique_saved_name_and_building'}:{})});
   if(journal.current?.status==='unknown'){
    const op=journal.current;
    if(await readback()){await journal.save({...op,status:'observed'});return observed(op);}
    return result('unknown',op.operation_id);
   }
   if(preview){
    await ready('open',6);
    await ready('map_open',5);
    await ready('map_input',5);
    if(await until('map_list',7)!=='suggestions')fail('ADDRESS_NOT_FOUND');
    const choices=new Map(),untilTime=adapter.clock()+300000;
    const candidates=candidateChoices.filter(c=>canonicalDeliveryBuilding(c.address)?.city).map(({address})=>{
     const choice_id=crypto.randomUUID();
     choices.set(choice_id,{address,query,document:previous,until:untilTime});
     return {address,choice_id};
    });
    if(!candidates.length)fail('ADDRESS_NOT_FOUND');
    adapter.lavkaChoices=choices;
    return {...result('suggestions'),candidates,may_save:true,expires_in_seconds:300};
   }
   if(selection){
    await ready('map_select',3);
    await ready('map_ready',7);
   }else{
    if(id==='lavka'&&await run('observe')==='observed')return result('building_already_displayed');
    await ready('open',6);
   }
   if(id==='ozon'){
    if(await until('observe',3)==='observed')return result('already_selected');
    await ready('wizard',5);
    await ready('courier',5);
    await ready('input',5);
   }
   if(!selection&&await ready('candidate',id==='ozon'?7:6)==='suggestions')
    return {...result('suggestions'),candidates:candidateChoices};
   const op={operation_id:crypto.randomUUID(),digest,status:'unknown'};
   // Journal before the earliest operation that may change merchant state.
   await journal.save(op);
   const affected=id==='ozon'?['ozon','ozon_fresh']:[id];
   for(const store of affected){adapter.invalidateDeliveryReferences(store);adapter.deliveryContexts.invalidate(store);}
   try{
    if(id==='ozon'){await ready('select',2);await ready('continue',5);}
    await ready(selection?'map_accept':'commit',5);
    previous=null;
    if(await readback()){
     await journal.save({...op,status:'observed'});
     return observed(op);
    }
   }catch(e){
    if(signal?.aborted||adapter.closed)throw e;
   }
   return result('unknown',op.operation_id);
  });
 }
