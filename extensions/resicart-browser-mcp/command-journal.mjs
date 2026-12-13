import {plain,text,fail} from './schema.mjs';

const KEY='browserMcpCommandJournal',TTL=86400000,MAX=4096;
// The service worker is the only writer. Share its queue across Connection
// instances so overlapping claims cannot overwrite each other's tombstones.
const queues=new WeakMap();
const shape=(value,keys)=>plain(value)&&Object.keys(value).sort().join(',')===keys;
function entries(value,now){
 if(!shape(value,'entries,version')||value.version!==1||!Array.isArray(value.entries)||value.entries.length>MAX)fail('TUNNEL_PROTOCOL_ERROR');
 const seen=new Set(),active=[];
 for(const entry of value.entries){
  if(!shape(entry,'claimedAt,digest')||typeof entry.digest!=='string'||!/^[a-f0-9]{64}$/.test(entry.digest)||
    !Number.isSafeInteger(entry.claimedAt)||entry.claimedAt<0||entry.claimedAt>now||seen.has(entry.digest))fail('TUNNEL_PROTOCOL_ERROR');
  seen.add(entry.digest);if(now-entry.claimedAt<TTL)active.push(entry);
 }
 return active;
}

/** A bounded 24-hour replay guard for read-only browser commands, not a
 * permanent exactly-once log. Only digests and claim times enter local storage.
 * A claim remains after unknown outcomes; it never stores a payload or result.
 */
export class CommandJournal{
 #storage;#clock;
 constructor(api,{clock=()=>Date.now()}={}){this.#storage=api?.storage?.local;this.#clock=clock;}
 async claim(tunnelId,requestId){
  if(typeof tunnelId!=='string'||!/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(tunnelId)||!text(requestId,1024))fail('TUNNEL_PROTOCOL_ERROR');
  const storage=this.#storage;if(!storage||typeof storage.get!=='function'||typeof storage.set!=='function')fail('TUNNEL_REPLAY_GUARD_FAILED');
  const pending=(queues.get(storage)??Promise.resolve()).then(()=>this.#claim(tunnelId,requestId));
  queues.set(storage,pending.catch(()=>{}));return pending;
 }
 async #claim(tunnelId,requestId){
  let now;try{now=this.#clock();}catch{fail('TUNNEL_PROTOCOL_ERROR');}
  if(!Number.isSafeInteger(now)||now<0)fail('TUNNEL_PROTOCOL_ERROR');
  let digest;
  try{const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(tunnelId+'\0'+requestId)));
   if(bytes.length!==32)fail('TUNNEL_REPLAY_GUARD_FAILED');digest=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
  }catch{fail('TUNNEL_REPLAY_GUARD_FAILED');}
  let stored;try{stored=await this.#storage.get(KEY);}catch{fail('TUNNEL_REPLAY_GUARD_FAILED');}
  if(!plain(stored))fail('TUNNEL_PROTOCOL_ERROR');
  const active=Object.hasOwn(stored,KEY)?entries(stored[KEY],now):[];
  if(active.some(entry=>entry.digest===digest))fail('TUNNEL_REQUEST_ALREADY_SEEN');
  if(active.length>=MAX)fail('TUNNEL_REPLAY_GUARD_FULL');
  active.push({digest,claimedAt:now});
  try{await this.#storage.set({[KEY]:{version:1,entries:active}});}catch{fail('TUNNEL_REPLAY_GUARD_FAILED');}
 }
}
