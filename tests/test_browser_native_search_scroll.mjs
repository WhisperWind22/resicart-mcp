import test from 'node:test';
import assert from 'node:assert/strict';
import {scrollOzonSearch} from '../extensions/resicart-browser-mcp/search-navigation.mjs';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
const search='https://www.ozon.ru/search/?text=fixture';
function withScrollDOM({rootCount=1,count=2,tail=2,mixed=false,hidden=false,challenge=false,changed=false,throwing=false,url=search,visibility='visible'}={},fn){
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle,fetch:globalThis.fetch};let scrolls=0;
 const links=[{href:'https://www.ozon.ru/product/fixture-'+tail+'/?at=fixture',getAttribute:()=>'/product/fixture-'+tail+'/?at=fixture'},...(mixed?[{getAttribute:()=>'/product/other-999/'}]:[])];
 const card={getClientRects:()=>hidden?[]:[{}],querySelectorAll:()=>links,scrollIntoView:options=>{scrolls++;assert.deepEqual(options,{block:'end',behavior:'instant'});if(changed)globalThis.location.href='https://www.ozon.ru/search/?text=other';if(throwing)throw Error('uncertain');}};
 const root={querySelectorAll:()=>Array(count).fill(card)};
 globalThis.location={href:url};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});globalThis.fetch=()=>{throw Error('No fetch allowed');};
 globalThis.document={visibilityState:visibility,title:challenge?'Доступ ограничен':'Products',body:{innerText:'Products'},querySelectorAll:s=>s==='#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator'?Array(rootCount).fill(root):[]};
 try{return fn(args=>scrollOzonSearch({store:'ozon',expectedURL:url,expectedTailSKU:String(tail),...args}),()=>scrolls);}finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('self-contained helper scrolls only the observed paginator tail with the exact expected SKU',()=>{
 withScrollDOM({},(run,count)=>{assert.deepEqual(run(),{page_url:search,attempted:true,outcome:'dispatched'});assert.equal(count(),1);});
});
test('helper refuses missing/ambiguous roots, large windows, hidden tail, wrong SKU, challenge and foreign routes',()=>{
 for(const options of [{rootCount:0},{rootCount:2},{count:501},{hidden:true},{mixed:true},{challenge:true},{visibility:'hidden'},{url:'https://evil.test/search/?text=fixture'},{url:'https://www.ozon.ru/product/fixture-2/'}])withScrollDOM(options,(run,count)=>{const r=run();assert.ok(r.error);assert.equal(r.attempted,false);assert.equal(count(),0);});
 withScrollDOM({},(run,count)=>{assert.equal(run({expectedTailSKU:'999'}).error,'PAGE_CHANGED');assert.equal(run({expectedTailSKU:'999'}).refusal,'tail_changed');assert.equal(count(),0);assert.equal(run({expectedURL:search+'&sort=price'}).error,'PAGE_CHANGED');assert.equal(count(),0);});
});
test('changed URL and thrown scroll preserve an uncertain action rather than retrying',()=>{
 for(const options of [{changed:true},{throwing:true}])withScrollDOM(options,(run,count)=>{const r=run();assert.equal(r.attempted,true);assert.equal(r.outcome,'unknown');assert.ok(r.error);assert.equal(count(),1);});
});
function withCollection(count,fn){
 const original={location:globalThis.location,document:globalThis.document,getComputedStyle:globalThis.getComputedStyle};
 const root={querySelectorAll:s=>s==='.tile-root[data-index]'?cards:s==='a[href]'?anchors:[]},anchors=[],cards=[];
 for(let i=1;i<=count;i++){
  const url='https://www.ozon.ru/product/fixture-'+i+'/',price={innerText:'100 ₽'},name={innerText:'Product '+i},img={src:'https://ir.ozone.ru/'+i+'.jpg',alt:'Product '+i};
  const card={getClientRects:()=>[{}],querySelectorAll:s=>s==='a[href]'?[a]:[],querySelector:s=>s==='img'?img:s.includes('itemprop="name"')?name:s.includes('itemprop="price"')?price:null};
  const a={href:url,innerText:'Product '+i,getClientRects:()=>[{}],closest:()=>card};cards.push(card);anchors.push(a);
 }
 const outside={href:'https://www.ozon.ru/product/outside-999999/',title:'Unrelated product',getClientRects:()=>[{}],closest:()=>cards[0]};
 globalThis.location={href:search};globalThis.getComputedStyle=()=>({display:'block',visibility:'visible'});
 globalThis.document={visibilityState:'visible',title:'Products',body:{innerText:'Products'},querySelectorAll:s=>s==='#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator'?[root]:s==='a[href]'?[outside,...anchors]:[]};
 try{return fn(()=>readPage({store:'ozon',kind:'catalog',expectedURL:search,limit:500,searchCollection:true}));}finally{for(const [key,value]of Object.entries(original))if(value===undefined)delete globalThis[key];else globalThis[key]=value;}
}
test('internal collection includes every mounted native card and excludes unrelated page anchors',()=>{
 withCollection(48,read=>{const r=read();assert.equal(r.items.length,48);assert.deepEqual(r.search_navigation,{root_present:true,tail_sku:'48',scan_limited:false,document_visibility:'visible'});assert.ok(r.items.every(x=>!x.url.includes('999999')));assert.equal(validatePageResult('ozon',r,search,500,500).items.length,48);assert.throws(()=>validatePageResult('ozon',r,search,30),/CATALOG_NOT_READY/);});
});
test('collection caps at500 with explicit scan limit and never invents a tail beyond the observed rows',()=>{
 withCollection(501,read=>{const r=read();assert.equal(r.items.length,500);assert.equal(r.search_navigation.scan_limited,true);assert.equal(r.search_navigation.tail_sku,null);});
});
