import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';
import {ReviewState} from '../extensions/resicart-browser-mcp/review-state.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const marker='PRIVATE_FIXTURE_NEVER_DIAGNOSTIC';
function probe({href='product/123/reviews',target='_self',label='5 • 1 233 отзыва',hidden=false,anchorCount=1,review=false,nativeBodies=0,nativeWidget=true,ownedBody=true,legacyBody=false,nativeRating=null,page=product}={}){
 const saved=new Map(['document','location','getComputedStyle'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const visible={getClientRects:()=>[{}]};
 const anchor={innerText:label,getClientRects:()=>hidden?[]:[{}],getAttribute:k=>k==='href'?href:k==='target'?target:null,click:()=>assert.fail('diagnostic must not click')};
 const body={...visible,innerText:marker};
 const reviewBodySelector='div.rpProduct_d3a > div > span.rpProduct_a3d';
 const nativeText='Fixture visible review text';
 const spans=Array.from({length:nativeBodies},()=>({...visible,innerText:nativeText,closest:()=>ownedBody?node:null}));
 const date={...visible,innerText:'1 ноября 2026',closest:()=>node};
 const starGroup={...visible,closest:()=>node,children:Array.from({length:5},(_,i)=>({
  ...visible,matches:s=>s==='svg.a5d5_5_8-a8',classList:{contains:s=>s==='a5d5_5_8-a9'&&i<nativeRating}
 }))};
 const node={...visible,innerText:'Reviewer metadata '+nativeText,parentElement:null,getAttribute:k=>k==='data-review-uuid'?'fixture-id':null,
  closest:s=>s==='[data-widget="webListReviews"]'&&nativeWidget?visible:null,
  querySelector:s=>s==='[itemprop="reviewBody"],[data-review-text],[data-testid="review-text"],.feedback__text'&&!nativeBodies&&nativeRating===null?body:null,
  querySelectorAll:s=>nativeRating!==null&&s===':scope .rpProduct_d0a > .rpProduct_a1d'?[date]:
   nativeRating!==null&&s===':scope .rpProduct_d0a > .rpProduct_d1a > .a5d5_5_8-a'?[starGroup]:s===reviewBodySelector?spans:s==='span.rpProduct_d2a'&&legacyBody?[body]:[]};
 globalThis.location={href:page};globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});
 globalThis.document={title:'Fixture product',body:{innerText:'Fixture product'},readyState:'interactive',visibilityState:'hidden',
  querySelectorAll:selector=>selector==='[data-widget="webSingleProductScore"] a[href]'?Array(anchorCount).fill(anchor):
   selector==='[data-widget="webSingleProductScore"]'?Array(anchorCount).fill(visible):
   selector==='[data-widget="webListReviews"]'?review?[visible]:[]:
   selector==='[data-review-uuid]'||selector==='[data-review-id],[data-review-uuid],.feedback__item,.product-feedback__item'?review?[node]:[]:[]};
 try{return readPage({store:'ozon',kind:'reviews',expectedURL:page,diagnostics:true});}
 finally{for(const [k,d] of saved)if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}
}
test('review probe distinguishes exact control, label mismatch and hidden control without exposing text or URL',()=>{
 const r=probe(),d=r.review_ui;
 assert.equal(r.error,'REVIEWS_NOT_OBSERVED');assert.equal(d.document_ready,'interactive');assert.equal(d.document_visibility,'hidden');
 assert.equal(d.score_widget_count,1);assert.equal(d.score_candidate_count,1);assert.equal(d.score_raw_href_match_count,1);assert.equal(d.score_same_sku_count,1);assert.equal(d.score_separator,'bullet');
 const hidden=probe({hidden:true}).review_ui;assert.equal(hidden.score_visible_anchor_count,0);assert.equal(hidden.score_candidate_count,0);assert.equal(hidden.score_raw_href_match_count,1);
 const changed=probe({href:'https://www.ozon.ru/product/123/reviews',target:'_blank',label:'5\n1233 отзыва'}).review_ui;
 assert.equal(changed.score_raw_href_match_count,0);assert.equal(changed.score_same_sku_count,0);assert.equal(changed.score_target_self_count,0);assert.equal(changed.score_label_pattern_count,0);assert.equal(changed.score_label_newline_count,1);assert.equal(changed.score_separator,'none');
 const sensitive=probe({href:'https://example.invalid/'+marker,label:marker}).review_ui;
 assert.ok(!JSON.stringify(sensitive).includes(marker));assert.ok(!JSON.stringify(sensitive).includes('https:'));
});
test('probe bounds counts and reports loaded body presence independently of public review text',()=>{
 const many=probe({anchorCount:500}).review_ui;assert.equal(many.score_anchor_count,100);assert.equal(many.score_widget_count,100);assert.equal(many.score_candidate_count,30);
 const loaded=probe({review:true});assert.equal(loaded.reviews[0].text,marker);assert.equal(loaded.review_ui.review_widget_count,1);assert.equal(loaded.review_ui.review_uuid_count,1);assert.equal(loaded.review_ui.review_nonempty_body_count,1);assert.equal(loaded.review_ui.review_generic_body_count,1);
 assert.ok(!JSON.stringify(loaded.review_ui).includes(marker));
});
test('Ozon native UUID row returns its visible nested body and diagnostics identify the same text',()=>{
 const result=probe({review:true,nativeBodies:1});
 assert.equal(result.reviews?.[0]?.text,'Fixture visible review text');
 assert.equal(result.review_ui.review_generic_body_count,0);
 assert.equal(result.review_ui.review_fallback_body_count,1);
 assert.equal(result.review_ui.review_nonempty_body_count,1);
 assert.ok(!JSON.stringify(result).includes('Reviewer metadata'));
 assert.ok(!JSON.stringify(result.review_ui).includes('Fixture visible review text'));
});
test('native Ozon body fallback refuses ambiguous or foreign review card bodies',()=>{
 for(const options of [{nativeBodies:2},{nativeWidget:false},{ownedBody:false},{legacyBody:true}]){
  const result=probe({review:true,nativeBodies:1,...options});
  assert.equal(result.error,'REVIEWS_NOT_OBSERVED');
  assert.equal(result.review_ui.review_fallback_body_count,0);
 }
});
test('Ozon date and stars survive both MCP review layers when no comment was submitted',()=>{
 const raw=probe({review:true,nativeRating:3});
 const clean=supplementalResult('ozon',raw,product,'reviews',8);
 const state=new ReviewState();
 const page=state.registerPage({store:'ozon',productURL:product,context:'fixture-document',reviews:clean.reviews,limit:8});
 assert.equal(page.reviews.length,1);
 assert.equal(page.reviews[0].text,null);
 assert.equal(page.reviews[0].rating,3);
 assert.equal(page.reviews[0].date_text,'1 ноября 2026');
 assert.equal(probe({review:true,nativeRating:0}).error,'REVIEWS_NOT_OBSERVED');
});
test('the native standalone reviews route is bound to the corresponding product',()=>{
 const result=probe({review:true,nativeRating:5,page:product+'reviews/'});
 assert.equal(result.page_url,product+'reviews/');
 assert.equal(result.product_url,product);
 assert.equal(result.reviews[0].rating,5);
 assert.equal(probe({review:true,page:product+'reviews/?sort=high'}).error,'WRONG_PAGE');
});
function adapterFixture(error){
 let tab;const input={document_ready:marker,document_visibility:'visible',score_separator:marker,score_widget_count:500,
  score_anchor_count:Infinity,score_candidate_count:-1,review_node_count:2,tab_active:true,url:marker,cookies:marker};
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},tabs:{create:async o=>(tab={id:1,url:o.url,status:'complete',incognito:false,active:false}),get:async()=>({...tab})},
  scripting:{executeScript:async options=>{assert.equal(options.args[0].diagnostics,true);return [{frameId:0,result:{error,review_ui:input}}];}}};
 const adapter=new BrowserAdapter(api,['ozon'],{clock:()=>10});adapter.refs.set('ozon|'+product,1000);return adapter;
}
test('adapter retains sanitized probe before known reader errors, without copying page fields or caller tab flags',async()=>{
 for(const code of ['REVIEWS_NOT_OBSERVED','CHALLENGE_REQUIRED','LOGIN_REQUIRED','PAGE_CHANGED','WRONG_PAGE']){
  const a=adapterFixture(code);await assert.rejects(a.execute('get_browser_reviews',{store:'ozon',url:product}),new RegExp('^Error: '+code+'$'));
  const s=(await a.status()).stores[0];assert.equal(s.state,code);assert.equal(s.read_diagnostics.reader_error,code);
  const d=s.read_diagnostics.review_ui;assert.equal(d.document_ready,null);assert.equal(d.document_visibility,'visible');assert.equal(d.score_separator,null);assert.equal(d.score_widget_count,100);assert.equal(d.score_anchor_count,null);assert.equal(d.score_candidate_count,null);assert.equal(d.review_node_count,2);assert.equal(d.tab_active,false);
  assert.ok(!Object.hasOwn(d,'url'));assert.ok(!Object.hasOwn(d,'cookies'));assert.ok(!JSON.stringify(d).includes(marker));
 }
});
