import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';

// Exercise the isolated reader boundary with the observed public card/URL shapes.
function withPage(url,store,productURL,image,fn,{cardName='Fixture milk',imageAlt='Fixture milk',anchorTitle='',anchorText='',siblingLinks=[],fallbackImage=null}={}){
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const visible={getClientRects:()=>[{width:100,height:100}]};
 const img={src:image,currentSrc:image,alt:imageAlt,getAttribute:key=>key==='data-src-pb'?fallbackImage:null};
 const name=cardName?{innerText:cardName}:null,price={innerText:'100 ₽'};
 const card={innerText:'Fixture milk 100 ₽',querySelectorAll:s=>s==='a[href]'?siblingLinks:[],querySelector:s=>s==='img'?img:s.includes('itemprop="name"')?name:s.includes('itemprop="price"')?price:null};
 const anchor={...visible,href:productURL,title:anchorTitle,innerText:anchorText,closest:s=>s.startsWith('.product-card,')?card:null};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 const main={...visible,querySelectorAll:s=>s==='[data-testid="product-card"] a[href]'?[anchor]:[]};
 globalThis.document={title:'Products',body:{innerText:'Products'},querySelectorAll:s=>s==='main'?[main]:s==='a[href]'?[anchor]:[]};
 try{return fn(()=>readPage({store,expectedURL:url}));}finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('isolated Lamoda reader retains observed lmcdn card image',()=>{
 const image='https://a.lmcdn.ru/img236x341/M/P/MP002XM0RSQT_1.jpg';
 withPage('https://www.lamoda.ru/catalogsearch/result/?q=shirt','lamoda','https://www.lamoda.ru/p/mp002xm0rsqt/',image,read=>assert.equal(read().items[0].image_url,image));
});
test('isolated Lavka reader extracts actual nearby and large-format product links',()=>{
 for(const route of ['/good/moloko-fixture','/supermarket/good/moloko-fixture'])withPage('https://lavka.yandex.ru/','lavka','https://lavka.yandex.ru'+route,'https://avatars.mds.yandex.net/get-grocery-goods/fixture/100x100',read=>{
  const result=read();assert.equal(result.items[0].url,'https://lavka.yandex.ru'+route);assert.equal(result.address_verified,false);
 });
});
test('isolated reader classifies observed Lamoda manual challenge instead of an empty catalogue',()=>{
 withPage('https://www.lamoda.ru/xpvnsulc/?back_location=fixture','lamoda','https://www.lamoda.ru/p/mp002xm0rsqt/','https://a.lmcdn.ru/fixture.jpg',read=>assert.deepEqual(read(),{error:'CHALLENGE_REQUIRED'}));
});
test('CDN lookalikes and foreign Lavka route stay rejected in the isolated reader',()=>{
 withPage('https://www.lamoda.ru/catalogsearch/result/?q=shirt','lamoda','https://www.lamoda.ru/p/mp002xm0rsqt/','https://a.lmcdn.ru.evil.test/fixture.jpg',read=>assert.equal(read().items[0].image_url,null));
 withPage('https://lavka.yandex.ru/','lavka','https://lavka.yandex.ru/order/fixture','https://avatars.mds.yandex.net/fixture.jpg',read=>assert.deepEqual(read(),{error:'CATALOG_NOT_READY'}));
});
test('AliExpress DOM projection canonicalizes observed prefixed item paths without credentials',()=>{
 withPage('https://aliexpress.ru/wholesale?SearchText=usb','aliexpress','https://www.aliexpress.ru/item/0_1005001234567890.html?fixture=1','https://ae01.alicdn.com/kf/fixture.jpg',read=>{
  const result=read();assert.equal(result.items[0].url,'https://aliexpress.ru/item/1005001234567890.html');assert.equal(result.items[0].image_url,'https://ae01.alicdn.com/kf/fixture.jpg');assert.equal(result.address_verified,false);
 });
});

test('catalogue prefers the product link title over a marketing image alt',()=>{
 withPage('https://www.ozon.ru/search/?text=shirt','ozon',
  'https://www.ozon.ru/product/futbolka-fixture-123/',
  'https://ir.ozone.ru/s3/fixture.jpg',read=>{
   assert.equal(read().items[0].name,'Футболка Fixture');
  },{cardName:null,imageAlt:'Вау-цены',anchorTitle:'Футболка Fixture'});
});

test('Ozon marketing link uses the later textual link for the exact same product',()=>{
 const url='https://www.ozon.ru/product/futbolka-fixture-123/';
 for(const badge of ['Вау-цены','Чёрная пятница'])withPage('https://www.ozon.ru/search/?text=shirt','ozon',url,
  'https://ir.ozone.ru/s3/fixture.jpg',read=>{
   assert.equal(read().items[0].name,'Футболка Fixture');
   assert.equal(read().items[0].price_text,'100 ₽');
  },{cardName:null,imageAlt:badge,anchorText:badge,siblingLinks:[
   {href:url+'?at=fixture',innerText:badge},
   {href:url+'?at=fixture',innerText:'Футболка Fixture'},
   {href:'https://www.ozon.ru/product/foreign-456/',innerText:'Другой товар'}
  ]});
});

test('Lavka catalogue missing image values remain unknown instead of resolving against the page',()=>{
 for(const image of [undefined,null,'','   ',0,{},[]])withPage('https://lavka.yandex.ru/','lavka',
  'https://lavka.yandex.ru/good/moloko-fixture',image,read=>assert.equal(read().items[0].image_url,null));
});

test('Lavka PDP missing structured and Open Graph image stays null',()=>{
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const url='https://lavka.yandex.ru/supermarket/good/moloko-fixture';
 const heading={innerText:'Fixture milk',getClientRects:()=>[{width:100,height:100}]};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 try{
  for(const content of [undefined,null,'','   ',0,{},[]]){
   globalThis.document={title:'Fixture milk',body:{innerText:'Fixture milk'},
    querySelectorAll:s=>s==='h1'?[heading]:[],
    querySelector:s=>s==='meta[property="og:image"]'?(content===undefined?null:{content}):null};
   const row=readPage({store:'lavka',kind:'product',expectedURL:url}).items[0];
   assert.equal(row.image_url,null);assert.deepEqual(row.image_urls,[]);
  }
 }finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
});

test('WB React PDP reads the observed title, wallet price and gallery only inside the matching SKU root',()=>{
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const url='https://www.wildberries.ru/catalog/772000760/detail.aspx';
 const root='.product-page[data-testid="772000760"]';
 const visible={getClientRects:()=>[{width:100,height:100}]};
 const title={...visible,innerText:'Fixture cotton shirt'};
 const price={...visible,innerText:'709 ₽',getAttribute:key=>key==='data-testid'?'product-price-wallet':null};
 const expectedImage='https://basket-34.wbbasket.ru/vol7720/part772000/772000760/images/big/1.webp';
 const img={...visible,src:'https://spb-basket-cdn-09.gobasket.ru/fixture.webp',getAttribute:()=>expectedImage+'?picsUpdate=0'};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 try{
  for(const matching of [true,false]){
   img.getAttribute=()=>expectedImage+'?picsUpdate=0';
   globalThis.document={title:'Fixture cotton shirt',body:{innerText:'Fixture cotton shirt'},querySelector:()=>({content:'https://static-basket-01.wbbasket.ru/vol2/site/i/marketplace-og-win.jpg'}),
    querySelectorAll:s=>{
     if(matching&&s===root+' h2[class*="productTitle--"]')return [title];
     if(matching&&s===root+' [data-testid="product-price-wallet"]')return [price];
     if(matching&&s===root+' [class*="mediaSlider--"] img')return [img];
     // A similarly styled unrelated heading must never become this product.
     if(s==='h2[class*="productTitle--"]')return [title];
     return [];
    }};
   const r=readPage({store:'wildberries',kind:'product',expectedURL:url});
   if(!matching){assert.equal(r.error,'CATALOG_NOT_READY');continue;}
   assert.equal(r.items[0].name,'Fixture cotton shirt');
   assert.equal(r.items[0].price_text,'709 ₽ с WB Кошельком');
   assert.deepEqual(r.items[0].image_urls,[expectedImage]);
   img.getAttribute=()=>expectedImage.replace('/772000760/','/772000761/');
   const foreign=readPage({store:'wildberries',kind:'product',expectedURL:url}).items[0];
   assert.equal(foreign.image_url,null);assert.deepEqual(foreign.image_urls,[]);
  }
 }finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
});

test('WB gallery chooses matching big slides after the thumbnail rail, including regional hosts',()=>{
 const saved={document:globalThis.document,location:globalThis.location,getComputedStyle:globalThis.getComputedStyle};
 const url='https://www.wildberries.ru/catalog/123/detail.aspx',shown={getClientRects:()=>[{}]};
 const src=(i,format='big')=>`https://mow-basket-cdn-04.geobasket.ru/vol0/part0/123/images/${format}/${i}.webp`;
 const photos=Array.from({length:20},(_,i)=>src(i+1));
 const rail=photos.map((_,i)=>src(i+1,'c246x328').replace('mow-basket-cdn-04.geobasket.ru','basket-02.wbbasket.ru'));
 const urls=[...rail,...photos,src(1),src(21).replace('/123/','/999/'),src(22).replace('mow-basket-cdn-04','other')];
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture',body:{innerText:'Fixture'},querySelector:()=>null,
  querySelectorAll:s=>s==='h1'?[{...shown,innerText:'Cotton shirt'}]:s.includes('mediaSlider--')?urls.map(src=>({...shown,src:src+'?picsUpdate=1'})):[]};
 try{
  const row=readPage({store:'wildberries',kind:'product',expectedURL:url}).items[0];
  assert.deepEqual(row.image_urls,photos);assert.equal(row.image_url,photos[0]);
 }finally{for(const [k,v]of Object.entries(saved))if(v===undefined)delete globalThis[k];else globalThis[k]=v;}
});

test('Lamoda uses the matching SKU original once per shot, not smaller renditions or recommendations',()=>{
 const saved={document:globalThis.document,location:globalThis.location,getComputedStyle:globalThis.getComputedStyle};
 const url='https://www.lamoda.ru/p/mp002xm0rsqt/clothes-example/',shown={getClientRects:()=>[{}]};
 const originals=Array.from({length:10},(_,i)=>`https://a.lmcdn.ru/product/M/P/MP002XM0RSQT_3416500${i}_${i+1}_v2.jpg`);
 const other=originals[0].replace('MP002XM0RSQT','MP002XM0XXXX');
 const product={'@type':'Product',sku:'MP002XM0RSQT',name:'Shirt',image:[...originals,other]};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture',body:{innerText:'Fixture'},querySelector:()=>({content:other}),querySelectorAll:s=>
  s==='script[type="application/ld+json"]'?[{textContent:JSON.stringify(product)}]:
  s==='.x-product-gallery img'?[{...shown,src:originals[0].replace('/product/','/img236x341/')},{...shown,src:other}]:[]};
 try{
  const row=readPage({store:'lamoda',kind:'product',expectedURL:url}).items[0];
  assert.deepEqual(row.image_urls,originals);assert.equal(row.image_url,originals[0]);
 }finally{for(const [k,v]of Object.entries(saved))if(v===undefined)delete globalThis[k];else globalThis[k]=v;}
});

test('WB catalogue uses only its observed original image with the same SKU, never a guessed CDN',()=>{
 const original='https://basket-25.wbbasket.ru/vol4560/part456088/456088912/images/c246x328/1.webp';
 for(const fallback of [original+'?picsUpdate=0',original.replace('/456088912/','/456088913/'),null]){
  withPage('https://www.wildberries.ru/catalog/0/search.aspx?search=shirt','wildberries',
   'https://www.wildberries.ru/catalog/456088912/detail.aspx','https://spb-basket-cdn-09.gobasket.ru/fixture.webp',
   read=>assert.equal(read().items[0].image_url,fallback?.includes('/456088912/')?original:null),{fallbackImage:fallback});
 }
});

function withReviews({store='ozon',insideWidget=true,uuid=true,texts=['Fixture review body'],hidden=[],generic=null},fn){
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const url=store==='ozon'?'https://www.ozon.ru/product/fixture-123/':'https://www.wildberries.ru/catalog/123/detail.aspx';
 const element=text=>({innerText:text,getClientRects:()=>[{width:100,height:100}]});
 const widget=element('Untrusted author and metadata');
 const spans=texts.map((text,index)=>({...element(text),getClientRects:()=>hidden.includes(index)?[]:[{width:100,height:100}]}));
 const node={...element('Untrusted author and metadata '+texts.join(' ')),
  parentElement:{closest:()=>null},closest:s=>s==='[data-widget="webListReviews"]'&&insideWidget?widget:null,
  getAttribute:name=>name==='data-review-uuid'&&uuid?'fixture-review':null,
  querySelector:s=>s==='[itemprop="reviewBody"],[data-review-text],[data-testid="review-text"],.feedback__text'&&generic!==null?element(generic):null,
  querySelectorAll:s=>s==='span.rpProduct_d2a'?spans:[]};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture product',body:{innerText:'Fixture product'},querySelectorAll:s=>s==='[data-review-id],[data-review-uuid],.feedback__item,.product-feedback__item'?[node]:[]};
 try{return fn(()=>readPage({store,kind:'reviews',expectedURL:url}));}finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('Ozon observed UUID review body is read inside its review widget without harvesting author metadata',()=>{
 withReviews({},read=>{
  const r=read();assert.equal(r.reviews.length,1);
  assert.equal(r.reviews[0].text,'Fixture review body');assert.equal(r.reviews[0].review_id,'fixture-review');
  assert.equal(JSON.stringify(r).includes('Untrusted author'),false);
  assert.equal(r.reviews[0].rating,null);assert.equal(r.reviews[0].date_text,null);assert.equal(r.reviews[0].variant_text,null);
  assert.equal(r.reviews[0].scope,'unknown');assert.equal(r.reviews[0].purchase_verified,false);
 });
 withReviews({texts:['Hidden fixture','Visible fixture'],hidden:[0]},read=>assert.equal(read().reviews[0].text,'Visible fixture'));
});
test('Ozon review body fallback rejects missing, ambiguous, foreign-store and unscoped spans',()=>{
 for(const options of [{texts:[]},{texts:['One fixture','Two fixture']},{texts:['Hidden fixture'],hidden:[0]},{insideWidget:false},{uuid:false},{store:'wildberries'}]){
  withReviews(options,read=>assert.deepEqual(read(),{error:'REVIEWS_NOT_OBSERVED'}));
 }
});
test('generic review body keeps priority over the Ozon-only observed fallback',()=>{
 withReviews({generic:'Generic fixture body'},read=>assert.equal(read().reviews[0].text,'Generic fixture body'));
});

function withObservationPage(store,kind,selectors,fn){
 const saved=new Map(['location','document','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const url=store==='ozon'?'https://www.ozon.ru/search/?text=fixture':'https://www.wildberries.ru/catalog/0/search.aspx?search=fixture';
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture catalogue',body:{innerText:'Catalogue SECRET unrelated address'},querySelectorAll:selector=>selectors.get(selector)??[]};
 try{return fn(()=>readPage({store,kind,expectedURL:url}));}
 finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
}
function observationNode(text='',children=[]){
 const node={children,parentElement:null,hidden:false,getClientRects(){return this.hidden?[]:[{width:100,height:20}];},
  get innerText(){return text+this.children.map(c=>c.innerText??'').join(' ');},
  querySelectorAll(selector){const found=[];const walk=n=>{for(const c of n.children){if(c.input&&selector==='input[type="checkbox"],input[type="radio"]')found.push(c);walk(c);}};walk(this);return found;},
  contains(other){for(let n=other;n;n=n.parentElement)if(n===this)return true;return false;}};
 for(const child of children)child.parentElement=node;return node;
}
function observedFilter(options=[{text:'Неважно',checked:true},{text:'Сегодня',checked:false}],title='Доставка'){
 const inputs=[];const rows=options.map(o=>{
  const input=Object.assign(observationNode(),{input:true,type:'radio',checked:o.checked??false,name:o.name??'',value:o.value??'',disabled:!!o.disabled,hidden:!!o.hidden});
  const label=observationNode('',[input]);input.labels=[label];
  const controls=[observationNode('',[label])];
  if(o.ambiguous){const second=Object.assign(observationNode(),{input:true,type:'radio',checked:false,labels:[label]});controls.push(second);}
  const row=observationNode('',[observationNode('',controls),observationNode(o.text)]);inputs.push(input);return row;
 });
 const group=observationNode('',rows);group.previousElementSibling=observationNode(title);return {group,inputs};
}
test('Ozon observed addressBookBarWeb header distinguishes prompt from unknown selection',()=>{
 const selector='header[data-widget="header"] [data-widget="addressBookBarWeb"]';
 for(const [label,state]of [['Санкт-Петербург · Укажите адрес','not_selected'],['Санкт-Петербург. Уточнить адрес','not_selected'],['Тестовая улица, дом 1','unknown'],['Уточнить адресов, дом 1','unknown']]){
  withObservationPage('ozon','delivery',new Map([[selector,[observationNode(label)]]]),read=>{
   const r=read();assert.equal(r.delivery.label,label);assert.equal(r.delivery.selection_state,state);
   assert.equal(r.delivery.selection_verified,false);assert.equal(r.delivery.address_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
  });
 }
 const hidden=observationNode('SECRET hidden address');hidden.hidden=true;
 withObservationPage('ozon','delivery',new Map([[selector,[hidden]],['[data-widget="addressBookBarWeb"]',[observationNode('SECRET unscoped address')]]]),read=>assert.equal(read().error,'DELIVERY_NOT_OBSERVED'));
});
test('Ozon observed aside filters read sibling captions and native checked values without invented IDs',()=>{
 const {group}=observedFilter();
 withObservationPage('ozon','filters',new Map([['aside [type="checkboxesFilter"]',[group]]]),read=>{
  const r=read();assert.equal(r.filters[0].label,'Доставка');assert.deepEqual(r.filters[0].options,[{label:'Неважно',value:null,field:null,selected:true},{label:'Сегодня',value:null,field:null,selected:false}]);
  assert.equal(r.filters[0].apply_supported,false);assert.equal(r.filters[0].semantics,'unknown');assert.ok(!JSON.stringify(r).includes('SECRET'));
 });
});
test('Ozon caption fallback rejects hidden disabled ambiguous controls and stays scoped to the observed aside',()=>{
 const {group}=observedFilter([{text:'Hidden',hidden:true},{text:'Disabled',disabled:true},{text:'Ambiguous',ambiguous:true},{text:'Visible',checked:false}]);
 withObservationPage('ozon','filters',new Map([['aside [type="checkboxesFilter"]',[group]]]),read=>assert.deepEqual(read().filters[0].options.map(o=>o.label),['Visible']));
 for(const store of ['ozon','wildberries'])withObservationPage(store,'filters',new Map([['[type="checkboxesFilter"]',[group]]]),read=>assert.equal(read().error,'FILTERS_NOT_OBSERVED'));
 withObservationPage('wildberries','filters',new Map([['aside [type="checkboxesFilter"]',[group]]]),read=>assert.equal(read().error,'FILTERS_NOT_OBSERVED'));
});
test('Ozon observed filter groups and options remain bounded and duplicate captions are not guessed',()=>{
 const groups=Array.from({length:14},(_,i)=>observedFilter(Array.from({length:25},(_,j)=>({text:'Option '+j})), 'Group '+i).group);
 withObservationPage('ozon','filters',new Map([['aside [type="checkboxesFilter"]',groups]]),read=>{const r=read();assert.equal(r.filters.length,12);assert.ok(r.filters.every(g=>g.options.length===20));});
 const {group}=observedFilter([{text:'Duplicate'},{text:'Duplicate'},{text:'Unique'}]);
 withObservationPage('ozon','filters',new Map([['aside [type="checkboxesFilter"]',[group]]]),read=>assert.deepEqual(read().filters[0].options.map(o=>o.label),['Unique']));
});
test('WB observed geo delivery header is read without treating it as an addressbook proof',()=>{
 const selector='header#header [data-testid="geo-delivery-points-popup-open"]';
 withObservationPage('wildberries','delivery',new Map([[selector,[observationNode('Тестовый город · Тестовая улица, дом 1')]]]),read=>{
  const r=read();assert.equal(r.delivery.label,'Тестовый город · Тестовая улица, дом 1');assert.equal(r.delivery.selection_state,'unknown');assert.equal(r.delivery.address_verified,false);assert.equal(r.delivery.selection_verified,false);
 });
 withObservationPage('wildberries','delivery',new Map([['[data-testid="geo-delivery-points-popup-open"]',[observationNode('SECRET unscoped address')]]]),read=>assert.equal(read().error,'DELIVERY_NOT_OBSERVED'));
});
test('Lamoda observed geo chooser returns only its visible header label with unknown selection',()=>{
 const saved=new Map(['location','document','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const url='https://www.lamoda.ru/p/fixture/clothes-fixture/';
 const selector='header .js-header-geo-wrapper .ui-geo-chooser__message';
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 try{
  for(const scoped of [true,false]){
   globalThis.document={title:'Fixture shirt',body:{innerText:'SECRET unrelated address'},querySelectorAll:s=>s===(scoped?selector:'.ui-geo-chooser__message')?[observationNode('Тестовый город')]:[]};
   const r=readPage({store:'lamoda',kind:'delivery',expectedURL:url});
   if(!scoped){assert.equal(r.error,'DELIVERY_NOT_OBSERVED');continue;}
   assert.equal(r.delivery.label,'Тестовый город');assert.equal(r.delivery.selection_state,'unknown');assert.equal(r.delivery.address_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
 }finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
});
test('Lavka observed address-selection header button remains a label-only observation',()=>{
 const saved=new Map(['location','document','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const url='https://lavka.yandex.ru/supermarket/good/fixture-milk';
 const selector='header[data-testid="headerArea"] [data-testid="header-address-selection-button"]';
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 try{
  for(const scoped of [true,false]){
   globalThis.document={title:'Fixture milk',body:{innerText:'SECRET unrelated address'},querySelectorAll:s=>s===(scoped?selector:'[data-testid="header-address-selection-button"]')?[observationNode('Тестовая улица, дом 1')]:[]};
   const r=readPage({store:'lavka',kind:'delivery',expectedURL:url});
   if(!scoped){assert.equal(r.error,'DELIVERY_NOT_OBSERVED');continue;}
   assert.equal(r.delivery.label,'Тестовая улица, дом 1');assert.equal(r.delivery.selection_state,'unknown');assert.equal(r.delivery.address_verified,false);assert.equal(r.delivery.courier_mode_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
 }finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
});
test('AliExpress observed ship-to caption stays scoped to its semantic header container',()=>{
 const saved=new Map(['location','document','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const url='https://aliexpress.ru/item/1005001234567890.html';
 const container='[data-spm="header"]:is([class^="ShipToHeaderItem_ShipToHeaderItem__container__"],[class*=" ShipToHeaderItem_ShipToHeaderItem__container__"])';
 const caption=':is([class^="ShipToHeaderItem_GeoTooltip__text__"],[class*=" ShipToHeaderItem_GeoTooltip__text__"])';
 const selector=container+' '+caption;
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 try{
  for(const [candidate,hidden]of [[selector,false],[caption,false],['[data-spm="header"] '+caption,false],[selector,true]]){
   const element=observationNode('Тестовый город');element.hidden=hidden;
   globalThis.document={title:'Fixture shirt',body:{innerText:'SECRET unrelated address'},querySelectorAll:s=>s===candidate?[element]:[]};
   const r=readPage({store:'aliexpress',kind:'delivery',expectedURL:url});
   if(candidate!==selector||hidden){assert.equal(r.error,'DELIVERY_NOT_OBSERVED');continue;}
   assert.equal(r.delivery.label,'Тестовый город');assert.equal(r.delivery.selection_state,'unknown');assert.equal(r.delivery.address_verified,false);assert.equal(r.delivery.selection_verified,false);assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
 }finally{for(const [key,value]of saved)if(value)Object.defineProperty(globalThis,key,value);else delete globalThis[key];}
});

test('AliExpress reads only native review rows from the dedicated route',()=>{
 const url='https://aliexpress.ru/item/1005001234567890/reviews?sku_id=1200001234567890';
 const globals={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const visible={getClientRects:()=>[{}]};
 const nodes=innerText=>({...visible,innerText});
 const imageURL='https://ae-pic-a1.aliexpress-media.com/kf/fixture.jpg';
 const photo={currentSrc:'data:image/gif;base64,fixture',getAttribute:name=>name==='data-src'?imageURL:null};
 const row={...visible,getAttribute:()=> '123456789',querySelectorAll:selector=>{
  if(selector.includes('Content__text__'))return [nodes('Fixture review body')];
  if(selector.includes('Header__subtitle__'))return [nodes('1 ноября 2026')];
  if(selector.includes('SubHeader__skuProperties__'))return [nodes('2 м')];
  if(selector.includes('StarGroup__wrapper__'))return [{...visible,querySelectorAll:()=>Array.from({length:5},(_,i)=>({...visible,matches:()=>i===4}))}];
  if(selector.includes('RedReviewsImageCarousel__imageItem__'))return [{...visible,querySelector:()=>photo}];
  return [];
 }};
 try{
  globalThis.location={href:url};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
  globalThis.document={title:'Отзывы о товаре',readyState:'complete',body:{innerText:'Отзывы о товаре'},
   querySelectorAll:selector=>selector.includes('ReviewList__reviewList__')?[row,row]:[]};
  const r=readPage({store:'aliexpress',kind:'reviews',expectedURL:url});
  assert.equal(r.product_url,'https://aliexpress.ru/item/1005001234567890.html');
  assert.deepEqual(r.reviews,[{review_id:'123456789',text:'Fixture review body',date_text:'1 ноября 2026',variant_text:'2 м',
   rating:4,scope:'unknown',purchase_verified:false,image_urls:[imageURL]}]);
 }finally{for(const [key,value] of Object.entries(globals))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
});
