import {catalogURL,fail,plain,text,CODES} from './schema.mjs';
import {abort} from './browser-observations.mjs';
import {checkDeliverySnapshot} from './browser-delivery.mjs';

// Serialized into the isolated world. Never use merchant text as a selector,
// accept a URL from the caller, or click a label (it may contain a link).
export function ozonControls({expectedURL,expected,action}){
 const u=new URL(location.href);
 if(location.href!==expectedURL||u.protocol!=='https:'||!['www.ozon.ru','ozon.ru'].includes(u.host)||u.username||u.password||u.hash||!/^\/(search\/|category\/)/.test(u.pathname))return {error:'PAGE_CHANGED'};
 const visible=n=>!!n?.getClientRects().length&&!n.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]')&&getComputedStyle(n).visibility==='visible';
 if(/captcha|подтвердите,? что вы|доступ ограничен|проверка браузера/i.test(document.title+' '+document.body.innerText.slice(0,1000))||[...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return {error:'CHALLENGE_REQUIRED'};
 if([...document.querySelectorAll('input[type=password]')].some(visible))return {error:'LOGIN_REQUIRED'};
 const clean=(s,n)=>{const t=s?.trim().replace(/\s+/g,' ');return t&&t.length<=n?t:null;};
 const roots=[...document.querySelectorAll('[data-widget="searchResultsFilters"],[data-testid="filters"]')].filter(visible);
 const groups=roots.length===1?roots[0].querySelectorAll('fieldset,[data-filter-id]'):roots.length?[]:document.querySelectorAll('aside [type="checkboxesFilter"]');
 const rows=[],nodes=[];
 if(groups.length>12)return {error:'FILTERS_NOT_OBSERVED'};
 for(const group of groups){
  const header=group.matches('[type="checkboxesFilter"]')?group.previousElementSibling:group.querySelector('legend,[data-filter-title]');
  if(!visible(group)||!visible(header))continue;
  const title=clean(header.innerText,100),inputs=group.querySelectorAll('input[type="checkbox"],input[type="radio"]');
  if(!title||inputs.length>50)continue;
  for(const input of inputs){
   if(!visible(input)||input.matches(':disabled')||input.indeterminate||input.closest('a,button,[role="button"]'))continue;
   const labels=[...input.labels].filter(visible);if(labels.length!==1||!group.contains(labels[0]))continue;
   let label=clean(labels[0].innerText,200),parent=input.parentElement;
   for(let depth=0;!label&&depth<4&&parent&&group.contains(parent);depth++,parent=parent.parentElement){
    if(parent.querySelectorAll('input').length!==1)break;
    if(visible(parent))label=clean(parent.innerText,200);
   }
   if(!label)continue;
   rows.push({group:title,label,type:input.type,selected:input.checked,field:clean(input.name,100),value:clean(input.value,200)});
   nodes.push(input);
  }
 }
 if(rows.length>240)return {error:'FILTERS_NOT_OBSERVED'};
 const signature=[...document.querySelectorAll('#contentScrollPaginator a[href*="/product/"]')].slice(0,1500).map(a=>a.pathname.match(/^\/product\/(?:[\w-]*-)?(\d+)\/?$/)?.[1]).filter(Boolean);
 const catalog=[...new Set(signature)].slice(0,100);
 if(!action)return {rows,catalog};
 const same=expected?.rows?.length===rows.length&&rows.every((r,i)=>Object.keys(r).every(k=>r[k]===expected.rows[i]?.[k]));
 if(!catalog.length||!same||JSON.stringify(catalog)!==JSON.stringify(expected.catalog)||!Number.isInteger(action.index))return {error:'SEARCH_REFERENCE_EXPIRED'};
 const row=rows[action.index];
 if(!row||rows.filter(x=>x.group===row.group&&x.label===row.label).length!==1||row.type==='radio'&&row.selected)return {error:'FILTERS_NOT_OBSERVED'};
 nodes[action.index].click();
 return {attempted:true};
}

async function inspect(adapter,snapshot,signal,action){
 abort(signal);await adapter.permitted('ozon');
 const tab=await adapter.tab('ozon');
 if(tab.id!==snapshot.tabID||tab.pendingUrl||!catalogURL('ozon',tab.url)||!snapshot.documentId)fail('SEARCH_REFERENCE_EXPIRED');
 const u=new URL(tab.url);
 if(u.searchParams.getAll('text').length!==1||u.searchParams.get('text')!==snapshot.query||u.searchParams.has('miniapp')||(!snapshot.dispatched&&tab.url!==snapshot.documentURL))fail('SEARCH_REFERENCE_EXPIRED');
 const target=snapshot.dispatched?{tabId:tab.id,frameIds:[0]}:{tabId:tab.id,documentIds:[snapshot.documentId]};
 abort(signal);if(adapter.closed)fail('STOPPED');
 const frames=await adapter.api.scripting.executeScript({target,world:'ISOLATED',func:ozonControls,args:[{expectedURL:tab.url,...action}]});
 abort(signal);if(adapter.closed)fail('STOPPED');
 const frame=frames.find(f=>f.frameId===0),result=frame?.result;
 if(!frame?.documentId||!snapshot.dispatched&&frame.documentId!==snapshot.documentId||!plain(result))fail('SEARCH_REFERENCE_EXPIRED');
 if(result.error)fail(CODES.has(result.error)?result.error:'BROWSER_REQUEST_FAILED');
 if(action)return result;
 const after=await adapter.tab('ozon');
 if(after.id!==tab.id||after.url!==tab.url||after.pendingUrl)fail('SEARCH_REFERENCE_EXPIRED');
 if(!Array.isArray(result.rows)||result.rows.length>240||!result.rows.every(x=>plain(x)&&text(x.group,100)&&text(x.label,200)&&['radio','checkbox'].includes(x.type)&&typeof x.selected==='boolean')||!Array.isArray(result.catalog)||!result.catalog.length||result.catalog.length>100||!result.catalog.every(id=>typeof id==='string'&&/^\d{1,20}$/.test(id)))fail('FILTERS_NOT_OBSERVED');
 return {result,documentURL:tab.url,documentId:frame.documentId};
}

function bind(adapter,snapshot,observation){
 const {rows}=observation.result,refs=new Map(),groups=new Map();
 for(const [index,row] of rows.entries()){
  if(rows.some(other=>other!==row&&other.group===row.group&&other.label===row.label))continue;
  if(!groups.has(row.group))groups.set(row.group,[]);
  const option_ref=row.type==='radio'&&row.selected?null:crypto.randomUUID();
  if(option_ref)refs.set(option_ref,index);
  groups.get(row.group).push({label:row.label,selected:row.selected,type:row.type,option_ref});
 }
 const search_ref=crypto.randomUUID();
 adapter.filterSnapshot={...snapshot,...observation,search_ref,refs,dispatched:false,revision:adapter.deliveryContexts.revision('ozon')};
 return {search_ref,filters:[...groups].map(([label,options])=>({label,options,complete:false,semantics:'unknown',apply_supported:options.some(x=>x.option_ref)})),apply_supported:!!refs.size,complete:false,store:'ozon',source:'browser_dom',note:'One observed Ozon checkbox toggle or radio selection per call. Use only the newest refs. Group semantics and catalog completeness are unknown.'};
}

export async function discoverControls(adapter,data,signal){
 const snapshot=adapter.searchSnapshots.get('ozon');
 if(!snapshot?.documentId)return data;
 try{
  const observation=await inspect(adapter,snapshot,signal);
  if(!observation.result.rows.length)return data;
  return bind(adapter,snapshot,observation);
 }catch(e){if(e.message==='FILTERS_NOT_OBSERVED')return data;throw e;}
}

export async function applyControl(adapter,args,signal,deadline){
 const snapshot=adapter.filterSnapshot,index=snapshot?.refs.get(args.option_ref);
 if(args.store!=='ozon'||index===undefined||snapshot.search_ref!==args.search_ref||snapshot.until<=adapter.clock()||snapshot.revision!==adapter.deliveryContexts.revision('ozon'))fail('SEARCH_REFERENCE_EXPIRED');
 const {rows,catalog}=snapshot.result,chosen=rows[index];
 const before=await adapter.tab('ozon');
 if(before.id!==snapshot.tabID||before.url!==snapshot.documentURL||before.pendingUrl)fail('SEARCH_REFERENCE_EXPIRED');
 await checkDeliverySnapshot(adapter,'ozon',before,snapshot.documentId,signal,'SEARCH_REFERENCE_EXPIRED');
 if(adapter.filterSnapshot!==snapshot||snapshot.until<=adapter.clock()||adapter.clock()>=deadline)fail('SEARCH_REFERENCE_EXPIRED');
 // Consume before dispatch. Neither a lost reply nor a failed readback can toggle twice.
 adapter.invalidateSearch('ozon');
 const ack=await inspect(adapter,snapshot,signal,{expected:snapshot.result,action:{index}});
 if(ack.attempted!==true)fail('BROWSER_REQUEST_FAILED');
 snapshot.dispatched=true;
 for(let i=0;i<24&&adapter.clock()<deadline;i++){
  await adapter.sleep(250,signal);
  let observed;
  try{observed=await inspect(adapter,snapshot,signal);}catch(e){if(e.message==='FILTERS_NOT_OBSERVED')continue;throw e;}
  const current=observed.result;
  if(JSON.stringify(current.catalog)===JSON.stringify(catalog))continue;
  const matched=rows.every((row,n)=>{
   const found=current.rows.filter(x=>x.group===row.group&&x.label===row.label&&x.type===row.type&&x.field===row.field&&x.value===row.value);
   const selected=n===index?!chosen.selected:chosen.type==='radio'&&row.group===chosen.group&&row.type==='radio'?false:row.selected;
   return found.length===1&&found[0].selected===selected;
  });
  if(!matched)continue;
  const result=await adapter.read('read_browser_catalog',{store:'ozon',limit:args.limit??5},{signal,operationDeadline:deadline});
  const confirmed=await inspect(adapter,snapshot,signal);
  if(snapshot.revision!==adapter.deliveryContexts.revision('ozon')||confirmed.documentId!==observed.documentId||confirmed.documentURL!==observed.documentURL||JSON.stringify(confirmed.result)!==JSON.stringify(current)||!result.items.every(item=>current.catalog.includes(item.sku)))break;
  return {...result,...bind(adapter,snapshot,confirmed),applied:true};
 }
 fail('FILTER_CHANGE_UNCONFIRMED');
}
