import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';

// Synthetic DOM with the observed Ozon card shape; no reviewer data or image URLs from the site.
function matches(node, selector, scope) {
 if (selector === ':scope') return node === scope;
 const tag = /^[a-z]+/.exec(selector)?.[0];
 return (!tag || node.tag === tag) && [...selector.matchAll(/\.([\w-]+)|\[([\w-]+)(?:(\^?=)"([^"]*)")?\]/g)].every(([,cls,attr,op,value]) => {
  if (cls) return node.classList.contains(cls);
  const actual = node.getAttribute(attr);
  return op === '^=' ? actual?.startsWith(value) : op === '=' ? actual === value : actual !== null;
 });
}
function matchPath(node, path, scope) {
 const [last, ...rest] = path;
 if (!node || !matches(node,last,scope)) return false;
 if (!rest.length) return true;
 if (rest[0] === '>') return matchPath(node.parentElement,rest.slice(1),scope);
 for (let p=node.parentElement;p;p=p.parentElement) if (matchPath(p,rest,scope)) return true;
 return false;
}
function el(tag,{classes='',attrs={},text='',hidden=false,...props}={},...children) {
 const node={tag,tagName:tag.toUpperCase(),parentElement:null,children,childElementCount:children.length,
  classList:new Set(classes.split(' ')),getAttribute:key=>attrs[key]??null, getClientRects:()=>hidden?[]:[{}],
  get innerText(){return [text,...children.map(child=>child.innerText)].join(' ').trim();},...props,
  matches(selector){return selector.split(/,\s*/).some(part=>matches(this,part,this));},
  closest(selector){for(let p=this;p;p=p.parentElement)if(p.matches(selector))return p;return null;},
  querySelectorAll(selector){
   const paths=selector.split(/,\s*/).map(part=>part.replace(/\s*>\s*/g,' > ').trim().split(/\s+/).reverse());
   const found=[];
   const visit=child=>{if(paths.some(path=>matchPath(child,path,this)))found.push(child);child.children.forEach(visit);};
   children.forEach(visit);return found;
  },
  querySelector(selector){return this.querySelectorAll(selector)[0]??null;}};
 node.classList.contains=node.classList.has;
 for(const child of children)child.parentElement=node;
 return node;
}
const div=(classes,...children)=>el('div',{classes},...children);
const uuid=(id,...children)=>el('div',{classes:'rpProduct_a0e',attrs:{'data-review-uuid':id}},...children);
const product='https://www.ozon.ru/product/fixture-123/';
const photo=(name,query='')=>'https://ir.ozone.ru/fixture/'+name+'.webp'+query;
const header=(...children)=>div('rpProduct_ea0',div('rpProduct_w5',
 el('span',{classes:'rpProduct_d3a',attrs:{'data-review-text':'','data-testid':'review-variant'},text:'synth author'}),
 el('img',{classes:'rpProduct_ba7',src:photo('avatar')})),div('rpProduct_da1',...children));
const date=(text,hidden=false)=>el('div',{classes:'rpProduct_d1a',text,hidden});
const score=(active,total=5)=>div('rpProduct_da2',div('a5d6_0_2-a a5d6_0_2-a1',
 ...Array.from({length:total},(_,i)=>el('svg',{classes:'a5d6_0_2-a8 '+(i<active?'a5d6_0_2-a9':'')}))));
const content=(...children)=>div('rpProduct_ae1',...children);
const body=(text,hidden=false,...children)=>div('rpProduct_da3',div('rpProduct_da4',div('',
 el('span',{classes:'rpProduct_d3a',text,hidden},...children))));
const thumb=(src,{overlay=false,hidden=false,foreign=false}={})=>el('button',{classes:'rpProduct_a7b',attrs:foreign?{'data-review-uuid':'nested-thumb'}:{}},
 div('rpProduct_ab8',el('img',{classes:'rpProduct_ba7',src,hidden}),...(overlay?[div('rpProduct_ab9')]:[])));
const gallery=(...children)=>div('rpProduct_ba6',div('rpProduct_ab7',...children));
const footer=()=>div('rpProduct_da7',el('span',{classes:'rpProduct_d3a',attrs:{'data-review-text':''},text:'synth vote'}));

function read(store,cards,{widget=true,freshState=true,standalone=false}={}) {
 const fresh=store==='ozon_fresh',url=product+(fresh?'?miniapp=supermarket':standalone?'reviews/':'');
 const root=el('main',{},el('div',{attrs:{'data-widget':'paginator'}},
  el('div',{attrs:{'data-widget':widget?'webListReviews':'other'}},...cards)));
 const state=(widget,value)=>el('div',{attrs:{id:`state-${widget}-fixture`,'data-state':JSON.stringify(value)}});
 const states=fresh&&freshState?[state('searchBarDesktop',{context:{contextTitle:'Ozon Fresh',link:'/category/supermarket-25000/?miniapp=supermarket&text={value}'}}),
  state('webAddToCart',{sku:'123',deliverySchema:'4',minAddToCartQuantity:1,freeRest:2,toCart:{backgroundColor:'bgFreshPrimary',action:{id:'addToCart',params:{sku:'123',selectedDeliverySchema:'4'}}}})]:[];
 const page=el('html',{},root,...states);
 Object.assign(page,{title:'Fixture',body:root,readyState:'complete',visibilityState:'visible'});
 const previous={document:globalThis.document,location:globalThis.location,getComputedStyle:globalThis.getComputedStyle};
 Object.assign(globalThis,{document:page,location:{href:url},getComputedStyle:()=>({visibility:'visible',display:'block'})});
 try{return readPage({store,kind:'reviews',expectedURL:url,diagnostics:true,reviewCollection:true});}
 finally{for(const [name,value] of Object.entries(previous))if(value===undefined)delete globalThis[name];else globalThis[name]=value;}
}

for(const store of ['ozon','ozon_fresh'])test(`${store}: reads the scoped text, date, stars and unadorned photo thumbnails`,()=>{
 const card=uuid('review-1',header(date('28 декабря 2026'),score(4)),content(body('Публичный отзыв'),gallery(
  thumb(photo('one','?preview=1')),thumb(photo('one','?preview=2')),thumb(photo('media-preview'),{overlay:true}),
  thumb(photo('hidden'),{hidden:true}),thumb(photo('foreign'),{foreign:true}),thumb('https://untrusted.invalid/extra'),
  ...[2,3,4,5].map(i=>thumb(photo('photo-'+i))))),footer());
 const result=read(store,[card],{standalone:store==='ozon'});
 const normalized=supplementalResult(store,result,result.page_url,'reviews',30);
 assert.deepEqual(normalized.reviews,[{review_id:'review-1',text:'Публичный отзыв',rating:4,date_text:'28 декабря 2026',
  variant_text:null,scope:'unknown',purchase_verified:false,image_urls:[photo('one'),photo('photo-2'),photo('photo-3'),photo('photo-4')]}]);
 assert.equal(result.review_ui.review_generic_body_count,0);
 assert.equal(result.review_ui.review_fallback_body_count,1);
 assert.ok(!JSON.stringify(result).includes('synth'));
 assert.ok(!JSON.stringify(result.review_ui).includes('Публичный отзыв'));
});

test('unverified Fresh channel and Ozon cards outside webListReviews cannot use the new native layout',()=>{
 const card=()=>uuid('review-1',content(body('Public fixture')));
 assert.equal(read('ozon_fresh',[card()],{freshState:false}).error,'FRESH_CHANNEL_UNVERIFIED');
 assert.equal(read('ozon',[card()],{widget:false}).error,'REVIEWS_NOT_OBSERVED');
});

test('ambiguous or foreign fields are not substituted; an observed rating-only row survives',()=>{
 const ratingOnly=uuid('review-1',header(date('date 1'),date('date 2'),score(3)),content(body('text 1'),body('text 2'),
  gallery(thumb(photo('candidate-1'))),gallery(thumb(photo('candidate-2')))),footer());
 const visibleBody=uuid('review-2',header(score(4,4),score(2,4)),
  content(body('Visible review'),body('Hidden duplicate',true),uuid('foreign',body('Foreign review'))));
 const foreign=uuid('review-3',header(date('valid?'),score(0)),
  content(body('wrapper, not a leaf',false,uuid('foreign-leaf',el('span',{text:'owner metadata'})))));
 const nested=uuid('review-4',header(score(0)),content(uuid('foreign-slot',body('Foreign review'))),footer());
 const r=read('ozon',[ratingOnly,visibleBody,foreign,nested]);
 assert.deepEqual(r.reviews.map(({review_id,text,rating,date_text,image_urls})=>({review_id,text,rating,date_text,image_urls})),[
  {review_id:'review-1',text:null,rating:3,date_text:null,image_urls:[]},
  {review_id:'review-2',text:'Visible review',rating:null,date_text:null,image_urls:[]},
 ]);
});

test('older native layouts and semantic body keep working without reading nested review text',()=>{
 const old=uuid('old',el('span',{classes:'rpProduct_d2a',text:'Old text'}),uuid('foreign',el('span',{classes:'rpProduct_d2a',text:'Foreign'})));
 const intermediate=uuid('intermediate',content(div('rpProduct_d3a',div('',el('span',{classes:'rpProduct_a3d',text:'Nested layout text'})))));
 const generic=uuid('generic',el('span',{attrs:{itemprop:'reviewBody'},text:'Semantic text'}));
 const r=read('ozon',[old,intermediate,generic]);
 assert.deepEqual(r.reviews.map(row=>row.text),['Old text','Nested layout text','Semantic text']);
});
