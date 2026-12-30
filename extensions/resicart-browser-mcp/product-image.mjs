/** Fetch one already-observed public product photograph, never merchant cookies. */
import {fail} from './schema.mjs';
import {publicSamokatImageURL} from './samokat-gallery.mjs';
export const MAX_IMAGE_BYTES=1024*1024;
// Guest catalogs use exact, store-specific public media paths. Never fetch a
// general same-origin URL (especially a nested URL in an image transformer).
const groceryMedia={
 vkusvill:['img.vkusvill.ru',/^\/pim\/images\/site\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.(?:webp|jpe?g|png)$/i],
 magnit:['images-foodtech.magnit.ru',/^\/[\w-]{43}\/rs:fit:1600:1600\/plain\/s3:\/\/img-dostavka\/catalog\/(?:pim\/goods\/\d+\/image\/[0-9a-f]{32}|uf\/[0-9a-f]{3}\/[0-9a-f]{32}\/[0-9a-f]{32})\.(?:jpeg|jpg|png)@webp$/],
 lenta:['cdn.api.lenta.com',/^\/resample\/webp\/(?:250x250|900x900)\/photo\/\d+\/catalog-image\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:png|jpg|jpeg)$/],
 auchan:['www.auchan.ru',/^\/files\/original\/\d+\/$/],
 metro:['cdn.metro-cc.ru',/^\/ru\/ru_pim_\d+_\d+\.(?:png|jpe?g|webp)$/i]
};
const HOST={ozon_fresh:/^ir(?:-[0-9]+)?\.ozone\.ru$/,ozon:/^ir(?:-[0-9]+)?\.ozone\.ru$/,wildberries:/^(?:basket-\d{2,3}\.wbbasket|[a-z]{3}-basket-cdn-\d{2,3}\.geobasket)\.ru$/,
 lamoda:/^[a-z0-9-]+\.lmcdn\.ru$/,lavka:/^avatars\.mds\.yandex\.net$/,yandex_market:/^avatars\.mds\.yandex\.net$/,
 aliexpress:/^(?:[a-z0-9-]+\.)?(?:alicdn\.com|aliexpress-media\.com)$/};
export const IMAGE_ORIGINS=Object.freeze({
 samokat:['https://damcdn.samokat.ru/*'],
 ...Object.fromEntries(Object.entries(groceryMedia).map(([store,[host]])=>[store,[`https://${host}/*`]])),
 magnit:['https://images-foodtech.magnit.ru/*','https://ugc-media.prod.ya.magnit.ru/*'],
 ozon_fresh:['https://*.ozone.ru/*'],ozon:['https://*.ozone.ru/*'],wildberries:['https://*.wbbasket.ru/*'],
 lamoda:['https://*.lmcdn.ru/*'],lavka:['https://avatars.mds.yandex.net/*'],yandex_market:['https://avatars.mds.yandex.net/*'],
 aliexpress:['https://*.alicdn.com/*','https://alicdn.com/*','https://*.aliexpress-media.com/*','https://aliexpress-media.com/*']});
export function imagePermissions(ids,regional=false){
 const origins=new Set(ids.flatMap(id=>IMAGE_ORIGINS[id]??[]));
 if(regional&&ids.includes('wildberries'))origins.add('https://*.geobasket.ru/*');
 return {origins:[...origins]};
}
export function publicImageURL(store,value){
 if(store==='samokat')return publicSamokatImageURL(value);
 try{const u=new URL(value);
  if(typeof value!=='string'||value.length>2000||u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash)return null;
  if(store==='magnit'&&u.hostname==='ugc-media.prod.ya.magnit.ru')
   return /^\/reviews\/x200\/[a-z0-9]{2}\/[a-z0-9]{2}\/[a-z0-9]{24,64}\.jpeg$/.test(u.pathname)?u.href:null;
  const media=groceryMedia[store];
  if(media)return u.hostname===media[0]&&media[1].test(u.pathname)?u.href:null;
  if(!HOST[store]?.test(u.hostname))return null;
  if(store==='wildberries'&&u.hostname.endsWith('.geobasket.ru')&&!/^\/vol\d+\/part\d+\/\d+\/images\/(?:big|c\d+x\d+)\/\d+\.(?:webp|jpg|avif)$/i.test(u.pathname))return null;
  return u.href;
 }catch{return null;}
}
function signature(bytes){
 if(bytes.length>=16&&String.fromCharCode(...bytes.slice(4,8))==='ftyp'){
  const size=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(0);
  if(size>=16&&size<=bytes.length&&size%4===0){
   const brands=[String.fromCharCode(...bytes.slice(8,12))];
   for(let i=16;i<size;i+=4)brands.push(String.fromCharCode(...bytes.slice(i,i+4)));
   if(brands.includes('avif')&&!brands.includes('avis'))return 'image/avif';
  }
 }
 if(bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
 if(bytes.length>=8&&[137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b))return 'image/png';
 if(bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==='RIFF'&&String.fromCharCode(...bytes.slice(8,12))==='WEBP')return 'image/webp';
 return null;
}
function base64(bytes){
 const pieces=[];for(let i=0;i<bytes.length;i+=16384)pieces.push(String.fromCharCode(...bytes.subarray(i,i+16384)));
 return btoa(pieces.join(''));
}
// Browser codec operations do not accept AbortSignal. Stop waiting on abort and
// close a decoded bitmap even if it arrives after the caller's deadline.
function bounded(promise,signal,late=()=>{}){
 return new Promise((resolve,reject)=>{
  let settled=false;
  const abort=()=>{if(!settled){settled=true;reject(new Error('STOPPED'));}};
  if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});
  Promise.resolve(promise).then(value=>{
   signal.removeEventListener('abort',abort);
   if(settled){late(value);return;}settled=true;resolve(value);
  },error=>{signal.removeEventListener('abort',abort);if(!settled){settled=true;reject(error);}});
 });
}
const PREVIEW_BYTES=96*1024;
async function supportedImage(bytes,mime,signal,preview){
 if(mime!=='image/avif'&&(!preview||bytes.length<=PREVIEW_BYTES))return {bytes,mime};
 if(typeof globalThis.createImageBitmap!=='function'||typeof globalThis.OffscreenCanvas!=='function')fail('IMAGE_TYPE_UNSUPPORTED');
 let bitmap;
 try{
  bitmap=await bounded(globalThis.createImageBitmap(new Blob([bytes],{type:mime})),signal,b=>b.close());
  const {width,height}=bitmap;
  if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width>4096||height>4096||width*height>16000000)fail('IMAGE_TOO_LARGE');
  if(signal.aborted)fail('STOPPED');
  const scale=preview?Math.min(1,360/Math.max(width,height)):1;
  const w=Math.max(1,Math.round(width*scale)),h=Math.max(1,Math.round(height*scale));
  const canvas=new OffscreenCanvas(w,h),context=canvas.getContext('2d');
  if(!context)fail('IMAGE_TYPE_UNSUPPORTED');context.drawImage(bitmap,0,0,w,h);
  const blob=await bounded(canvas.convertToBlob({type:'image/webp',quality:.85}),signal);
  if(!['image/webp','image/png','image/jpeg'].includes(blob.type))fail('IMAGE_TYPE_UNSUPPORTED');
  const max=preview?PREVIEW_BYTES:MAX_IMAGE_BYTES;
  if(blob.size>max)fail('IMAGE_TOO_LARGE');
  const output=new Uint8Array(await bounded(blob.arrayBuffer(),signal));
  if(output.byteLength>max)fail('IMAGE_TOO_LARGE');
  if(signature(output)!==blob.type)fail('IMAGE_TYPE_UNSUPPORTED');
  return {bytes:output,mime:blob.type};
 }finally{bitmap?.close();}
}
export async function fetchProductImage(store,url,{fetcher=globalThis.fetch,signal,preview=false}={}){
 if(signal?.aborted)fail('STOPPED');
 if(publicImageURL(store,url)!==url)fail('IMAGE_NOT_AVAILABLE');
 const bound=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(10000)]);
 let response,reader;
 try{
  response=await fetcher(url,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal:bound});
  if(bound.aborted)fail(signal?.aborted?'STOPPED':'BROWSER_TIMEOUT');
  if(!response.ok||response.redirected||response.url&&response.url!==url)fail('IMAGE_NOT_AVAILABLE');
  let mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if(store==='auchan'&&mime==='image/pjpeg')mime='image/jpeg';
  // Observed Lamoda CDN JPEGs also use generic binary metadata; inspect only this bounded body.
  const lamodaBinary=store==='lamoda'&&mime==='application/octet-stream';
  if(!lamodaBinary&&!['image/jpeg','image/png','image/webp','image/avif'].includes(mime))fail('IMAGE_TYPE_UNSUPPORTED');
  const declared=response.headers.get('content-length');
  if(declared!==null&&(!/^[0-9]+$/.test(declared)||Number(declared)>MAX_IMAGE_BYTES))fail('IMAGE_TOO_LARGE');
  reader=response.body?.getReader();if(!reader)fail('IMAGE_NOT_AVAILABLE');
  const parts=[];let size=0;
  while(true){
   if(bound.aborted)fail(signal?.aborted?'STOPPED':'BROWSER_TIMEOUT');
   const {done,value}=await reader.read();if(done)break;
   size+=value.byteLength;if(size>MAX_IMAGE_BYTES)fail('IMAGE_TOO_LARGE');parts.push(value);
  }
  if(bound.aborted)fail(signal?.aborted?'STOPPED':'BROWSER_TIMEOUT');
  const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
  const detected=signature(bytes);
  if(lamodaBinary)mime=detected;
  if(!detected||detected!==mime)fail('IMAGE_TYPE_UNSUPPORTED');
  const output=await supportedImage(bytes,mime,bound,preview);
  if(bound.aborted)fail(signal?.aborted?'STOPPED':'BROWSER_TIMEOUT');
  return {type:'image',data:base64(output.bytes),mimeType:output.mime};
 }catch(e){
  if(signal?.aborted)fail('STOPPED');if(bound.aborted)fail('BROWSER_TIMEOUT');
  if(['IMAGE_NOT_AVAILABLE','IMAGE_TYPE_UNSUPPORTED','IMAGE_TOO_LARGE'].includes(e?.message))throw e;
  fail('IMAGE_NOT_AVAILABLE');
 }finally{
  if(reader)await reader.cancel().catch(()=>{});else await response?.body?.cancel().catch(()=>{});
 }
}
