/** Independent read-only probes. Never change an import journal or repeat an import. */
export const JOURNAL='localcart.oneclick.results.v1';
export const PROBES='localcart.server.probes.v1';
export const MANUAL_PROBE='localcart.server.probe.manual.v1';
const CONNECTIONS='localcart.connections.v1',HOST='com.localcart.wb_session';
const STORES=new Set('ozon wildberries lavka lamoda aliexpress samokat kuper lenta perekrestok pyaterochka magnit dixy'.split(' '));
const CODES=new Set(('PROBE_OK PROBE_UNSUPPORTED PROBE_INVALID_REQUEST PROBE_CONFIG_INVALID PROBE_CONFIG_REQUIRED PROBE_BUSY '+
 'PROBE_RATE_LIMITED PROBE_TIMEOUT PROBE_REPLY_INVALID PROBE_FAILED PROBE_HELPER_UNAVAILABLE '+
 'SESSION_MISSING SESSION_EXPIRED SESSION_CHANGED_DURING_PROBE SESSION_REAUTH_REQUIRED '+
 'CHALLENGE_REQUIRED ACCESS_BLOCKED STORE_COOLDOWN UPSTREAM_ERROR SESSION_INVALID DEPENDENCY_MISSING').split(' '));
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,LABEL=/^[a-z0-9][a-z0-9_-]{0,31}$/;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<1e12;
const key=j=>`${j.store}/${j.scope}/${j.context_id}`;
const jobOK=j=>object(j)&&STORES.has(j.store)&&['catalog','account'].includes(j.scope)&&typeof j.context_id==='string'&&LABEL.test(j.context_id)&&
 !(j.store==='ozon'&&j.scope==='catalog'&&j.context_id!=='home');
export const importStamp=row=>Number.isSafeInteger(row?.updated_at)&&row.updated_at>=0?
 `${UUID.test(row.run_id??'')?row.run_id:''}:${row.updated_at}`:null;
export function makeRequest(job){
 if(!jobOK(job))throw Error('PROBE_INVALID_REQUEST');
 return {version:1,operation:'probe_store',request_id:crypto.randomUUID(),store:job.store,scope:job.scope,context_id:job.context_id};
}
export function emptyResult(request,code='PROBE_FAILED'){
 return {...request,ok:null,code,checked_at:Date.now()/1000,session_captured_at:null,retry_after_seconds:0,
  live_verified:false,import_verified:false,authenticated_verified:false,address_verified:false,runtime_verified:false,check_scope:'paired_host_new_reader'};
}
export function validResult(value,request){
 if(!object(value)||Object.keys(value).sort().join(',')!==Object.keys(emptyResult(request)).sort().join(','))return false;
 if(Object.keys(request).some(k=>value[k]!==request[k])||![true,false,null].includes(value.ok)||!CODES.has(value.code))return false;
 if((value.ok===true)!==(value.code==='PROBE_OK')||value.live_verified!==(value.ok===true))return false;
 if(['import_verified','authenticated_verified','address_verified','runtime_verified'].some(k=>value[k]!==false))return false;
 return value.check_scope==='paired_host_new_reader'&&number(value.checked_at)&&
  (value.session_captured_at===null?value.ok!==true:number(value.session_captured_at))&&
  Number.isSafeInteger(value.retry_after_seconds)&&value.retry_after_seconds>=0&&value.retry_after_seconds<=86400;
}
export async function requestProbe(runtime,job,{timeoutMs=45000,request=makeRequest(job)}={}){
 let timer;
 try{
  const value=await Promise.race([runtime.sendNativeMessage(HOST,request),new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Error('PROBE_TIMEOUT')),timeoutMs);
  })]);
  return validResult(value,request)?value:emptyResult(request,'PROBE_REPLY_INVALID');
 }catch(e){return emptyResult(request,e?.message==='PROBE_TIMEOUT'?'PROBE_TIMEOUT':'PROBE_HELPER_UNAVAILABLE');}
 finally{clearTimeout(timer);}
}
export function selectedJobs(value){
 if(!object(value)||value.version!==1||!Array.isArray(value.jobs)||value.jobs.length>13)return [];
 const out=[];
 for(const r of value.jobs){
  if(!object(r))return [];
  const j={store:r.store,scope:r.scope,context_id:r.context};
  if(!jobOK(j))return [];
  out.push(j);
  if(r.sharedSession===true){
   const catalog={store:r.store,scope:'catalog',context_id:r.catalogContext??'home'};
   if(r.scope!=='account'||!jobOK(catalog))return [];
   out.push(catalog);
  }
 }
 return out;
}
export function safeRows(value){
 if(!object(value)||value.version!==1||!Array.isArray(value.rows))return [];
 return value.rows.slice(-52).flatMap(r=>{
  if(!jobOK(r)||!UUID.test(r.request_id??'')||!Number.isSafeInteger(r.started_at)||r.started_at<0||
    !['running','done'].includes(r.phase)||!(r.import_stamp===null||typeof r.import_stamp==='string'&&/^[0-9a-f-]{0,36}:[0-9]{1,16}$/.test(r.import_stamp)))return [];
  const job={store:r.store,scope:r.scope,context_id:r.context_id};
  const request={version:1,operation:'probe_store',request_id:r.request_id,...job};
  if(r.phase==='done'&&!validResult(r.result,request)||r.phase==='running'&&r.result!==null)return [];
  return [{...job,request_id:r.request_id,started_at:r.started_at,import_stamp:r.import_stamp,phase:r.phase,result:r.result}];
 });
}
export async function queueManualProbe(storage,job){
 const request=makeRequest(job);
 await storage.set({[MANUAL_PROBE]:{version:1,created_at:Date.now(),request}});
 return request.request_id;
}
export function registerServerProbes(api){
 let chain=Promise.resolve();
 if(api.extension?.inIncognitoContext===true)return {idle:()=>chain};
 const load=async()=>safeRows((await api.storage.local.get(PROBES))[PROBES]);
 async function store(row){
  const rows=(await load()).filter(r=>key(r)!==key(row));rows.push(row);
  await api.storage.local.set({[PROBES]:{version:1,rows:rows.slice(-52)}});
 }
 async function run(job,importStamp,manualRequest){
  const request=manualRequest??makeRequest(job);
  const selected=selectedJobs((await api.storage.local.get(CONNECTIONS))[CONNECTIONS]);
  if(!selected.some(j=>key(j)===key(job)))return emptyResult(request,'PROBE_INVALID_REQUEST');
  const previous=(await load()).find(r=>key(r)===key(job));
  if(importStamp&&previous?.import_stamp===importStamp)return previous.result??emptyResult(request,'PROBE_BUSY');
  if(previous?.phase==='running'&&Date.now()-previous.started_at<50000)return emptyResult(request,'PROBE_BUSY');
  const row={...job,request_id:request.request_id,started_at:Date.now(),import_stamp:importStamp??null,phase:'running',result:null};
  await store(row); // Durable claim before the read-only request; never replay on worker startup.
  const result=await requestProbe(api.runtime,job,{request});
  const current=(await load()).find(r=>key(r)===key(job));
  if(current?.request_id===request.request_id)await store({...row,phase:'done',result});
  return result;
 }
 const enqueue=(job,importStamp,manualRequest)=>{const p=chain.then(()=>run(job,importStamp,manualRequest));chain=p.catch(()=>{});return p;};
 api.storage.onChanged?.addListener((changes,area)=>{
  if(area!=='local')return;
  const manual=changes[MANUAL_PROBE]?.newValue,request=manual?.request;
  if(manual&&manual.version===1&&Object.keys(manual).sort().join(',')==='created_at,request,version'&&
    Number.isSafeInteger(manual.created_at)&&Math.abs(Date.now()-manual.created_at)<=30000&&jobOK(request)&&
    request.version===1&&request.operation==='probe_store'&&UUID.test(request.request_id??'')&&
    Object.keys(request).sort().join(',')==='context_id,operation,request_id,scope,store,version'){
   return enqueue({store:request.store,scope:request.scope,context_id:request.context_id},null,request).catch(()=>{});
  }
  if(!changes[JOURNAL])return;
  const rows=changes[JOURNAL].newValue?.rows,old=changes[JOURNAL].oldValue?.rows??[];
  if(!Array.isArray(rows)||rows.length>100||!Array.isArray(old))return;
  const checks=[];
  for(const row of rows){
   const job={store:row.store,scope:row.scope,context_id:row.context};
   if(!jobOK(job)||row.code!=='IMPORTED_UNVERIFIED'||row.imported!==true||!importStamp(row))continue;
   const previous=old.find(r=>r.store===row.store&&r.scope===row.scope&&r.context===row.context);
   if(previous?.code===row.code&&importStamp(previous)===importStamp(row))continue;
   checks.push(enqueue(job,importStamp(row)).catch(()=>{}));
  }
  return Promise.all(checks);
 });
 return {check:job=>enqueue(job),idle:()=>chain};
}
