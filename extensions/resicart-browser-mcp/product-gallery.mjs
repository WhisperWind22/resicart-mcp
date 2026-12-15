import {MAX_IMAGE_BYTES} from './product-image.mjs';

// This document runs in the MCP host's sandbox, never in the extension or a shop.
export const gallery={uri:'ui://resicart/products-v4.html',name:'Фотографии товаров',mimeType:'text/html;profile=mcp-app',
 _meta:{ui:{prefersBorder:true,csp:{connectDomains:[],resourceDomains:[]}}}};

export const galleryHTML=`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>Фотографии товаров</title>
<style>
:root{color-scheme:light dark;font:14px/1.4 system-ui,sans-serif}
body{margin:0;padding:12px;color:CanvasText}
main{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x proximity;padding-bottom:4px}
figure{margin:0;flex:1 0 min(42%,170px);min-width:0;scroll-snap-align:start}
figure:only-child{flex-basis:100%}
.photo{display:grid;grid-template:minmax(0,1fr)/minmax(0,1fr);place-items:center;border-radius:12px;background:#8881;height:168px;overflow:hidden}
figure:only-child .photo{height:246px}
img{width:100%;height:100%;min-height:0;object-fit:contain;background:white}
figcaption{margin-top:7px;overflow:hidden;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}
strong{display:block;margin-top:4px;overflow-wrap:anywhere}
small{display:block;opacity:.72;margin-top:5px}
</style></head><body>
<main aria-label="Фотографии товаров" tabindex="0"></main><small role="status">Загружаю фотографии…</small>
<script>
const strip=document.querySelector('main'),status=document.querySelector('small');
function card(title,price,photo){
 const figure=document.createElement('figure'),frame=document.createElement('div');
 frame.className='photo';frame.textContent='Фото недоступно';figure.append(frame);
 if(photo?.type==='image'&&['image/jpeg','image/webp','image/png'].includes(photo.mimeType)&&typeof photo.data==='string'&&photo.data.length<=${4*Math.ceil(MAX_IMAGE_BYTES/3)}){
  const img=new Image();img.alt=title;img.onerror=()=>{frame.textContent='Фото недоступно'};
  img.src='data:'+photo.mimeType+';base64,'+photo.data;frame.replaceChildren(img);
 }
 const caption=document.createElement('figcaption');caption.textContent=title;figure.append(caption);
 if(price){const label=document.createElement('strong');label.textContent=price;figure.append(label)}
 strip.append(figure);
}
function render(result){
 strip.replaceChildren();
 const items=result.structuredContent?.items;
 if(Array.isArray(items)){
  for(const [i,row] of items.slice(0,4).entries())card(row.name,row.price_text,result._meta?.previews?.[i]);
  status.textContent=items.length?(items.length>4?'Первые 4 из '+items.length+'. ':'')+'Цена на витрине может зависеть от скидки.':'Нет загруженных карточек.';
 }else{
  const photos=result.content?.filter(block=>block.type==='image').slice(0,4)??[];
  const {offset=0,observed_count,errors=[]}=result.structuredContent??{};
  let index=0;
  for(const photo of photos){
   while(index<4&&errors.some(e=>e.index===index))index++;
   card('Фото '+(offset+(++index)),null,photo);
  }
  status.textContent=!photos.length?'Не удалось загрузить фотографии.':observed_count>photos.length?'В карточке найдено фото: '+observed_count+'.':'';
 }
}
const send=msg=>parent.postMessage({jsonrpc:'2.0',...msg},'*');
let ready=false;
addEventListener('message',event=>{
 const msg=event.data;
 if(event.source!==parent||msg?.jsonrpc!=='2.0')return;
 if(!ready&&msg.id===1&&msg.result){
  ready=true;send({method:'ui/notifications/initialized',params:{}});
  new ResizeObserver(()=>send({method:'ui/notifications/size-changed',params:{height:document.body.offsetHeight}})).observe(document.body);
 }else if(msg.method==='ui/notifications/tool-result'&&msg.params)render(msg.params);
 else if(msg.method==='ui/resource-teardown')send({id:msg.id,result:{}});
});
function legacyOutput(){
 const api=window.openai;
 if(!ready&&api?.toolOutput?.items)render({structuredContent:api.toolOutput,_meta:api.toolResponseMetadata});
}
addEventListener('openai:set_globals',legacyOutput);
legacyOutput();
send({id:1,method:'ui/initialize',params:{appInfo:{name:'ResiCart',version:'1.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'}});
</script></body></html>`;
