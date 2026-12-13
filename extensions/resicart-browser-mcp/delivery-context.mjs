/** Tracks only observable header-label changes, never address or courier proof. */
import {store as knownStore,fail} from './schema.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function normalizedLabel(value){
 if(value===null||value===undefined)return null;
 if(typeof value!=='string'||value.length>300||!value.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value))fail('INVALID_ARGUMENTS');
 return value.replace(/\s+/g,' ').trim()||null;
}
export class DeliveryContext{
 #contexts=new Map();#closed=false;#tokenFactory;
 constructor({tokenFactory=()=>crypto.randomUUID()}={}){this.#tokenFactory=tokenFactory;}
 observe({store,label}){
  if(this.#closed)fail('STOPPED');knownStore(store);
  const current=normalizedLabel(label),previous=this.#contexts.get(store);
  if(previous&&previous.label===current)return {context_revision:previous.revision,changed:false};
  const revision=this.#tokenFactory();
  if(typeof revision!=='string'||!UUID.test(revision)||[...this.#contexts.values()].some(value=>value.revision===revision))fail('INVALID_ARGUMENTS');
  this.#contexts.set(store,{label:current,revision});
  return {context_revision:revision,changed:!!previous};
 }
 revision(store){knownStore(store);return this.#contexts.get(store)?.revision??null;}
 invalidate(store){knownStore(store);return this.#contexts.delete(store);}
 close(){this.#closed=true;this.#contexts.clear();}
}
