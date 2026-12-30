import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {readGroceryDetails,revealGroceryReviews} from '../extensions/resicart-browser-mcp/grocery-vv.mjs';

const page='https://vkusvill.ru/goods/moloko-3-173/';
const photo=(n,size='Large')=>`https://img.vkusvill.ru/pim/images/site/site_${size}WebP/10000000-0000-0000-0000-${String(n).padStart(12,'0')}.webp`;
const reviewButton='button.VV23_DetailProdPageInfoTabs__HeaderToggler.js-product-load-api-reviews[data-id="vv23-detail-page-tabs-id-2"], #vv23-detail-page-tabs-id-2 button.VV23_DetailProdPageAccordion__HeaderToggler.js-product-load-api-reviews';
const photoFrame='.ProductGallery__item:not(.swiper-slide-duplicate) .ProductGallery__image';
const reviewRow=':scope > .ReviewsApiCat4ListItem.js-product-api-review';
const energyItem='.VV23_DetailProdPageAccordion__EnergyItem';

function element(innerText='', attrs={}, options={}) {
  const matches=new Map();
  return {innerText,attrs,...options,
    select(selector,...nodes){matches.set(selector,nodes);return this;},
    querySelectorAll(selector){return matches.get(selector)??[];},
    getAttribute(name){return this.attrs[name]??null;},
    getClientRects(){return this.hidden?[]:[{}];},
    checkVisibility(){return !this.invisible;},
    closest(selector){return this.excluded&&selector.includes('[hidden]')||this.open&&selector.includes('._active')?this:null;},
    click(){this.clicks=(this.clicks??0)+1;},
  };
}

function nutritionRow(label,value,options) {
  return element('',{},options)
    .select(':scope > .VV23_DetailProdPageAccordion__EnergyDesc',element(label))
    .select(':scope > .VV23_DetailProdPageAccordion__EnergyValue',element(value));
}

function image(href,options,img=element()) {
  const frame=element('',{},options).select(':scope > a > img, :scope > img',img);
  return href?frame.select(':scope > a[href]',element('',{href})):frame;
}

function review(id,text='Свежий продукт',options) {
  return element('',{'data-id':id,'data-bid':'806'},options)
    .select(':scope > .ReviewsApiCat4ListItemBody',element(text))
    .select(':scope > .ReviewsApiCat4ListItemHeader .ReviewsApiCat4ListItemRate',element('4'))
    .select(':scope > .ReviewsApiCat4ListItemCardDate',element('30 дек 2026 · Карта: xxx58'))
    .select('.ReviewsApiCat4ListItemName',element('НЕ ВЫВОДИТЬ АВТОРА'));
}

function fixture() {
  const document=element('',{},{readyState:'complete',title:'Молоко'});
  const args={store:'vkusvill',expectedURL:page,kind:'details',limit:30};
  const location={href:page};
  const window={};window.top=window;
  const project=(fn,overrides)=>JSON.parse(JSON.stringify(runInNewContext(`(${fn.toString()})(args)`,{
    document,location,window,args:{...args,...overrides},
  })));
  const root=element(),hero=element(),tabs=element(),about=element(),panel=element(),list=element();
  const owner=element('',{'data-id':'173'}).select('h1.Product__title',element('Молоко'));
  const button=element('',{},{type:'button'})
    .select('.js-vv23-detail-prod-tabs__toggler-title',element('Отзывы'))
    .select('.js-product-toggler-counter',element('140 430'));
  const gallery=element('',{'data-id':'173'}).select(photoFrame,image(photo(1)),image(photo(2)));
  const reviews=element('',{'data-pid':'173'}).select('.ReviewsApiCat4List',list);
  const energy=element().select(':scope > h4',element('Пищевая ценность на 100 грамм'))
    .select(energyItem,nutritionRow('Ккал','59,6'),nutritionRow('Белки, г','3'),
      nutritionRow('Жиры, г','3.2'),nutritionRow('Углеводы, г','4,7'));
  document.select('main > .ProductFull.js_product_detail',root);
  root.select(':scope > .Product #js-product-detail',hero)
    .select(':scope > #product-detail-tabs.VV23_DetailProdPageInfoSection',tabs);
  hero.select(':scope > .Product__col--content[data-id]',owner)
    .select('.Product__rating .Rating__text',element('4,9'))
    .select('.Product__gallery .ProductGallery .Slider__slider[data-id]',gallery);
  tabs.select('#vv23-detail-page-tabs-id-1',about).select('#vv23-detail-page-tabs-id-2',panel)
    .select('#vv23-detail-page-tabs-id-2 #js-product-api-reviews.ReviewsApiCat4',reviews)
    .select(reviewButton,button);
  about.select('.Product__composition .Product__text--composition ._sostav',element('Молоко цельное,\n молоко обезжиренное.'))
    .select('.VV23_DetailProdPageAccordion__EnergyWrap',energy);
  panel.select('#js-product-api-reviews.ReviewsApiCat4',reviews);
  list.select(reviewRow,review('1234'));
  return {read:overrides=>project(readGroceryDetails,overrides),reveal:overrides=>project(revealGroceryReviews,overrides),
    document,location,window,root,hero,owner,tabs,about,reviews,energy,gallery,button,list};
}

const error=code=>({error:code});

test('requires the exact live product route and a visible matching VkusVill owner',()=>{
  const f=fixture();
  assert.deepEqual(f.read({expectedURL:page+'?share=1'}),error('PAGE_CHANGED'));
  f.location.href='https://vkusvill.ru/goods/moloko-3-173/#Reviews';
  assert.deepEqual(f.read({expectedURL:f.location.href}),error('WRONG_PAGE'));
  f.location.href=page;
  assert.deepEqual(f.read({store:'lenta'}),error('WRONG_PAGE'));
  f.window.top={};
  assert.deepEqual(f.read(),error('WRONG_PAGE'));
  f.window.top=f.window;
  f.owner.attrs['data-id']='174';
  assert.deepEqual(f.read(),error('WRONG_PAGE'));
  f.owner.attrs['data-id']='173';
  f.owner.hidden=true;
  f.document.readyState='loading';
  assert.deepEqual(f.read(),error('CATALOG_NOT_READY'));
  f.document.readyState='complete';
  assert.deepEqual(f.read(),error('WRONG_PAGE'));
  f.document.title='Проверка браузера';
  assert.deepEqual(f.read(),error('CHALLENGE_REQUIRED'));
  assert.deepEqual(f.reveal(),{opened:false});
});

test('projects only explicit, visible nutrition, ingredients, rating count and gallery',()=>{
  const f=fixture();
  assert.deepEqual(f.read(),{page_url:page,ingredients:'Молоко цельное, молоко обезжиренное.',
    nutrition:{basis:'на 100 грамм',energy_kcal:'59.6',protein_g:'3',fat_g:'3.2',carbs_g:'4.7'},
    rating:{value:4.9,count:140430,source:'visible_dom'},image_urls:[photo(1),photo(2)]});
  f.energy.select(energyItem,nutritionRow('ккал','0'),nutritionRow('жиры, г','3 г'),nutritionRow('кДж','321'),
    nutritionRow('белки, г','6',{hidden:true}),nutritionRow('углеводы, г','1'),nutritionRow('углеводы, г','2'));
  assert.deepEqual(f.read().nutrition,{basis:'на 100 грамм',energy_kcal:'0'});
  f.energy.select(':scope > h4',element('Пищевая ценность'));
  assert.equal(f.read().nutrition,null);
  f.button.hidden=true;
  assert.deepEqual(f.read().rating,{value:4.9,count:null,source:'visible_dom'});
  f.about.hidden=true;
  assert.equal(f.read().ingredients,null);
  assert.equal(f.read().nutrition,null);
});

test('images require owned visible originals, deduplicate and enforce request and hard caps',()=>{
  const f=fixture();
  f.gallery.select(photoFrame,image(photo(1)+'?token=bad'),image(photo(1)+'#x'),image(photo(1)+'\n'),
    image(photo(1).replace('img.vkusvill.ru','img.vkusvill.ru.example.test')),
    image(photo(1).replace('site_LargeWebP','site_SmallWebP')),image(photo(1).replace('https:','http:')),
    image(photo(1),{excluded:true}),image(photo(1),{invisible:true}),image(photo(1),{},element('',{},{hidden:true})),
    image(photo(2)),image(photo(2)),...Array.from({length:40},(_,i)=>image(photo(i+3))));
  assert.deepEqual(f.read({kind:'images',limit:2}),{page_url:page,image_urls:[photo(2),photo(3)]});
  assert.deepEqual(f.read({kind:'images',limit:40}).image_urls,Array.from({length:30},(_,i)=>photo(i+2)));
  f.gallery.attrs['data-id']='174';
  assert.deepEqual(f.read({kind:'images'}),{page_url:page,image_urls:[]});
});

test('gallery falls back only to an independently observed unsigned BigWebP and prefers LargeWebP for the same asset',()=>{
  const f=fixture();
  f.gallery.select(photoFrame,
    image(photo(1),{},element('',{src:photo(1,'Big')})),
    image(photo(2)+'?signature=synthetic',{},element('',{src:photo(2,'Big')+'?signature=synthetic'})),
    image(null,{},element('',{src:photo(3,'Big')})),
    image(photo(4)+'?signature=synthetic',{},element('',{src:'/placeholder.svg','data-src':photo(4,'Big')})),
    image(null,{},element('',{src:photo(5,'Big')+'#x','data-src':photo(5,'Big')+'?123'})),
    image(null,{},element('',{src:photo(6,'Big')},{hidden:true})),
    image(null,{},element('',{src:photo(7,'Big')})),
    image(photo(7)));
  assert.deepEqual(f.read({kind:'images'}).image_urls,[photo(1),photo(3,'Big'),photo(4,'Big'),photo(7)]);
  assert.deepEqual(f.read({kind:'images',limit:2}).image_urls,[photo(1),photo(3,'Big')]);
});

test('reviews are scoped to the visible PDP, deduplicated, capped and stripped of date side data',()=>{
  const f=fixture();
  f.reviews.hidden=true;
  assert.deepEqual(f.read({kind:'reviews'}),error('REVIEWS_NOT_OBSERVED'));
  assert.equal(f.button.clicks,undefined);
  f.reviews.hidden=false;
  f.reviews.attrs['data-pid']='174';
  assert.deepEqual(f.read({kind:'reviews'}),error('REVIEWS_NOT_OBSERVED'));
  f.reviews.attrs['data-pid']='173';
  f.list.select(reviewRow,review('9','Чужой шаблон',{excluded:true}),review('1234'),review('1234','Клон'),
    review('имя','Видимый отзыв'),review('5432',''),...Array.from({length:160},(_,i)=>review(String(i+2000))));
  assert.deepEqual(f.read({kind:'reviews',limit:2}),{page_url:page,product_url:page,reviews:[
    {review_id:'173:1234',text:'Свежий продукт',rating:4,date_text:'30 дек 2026',variant_text:null,image_urls:[]},
    {review_id:null,text:'Видимый отзыв',rating:4,date_text:'30 дек 2026',variant_text:null,image_urls:[]},
  ]});
  assert.equal(f.read({kind:'reviews',limit:300}).reviews.length,150);
});

test('reveal clicks only an unambiguous, matching, not already open review button',()=>{
  const f=fixture();
  assert.deepEqual(f.reveal(),{opened:false});
  f.reviews.hidden=true;
  assert.deepEqual(f.reveal({expectedURL:page+'?x=1'}),{opened:false});
  f.reviews.attrs['data-pid']='174';
  assert.deepEqual(f.reveal(),{opened:false});
  f.reviews.attrs['data-pid']='173';
  const duplicate=element('',{},{type:'button'});
  f.tabs.select(reviewButton,f.button,duplicate);
  assert.deepEqual(f.reveal(),{opened:false});
  duplicate.hidden=true;
  f.button.form={};
  assert.deepEqual(f.reveal(),{opened:false});
  f.button.form=null;
  assert.deepEqual(f.reveal(),{opened:true});
  assert.equal(f.button.clicks,1);
  f.button.open=true;
  assert.deepEqual(f.reveal(),{opened:false});
  assert.equal(f.button.clicks,1);
});
