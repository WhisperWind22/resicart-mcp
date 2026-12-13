import test from 'node:test';
import assert from 'node:assert/strict';
import {ReviewState} from '../extensions/resicart-browser-mcp/review-state.mjs';
const url='https://www.ozon.ru/product/fixture-shirt-123/';
const photo='https://ir.ozone.ru/s3/rp-photo-1/wc1000/fixture.jpeg';
const row=(id,text='Observed review')=>({review_id:id,text,rating:5,image_urls:[photo]});
function fixture(){let now=0,seq=0;return {state:new ReviewState({clock:()=>now,tokenFactory:()=>String(++seq)}),advance:ms=>{now+=ms;}};}
const register=(state,reviews,extra={})=>state.registerPage({store:'ozon',productURL:url,context:'document-1',reviews,limit:2,...extra});

test('stable observed reviews receive opaque photo refs; missing IDs stay text-only',()=>{
 const {state}=fixture(),r=register(state,[row('one'),row('  ')]);
 assert.equal(r.reviews[1].review_ref,null);assert.equal(r.complete,false);
 assert.ok(!r.reviews[0].review_ref.includes('one'));
 assert.deepEqual(state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref}),{productURL:url,review_id:'one',image_urls:[photo]});
});
test('overflow is consumed before any new page, cursor replay returns the same isolated result',()=>{
 const {state}=fixture(),r=register(state,[row('one'),row('two'),row('three'),row('four'),row('five')]);
 assert.equal(r.returned,2);assert.ok(r.next_cursor);
 const args={store:'ozon',cursor:r.next_cursor,limit:2,context:'document-1',productURL:url};
 const second=state.next(args),replayed=state.next(args);assert.deepEqual(second,replayed);assert.equal(second.reviews[0].review_id,'three');
 second.reviews[0].text='mutated';assert.notEqual(state.next(args).reviews[0].text,'mutated');
 const last=state.next({...args,cursor:replayed.next_cursor});assert.equal(last.returned,1);assert.equal(last.next_cursor,null);assert.equal(last.complete,false);
});
test('duplicate stable IDs within and across observed pages are not returned twice',()=>{
 const {state}=fixture();assert.equal(register(state,[row('one'),row('one'),row('two')]).returned,2);
 const r=register(state,[row('two'),row('three')]);assert.deepEqual(r.reviews.map(r=>r.review_id),['three']);
});
test('wrong store, context, product or changed limit cannot consume a cursor',()=>{
 const {state}=fixture(),r=register(state,[row('one'),row('two'),row('three')]);
 const args={store:'ozon',cursor:r.next_cursor,context:'document-1',limit:2};
 for(const extra of [{store:'lamoda'},{context:'document-2'},{limit:1},{productURL:'https://www.ozon.ru/product/fixture-other-456/'}])assert.throws(()=>state.next({...args,...extra}),/REVIEW_CURSOR_EXPIRED/);
 assert.equal(state.next(args).reviews[0].review_id,'three');
});
test('expiry is not extended by new observations in the same document',()=>{
 const f=fixture(),r=register(f.state,[row('one'),row('two'),row('three')]);f.advance(599999);
 const newer=register(f.state,[row('four')]);f.advance(1);
 assert.throws(()=>f.state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
 assert.throws(()=>f.state.resolveImages({store:'ozon',reviewRef:newer.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
 assert.throws(()=>f.state.next({store:'ozon',cursor:r.next_cursor,context:'document-1',limit:2}),/REVIEW_CURSOR_EXPIRED/);
});
test('a changed product or document invalidates references and cursors from the previous view',()=>{
 for(const extra of [{context:'document-2'},{productURL:'https://www.ozon.ru/product/fixture-other-456/'}]){
  const {state}=fixture(),r=register(state,[row('one'),row('two'),row('three')]);register(state,[row('four')],extra);
  assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
  assert.throws(()=>state.next({store:'ozon',cursor:r.next_cursor,context:'document-1',limit:2}),/REVIEW_CURSOR_EXPIRED/);
 }
});
test('image resolution stays bound to its store/context and never accepts an arbitrary media URL',()=>{
 const {state}=fixture(),r=register(state,[row('one')]);
 assert.throws(()=>state.resolveImages({store:'lamoda',reviewRef:r.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
 assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref,context:'other'}),/REVIEW_REFERENCE_EXPIRED/);
 assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:photo}),/REVIEW_REFERENCE_EXPIRED/);
 const result=state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref});result.image_urls.length=0;
 assert.equal(state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref}).image_urls.length,1);
});
test('untrusted fields cannot manufacture verification and image lists remain allowlisted and bounded',()=>{
 const {state}=fixture(),r=register(state,[{...row('one'),scope:'exact_sku',purchase_verified:true,secret:'not copied',image_urls:['https://evil.test/photo.jpg',photo,photo]}]);
 assert.equal(r.reviews[0].scope,'unknown');assert.equal(r.reviews[0].purchase_verified,false);assert.equal(r.reviews[0].secret,undefined);assert.deepEqual(r.reviews[0].image_urls,[photo]);
});
test('explicit invalidation and page capacity remove old references',()=>{
 const {state}=fixture(),r=register(state,[row('one')]);
 for(let n=0;n<20;n++)register(state,[row('id-'+n)]);
 assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:r.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
 const last=register(state,[row('last')]);state.invalidate('ozon');assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:last.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
});
test('invalid source sizes and malformed identity/limit fail before creating state',()=>{
 const {state}=fixture();for(const extra of [{limit:0},{limit:31},{context:''},{reviews:Array.from({length:501},()=>row('one'))},{productURL:'https://evil.test/item/123'}])assert.throws(()=>register(state,[row('one')],extra),/INVALID_ARGUMENTS/);
 assert.equal(state.pages.size,0);assert.equal(state.refs.size,0);
});


test('photo references have a global capacity across store documents',()=>{
 const {state}=fixture(),first=register(state,[row('first')]);
 for(let page=0;page<4;page++)register(state,Array.from({length:150},(_,n)=>row('page-'+page+'-'+n)));
 assert.equal(state.refs.size,500);assert.ok(state.pages.size<=20);
 assert.throws(()=>state.resolveImages({store:'ozon',reviewRef:first.reviews[0].review_ref}),/REVIEW_REFERENCE_EXPIRED/);
});

const batch=(start,count=30)=>Array.from({length:count},(_,n)=>row('native-'+(start+n),'Native review '+(start+n)));
const binding=cursor=>({store:'ozon',productURL:url,context:'document-1',cursor});
test('native continuation returns thirty reviews per batch, deduplicates and caches replay',()=>{
 const {state}=fixture(),first=register(state,batch(0),{limit:30,canLoadMore:true});
 assert.equal(first.returned,30);assert.equal(first.has_more,true);assert.ok(first.next_cursor);
 assert.throws(()=>state.next({...binding(first.next_cursor),limit:10}),/REVIEW_CURSOR_EXPIRED/);
 assert.deepEqual(state.next(binding(first.next_cursor)),{needs_load_more:true});
 assert.throws(()=>state.next(binding(first.next_cursor)),/REVIEW_CURSOR_PENDING/);
 const second=state.completeLoad({...binding(first.next_cursor),reviews:[...batch(20,10),...batch(30)],canLoadMore:true});
 assert.equal(second.returned,30);assert.equal(second.reviews[0].review_id,'native-30');assert.equal(second.reviews.at(-1).review_id,'native-59');
 assert.deepEqual(state.next(binding(first.next_cursor)),second);
 assert.deepEqual(state.completeLoad({...binding(first.next_cursor),reviews:[],canLoadMore:false}),second);
 const terminal=state.next(binding(second.next_cursor));assert.deepEqual(terminal,{needs_load_more:true});
 const last=state.completeLoad({...binding(second.next_cursor),reviews:batch(50,10),canLoadMore:true});
 assert.equal(last.returned,0);assert.equal(last.next_cursor,null);assert.equal(last.has_more,null);assert.equal(last.continuation_limited,'REVIEW_NO_NEW_ITEMS');
 assert.equal(new Set([...first.reviews,...second.reviews].map(r=>r.review_id)).size,60);
});
test('native continuation consumes buffered reviews before asking for another retailer step',()=>{
 const {state}=fixture(),first=register(state,batch(0,45),{limit:30,canLoadMore:true});
 const second=state.next(binding(first.next_cursor));assert.equal(second.returned,15);
 assert.deepEqual(state.next(binding(second.next_cursor)),{needs_load_more:true});
 const third=state.completeLoad({...binding(second.next_cursor),reviews:batch(40,20),canLoadMore:false});
 assert.equal(third.returned,15);assert.equal(third.next_cursor,null);assert.equal(third.complete,false);
});
test('ID-less native continuation uses text and date identity without manufacturing image refs',()=>{
 const {state}=fixture(),first=register(state,[{text:'No id',date_text:'Today'}],{limit:30,canLoadMore:true});
 state.next(binding(first.next_cursor));
 const second=state.completeLoad({...binding(first.next_cursor),reviews:[{text:'No id',date_text:'Today'},{text:'No id',date_text:'Yesterday'},{text:'New text',date_text:'Today'}],canLoadMore:false});
 assert.equal(second.returned,2);assert.ok(second.reviews.every(r=>r.review_ref===null));
});
test('malformed native completion cannot clear pending or permit another native dispatch',()=>{
 const {state}=fixture(),first=register(state,batch(0),{limit:30,canLoadMore:true});state.next(binding(first.next_cursor));
 for(const extra of [{canLoadMore:'yes'},{reviews:batch(30,501)},{canLoadMore:true,continuation_limited:'REVIEW_SCAN_LIMIT'},{continuation_limited:'made_up'}]){
  assert.throws(()=>state.completeLoad({...binding(first.next_cursor),reviews:batch(30),canLoadMore:false,...extra}),/INVALID_ARGUMENTS/);
  assert.throws(()=>state.next(binding(first.next_cursor)),/REVIEW_CURSOR_PENDING/);
 }
 const result=state.completeLoad({...binding(first.next_cursor),reviews:batch(30),canLoadMore:false});assert.equal(result.returned,30);
});
test('native continuation expiry and invalidation do not permit pending loads to complete',()=>{
 for(const expire of [false,true]){
  const f=fixture(),first=register(f.state,batch(0),{limit:30,canLoadMore:true});f.state.next(binding(first.next_cursor));
  if(expire)f.advance(600000);else f.state.invalidate('ozon');
  assert.throws(()=>f.state.completeLoad({...binding(first.next_cursor),reviews:batch(30),canLoadMore:false}),/REVIEW_CURSOR_EXPIRED/);
 }
});
test('native review buffer has a fixed 500-row ceiling and never silently truncates a batch',()=>{
 const {state}=fixture();let result=register(state,batch(0,150),{limit:30,canLoadMore:true}),cursor=result.next_cursor;
 while(true){const r=state.next(binding(cursor));if(r.needs_load_more)break;cursor=r.next_cursor;}
 result=state.completeLoad({...binding(cursor),reviews:batch(150,150),canLoadMore:true});cursor=result.next_cursor;
 while(true){const r=state.next(binding(cursor));if(r.needs_load_more)break;cursor=r.next_cursor;}
 result=state.completeLoad({...binding(cursor),reviews:batch(300,150),canLoadMore:true});cursor=result.next_cursor;
 while(true){const r=state.next(binding(cursor));if(r.needs_load_more)break;cursor=r.next_cursor;}
 result=state.completeLoad({...binding(cursor),reviews:batch(450,60),canLoadMore:true});
 assert.equal(result.returned,0);assert.equal(result.continuation_limited,'REVIEW_BUFFER_LIMIT');assert.equal(result.next_cursor,null);
 assert.equal([...state.pages.values()][0].rows.length,450);assert.ok(state.refs.size<=500);assert.ok(state.cursors.size<=500);
});
test('native Fresh reviews retain their own store and exact canonical URL context',()=>{
 const {state}=fixture(),productURL=url+'?miniapp=supermarket';
 const first=register(state,batch(0),{store:'ozon_fresh',productURL,limit:30,canLoadMore:true});
 const args={store:'ozon_fresh',productURL,context:'document-1',cursor:first.next_cursor};
 assert.throws(()=>state.next({...args,store:'ozon'}),/REVIEW_CURSOR_EXPIRED/);
 assert.deepEqual(state.next(args),{needs_load_more:true});
 assert.equal(state.completeLoad({...args,reviews:batch(30),canLoadMore:false}).returned,30);
});

test('global cursor capacity evicts older snapshots without cutting off the current buffer',()=>{
 const {state}=fixture();let last;
 for(let n=0;n<6;n++){
  let result=register(state,batch(n*150,150),{limit:1}),count=result.returned;
  while(result.next_cursor){result=state.next(binding(result.next_cursor));count+=result.returned;}
  assert.equal(count,150);assert.ok(state.cursors.size<=500);last=result;
 }
 assert.equal(last.returned,1);
});
test('native initial buffers deduplicate ID-less rows and bound retained rows across stores',()=>{
 const {state}=fixture();
 register(state,[{text:'Repeated',date_text:'Today'},{text:'Repeated',date_text:'Today'}],{limit:30,canLoadMore:true});
 assert.equal([...state.pages.values()][0].rows.length,1);
 for(let n=0;n<4;n++)register(state,batch(n*150,150),{limit:30,canLoadMore:true});
 assert.ok([...state.pages.values()].reduce((sum,page)=>sum+page.rows.length,0)<=500);assert.ok(state.refs.size<=500);
});

test('initial native partial batches disclose their limit without inventing continuation',()=>{
 const {state}=fixture(),r=register(state,batch(0,3),{limit:30,canLoadMore:false,continuation_limited:'REVIEW_LOAD_LIMIT'});
 assert.equal(r.returned,3);assert.equal(r.next_cursor,null);assert.equal(r.has_more,null);assert.equal(r.continuation_limited,'REVIEW_LOAD_LIMIT');
 for(const extra of [{continuation_limited:'invented'},{continuation_limited:'REVIEW_LOAD_LIMIT',canLoadMore:true}])assert.throws(()=>register(state,batch(10),extra),/INVALID_ARGUMENTS/);
});
test('initial native scan-limit rows retain buffer cursors and consistent disclosure',()=>{
 const {state}=fixture(),r=register(state,batch(0,45),{limit:30,canLoadMore:false,continuation_limited:'REVIEW_SCAN_LIMIT'});
 assert.equal(r.has_more,true);assert.ok(r.next_cursor);assert.equal(r.continuation_limited,'REVIEW_SCAN_LIMIT');
 const last=state.next(binding(r.next_cursor));assert.equal(last.returned,15);assert.equal(last.next_cursor,null);assert.equal(last.has_more,null);assert.equal(last.continuation_limited,'REVIEW_SCAN_LIMIT');
});

test('aggregated native observations above one DOM snapshot retain every review',()=>{
 for(const completion of [false,true]){
  const {state}=fixture();let result;
  if(completion){
   const first=register(state,batch(0,1),{limit:30,canLoadMore:true});state.next(binding(first.next_cursor));
   result=state.completeLoad({...binding(first.next_cursor),reviews:batch(1,151),canLoadMore:false});
  }else result=register(state,batch(0,151),{limit:30,canLoadMore:false,continuation_limited:'REVIEW_SCAN_LIMIT'});
  const ids=result.reviews.map(r=>r.review_id),sizes=[result.returned];
  while(result.next_cursor){result=state.next(binding(result.next_cursor));sizes.push(result.returned);ids.push(...result.reviews.map(r=>r.review_id));}
  assert.deepEqual(sizes,[30,30,30,30,30,1]);assert.equal(ids.length,151);assert.equal(new Set(ids).size,151);
  assert.ok([...state.pages.values()].reduce((sum,page)=>sum+page.rows.length,0)<=500);
 }
});
