import {Tunnel,validateConfig} from './tunnel.mjs';
import {selected,safeCode} from './schema.mjs';
let tunnel=null,stores=[],tunnelId=null,session=null,code='STOPPED',sequence=0,heartbeat=null;
const pending=new Map();
const send=request=>postMessage({type:'adapter',request:{...request,session}});
const status=()=>({active:!!tunnel,stores,tunnelId,session,code,transport_diagnostics:tunnel?.diagnosticsStatus?.()??null});
function clear(){
 clearInterval(heartbeat);heartbeat=null;tunnel?.stop();tunnel=null;
 for(const p of pending.values())p.cancel();pending.clear();stores=[];tunnelId=null;session=null;
}
function handle(message,{signal,timeout,requestId,client}){return new Promise((resolve,reject)=>{
 if(signal.aborted||!Number.isFinite(timeout)||timeout<=0||timeout>60000){reject(Error('STOPPED'));return;}
 const id=++sequence;
 const cancel=()=>{pending.delete(id);signal.removeEventListener('abort',cancel);send({action:'cancel',id});reject(Error('STOPPED'));};
 pending.set(id,{resolve,reject,cancel,signal});signal.addEventListener('abort',cancel,{once:true});
 send({action:'handle',id,message,timeout,expiresAt:Date.now()+timeout,requestId,client});
});}
onmessage=({data:m})=>{
 if(m.type==='result'){
  const p=pending.get(m.id);if(!p)return;pending.delete(m.id);p.signal.removeEventListener('abort',p.cancel);
  if(m.ok)p.resolve(m.data);else p.reject(Error(m.error));return;
 }
 if(m.type!=='control')return;
 try{
  if(m.action==='start'){
   if(tunnel)throw Error('BROWSER_REQUEST_FAILED');if(typeof m.session!=='string'||m.session.length!==36)throw Error('INVALID_ARGUMENTS');const config=validateConfig(m.config);session=m.session;stores=selected(m.stores);tunnelId=config.tunnelId;code='CONNECTING';
   let connected=false;
   const current=new Tunnel(config,{handle},{onState:r=>{if(tunnel!==current)return;code=r.code;if(code==='CONNECTED'&&!connected){connected=true;send({action:'connected'});}}});
   tunnel=current;config.apiKey='';m.config.apiKey='';heartbeat=setInterval(()=>send({action:'heartbeat'}),20000);
   current.run().catch(()=>{if(tunnel===current)code='BROWSER_REQUEST_FAILED';}).finally(()=>{if(tunnel===current){code=safeCode(Error(code));send({action:'ended',code});clear();}});
  }else if(m.action==='stop'){code='STOPPED';clear();}
  else if(m.action!=='status')throw Error('INVALID_ARGUMENTS');
  postMessage({type:'reply',id:m.id,ok:true,data:status()});
 }catch(e){if(m.config)m.config.apiKey='';postMessage({type:'reply',id:m.id,ok:false,error:safeCode(e)});}
};
