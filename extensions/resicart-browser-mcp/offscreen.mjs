import {safeCode} from './schema.mjs';
const worker=new Worker(chrome.runtime.getURL('transport-worker.mjs'),{type:'module'});
const pending=new Map();let sequence=0,session=null;
function command(action,data){return new Promise((resolve,reject)=>{
 const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error('BROWSER_TIMEOUT'));},10000);
 pending.set(id,{resolve,reject,timer});worker.postMessage({type:'control',id,action,...data});
});}
worker.onmessage=async({data:m})=>{
 if(m.type==='reply'){
  const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);
  if(m.ok)p.resolve(m.data);else p.reject(Error(m.error));return;
 }
 if(m.type==='adapter'){
  let reply;try{reply=await chrome.runtime.sendMessage({target:'localcart-adapter',...m.request});}
  catch{reply={ok:false,error:'BROWSER_REQUEST_FAILED'};}
  if(m.request.action==='handle')worker.postMessage({type:'result',id:m.request.id,...reply});
 }
};
worker.onerror=()=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('BROWSER_REQUEST_FAILED'));}pending.clear();worker.terminate();chrome.runtime.sendMessage({target:'localcart-adapter',action:'ended',session,fatal:true}).catch(()=>{});};
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
 if(m?.target!=='localcart-host')return;
 // Only the extension service worker may control the credential-holding Worker.
 if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('background.mjs')||sender.tab){reply({ok:false,error:'INVALID_ARGUMENTS'});return;}
 if(!['start','stop','status'].includes(m.action)){reply({ok:false,error:'INVALID_ARGUMENTS'});return;}
 if(m.action==='start')session=m.session;
 command(m.action,m.action==='start'?{config:m.config,stores:m.stores,session:m.session}:{}).then(data=>reply({ok:true,data}),e=>reply({ok:false,error:safeCode(e)}));return true;
});
