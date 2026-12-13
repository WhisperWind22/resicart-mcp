import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
const selector='[data-testid="HazeProductPrice"] [class^="HazeProductPrice_SnowPrice__blockMain__"]';
function read({count=1,hidden=false,struck=false,foreign=false,ready,raw=false,diagnostics=false}={}){
 const saved=Object.fromEntries(['location','document','getComputedStyle'].map(k=>[k,globalThis[k]]));
 const url='https://aliexpress.ru/item/1005001234567890.html';
 const visible={getClientRects:()=>[{width:10,height:10}]};
 const heading={...visible,innerText:'Fixture cable'};
 const price={...visible,tagName:struck?'DEL':'DIV',innerText:'133 ₽',style:{display:hidden?'none':'block'}};
 // Responsive duplicate is present in DOM but not rendered; old price is outside blockMain.
 price.childNodes=[{nodeType:1,tagName:'DIV',innerText:'133 ₽',style:{display:'none'}},{nodeType:1,tagName:'DIV',innerText:'133 ₽'}];
 globalThis.location={href:url};globalThis.getComputedStyle=node=>({display:'block',visibility:'visible',...node.style});
 globalThis.document={readyState:ready,title:'Fixture cable',body:{innerText:'Fixture cable'},querySelector:()=>null,querySelectorAll:s=>s==='h1'?[heading]:s===selector&&!foreign?Array(count).fill(price):[]};
 try{const result=readPage({store:'aliexpress',kind:'product',expectedURL:url,diagnostics});return raw||result.error?result:validatePageResult('aliexpress',result,url,1).items[0];}
 finally{for(const [k,v]of Object.entries(saved))if(v===undefined)delete globalThis[k];else globalThis[k]=v;}
}
test('AliExpress observed current PDP price excludes responsive duplicate and old-price siblings',()=>{
 const row=read();assert.equal(row.price_text,'133 ₽');assert.equal(row.prices[0].amount,133);
 assert.equal(row.prices[0].kind,'unknown');assert.equal(row.variant_verified,false);assert.equal(row.price_verified,false);
});
test('AliExpress PDP price does not use ambiguous, hidden, struck or unscoped blocks',()=>{
 for(const options of [{count:2},{hidden:true},{struck:true},{foreign:true}]){
  const row=read(options);assert.equal(row.price_text,null);assert.deepEqual(row.prices,[]);
 }
});

test('AliExpress early PDP cannot finalize a missing native price before document readiness',()=>{
 for(const ready of ['loading','interactive'])assert.equal(read({count:0,ready}).error,'CATALOG_NOT_READY');
 assert.equal(read({count:0,ready:'complete'}).price_text,null);
 assert.equal(read({ready:'interactive'}).price_text,'133 ₽');
});

test('Ali price diagnostics contain bounded counts and enums only',()=>{
 const result=read({raw:true,diagnostics:true});
 assert.deepEqual(result.price_ui,{candidate_count:1,visible_count:1,readable_count:1,ancestor_depth:1,ancestor_excluded:'none'});
 assert.equal(read({raw:true}).price_ui,undefined);
 assert.equal(read({raw:true,diagnostics:true,hidden:true}).price_ui.ancestor_excluded,'hidden');
});
