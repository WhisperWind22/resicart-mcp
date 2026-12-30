import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readGroceryDetails} from '../extensions/resicart-browser-mcp/grocery-lavka.mjs';

const origin='https://lavka.yandex.ru';
const sku='1'.repeat(44),otherSKU='2'.repeat(44),name='Тестовое молоко';
const url=(format,slug='fixture-milk')=>`${origin}/${format==='large'?'supermarket/':''}good/${slug}`;
const media=n=>`https://avatars.mds.yandex.net/get-grocery-goods/1234/10000000-0000-0000-0000-${String(n).padStart(12,'0')}/500x500-orig`;
const schema=(property,type)=>`[itemscope][itemprop~="${property}"]:is([itemtype="http://schema.org/${type}"],[itemtype="https://schema.org/${type}"])`;
const productScope='[itemscope]:is([itemtype="http://schema.org/Product"],[itemtype="https://schema.org/Product"])';
const review=schema('review','Review');
const traitsSelector='dl[data-testid^="traits-list-"]';
const imgSelector='img[data-testid="snippet-image"]';
const ownPhotos='img[itemprop~="image"]';
const thumbSelector=':scope > li button[data-testid="product-image-item"]';
const photo=(src,extra)=>node('',{src},extra);
const decorative=img=>node('',{'data-testid':'product-thumb'}).scope('[aria-hidden="true"]').select('img',img);

function node(innerText='',attrs={},extra={}){
 const queries=new Map(),scopes=new Set();
 return {innerText,tagName:'DIV',...extra,
  select(selector,...nodes){queries.set(selector,nodes);for(const n of nodes)n.parentElement??=this;return this;},
  scope(selector){scopes.add(selector);if(selector.includes('[itemscope]'))scopes.add('[itemscope]');return this;},
  querySelectorAll(selector){return queries.get(selector)??[];},
  querySelector(selector){return this.querySelectorAll(selector)[0]??null;},
  matches(selector){return scopes.has(selector);},
  closest(selector){return this.matches(selector)?this:this.parentElement?.closest(selector)??null;},
  getAttribute(key){return attrs[key]??null;},
  getClientRects(){return this.hidden?[]:[{}];},
  checkVisibility(){return !this.hidden;},
  contains(n){return n===this.control;},
 };
}

function fixture(format,{slug,canonical,offer,merchantSKU=sku,productName=name,additional=[],basis='perPortion',basisText,readyState='complete',framed=false,title='Лавка'}={}){
 const page=url(format,slug);
 const ld=node('',{}, {textContent:JSON.stringify({'@graph':[
  {'@type':'Product','@id':merchantSKU,name:productName,offers:{url:offer??page}},...additional,
 ]})});
 const header=node().select('h1[data-testid="product-title"][itemprop="name"]',node(name));
 const ingredients=node().select(':scope > h3',node('Полный состав')).select(':scope > p',node(' Молоко\u00a0 и закваска. '));
 const list=node('',{'data-testid':`traits-list-${basis}`});
 for(const [id,label,amount] of [['calories','ккал','420,1'],['protein','белки','31.5'],['fat','жиры','0'],['carbohydrate','углеводы','48,4']]){
  const term=node(label,{}, {tagName:'DT'});
  list.select(`:scope > div > dd[data-testid="trait-value-${id}"]`,node(amount,{}, {previousElementSibling:term}));
 }
 const labels=Object.fromEntries([['perPortion','На упаковку'],['per100g','На 100 г']].map(([key,caption])=>[
  key,node(key===basis?basisText??caption:caption,{}, {control:{checked:key===basis,name:key,type:'radio'}}),
 ]));
 const traits=node().select(traitsSelector,list);
 for(const [key,label] of Object.entries(labels))traits.select(`label[data-testid="pfc-traits-button-${key}"]`,label);
 const info=node().select('section[data-testid="traits-block"]',traits)
  .select('[data-testid="description-block"] > [data-testid="description-item-ingredientsLoc"] > div',ingredients);
 const rail=node().select(thumbSelector,...[1,2].map(n=>{
  const img=photo(media(n)),frame=node().select('div',decorative(img));
  return frame.select(imgSelector,img);
 }));
 const cover=photo(media(1)+'?webp=true');
 const gallery=node().select('div',decorative(cover)).select(`[data-testid="product-media-0"] ${imgSelector}[itemprop="image"]`,cover)
  .select(':scope > ul[data-testid="product-media-list"]',rail);
 const content=node().select(':scope > [data-testid="product-info"]',info).select('[data-testid="product-media-group"]',gallery);
 const product=node().scope(productScope).select(':scope > [data-testid="product-card-header"]',header)
  .select(':scope > [data-testid="product-card-content"]',content);
 const document=node('',{},{readyState,title}).select('main[data-testid="good-page-desktop"]',node().select(`:scope > ${productScope}`,product))
  .select('link[rel="canonical"]',node('',{href:canonical??page})).select('script[type="application/ld+json"]',ld);
 const window={};window.top=framed?{}:window;
 const run=(args={},href=page)=>{
  const out=runInNewContext(`(${readGroceryDetails.toString()})(args)`,{
   document,window,location:{href},args:{store:'lavka',expectedURL:page,kind:'details',...args},
  });
  return JSON.parse(JSON.stringify(out));
 };
 return {run,page,document,ingredients,list,labels,traits,product,rail};
}

test('both storefronts read a bound PDP, its explicit basis and distinct observed photos',()=>{
 for(const format of ['nearby','large']){
  for(const [basis,basisText] of [['perPortion','На упаковку'],['perPortion','Всё блюдо'],['perPortion','На весь объем'],['per100g','На 100 г']]){
   const {run,page}=fixture(format,{basis,basisText});
   assert.deepEqual(run({expectedSKU:sku}),{page_url:page,sku,ingredients:'Молоко и закваска.',
    nutrition:{basis:basisText,energy_kcal:'420,1',protein_g:'31.5',fat_g:'0',carbs_g:'48,4'},rating:null,image_urls:[media(1),media(2)]});
   assert.deepEqual(run({kind:'images',limit:1}),{page_url:page,sku,image_urls:[media(1)]});
  }
 }
});

test('exact page, storefront route, canonical, merchant ID and rendered title must agree',()=>{
 const same=fixture('nearby',{slug:sku});
 assert.equal(same.run().sku,sku);
 assert.deepEqual(same.run({expectedSKU:otherSKU}),{error:'WRONG_PAGE'});
 assert.deepEqual(same.run({},url('large',sku)),{error:'PAGE_CHANGED'});
 for(const foreign of ['/cart','/search?text=milk','/good/fixture?redirect=1','/good/fixture#gallery','/supermarket/good/%61','/good/fixture/reviews']){
  const href=origin+foreign;
  assert.deepEqual(same.run({expectedURL:href},href),{error:'WRONG_PAGE'},href);
 }
 for(const options of [{canonical:url('large')},{offer:url('large')},{offer:url('nearby','other')},{merchantSKU:'unbound'},
  {slug:otherSKU},{merchantSKU:[sku]},{productName:'Другой товар'},{framed:true},
  {additional:[{'@type':'Product','@id':otherSKU,name,offers:{url:url('nearby')}}]}]){
  assert.deepEqual(fixture('nearby',options).run(),{error:'WRONG_PAGE'},JSON.stringify(options));
 }
 assert.deepEqual(fixture('large',{offer:url('nearby'),readyState:'loading'}).run(),{error:'CATALOG_NOT_READY'});
 assert.deepEqual(fixture('large',{title:'Проверка браузера'}).run(),{error:'CHALLENGE_REQUIRED'});
});

test('unlabelled ingredients, conflicting or missing basis do not become nutrition or composition',()=>{
 const wrong=fixture('large',{basisText:'Тестовый вариант'});
 wrong.ingredients.select(':scope > h3',node('Срок годности'));
 assert.equal(wrong.run().ingredients,null);
 assert.equal(wrong.run().nutrition,null);
 const double=fixture('large');double.labels.per100g.control.checked=true;
 assert.equal(double.run().nutrition,null);
 const mismatched=fixture('nearby');mismatched.labels.perPortion.control.checked=false;mismatched.labels.per100g.control.checked=true;
 assert.equal(mismatched.run().nutrition,null);
 const partial=fixture('nearby');
 partial.list.select(':scope > div > dd[data-testid="trait-value-fat"]',node('8',{}, {previousElementSibling:node('соль',{}, {tagName:'DT'})}));
 assert.deepEqual(partial.run().nutrition,{basis:'На упаковку',energy_kcal:'420,1',protein_g:'31.5',carbs_g:'48,4'});
});

test('the gallery preserves unique published shots and excludes unexpected media URLs',()=>{
 const {run,rail}=fixture('nearby');
 const thumbs=[media(1),media(2)+'?webp=true',media(3)+'?tracking=x',media(4).replace('.net/','.net.evil.test/'),
  media(5).replace('/get-grocery-goods/','/get-yapic/'),media(6)+'#x',media(7),media(8)].map((src,i)=>{
  const img=photo(src),frame=node('',{}, {hidden:i===6}).select('div',decorative(img));
  if(i===7)frame.scope('[aria-hidden="true"]');
  return frame.select(imgSelector,img);
 });
 rail.select(thumbSelector,...thumbs);
 assert.deepEqual(run({kind:'images'}).image_urls,[media(1),media(2)]);
 assert.deepEqual(run({kind:'images',limit:0}).image_urls,[]);
});

test('rating is read only from the visible, owned semantic aggregate',()=>{
 const {run,product}=fixture('large');
 const selector=schema('aggregateRating','AggregateRating');
 const rating=node().scope(selector).select('[itemprop~="ratingValue"]',node('4,7'))
  .select('[itemprop~="reviewCount"],[itemprop~="ratingCount"]',node('2\u00a0345'));
 product.select(selector,rating);
 assert.deepEqual(run().rating,{value:4.7,count:2345,source:'visible_dom'});
 rating.hidden=true;assert.equal(run().rating,null);
 rating.hidden=false;
 const nested=node().scope('[itemscope]').select('span',node('1'),node('99'));
 rating.select('[itemprop~="ratingValue"]',...nested.querySelectorAll('span').slice(0,1));
 assert.equal(run().rating,null);
 rating.select('[itemprop~="ratingValue"]',node('4,7'))
  .select('[itemprop~="reviewCount"],[itemprop~="ratingCount"]',nested.querySelectorAll('span')[1]);
 assert.deepEqual(run().rating,{value:4.7,count:null,source:'visible_dom'});
 const other=node().scope(productScope).select(selector,node().scope(selector));
 product.select(selector,rating,...other.querySelectorAll(selector));
 assert.equal(run().rating.value,4.7);
 product.select(selector,rating,node().scope(selector));
 assert.equal(run().rating,null);
});

test('only loaded, visible product reviews and their explicitly marked photos are returned',()=>{
 for(const format of ['nearby','large']){
  const {run,page,product}=fixture(format);
  assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
  const score=node().scope(schema('reviewRating','Rating')).select('[itemprop~="ratingValue"]',node('5'));
  const valid=node('',{'data-review-id':'example'}).scope(review)
   .select('[itemprop~="reviewBody"]',node('   Текст\u00a0отзыва  '))
   .select(schema('reviewRating','Rating'),score)
   .select('time[itemprop~="datePublished"]',node('Имя автора', {datetime:'2026-01-01'}))
   .select(ownPhotos,photo(media(2)),photo(media(2)+'?webp=true'),photo(media(3),{hidden:true}),
    photo(media(4).replace('/get-grocery-goods/','/get-yapic/')));
  const foreign=node('',{}, {hidden:true}).scope(review).select('[itemprop~="reviewBody"]',node('Скрытый текст'));
  const otherProduct=node().scope(productScope)
   .select(review,node().scope(review).select('[itemprop~="reviewBody"]',node('Рекомендация')));
  product.select(review,valid,foreign,...otherProduct.querySelectorAll(review));
  const expected={review_id:`${sku}:example`,text:'Текст отзыва',rating:5,date_text:'2026-01-01',variant_text:null,image_urls:[media(2)]};
  assert.deepEqual(run({kind:'reviews'}),{page_url:page,sku,product_url:page,reviews:[expected]});
  assert.deepEqual(run({kind:'reviews',limit:1}).reviews,[expected]);
 }
});

test('review targets must match the exact storefront and loaded product',()=>{
 const itemReviewed='[itemprop~="itemReviewed"]';
 for(const format of ['nearby','large']){
  const {run,page,product}=fixture(format);
  const row=node().scope(review).select('[itemprop~="reviewBody"]',node('Текст'));
  product.select(review,row);
  const target=(href)=>node('',{href},{tagName:'LINK',hidden:true});
  for(const explicit of [target(url(format==='large'?'nearby':'large')),target(url(format,'other')),target(`${page}?foo=1`),node('Название')]){
   row.select(itemReviewed,explicit);
   assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
  }
  row.select(itemReviewed,target(page),target(page));
  assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
  row.select(itemReviewed,target(page));
  assert.equal(run({kind:'reviews'}).reviews[0].text,'Текст');
  row.select(itemReviewed,node('',{itemid:page}).scope(productScope));
  assert.equal(run({kind:'reviews'}).reviews[0].text,'Текст');
 }
});

test('duplicate review IDs are rejected before applying limit, including collisions outside the first row',()=>{
 const {run,product}=fixture('large');
 const makeRow=(id,message)=>node('',{'data-review-id':id}).scope(review).select('[itemprop~="reviewBody"]',node(message));
 const first=makeRow('collision','Первый текст'),last=makeRow('collision','Другой текст'),good=makeRow('clear','Однозначный текст');
 product.select(review,first,good,last);
 assert.deepEqual(run({kind:'reviews',limit:1}).reviews.map(row=>row.text),['Однозначный текст']);
 product.select(review,first,last);
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
});

test('ambiguity and nested microdata cannot supply review body, rating, date or photo',()=>{
 const {run,product}=fixture('nearby');
 const body='[itemprop~="reviewBody"]',rating=schema('reviewRating','Rating'),value='[itemprop~="ratingValue"]';
 const date='time[itemprop~="datePublished"]';
 const nested=node().scope('[itemscope]').select(body,node('Не отзыв')).select(value,node('5'))
  .select(ownPhotos,photo(media(2))).select(date,node('',{datetime:'2026-01-01'}));
 const score=node().scope(rating).select(value,...nested.querySelectorAll(value));
 const row=node().scope(review).select(body,...nested.querySelectorAll(body)).select(rating,score)
  .select(ownPhotos,...nested.querySelectorAll(ownPhotos)).select(date,...nested.querySelectorAll(date));
 product.select(review,row);
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
 row.select(body,node('Настоящий отзыв'),...nested.querySelectorAll(body));
 assert.deepEqual(run({kind:'reviews'}).reviews[0],
  {review_id:null,text:'Настоящий отзыв',rating:null,date_text:null,variant_text:null,image_urls:[]});
 row.select(body,node('Текст с полями автора').select('[itemscope]',nested));
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
 row.select(body,node('Первый'),node('Второй')).select(ownPhotos,photo(media(3)));
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
 row.select(body,node('Без дубликата')).select(date,node('',{datetime:'2026-01-01'}),node('',{datetime:'2026-02-02'}));
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
 row.select(date).select(rating,score,node().scope(rating));
 assert.deepEqual(run({kind:'reviews'}),{error:'REVIEWS_NOT_OBSERVED'});
});
