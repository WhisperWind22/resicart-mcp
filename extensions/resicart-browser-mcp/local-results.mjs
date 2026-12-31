import {STORES,guestGroceryStores,productURL} from './schema.mjs';

function node(tag,text){
 const el=document.createElement(tag);
 if(text)el.textContent=text;
 return el;
}

function caption(item){
 const visible=new Set(),markup=new Set();
 function add(text,source){if(text)(source==='json_ld'?markup:visible).add(text);}
 add(item.price_text,item.price_source);
 for(const p of item.price_candidates??[])add(p.text,p.source);
 for(const text of visible)markup.delete(text);
 const label=[...visible].join(' · ')||'Цена на витрине не указана';
 return markup.size?`${label} · Из разметки сайта (JSON-LD): ${[...markup].join(' · ')}`:label;
}

async function showPhoto(article,image,name){
 // Only bytes checked by the extension's public CDN reader. Never load a shop URL in settings.
 const bytes=Uint8Array.from(atob(image.data),c=>c.charCodeAt(0));
 const src=URL.createObjectURL(new Blob([bytes],{type:image.mimeType}));
 const photo=node('img');photo.alt=name;photo.src=src;
 try{await photo.decode();article.append(photo);}
 catch{throw Error('IMAGE_NOT_AVAILABLE');}
 finally{URL.revokeObjectURL(src);}
}

export function showLocalResults(root,store,items,run){
 for(const item of items){
  const article=node('article');
  article.append(node('h3',item.name),node('strong',caption(item)));
  root.append(article);
  let url;
  try{url=productURL(store,item.url);}catch{continue;}
  const link=node('a','Открыть на сайте');link.href=url;link.target='_blank';link.rel='noopener noreferrer';
  const actions=node('div');actions.className='actions';actions.append(link);article.append(actions);
  const details=node('div'),status=node('div');status.setAttribute('role','status');
  article.append(details,status);
  function action(label,method,render){
   const button=node('button',label);button.type='button';actions.append(button);
   button.onclick=()=>run(method,{store,url},status,async data=>{
    await render(data);button.remove();
   });
  }
  action('Подробнее','get_browser_product',data=>{
   const product=data.items?.[0];if(!product)throw Error('PAGE_CHANGED');
   url=productURL(store,product.url);link.href=url;
   details.append(node('strong','На странице товара: '+caption(product)));
   if(product.sku)details.append(node('p','Артикул: '+product.sku));
   if(product.name!==item.name)details.append(node('p',product.name));
   if(product.description)details.append(node('p',product.description));
   if(!STORES[store].catalog||guestGroceryStores.includes(store)){
    action('Показать фото','view_browser_product_image',result=>showPhoto(article,result.image,product.name));
   }
  });
 }
}
