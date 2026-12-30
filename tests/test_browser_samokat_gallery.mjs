import assert from 'node:assert/strict';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {publicSamokatImageURL,readSamokatGallery} from '../extensions/resicart-browser-mcp/samokat-gallery.mjs';

const page='https://samokat.ru/product/fixture-milk';
const photo=(n)=>`https://damcdn.samokat.ru/dam-storage-ext-env-prod/2026/06/10000000-0000-4000-8000-${String(n).padStart(12,'0')}?resolution=1000x1000`;
const unsafe=[
 photo(1).replace('https:','http:'),photo(1).replace('https://','//'),photo(1).replace('://','://user@'),
 photo(1).replace('samokat.ru','samokat.ru:443'),photo(1).replace('samokat.ru','samokat.ru.evil.test'),
 photo(1).replace('damcdn.samokat.ru','samokat.ru'),photo(1).replace('/dam-storage','/profile/../dam-storage'),
 photo(1).replace('/dam-storage','/%64am-storage'),photo(1).replace('ext-env-prod','ext-env-stage'),
 photo(1).replace('/06/','/13/'),photo(1).replace('-4000-','-7000-'),photo(1).replace('1000x1000','480x480'),
 photo(1).split('?')[0],photo(1)+'&resolution=480x480',photo(1)+'&url=https://example.test/profile',photo(1)+'#',photo(1)+'\n',
];

function node(attributes={},props={}){
 const queries=new Map();
 return {parent:null,...props,
  with(selector,...nodes){queries.set(selector,nodes);for(const child of nodes)child.parent??=this;return this;},
  querySelectorAll(selector){return queries.get(selector)??[];},
  getAttribute(name){return attributes[name]??null;},
  getClientRects(){return this.cssHidden?[]:[{}];},checkVisibility(){return !this.cssHidden;},
  closest(selector){return this.excluded?.some(part=>selector.includes(part))?this:this.parent?.closest(selector)??null;},
 };
}
const img=(src,props)=>node({src},{currentSrc:src,complete:true,naturalWidth:1000,naturalHeight:1000,...props});
const slide=':scope > .swiper-slide > [class*="ProductMedia_imageContainer__"] > img[class*="ProductMedia_image__"]';
function fixture({images=[img(photo(1))],href=page,canonicals=[page],framed=false,heading='Молоко',ambiguous=false}={}){
 const rail=node().with(slide,...images);
 const media=node().with(':scope > [class*="ProductMedia_slider__"] > .swiper-wrapper',rail);
 const recommendations=node().with('img',img(photo(90)));
 const header=node().with(':scope > [class*="ProductMedia_root__"]',media).with('[class*="RelatedProductList_"]',recommendations);
 const content=node().with(':scope > [class*="ProductTitle_root__"] > h1',node({},{innerText:heading}));
 const container=node().with(':scope > [class*="ProductDetailsDrawer_content__"]',content)
  .with(':scope > [class*="ProductDetailsDrawer_header__"]',header);
 const drawer=node().with(':scope > [class*="ProductDetailsDrawer_container__"]',container);
 const document=node().with('link[rel="canonical"]',...canonicals.map(href=>node({href})))
  .with('[class*="ProductDetailsDrawer_root__"]',drawer,...(ambiguous?[node()]:[]))
  .with('img',img(photo(91)),img(photo(92)),...images).with('meta[property="og:image"]',node({content:photo(93)}));
 const window={};window.top=framed?{}:window;
 return (args={})=>JSON.parse(runInNewContext(`JSON.stringify((${readSamokatGallery.toString()})(args))`,{
  document,location:{href},window,args:{store:'samokat',kind:'images',expectedURL:href,...args},
 }));
}

test('validator only accepts literal public 1000x1000 DAM URLs',()=>{
 assert.equal(publicSamokatImageURL(photo(1)),photo(1));
 for(const value of [...unsafe,null,new URL(photo(1))])assert.equal(publicSamokatImageURL(value),null,String(value));
 const run=fixture({images:unsafe.map(value=>img(value))});
 assert.deepEqual(run(),{page_url:page,image_urls:[]});
});

test('isolated reader returns unique decoded draws in PDP order, not page media or recommendations',()=>{
 const run=fixture({images:[img(photo(1)),img(photo(1)),img(photo(2),{currentSrc:photo(90)}),
  img(photo(3),{complete:false}),img(photo(4),{naturalWidth:0}),img(photo(5),{naturalHeight:0}),
  img(photo(6),{cssHidden:true}),img(photo(7),{excluded:['[aria-hidden="true"]']}),
  img(photo(8),{excluded:['[class*="RelatedProductList_"]']}),img(photo(9))]});
 assert.deepEqual(run(),{page_url:page,image_urls:[photo(1),photo(9)]});
 assert.deepEqual(run({limit:1}),{page_url:page,image_urls:[photo(1)]});
 assert.deepEqual(run({limit:0}),{error:'INVALID_ARGUMENTS'});
 const many=Array.from({length:31},(_,i)=>photo(i));
 assert.deepEqual(fixture({images:many.map(src=>img(src))})({limit:999}),{page_url:page,image_urls:many.slice(0,30)});
 assert.deepEqual(fixture({images:[]})(),{page_url:page,image_urls:[]});
});

test('rejects stale, nonproduct and unbound identities before using media',()=>{
 const run=fixture();
 assert.deepEqual(run({expectedURL:page+'/'}),{error:'PAGE_CHANGED'});
 assert.deepEqual(run({store:'lavka'}),{error:'WRONG_PAGE'});
 assert.deepEqual(run({kind:'reviews'}),{error:'WRONG_PAGE'});
 assert.deepEqual(fixture({framed:true})(),{error:'WRONG_PAGE'});
 for(const href of ['https://samokat.ru/profile','https://samokat.ru/search?value=milk',page+'?a=1',page+'#photo'])
  assert.deepEqual(fixture({href})(),{error:'WRONG_PAGE'},href);
 assert.deepEqual(fixture({href:'https://samokat.ru/xpvnsulc/?test=1'})(),{error:'CHALLENGE_REQUIRED'});
 for(const options of [{canonicals:[]},{canonicals:[page,page]},{canonicals:[page+'-other']},
  {canonicals:['/product/fixture-milk']},{heading:' '},{ambiguous:true}])
  assert.deepEqual(fixture(options)(),{error:'CATALOG_NOT_READY'},JSON.stringify(options));
 assert.deepEqual(fixture({canonicals:[page+'/']})(),{page_url:page,image_urls:[photo(1)]});
});
