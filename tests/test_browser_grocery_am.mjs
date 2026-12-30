import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readGroceryDetails} from '../extensions/resicart-browser-mcp/grocery-am.mjs';

const AU='https://www.auchan.ru/product/fixture-milk/';
const METRO='https://online.metro-cc.ru/products/fixture-milk-42';
const m=(key)=>`[class*="styles_${key}__"]`;
const cardSelector=`${m('reviewProductCarousel')} ${m('reviewProductCarousel_item')} > ${m('reviewCard')}`;
const reviewText=`${m('reviewProductCarousel__offset')} ${m('collapse_content')}:not([class*="styles_collapse_content__collapsed__"])`;
const metroImages='.main-slider__slide .main-slider__slide-img img.app-image';
const auImages=`${m('mainSwiper_slide')} img${m('magnifierImage_img')}`;

function node(innerText='',{id='',attrs={},style={},excluded=false,filled=false}={}){
 const selectors=new Map();
 return {
  id,innerText,style,parentElement:null,
  querySelectorAll:(key)=>selectors.get(key)??[],
  querySelector:(key)=>selectors.get(key)?.[0]??null,
  put(key,...children){
   selectors.set(key,children);
   for(const child of children)child.parentElement=this;
   return this;
  },
  getAttribute:(key)=>attrs[key]??null,
  getClientRects:()=>[{}],
  closest(key){return key===m('reviewCard')?null:this.parentElement;},
  matches(key){return key==='[class*="styles_icon__filled__"]'?filled:excluded;}
 };
}
function fixture(store){
 const auchan=store==='auchan',page=auchan?AU:METRO,root=node(),gallery=node(),reviews=node();
 const doc={...node(),title:'Молоко',readyState:'complete',body:node()};
 doc.put(auchan?`main form > section${m('productHeader')} h1#productName`:'.product-page-content > .product-page-content__wrapper h1.product-page-content__product-name',node('Молоко'));
 const heading=doc.querySelector(auchan?`main form > section${m('productHeader')} h1#productName`:'.product-page-content > .product-page-content__wrapper h1.product-page-content__product-name');
 heading.parentElement=root;
 root.put(auchan?`:scope > section${m('productInfo')} .product-carousel`:'.product-page-content__photos .main-slider',gallery);
 root.put(auchan?`:scope > section${m('reviewsSection')}`:'.product-page-reviews',reviews);
 if(auchan)reviews.put(`${m('reviewsSection_header')} > h4`,node('Отзывы о товаре'));
 const read=(kind,args={},actual=page)=>vm.runInNewContext(`(${readGroceryDetails.toString()})(args)`,{
  URL,location:{href:actual},document:doc,getComputedStyle:(el)=>el.style,args:{kind,store,expectedURL:page,...args},
 });
 return {doc,root,gallery,reviews,read:(...args)=>JSON.parse(JSON.stringify(read(...args)))};
}
const img=(src,extra={})=>node('',{attrs:{src},...extra});

test('fails closed on changed URL, invalid/foreign path, challenge, missing heading and stale canonical',()=>{
 const {doc,read}=fixture('metro');
 assert.deepEqual(read('details',{},`${METRO}?view=2`),{error:'PAGE_CHANGED'});
 assert.deepEqual(read('details',{expectedURL:`${METRO}/reviews`},`${METRO}/reviews`),{error:'WRONG_PAGE'});
 assert.deepEqual(read('details',{store:'auchan'}),{error:'WRONG_PAGE'});
 doc.title='Проверка браузера';
 assert.deepEqual(read('images'),{error:'CHALLENGE_REQUIRED'});
 doc.title='Молоко';
 doc.put('link[rel="canonical"]',node('',{attrs:{href:METRO.replace(/42$/,'43')}}));
 assert.deepEqual(read('reviews'),{error:'WRONG_PAGE'});
 doc.put('link[rel="canonical"]');
 doc.put('.product-page-content > .product-page-content__wrapper h1.product-page-content__product-name');
 doc.readyState='loading';
 assert.deepEqual(read('details'),{error:'CATALOG_NOT_READY'});
 doc.readyState='complete';
 assert.deepEqual(read('details'),{error:'WRONG_PAGE'});
});

test('Metro reads named visible ingredients and explicitly based energy; rating-only never becomes a review',()=>{
 const {root,gallery,reviews,read}=fixture('metro');
 const attrs=node();
 const row=(heading,value,options)=>node('',options)
  .put('.product-attributes__list-item-name-text',node(heading))
  .put('.product-attributes__list-item-value',node(value));
 root.put('.product-page-content__attributes-full',attrs);
 attrs.put('.product-attributes__list-item',row('Белки, г','3'),row('Энергетическая ценность, ккал/100 г','47,5'),
  row('Энергетическая ценность, ккал/100 г','52',{style:{opacity:'0'}}));
 root.put('.product-page-content__ingredients',node()
  .put('.product-text-description__title',node('Состав'))
  .put('.product-text-description__content.is-opened .product-text-description__content-text',node('Нормализованное  молоко.')));
 reviews.put('.product-page-reviews__subtitle',node('Оценка\n4,8'))
  .put('.product-page-reviews__title-count',node('5'))
  .put('.product-page-reviews__empty:not(.with-rating-and-photos)',node('У данного товара нет отзывов.',{excluded:true}));
 const original='https://cdn.metro-cc.ru/ru/ru_pim_123_01.png';
 gallery.put(metroImages,img(`${original}?format=jpg&width=460&quality=90`),img(original),
  img('https://cdn.metro-cc.ru/ru/ru_pim_123_02.png?signature=untrusted'),img('https://cdn.metro-cc.ru/help.png'),
  img('https://cdn.metro-cc.ru/ru/ru_pim_123_03.png',{excluded:true}));
 assert.deepEqual(read('details'),{page_url:METRO,ingredients:'Нормализованное молоко.',nutrition:{basis:'на 100 г',energy_kcal:'47.5'},
  nutrition_labels:['Белки, г: 3'],rating:{value:4.8,count:5,source:'visible_dom'},image_urls:[original]});
 assert.deepEqual(read('reviews'),{error:'REVIEWS_NOT_OBSERVED'});
 reviews.put('.product-page-reviews__title-count',node('0')).put('.product-page-reviews__empty:not(.with-rating-and-photos)',node('У данного товара нет отзывов.'));
 assert.deepEqual(read('reviews'),{page_url:METRO,product_url:METRO,reviews:[]});
});

test('Auchan selects original product images, ignores out-of-gallery and hidden media and caps requested size',()=>{
 const {root,gallery,read}=fixture('auchan');
 const src=(id)=>`https://www.auchan.ru/files/original/${id}/`;
 root.put(auImages,img(src(999)));
 gallery.put(auImages,img(`/f/c/insecure/w:520/fn:date230320261542_218787_1/plain/${src(1)}`),img(src(1)),
  img(`${src(100)}?token=untrusted`),img(src(101),{style:{visibility:'hidden'}}),img('https://outside.invalid/files/original/1/'),
  ...Array.from({length:32},(_,i)=>img(src(i+2))));
 assert.deepEqual(read('images',{limit:2}),{page_url:AU,image_urls:[src(1),src(2)]});
 assert.deepEqual(read('images',{limit:999}).image_urls,Array.from({length:30},(_,i)=>src(i+1)));
});

test('Auchan reviews require the same product owner and visible stable cards, never author or hidden text',()=>{
 const {reviews,read}=fixture('auchan');
 const more=`a${m('reviewsContent_allReviewsButton')}`;
 const card=(id,text,excluded=false)=>node('Not parsed as review text',{id,excluded})
  .put(m('reviewCardDate'),node('29 декабря 2026'))
  .put(reviewText,...(text?[node(text)]:[]))
  .put(m('rating'),node().put(':scope > span > svg[class*="styles_icon__"]',...Array.from({length:5},(_,i)=>node('',{filled:i<4}))));
 reviews.put(more,node('',{attrs:{href:'/product/other/reviews/'}}));
 assert.deepEqual(read('reviews'),{error:'WRONG_PAGE'});
 reviews.put(more,node('',{attrs:{href:`${AU}reviews/`}}));
 reviews.put(cardSelector,card('other_99','Outside owner'),card('productReview_98','Hidden',true),card('productReview_1','Хорошее молоко.'),
  card('productReview_1','Cloned review'),card('productReview_2',''),...Array.from({length:150},(_,i)=>card(`productReview_${i+1000}`,'')));
 const page=read('reviews',{limit:2});
 assert.deepEqual(page,{page_url:AU,product_url:AU,reviews:[
  {review_id:'productReview_1',text:'Хорошее молоко.',rating:4,date_text:'29 декабря 2026',variant_text:null,image_urls:[]},
  {review_id:'productReview_2',text:null,rating:4,date_text:'29 декабря 2026',variant_text:null,image_urls:[]},
 ]});
 assert.equal(read('reviews',{limit:200}).reviews.length,150);
});
