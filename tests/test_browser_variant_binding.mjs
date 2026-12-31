import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';

const path=id=>`/product/fixture-shirt-${id}/`;
const url=`https://www.ozon.ru${path('123')}`;
const photo=id=>`https://ir.ozone.ru/s3/multimedia-1-a/${id}.jpg`;
const thumb=id=>photo(`wc50/${id}`);
const color='Синий';
const money={price:'1 099 ₽',cardPrice:'999 ₽',originalPrice:'1 999 ₽',link:'/modal/pdpListOfBanks?product_id=123'};
const size=(id,text)=>({text:{text},common:{isSelected:true,refreshDeeplink:`${path(id)}?is_apparel_size_selected=true&size_aspect_base_sku=${id}`}});
const apparel=(sizeOption=size('123','48 RU'),colorLink=path('123'))=>({items:[
 {type:'imageAspect',imageAspect:{variants:[{common:{isSelected:true,refreshDeeplink:colorLink}}]}},
 {type:'text',text:{text:{tappableText:{text:{text:`<span style="color: var(--textSecondary);">Цвет</span> ${color}`}}}}},
 {type:'sizeAspect',sizeAspect:{variants:sizeOption?[sizeOption]:[]}},
]});

// Detached widget states match the public Ozon layout. Only the DOM calls used
// by the reader are modeled; no server requests or saved browser profile.
function node({text='',attrs={},tagName='DIV',children=[],...props}={}) {
 const out={nodeType:1,tagName,innerText:text,getAttribute:k=>attrs[k]??null,getClientRects:()=>[{}],closest:()=>null,
  matches:s=>s.split(',').includes(props.selector),querySelectorAll:()=>[],
  childNodes:children.length?children:text?[{nodeType:3,textContent:text}]:[],...props};
 for(const child of children)child.parentElement=out;
 return out;
}
function read({nativeState=apparel(),nativeName='universalAspects',caption=`Цвет ${color}`,shownSize='48 RU',shownPrice='999 ₽ С банками 1 099 ₽ С другими банками',priceState=money,galleryID='123',galleryPhoto=photo('a'),shownPhoto=thumb('a'),currentSrc=shownPhoto,visibleGalleryID,visibleImageID,duplicateState=false}={}) {
 const state=val=>node({attrs:{'data-state':JSON.stringify(val)}});
 const widget=node({attrs:{'data-widget':nativeName},text:caption,querySelectorAll:s=>s==='.pdp_fa8 .tsCompactControl400Small'&&shownSize?[node({text:shownSize})]:[]});
 const historical=node({text:'1 999 ₽',tagName:'SPAN',selector:'.pdp_bi5 > span.pdp_i2b.pdp_ib3.pdp_bi2'});
 const price=node({children:[node({text:shownPrice}),historical]});
 const img=node({attrs:{'data-sku-id':visibleImageID},tagName:'IMG',src:shownPhoto,currentSrc});
 const gallery=node({attrs:{'data-sku-id':visibleGalleryID},querySelectorAll:s=>s==='img'?[img]:[]});
 const selectors={h1:[node({text:'Fixture shirt'})],
  '[data-widget="webAspects"],[data-widget="universalAspects"]':[widget],
  [`[id^="state-${nativeName}-"][data-state]`]:duplicateState?[state(nativeState),state(nativeState)]:[state(nativeState)],
  '[data-widget="webPrice"]':[price],'[id^="state-webPrice-"][data-state]':[state(priceState)],
  '[data-widget="webGallery"]':[gallery],'[data-widget="webGallery"] img':[img],
  '[id^="state-webGallery-"][data-state]':[state({sku:galleryID,images:[{src:galleryPhoto}]})],
 };
 const old={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 try {
  Object.assign(globalThis,{location:{href:url},document:{title:'Fixture shirt',body:node(),querySelector:()=>null,querySelectorAll:s=>selectors[s]??[]},
   getComputedStyle:()=>({display:'block',visibility:'visible',textDecorationLine:'none'})});
  const result=readPage({store:'ozon',kind:'product',expectedURL:url,publicProductOnly:true});
  assert.equal(result.page_url,url);
  return result.items[0];
 } finally {Object.assign(globalThis,old);}
}

test('Ozon apparel binds active color, size, bank prices and original gallery URLs from detached states',()=>{
 const row=read();
 assert.deepEqual(row.selected_variant,{id:'123',size:'48 RU',color,label:`${color} / 48 RU`,source:'ozon_web_aspects'});
 assert.equal(row.price_text,'999 ₽ С банками 1 099 ₽ С другими банками');
 assert.equal(row.price_variant_id,'123');
 assert.deepEqual(row.image_urls,[photo('a')]);
 assert.equal(row.image_variant_id,'123');
});

test('Ozon never treats an unselected apparel size as selected, including the modal color layout',()=>{
 const row=read({nativeState:apparel(null,'/modal/apparel-aspects?aspect_start_sku=123&from_sku=123&product_id=123&theme=light'),shownSize:null});
 assert.equal(row.selected_variant?.color,color);
 assert.equal(row.selected_variant?.size,null);
 assert.equal(row.variant_unresolved,true);
 assert.equal(read({nativeState:apparel(null,'/modal/apparel-aspects?from_sku=456&product_id=123'),shownSize:null}).selected_variant,null);
});

test('Ozon rejects selection drift and ambiguous state while the public URL is unchanged',()=>{
 for(const params of [{nativeState:apparel(size('456','50 RU'))},{shownSize:'50 RU'},{caption:'Цвет Красный'},{duplicateState:true}]){
  const row=read(params);
  assert.equal(row.selected_variant,null);
  assert.equal(row.variant_unresolved,true);
  assert.equal(row.price_variant_id,null);
  assert.equal(row.image_variant_id,null);
 }
});

test('Ozon binds detached legacy webAspects only when state and the visible color agree',()=>{
 const params={nativeName:'webAspects',caption:`Цвет: ${color}`,nativeState:{aspects:[{aspectKey:'Color',variants:[{active:true,sku:'123',link:path('123'),data:{searchableText:color}}]}]}};
 assert.equal(read(params).price_variant_id,'123');
 assert.equal(read(params).image_variant_id,'123');
 assert.equal(read({...params,caption:'Цвет: Красный'}).selected_variant,null);
});

test('Ozon refuses same-URL price and photo drift independently, even when the old amount is identical',()=>{
 const oldPrice=read({priceState:{...money,link:'/modal/pdpListOfBanks?product_id=456'}});
 assert.equal(oldPrice.price_variant_id,null);
 assert.equal(oldPrice.image_variant_id,'123');
 const wrongAmount=read({shownPrice:'899 ₽ С банками 1 099 ₽ С другими банками'});
 assert.equal(wrongAmount.price_variant_id,null);
 for(const params of [{galleryID:'456'},{shownPhoto:thumb('b')},{currentSrc:thumb('b')},{visibleGalleryID:'456'},{visibleImageID:'456'}]){
  const row=read(params);
  assert.equal(row.price_variant_id,'123');
  assert.equal(row.image_variant_id,null);
 }
});
