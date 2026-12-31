import {BrowserAdapter} from './adapter.mjs';
import {MCP} from './protocol.mjs';
import {bridgeAllows,bridgeTools} from './bridge-tools.mjs';
import {VERSION,plain,fail,storeURL} from './schema.mjs';

const host='com.resicart.mcp_bridge';
const requestLimit=512*1024,responseLimit=8*1024*1024,timeout=60000,connectTimeout=5000;
const encoder=new TextEncoder();
const size=value=>encoder.encode(JSON.stringify(value)).length;
const methods=new Set(['initialize','ping','tools/list','tools/call','resources/list','resources/templates/list','resources/read']);
const error=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});

// No session storage or alarms: only this port's BrowserAdapter owns these tabs.
// Fence Chrome side effects even if an awaited API call settles after disconnect.
function scopedBrowser(api,stores,signal){
 const tabs=new Map();
 async function remove(id,expected){
  try{
   const tab=await api.tabs.get(id);
   // The user may have taken over this tab. A redirect or pending URL is also
   // enough uncertainty to leave it alone.
   if(tab.incognito===false&&!tab.pinned&&!tab.pendingUrl&&tab.url===expected)await api.tabs.remove(id);
  }catch{} // A tab can already be gone or its URL may no longer be accessible.
 }
 signal.addEventListener('abort',()=>{for(const [id,url] of tabs)void remove(id,url);tabs.clear();},{once:true});
 const check=(tabId)=>{if(signal.aborted)fail('STOPPED');if(!tabs.has(tabId))fail('WRONG_PAGE');};
 return {
  extension:api.extension,permissions:api.permissions,
  tabs:{
   async create(options){
    if(signal.aborted)fail('STOPPED');
    if(!stores.some(store=>storeURL(store,options.url)))fail('WRONG_PAGE');
    const url=new URL(options.url).href,tab=await api.tabs.create(options);
    if(signal.aborted){void remove(tab.id,url);fail('STOPPED');}
    tabs.set(tab.id,url);return tab;
   },
   get(id){check(id);return api.tabs.get(id);},
   update(id,options){
    check(id);
    if(options.url!==undefined){
     if(!stores.some(store=>storeURL(store,options.url)))fail('WRONG_PAGE');
     tabs.set(id,new URL(options.url).href);
    }
    return api.tabs.update(id,options);
   }
  },
  scripting:{executeScript(options){check(options.target.tabId);return api.scripting.executeScript(options);}},
  windows:api.windows&&{
   get(id){return api.windows.get(id);},
   update(id,options){if(signal.aborted)fail('STOPPED');return api.windows.update(id,options);}
  }
 };
}

export function startNativeBridge(api,stores,grants,{onReady,onClose}){
 const controller=new AbortController(),{signal}=controller;
 const adapter=new BrowserAdapter(scopedBrowser(api,stores,signal),stores),mcp=new MCP(adapter);
 const port=api.runtime.connectNative(host);
 let nextId=1,ready=false,pending=false,manual=false,timer;
 function close(reason='STOPPED'){
  if(signal.aborted)return;
  controller.abort();clearTimeout(timer);adapter.close();
  port.onMessage.removeListener(receive);port.onDisconnect.removeListener(disconnected);
  api.permissions.onRemoved.removeListener(revoked);
  port.disconnect();onClose(reason);
 }
 function disconnected(){
  // Chrome requires reading lastError inside the event; never display host output.
  const reason=api.runtime.lastError?'BRIDGE_UNAVAILABLE':'BRIDGE_DISCONNECTED';
  close(reason);
 }
 function revoked(removed){
  if(removed.permissions?.includes('nativeMessaging')||removed.origins?.some(origin=>grants.origins.includes(origin)))close('BRIDGE_PERMISSION_REQUIRED');
 }
 async function respond(message){
  const {id,method}=message;
  if(message.jsonrpc!=='2.0'||typeof method!=='string'||
    !(typeof id==='string'&&id.length<=256&&id.isWellFormed()||Number.isSafeInteger(id)))return error(null,-32600,'Invalid request');
  if(!methods.has(method))return error(id,-32601,'Method not found');
  if(method==='tools/call'&&!bridgeAllows(message.params?.name))return error(id,-32602,'Tool is not available over the local browser bridge');
  if(manual&&method==='tools/call')return error(id,-32000,'A local browser action is in progress');
  const response=await mcp.handle(message,{signal});
  if(method==='tools/list'&&response.result)response.result.tools=bridgeTools;
  return response;
 }
 async function receive(envelope){
  if(signal.aborted)return;
  try{
   if(!ready){
    if(!plain(envelope)||envelope.type!=='connected'||envelope.version!==VERSION||Object.keys(envelope).length!==2){
     close('BRIDGE_PROTOCOL_ERROR');return;
    }
    clearTimeout(timer);ready=true;onReady();return;
   }
   if(pending||!plain(envelope)||envelope.type!=='request'||envelope.id!==nextId||
     !plain(envelope.message)||Object.keys(envelope).length!==3||size(envelope)>requestLimit){close('BRIDGE_PROTOCOL_ERROR');return;}
   pending=true;nextId++;
   const expires=performance.now()+timeout;
   timer=setTimeout(()=>close('BRIDGE_TIMEOUT'),timeout);
   const response=await respond(envelope.message);
   if(signal.aborted)return;
   const reply={type:'response',id:envelope.id,response};
   if(size(reply)>responseLimit){close('BRIDGE_PROTOCOL_ERROR');return;}
   if(performance.now()>=expires){close('BRIDGE_TIMEOUT');return;}
   port.postMessage(reply);
  }catch{if(!signal.aborted)close('BRIDGE_PROTOCOL_ERROR');}
  finally{clearTimeout(timer);pending=false;}
 }
 async function local(action,store){
  if(signal.aborted||!ready)fail('STOPPED');
  if(pending||manual)fail('BROWSER_REQUEST_FAILED');
  manual=true;
  try{await action.call(adapter,store);}finally{manual=false;}
 }
 port.onMessage.addListener(receive);port.onDisconnect.addListener(disconnected);
 api.permissions.onRemoved.addListener(revoked);
 timer=setTimeout(()=>close('BRIDGE_CONNECT_TIMEOUT'),connectTimeout);
 try{port.postMessage({type:'ready',version:VERSION});}
 catch{close('BRIDGE_UNAVAILABLE');throw Error('BRIDGE_UNAVAILABLE');}
 return {close,open:store=>local(adapter.open,store),resume:store=>local(adapter.resume,store)};
}
