/** Explicit maintenance requests to the already-paired Native Messaging host. */
import {HOST} from './native-bridge.mjs';

const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STORES=new Set(['all','ozon','wildberries','lamoda','lavka','samokat','aliexpress']);
const ERRORS=new Set(['CONTROL_NOT_CONFIGURED','CONTROL_CONFIG_INVALID','CONTROL_BUSY',
  'CONTROL_FAILED','NATIVE_REQUEST_INVALID','SESSION_TARGET_INVALID']);
const SUCCESS={reset_cooldown:'COOLDOWN_RESET_SCHEDULED',restart_mcp:'MCP_RESTARTED'};

function validateReceipt(value,request){
  const keys=['version','operation','request_id','ok','code','live_verified',
    ...(request.operation==='reset_cooldown'?['store']:[])].sort().join(',');
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==keys||
    value.version!==1||value.operation!==request.operation||value.request_id!==request.request_id||
    value.live_verified!==false||request.operation==='reset_cooldown'&&value.store!==request.store)return null;
  if(value.ok===true&&value.code===SUCCESS[request.operation]||
    value.ok===false&&ERRORS.has(value.code)||
    value.ok===null&&value.code==='CONTROL_OUTCOME_UNKNOWN')return value;
  return null;
}

export async function requestRuntimeControl(runtime,operation,{store='all',uuid=()=>crypto.randomUUID(),timeoutMs=55000}={}){
  const request_id=uuid();
  if(!Object.hasOwn(SUCCESS,operation)||typeof request_id!=='string'||!UUID.test(request_id)||
    operation==='reset_cooldown'&&!STORES.has(store)||!Number.isFinite(timeoutMs)||timeoutMs<=0)
    throw Error('CONTROL_REQUEST_INVALID');
  const request={version:1,operation,request_id,...(operation==='reset_cooldown'?{store}:{})};
  const unknown={...request,ok:null,code:'CONTROL_OUTCOME_UNKNOWN',live_verified:false};
  let timer;
  try{
    const reply=await Promise.race([
      runtime.sendNativeMessage(HOST,request),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('CONTROL_TIMEOUT')),timeoutMs);}),
    ]);
    return validateReceipt(reply,request)??unknown;
  }catch{return unknown;}
  finally{clearTimeout(timer);}
}
