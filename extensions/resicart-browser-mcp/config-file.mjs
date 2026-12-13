import {validateConfig} from './tunnel.mjs';
/** User-selected local file only; no URL, storage, logs or automatic connection. */
export async function readLocalConfig(file){
 try{
  if(!file||!Number.isSafeInteger(file.size)||file.size<1||file.size>2048||typeof file.text!=='function')throw Error();
  const raw=await file.text();
  if(typeof raw!=='string'||new TextEncoder().encode(raw).length>2048)throw Error();
  return validateConfig(JSON.parse(raw));
 }catch{throw Error('INVALID_ARGUMENTS');}
}
