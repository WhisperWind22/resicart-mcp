/** Minimal main-channel client of OpenAI's published poll/response wire protocol.
 * Credentials are held by this connection object only, never passed to a shop.
 */
import {VERSION,plain,fail,safeCode} from './schema.mjs';
const API='https://api.openai.com/v1/tunnels/';
const MAX_POLL_BYTES=1024*1024;
const MAX_RESPONSE_BYTES=8*1024*1024; // Leave headroom below the 10 MiB tunnel limit.
function responseFits(body){
 // A UTF-16 code unit contributes between one and three UTF-8 bytes.
 return body.length*3<=MAX_RESPONSE_BYTES||
  body.length<=MAX_RESPONSE_BYTES&&new TextEncoder().encode(body).byteLength<=MAX_RESPONSE_BYTES;
}
function retryDelay(response,base){
 const raw=response?.headers?.get('retry-after');let minimum=0;
 if(raw){const parsed=/^\d+$/.test(raw)?Number(raw)*1000:Date.parse(raw)-Date.now();if(Number.isFinite(parsed)&&parsed>0)minimum=Math.min(600000,parsed);}
 return Math.max(minimum,base*(.8+Math.random()*.4));
}
export function validateConfig(c){
 if(!plain(c)||Object.keys(c).sort().join(',')!=='apiKey,tunnelId'||
   typeof c.tunnelId!=='string'||!/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(c.tunnelId)||
   typeof c.apiKey!=='string'||c.apiKey.length<16||c.apiKey.length>512||/[^\x21-\x7e]/.test(c.apiKey))fail('INVALID_ARGUMENTS');
 return {...c};
}
export function deadlineFor(c,received){
 const m=typeof c.response_timeout==='string'&&c.response_timeout.length<=80&&/^(\d+)(ns|us|ms|s|m|h)$/.exec(c.response_timeout);
 if(!m)return received+60000;
 try{const factors={ns:1n,us:1000n,ms:1000000n,s:1000000000n,m:60000000000n,h:3600000000000n};
  const n=BigInt(m[1])*factors[m[2]];if(n>9223372036854775807n)return received+60000;
  return received+Number(n)/1e6;
 }catch{return received+60000;}
}
function opaque(v,max){return typeof v==='string'&&v.length>0&&v.length<=max&&v.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(v);}
function validCommand(c){return plain(c)&&opaque(c.request_id,1024)&&opaque(c.shard_token,8192)&&/^[\x21-\x7e]+$/.test(c.shard_token)&&
 (c.channel===undefined||c.channel===null||c.channel==='main')&&['jsonrpc','session_termination'].includes(c.command_type)&&
 (c.command_type==='session_termination'||plain(c.jsonrpc));}
export function envelope(c,r){
 const value={request_id:c.request_id,channel:c.channel||'main',resp_code:r===null?204:200,
  resp_type:c.command_type==='session_termination'?'session_termination_response':r===null?'notify_ack':'jsonrpc_response'};
 if(r!==null){value.resp_json=r;value.resp_headers={'Content-Type':['application/json']};}return value;
}
async function boundedJSON(response){
 if(Number(response.headers.get('content-length'))>MAX_POLL_BYTES)fail('TUNNEL_PROTOCOL_ERROR');
 const reader=response.body?.getReader();if(!reader)fail('TUNNEL_PROTOCOL_ERROR');
 const parts=[];let size=0;
 try{while(true){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_POLL_BYTES)fail('TUNNEL_PROTOCOL_ERROR');parts.push(value);}}
 catch(e){await reader.cancel().catch(()=>{});throw e;}
 const buf=new Uint8Array(size);let n=0;for(const part of parts){buf.set(part,n);n+=part.byteLength;}
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buf));}catch{fail('TUNNEL_PROTOCOL_ERROR');}
}
function pause(ms,signal){return new Promise((resolve,reject)=>{
 if(signal.aborted){reject(new Error('STOPPED'));return;}
 const done=()=>{signal.removeEventListener('abort',abort);resolve();};
 const timer=setTimeout(done,ms);const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(new Error('STOPPED'));};signal.addEventListener('abort',abort,{once:true});
});}
export class Tunnel{
 #config;#abort=new AbortController();#cache=new Map();
 #client=crypto.randomUUID();
 #diagnostics={schema_version:1,polls_started:0,polls_ok:0,polls_empty:0,commands_received:0,
  dispatcher_started:0,dispatcher_completed:0,dispatcher_failed:0,responses_attempted:0,responses_confirmed:0,responses_gone:0,
  last_stage:'idle',last_failure_stage:'none',last_error:null,last_response:'none',last_command:'none'};
 constructor(config,mcp,{fetcher=globalThis.fetch,clock=()=>performance.now(),sleep=pause,onState=()=>{}}={}){
  this.#config=validateConfig(config);this.mcp=mcp;this.fetcher=fetcher;this.clock=clock;this.sleep=sleep;this.onState=onState;
  this.instance=crypto.randomUUID();this.running=false;
 }
 diagnosticsStatus(){return {...this.#diagnostics};}
 count(name){this.#diagnostics[name]=Math.min(999999,this.#diagnostics[name]+1);}
 failure(stage,code){this.#diagnostics.last_failure_stage=stage;this.#diagnostics.last_error=safeCode(Error(code));}
 state(code){try{this.onState({code});}catch{}}
 stop(){this.#diagnostics.last_stage='stopped';this.#abort.abort();this.#config.apiKey='';this.#cache.clear();}
 headers(extra={}){return {'Authorization':'Bearer '+this.#config.apiKey,'X-Tunnel-Client-Name':'localcart-chrome','X-Tunnel-Client-Version':VERSION,
  'X-Tunnel-Client-Instance-Id':this.instance,'X-Tunnel-MCP-Server-Info':'{"version":1,"channels":[{"name":"main","proc_affinity":true}]}',...extra};}
 async request(path,options,deadline){
  const remaining=Math.min(25000,deadline-this.clock());if(remaining<=0||this.#abort.signal.aborted)fail('STOPPED');
  const signal=AbortSignal.any([this.#abort.signal,AbortSignal.timeout(Math.max(1,Math.ceil(remaining)))]);
  return this.fetcher.call(globalThis,API+this.#config.tunnelId+path,{...options,signal,credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
 }
 async process(c,received){
  if(!validCommand(c)){this.state('TUNNEL_PROTOCOL_ERROR');return;}
  this.count('commands_received');
  const method=c.jsonrpc?.method;this.#diagnostics.last_command=c.command_type==='session_termination'?'termination':
   method==='initialize'?'initialize':method==='tools/list'?'tools_list':method==='tools/call'?'tools_call':method==='ping'?'ping':
   typeof method==='string'&&method.startsWith('notifications/')?'notification':'other';
  const deadline=deadlineFor(c,received);if(deadline<=this.clock()||this.#abort.signal.aborted)return;
  const fingerprint=JSON.stringify([c.command_type,c.channel||'main',c.jsonrpc??null]);
  // The cache contains results, not the shard token, and is bounded for this connection.
  for(const [id,x]of this.#cache)if(x.until<this.clock())this.#cache.delete(id);
  let cached=this.#cache.get(c.request_id),body;
  if(cached&&cached.fingerprint!==fingerprint){this.state('TUNNEL_DUPLICATE_CONFLICT');return;}
  if(cached)body=cached.body;
  else{
   if(c.command_type==='session_termination'||method==='initialize'){
    // The same tunnel can serve successive clients. Never replay a prior
    // client's approved cart or accept its one-shot grant in a new session.
    this.#cache.clear();
    this.#client=crypto.randomUUID();
   }
   let r=null;
   const timeout=Math.min(deadline-this.clock(),60000);
   const signal=AbortSignal.any([this.#abort.signal,AbortSignal.timeout(Math.max(1,Math.ceil(timeout)))]);
   try{
    if(c.command_type==='jsonrpc'){
     this.count('dispatcher_started');this.#diagnostics.last_stage='dispatch';
     let cancel;try{r=await Promise.race([this.mcp.handle(c.jsonrpc,{signal,timeout:Math.min(60000,deadline-this.clock()),requestId:c.request_id,client:this.#client}),new Promise((_,reject)=>{cancel=()=>reject(new Error('STOPPED'));signal.addEventListener('abort',cancel,{once:true});})]);}
     finally{signal.removeEventListener('abort',cancel);}
     this.count('dispatcher_completed');
    }
    if(signal.aborted||deadline<=this.clock())return;
    const response=envelope(c,r);
    body=JSON.stringify(response);
    if(!responseFits(body)){
     // Optional previews must never turn a valid product response into a 502.
     if(!r?.result?._meta?.previews)fail('TUNNEL_PROTOCOL_ERROR');
     delete r.result._meta.previews;
     body=JSON.stringify(response);
     if(!responseFits(body))fail('TUNNEL_PROTOCOL_ERROR');
    }
   }catch(e){
    this.count('dispatcher_failed');this.failure('dispatch',safeCode(e));
    if(signal.aborted||deadline<=this.clock())return;
    this.state('TUNNEL_PROTOCOL_ERROR');
    // A failed extension relay is not a completed MCP request. Return a bounded
    // transport failure promptly; never retry execution or echo the exception.
    // Notifications and session termination retain their acknowledgement-only
    // shape. A malformed caller ID must not become response data.
    if(c.command_type!=='jsonrpc'||!Object.hasOwn(c.jsonrpc,'id'))return;
    const id=c.jsonrpc.id;
    const validID=id===null||typeof id==='string'||typeof id==='number'&&Number.isFinite(id);
    const error={jsonrpc:'2.0',id:validID?id:null,error:{code:-32603,message:safeCode(e),
     data:{tunnel_failure:{version:1,source:'client_internal',upstream_response_received:false}}}};
    body=JSON.stringify({...envelope(c,error),resp_code:502});
    if(!responseFits(body))return;
   }
   // Retain even a maximum-size response for redelivery without re-execution.
   const size=2*(fingerprint.length+body.length);
   this.#cache.set(c.request_id,{fingerprint,body,size,until:this.clock()+120000});
   let bytes=0;for(const entry of this.#cache.values())bytes+=entry.size;
   while(this.#cache.size>128||bytes>4*MAX_RESPONSE_BYTES){const first=this.#cache.keys().next().value;bytes-=this.#cache.get(first).size;this.#cache.delete(first);}
  }
  for(let attempt=0;attempt<3&&!this.#abort.signal.aborted&&deadline>this.clock();attempt++){
   let res;this.count('responses_attempted');this.#diagnostics.last_stage='respond';
   try{res=await this.request('/response',{method:'POST',headers:this.headers({'Content-Type':'application/json','X-Tunnel-Shard-Token':c.shard_token}),body},deadline);}
   catch{this.#diagnostics.last_response='network';this.failure('response','TUNNEL_NETWORK_ERROR');if(deadline<=this.clock()||this.#abort.signal.aborted)return;}
   if(res?.ok||res?.status===404){
    this.#diagnostics.last_response=res.ok?'ok':'gone';this.count(res.ok?'responses_confirmed':'responses_gone');
    await res.body?.cancel().catch(()=>{});return;
   }
   if(res?.status===401||res?.status===403||res?.status===409){this.#diagnostics.last_response=res.status===409?'conflict':'auth';this.failure('response',res.status===409?'TUNNEL_CONFLICT':'TUNNEL_AUTH_REQUIRED');this.state(res.status===409?'TUNNEL_CONFLICT':'TUNNEL_AUTH_REQUIRED');this.stop();await res.body?.cancel().catch(()=>{});return;}
   const retry=!res||[408,429,502,503,504].includes(res.status);if(res){this.#diagnostics.last_response=retry?'retryable':'rejected';this.failure('response','TUNNEL_REPLY_UNCONFIRMED');}await res?.body?.cancel().catch(()=>{});
   if(!retry){this.state('TUNNEL_REPLY_UNCONFIRMED');return;}
   if(attempt<2)await this.sleep(Math.min(retryDelay(res,500*2**attempt),Math.max(0,deadline-this.clock())),this.#abort.signal).catch(()=>{});
  }
  if(!this.#abort.signal.aborted&&deadline>this.clock())this.state('TUNNEL_REPLY_UNCONFIRMED');
 }
 async run(){
  if(this.running)fail('INVALID_ARGUMENTS');this.running=true;let failures=0;
  try{while(!this.#abort.signal.aborted){
   let response;
   this.count('polls_started');this.#diagnostics.last_stage='poll';
   try{response=await this.request('/poll?limit=1&timeout_ms=15000',{method:'GET',headers:this.headers()},this.clock()+25000);
    const received=this.clock();
    if(response.status===401||response.status===403||response.status===409){this.failure('poll',response.status===409?'TUNNEL_CONFLICT':'TUNNEL_AUTH_REQUIRED');this.state(response.status===409?'TUNNEL_CONFLICT':'TUNNEL_AUTH_REQUIRED');await response.body?.cancel().catch(()=>{});return;}
    if(response.status===204){this.count('polls_ok');this.count('polls_empty');failures=0;this.state('CONNECTED');await this.sleep(200,this.#abort.signal).catch(()=>{});continue;}
    if(response.status===200){
     const data=await boundedJSON(response);if(!plain(data)||!Array.isArray(data.commands))fail('TUNNEL_PROTOCOL_ERROR');
     this.count('polls_ok');failures=0;this.state('CONNECTED');
     for(const c of data.commands){if(this.#abort.signal.aborted)break;await this.process(c,received);}continue;
    }
    if(response.status!==429&&response.status<500){this.failure('poll','TUNNEL_PROTOCOL_ERROR');this.state('TUNNEL_PROTOCOL_ERROR');return;}
    this.failure('poll',response.status===429?'TUNNEL_RATE_LIMITED':'TUNNEL_NETWORK_ERROR');this.state(response.status===429?'TUNNEL_RATE_LIMITED':'TUNNEL_NETWORK_ERROR');
   }catch(e){if(this.#abort.signal.aborted)break;this.failure('poll',e?.message==='TUNNEL_PROTOCOL_ERROR'?'TUNNEL_PROTOCOL_ERROR':'TUNNEL_NETWORK_ERROR');if(e?.message==='TUNNEL_PROTOCOL_ERROR'){this.state('TUNNEL_PROTOCOL_ERROR');return;}this.state('TUNNEL_NETWORK_ERROR');}
   await response?.body?.cancel().catch(()=>{});
   if(++failures>=6)return; // Reconnection, when opted in, belongs to the durable controller.
   this.#diagnostics.last_stage='poll_wait';const wait=retryDelay(response,Math.min(15000,500*2**Math.min(failures-1,5)));
   await this.sleep(wait,this.#abort.signal).catch(()=>{});
  }}finally{this.running=false;this.stop();}
 }
}
