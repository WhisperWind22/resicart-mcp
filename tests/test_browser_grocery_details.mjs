import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
import {publicImageURL} from '../extensions/resicart-browser-mcp/product-image.mjs';

const urls={vkusvill:'https://vkusvill.ru/goods/moloko-2-36296/',magnit:'https://magnit.ru/product/123-milk',
 lenta:'https://lenta.com/product/moloko-012345/',auchan:'https://auchan.ru/product/moloko-bezlakt-3-2-1l-mol-mir/',metro:'https://online.metro-cc.ru/products/moloko-parmalat-500ml'};
function fixture(store,{url=urls[store],canonical=url=>url,revokeAfterRead=false,imagesAllowed=true}={}){
 const reads=[],downloads=[];
 const observations={details:{ingredients:'Молоко, соль',nutrition:{basis:'на порцию 250 мл',energy_kcal:'120',protein_g:'8,5',fat_g:'0',carbs_g:'неизвестно',private:'SECRET'},rating:{value:4.8,count:23,source:'visible_dom'},author:'SECRET'},
  reviews:{product_url:url,reviews:[1,2,3].map(i=>({review_id:`r${i}`,text:`Отзыв ${i}`,rating:i,date_text:null,image_urls:[],profile:'SECRET'}))}};
 let tab,now=0,permitted=true;
 const api={extension:{inIncognitoContext:false},permissions:{contains:async({origins})=>permitted&&(imagesAllowed||!origins.some(x=>['https://img.vkusvill.ru/*','https://damcdn.samokat.ru/*'].includes(x)))},tabs:{
  create:async options=>({...tab={...options,url:canonical(options.url),id:5,incognito:false,status:'complete'}}),get:async()=>({...tab}),update:async(_,opts)=>({...Object.assign(tab,opts,opts.url?{url:canonical(opts.url)}:{})})},
  scripting:{executeScript:async({args:[{kind,expectedURL}]})=>{
   reads.push(kind);
   if(revokeAfterRead)permitted=false;
   const row={url,name:'Молоко 1 л',price_text:'99 ₽'};
   return [{frameId:0,documentId:'fixture',result:{page_url:expectedURL,...(store==='lavka'?{sku:'a'.repeat(44)}:{}),...(observations[kind]??{items:[row]})}}];
  }}};
 const adapter=new BrowserAdapter(api,[store],{clock:()=>now,sleep:async ms=>{now+=ms;},imageFetcher:async(src,opts)=>{
  assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error');downloads.push(src);
  return new Response(Uint8Array.of(255,216,255,224,0,4,0,0,255,217),{headers:{'Content-Type':'image/jpeg'}});
 }});
 const mcp=new MCP(adapter);
 const call=async(name,args={url})=>{
  const rpc=await mcp.handle({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:{store,...args}}});
  assert.equal(rpc.error,undefined);return rpc.result.structuredContent;
 };
 return {adapter,call,reads,observations,downloads,url,grant:()=>adapter.refs.set(store+'|'+url,now+600000),expire:()=>{now+=600000;},deny:()=>{permitted=false;}};
}

test('Samokat requests a bound PDP gallery, rejects thumbnails and pages beyond image eight',async()=>{
 const url='https://samokat.ru/product/fixture-milk';
 const pics=Array.from({length:10},(_,i)=>`https://damcdn.samokat.ru/dam-storage-ext-env-prod/2026/06/10000000-0000-4000-8000-00000000000${i}?resolution=1000x1000`);
 const f=fixture('samokat',{url});f.grant();
 f.observations.images={image_urls:[pics[0].replace('1000x1000','480x480'),...pics,pics[0]+'&other=1']};
 const view=(session,offset)=>session.call('view_grocery_product_images',{product:url,offset});
 const first=await view(f,0);
 assert.equal(first.observed_count,10);assert.equal(first.next_offset,4);
 const last=await view(f,8);
 assert.equal(last.returned,2);assert.equal(last.next_offset,null);
 assert.deepEqual(f.downloads,[...pics.slice(0,4),...pics.slice(8)]);
 assert.ok(!JSON.stringify(last).includes('damcdn'));
 const denied=fixture('samokat',{url,imagesAllowed:false});denied.grant();
 assert.equal((await view(denied,0)).error,'IMAGE_PERMISSION_REQUIRED');
 assert.deepEqual(denied.reads,[]);assert.deepEqual(denied.downloads,[]);
 const drift=fixture('samokat',{url});drift.grant();
 let reads=0;
 Object.defineProperty(drift.observations,'images',{get:()=>({image_urls:[pics[reads++]]})});
 assert.equal((await view(drift,0)).error,'IMAGE_NOT_AVAILABLE');
 assert.deepEqual(drift.downloads,[]);
});
test('Lavka binds food, gallery and anonymous review images to the original storefront',async()=>{
 for(const prefix of ['','supermarket/']){
  const url='https://lavka.yandex.ru/'+prefix+'good/milk',photo='https://avatars.mds.yandex.net/get-grocery-goods/fixture/600x600';
  const f=fixture('lavka',{url});f.grant();
  f.observations.images={image_urls:[photo]};
  f.observations.reviews.reviews=[{review_id:null,text:'Молоко',image_urls:[photo]}];
  assert.equal((await f.call('get_grocery_details')).ingredients,'Молоко, соль');
  assert.equal((await f.call('view_grocery_product_images',{product:url})).observed_count,1);
  const {reviews}=await f.call('get_browser_reviews');
  assert.equal(reviews[0].photo_count,1);
  assert.equal(reviews[0].image_urls,undefined);
  assert.ok(reviews[0].review_ref);
  assert.equal((await f.call('view_browser_review_images',{review_ref:reviews[0].review_ref})).error,undefined);
  assert.deepEqual(f.downloads,[photo,photo]);
  const other=fixture('lavka',{url,canonical:()=>prefix?url.replace('supermarket/',''):url.replace('/good/','/supermarket/good/')});
  other.grant();assert.equal((await other.call('get_grocery_details')).error,'PAGE_CHANGED');
 }
});
test('Lavka rejects a replacement SKU even when slug, reviews, document and image URLs stay identical',async()=>{
 const url='https://lavka.yandex.ru/supermarket/good/milk';
 const image='https://avatars.mds.yandex.net/get-grocery-goods/1234/10000000-0000-0000-0000-000000000001/500x500';
 const f=fixture('lavka',{url});f.grant();
 f.observations.images={image_urls:[image]};
 assert.equal((await f.call('view_browser_product_images')).observed_count,1);
 f.observations.images.sku='b'.repeat(44);
 assert.equal((await f.call('view_browser_product_images')).error,'PRODUCT_REFERENCE_EXPIRED');
 assert.deepEqual(f.downloads,[image]);
 const g=fixture('lavka',{url});g.grant();
 g.observations.reviews.reviews[0].image_urls=[image];
 const first=await g.call('get_browser_reviews',{url,limit:1});
 g.observations.reviews.sku='b'.repeat(44);
 assert.equal((await g.call('view_browser_review_images',{review_ref:first.reviews[0].review_ref})).error,'REVIEW_REFERENCE_EXPIRED');
 assert.equal((await g.call('get_grocery_details')).error,'PRODUCT_REFERENCE_EXPIRED');
 assert.deepEqual(g.downloads,[]);
});
test('Lavka does not join a reusable catalog slug to a new PDP composition or price',async()=>{
 for(const slug of ['milk','a'.repeat(44)]){
  const url='https://lavka.yandex.ru/good/'+slug;
  const f=fixture('lavka',{url});f.grant();
  const source='visible_dom',price_text='89 ₽';
  f.adapter.rememberGroceryOffers('lavka',[{name:'Молоко 1 л',url,price_text,price_source:source,
   price_candidates:[{source,text:price_text}],prices:[{source,amount:89,currency:'RUB',kind:'unknown'}]}]);
  await f.call('get_grocery_details');
  const groups=[{lines:[{need:{unit:'pcs',amount:1},urls:[url]}]}];
  const quote=await f.call('select_grocery_list',{groups});
  const exclusion=await f.call('select_grocery_list',{groups,rules:{excluded_ingredients:['соль']}});
  assert.equal(quote.goods_minor,slug==='milk'?null:8900);
  assert.equal(exclusion.lines[0].candidates[0].status,slug==='milk'?'unverified':'incompatible');
 }
});

test('ingredient exclusions use only details bound to this observation and never survive catalogue replacement',async()=>{
 const f=fixture('vkusvill');
 const pick=async()=>{
  const result=await f.call('select_grocery_list',{rules:{excluded_ingredients:['соль']},
   groups:[{lines:[{need:{unit:'pcs',amount:1},urls:[f.url]}]}]});
  return result.lines[0].candidates[0].status;
 };
 await f.call('search_browser_products',{query:'Молоко'});
 assert.equal(await pick(),'unverified');
 await f.call('get_grocery_details');
 assert.equal(await pick(),'incompatible');
 await f.call('search_browser_products',{query:'Молоко'});
 assert.equal(await pick(),'unverified');
 assert.deepEqual(f.reads,['catalog','details','catalog']);
});

test('public grocery details are opt-in, tied to fresh URLs and preserve the observed portion',async()=>{
 for(const store of Object.keys(urls)){
  const f=fixture(store);
  assert.equal((await f.call('get_grocery_details')).error,'PRODUCT_REFERENCE_EXPIRED');
  const search=await f.call('search_browser_products',{query:'Молоко'});
  assert.equal(search.items[0].url,f.url);assert.equal(search.items[0].ingredients,undefined);
  assert.deepEqual(f.reads,['catalog']);
  const details=await f.call('get_grocery_details');
  assert.equal(details.ingredients,'Молоко, соль',store);
  assert.deepEqual(details.nutrition,{basis:'на порцию 250 мл',energy_kcal:'120',protein_g:'8,5',fat_g:'0'});
  assert.deepEqual(details.rating,{value:4.8,count:23});assert.doesNotMatch(JSON.stringify(details),/SECRET/);
  assert.deepEqual(f.downloads,[]);assert.deepEqual(f.reads,['catalog','details']);
  f.expire();assert.equal((await f.call('get_grocery_details')).error,'PRODUCT_REFERENCE_EXPIRED');
 }
});

test('missing or invalid labels never imply a zero or a default basis; a different page cannot supply ingredients',async()=>{
 const f=fixture('vkusvill');f.grant();
 f.observations.details={ingredients:'x'.repeat(4001),nutrition:{protein_g:'3.2'},rating:{source:'visible_dom',value:6}};
 const result=await f.call('get_grocery_details');assert.equal(result.ingredients,null);assert.equal(result.rating,null);
 assert.deepEqual(result.nutrition,{basis:null,protein_g:'3.2'});
 f.observations.details.page_url=urls.lenta;assert.equal((await f.call('get_grocery_details')).error,'PAGE_CHANGED');
 f.deny();assert.equal((await f.call('get_grocery_details')).error,'STORE_PERMISSION_REQUIRED');
});

const photo=n=>`https://img.vkusvill.ru/pim/images/site/site_BigWebP/fixture-${n}.webp`;

test('product photos are fetched only on request, paged beyond eight and bound to the product gallery',async()=>{
 const f=fixture('vkusvill');f.grant();
 const image_urls=Array.from({length:11},(_,i)=>photo(i));
 f.observations.details.image_urls=image_urls;f.observations.images={image_urls};
 const details=await f.call('get_grocery_details');assert.equal(details.photo_count,11);
 assert.deepEqual(f.downloads,[]);assert.doesNotMatch(JSON.stringify(details),/img.vkusvill/);
 const page=await f.call('view_grocery_product_images',{product:f.url,offset:8,limit:2});
 assert.equal(page.next_offset,10);assert.deepEqual(f.downloads,[photo(8),photo(9)]);
 f.observations.images={image_urls:[]};
 assert.equal((await f.call('view_browser_product_images')).error,'IMAGE_NOT_AVAILABLE');
 assert.equal(f.downloads.length,2);
});

test('review images never come from a different review or changed DOM',async()=>{
 const f=fixture('vkusvill');f.grant();
 const [one,two]=f.observations.reviews.reviews;
 one.image_urls=[photo(1)];two.image_urls=[photo(2)];two.text=null;
 const page=await f.call('get_browser_reviews',{url:f.url,photos_only:true,sort:'rating_desc'});
 const review_ref=page.reviews[0].review_ref;
 assert.equal(page.reviews[0].photo_count,1);assert.doesNotMatch(JSON.stringify(page),/img\.vkusvill/);
 const view=()=>f.call('view_browser_review_images',{review_ref});
 assert.equal((await view()).review_id,'r2');assert.deepEqual(f.downloads,[photo(2)]);
 two.image_urls=[photo(1)];assert.equal((await view()).error,'REVIEW_REFERENCE_EXPIRED');
 assert.deepEqual(f.downloads,[photo(2)]);
});

test('a canonical slash redirect retains the issued URL in details, image cache and review cursor',async()=>{
 const f=fixture('vkusvill',{canonical:url=>url.replace(/\/$/,'')});f.grant();
 f.observations.images={image_urls:[photo(1)]};f.observations.reviews.product_url=f.url.slice(0,-1);
 assert.equal((await f.call('get_grocery_details')).url,f.url);
 assert.equal((await f.call('view_browser_product_images')).product_url,f.url);
 const first=await f.call('get_browser_reviews',{url:f.url,limit:1});
 assert.equal(first.product_url,f.url);
 assert.equal((await f.call('get_browser_reviews',{url:f.url,cursor:first.next_cursor})).reviews[0].text,'Отзыв 2');
});

test('reviews cannot escape revoked access; CDN denial leaves text readable',async()=>{
 const f=fixture('vkusvill',{revokeAfterRead:true});f.grant();
 assert.equal((await f.call('get_browser_reviews')).error,'STORE_PERMISSION_REQUIRED');
 const other=fixture('vkusvill',{imagesAllowed:false});other.grant();
 assert.equal((await other.call('get_grocery_details')).ingredients,'Молоко, соль');
 assert.equal((await other.call('view_browser_product_images')).error,'IMAGE_PERMISSION_REQUIRED');
 assert.deepEqual(other.downloads,[]);
});

test('Magnit photos without retailer review IDs are accessible only through the unchanged snapshot',async()=>{
 const f=fixture('magnit');f.grant();
 const src='https://ugc-media.prod.ya.magnit.ru/reviews/x200/aa/bb/123456789012345678901234.jpeg';
 const row={review_id:null,text:null,rating:5,image_urls:[src]};
 f.observations.reviews.reviews.unshift(row);
 const result=await f.call('get_browser_reviews',{url:f.url,photos_only:true});
 assert.equal(result.reviews[0].review_id,null);assert.equal(result.reviews[0].photo_count,1);
 const view=()=>f.call('view_browser_review_images',{review_ref:result.reviews[0].review_ref});
 assert.equal((await view()).returned,1);assert.deepEqual(f.downloads,[src]);
 row.rating=3;assert.equal((await view()).error,'REVIEW_REFERENCE_EXPIRED');
});

test('guest media rejects general shop URLs, foreign transformers, query strings and cross-store photos',()=>{
 for(const url of ['https://www.auchan.ru/account/avatar.jpg','https://www.auchan.ru/f/c/insecure/w:520/fn:pic/plain/https://example.org/files/original/123/',photo(1)])
  assert.equal(publicImageURL('auchan',url),null);
 for(const url of [photo(1)+'?secret=1',photo(2)+'#fragment','https://img.vkusvill.ru/profile/123.jpg'])
  assert.equal(publicImageURL('vkusvill',url),null);
});

test('same-document grocery review replacement invalidates pagination without fetching photos',async()=>{
 const f=fixture('vkusvill');f.grant();
 const first=await f.call('get_browser_reviews',{url:f.url,sort:'rating_desc',limit:1});
 assert.equal(first.reviews[0].rating,3);assert.doesNotMatch(JSON.stringify(first),/SECRET/);
 const next=()=>f.call('get_browser_reviews',{url:f.url,cursor:first.next_cursor});
 assert.equal((await next()).reviews[0].rating,2);
 f.observations.reviews.reviews[0].text='Замена';assert.equal((await next()).error,'REVIEW_CURSOR_EXPIRED');
 assert.deepEqual(f.downloads,[]);
});
