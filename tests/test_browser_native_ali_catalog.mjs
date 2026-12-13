import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';

// Synthetic projection of the observed RU UniversalSnippet. No live identifiers.
function catalog({sku='1005001234567890',roots=1,titles=1,prices=['133 ₽'],old=true,hidden=false,condition='',overflow=false,clamp='2',foreignArea=false,hiddenTitle=false,hiddenRoot=false,variant='12000012345678901',query='?shpMethod=fixture&sku_id=12000012345678901',rawResult=false}={}){
 const saved={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const page='https://aliexpress.ru/wholesale?SearchText=fixture',url='https://aliexpress.ru/item/1005001234567890.html';
 const shown={getClientRects:()=>[{width:100,height:100}]};
 const text=(value,style={})=>({...shown,tagName:'DIV',innerText:value,style,getAttribute:()=>null});
 const heading=text('Fixture USB cable',{webkitLineClamp:clamp,visibility:hiddenTitle?'hidden':'visible'});heading.getAttribute=k=>k==='title'?heading.innerText:null;
 const delivery=text('до 14 дней, бесплатно',{webkitLineClamp:'1'});delivery.getAttribute=k=>k==='title'?delivery.innerText:null;
 const amountNodes=prices.map(value=>text(value,{display:hidden?'none':'block'}));
 const area={...shown,tagName:'DIV',innerText:prices.join(' ')+' '+condition};
 area.childNodes=[...amountNodes,...(condition?[text(condition)]:[])];
 for(const node of amountNodes)node.closest=s=>s==='[data-type="LayoutArea"]'?area:null;
 if(old)amountNodes.unshift(text('218 ₽',{textDecorationLine:'line-through'}));
 const all=[...amountNodes,text('-39%'),text('4.9'),text('37 679 купили'),...Array(titles).fill(heading),delivery];
 if(overflow)while(all.length<=64)all.push(text('extra'));
 const img={...shown,src:'https://ae01.alicdn.com/kf/fixture.jpg'};
 const snippet={...shown,style:{visibility:hiddenRoot?'hidden':'visible'},contains:node=>node===area&&!foreignArea,getAttribute:k=>k==='data-product-id'?sku:k==='data-sku-id'?variant:null,
  querySelector:s=>s==='img'?img:null,
  querySelectorAll:s=>s==='[data-type="PartWrap-Text"]'?all:s==='[data-type="PartWrap-Text"][title]'?[...Array(titles).fill(heading),delivery]:[]};
 const anchor={...shown,href:url+query,innerText:'218 ₽ -39% 133 ₽ 4.9 37 679 купили Fixture USB cable до 14 дней, бесплатно',
  querySelector:s=>s==='img'?img:null,
  querySelectorAll:s=>s==='[data-type="UniversalSnippet"]'?Array(roots).fill(snippet):[],closest:()=>null};
 globalThis.location={href:page};globalThis.getComputedStyle=node=>({display:'block',visibility:'visible',...node.style});
 globalThis.document={title:'Fixture catalog',body:{innerText:'Fixture catalog'},querySelectorAll:s=>s==='a[href]'?[anchor]:[]};
 try{
  const raw=readPage({store:'aliexpress',expectedURL:page});
  return rawResult||raw.error?raw:validatePageResult('aliexpress',raw,page,1);
 }finally{for(const [key,value]of Object.entries(saved))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}

test('Ali UniversalSnippet reads its title and current price without card metadata',()=>{
 const row=catalog().items[0];assert.equal(row.name,'Fixture USB cable');assert.equal(row.price_text,'133 ₽');
 assert.equal(row.price_source,'visible_dom');assert.equal(row.prices[0].amount,133);assert.equal(row.prices[0].kind,'unknown');
 assert.equal(row.price_verified,false);assert.equal(row.variant_verified,false);
});
test('Ali native price keeps adjacent conditions inside its observed price area',()=>{
 const row=catalog({condition:'по промокоду'}).items[0];assert.equal(row.price_text,'133 ₽ по промокоду');assert.equal(row.prices[0].kind,'promo');
});
test('Ali native card rejects foreign SKU and duplicate snippet/title roots',()=>{
 for(const options of [{sku:'1005009999999999'},{roots:2},{titles:2},{titles:0},{clamp:'1'},{sku:null},{hiddenTitle:true},{hiddenRoot:true}])assert.equal(catalog(options).error,'CATALOG_NOT_READY');
});
test('Ali native price stays unknown when absent, hidden, duplicate or scan exceeds budget',()=>{
 for(const options of [{prices:[]},{hidden:true},{prices:['133 ₽','155 ₽']},{overflow:true},{foreignArea:true}]){
  const row=catalog(options).items[0];assert.equal(row.price_text,null);assert.deepEqual(row.prices,[]);
 }
});
test('Ali native price never uses rating, purchase count or struck old amount',()=>{
 const row=catalog({prices:[]}).items[0];assert.equal(row.name,'Fixture USB cable');assert.equal(row.price_text,null);
});


test('Ali catalog keeps only the observed matching variant as an internal navigation URL',()=>{
 const raw=catalog({rawResult:true});assert.equal(raw.items[0].navigation_url,'https://aliexpress.ru/item/1005001234567890.html?sku_id=12000012345678901');
 assert.equal(raw.items[0].url,'https://aliexpress.ru/item/1005001234567890.html');
 assert.equal(catalog().items[0].navigation_url,undefined);
});
test('Ali catalog never invents a missing or conflicting variant navigation target',()=>{
 for(const options of [
  {variant:null},{variant:'12000012345678902'},{variant:'0'},{variant:'../fixture'},
  {query:''},{query:'?sku_id=12000012345678901&sku_id=12000012345678901'},
  {query:'?sku_id=12000012345678901&redirect=https%3A%2F%2Fevil.test'},
  {query:'?sku_id=12000012345678901&shpMethod=a&shpMethod=b'},
  {query:'?sku_id=12000012345678901&shpMethod='+('a'.repeat(2000))}
 ])assert.equal(catalog({...options,rawResult:true}).items[0].navigation_url,undefined);
});
