import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {ozonControls} from '../extensions/resicart-browser-mcp/ozon-controls.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';

const url='https://www.ozon.ru/search/?text=fixture';
const product=(sku,origin='https://www.ozon.ru')=>`${origin}/product/молоко-${sku}/`;

function fixture({title='Ozon search',anchors=[{href:product(123)}],rootCount=1,rootVisible=true}={}){
 let checked=false,clicks=0;
 const node=(fields={})=>({getClientRects:()=>[{}],closest:()=>null,...fields});
 const heading=node({innerText:'Бренд'}),option=node({innerText:'Первая ферма'});
 const input=node({type:'checkbox',name:'brand',value:'1',matches:()=>false,labels:[option],click(){clicks++;checked=true;}});
 Object.defineProperty(input,'checked',{get:()=>checked});
 const group=node({matches:()=>false,querySelector:()=>heading,querySelectorAll:()=>[input],contains:n=>n===option});
 const filters=node({querySelectorAll:()=>[group]});
 const links=anchors.map(({href,hidden=false,excluded=false})=>node({href,pathname:new URL(href).pathname,
  getClientRects:()=>hidden?[]:[{}],closest:selector=>excluded&&selector.includes('[role="dialog"]')?{}:null}));
 const catalog=node({querySelectorAll:()=>links,getClientRects:()=>rootVisible?[{}]:[]});
 const document={title,body:{innerText:''},querySelectorAll(selector){
  if(selector.startsWith('[data-widget="searchResultsFilters"]'))return [filters];
  if(selector.startsWith('#paginator[data-widget="infiniteVirtualPaginator"]'))return Array(rootCount).fill(catalog);
  if(selector.startsWith('#contentScrollPaginator'))return links;
  return [];
 }};
 const execute=runInNewContext('('+ozonControls.toString()+')',{document,location:{href:url},URL,getComputedStyle:()=>({visibility:'visible',display:'block'})});
 return {read:()=>structuredClone(execute({expectedURL:url})),apply:expected=>structuredClone(execute({expectedURL:url,expected,action:{index:0}})),clicks:()=>clicks};
}

test('the observed Ozon antibot document is a challenge, not an empty filters response or target',()=>{
 const f=fixture({title:'Antibot Challenge Page'});
 assert.deepEqual(f.read(),{error:'CHALLENGE_REQUIRED'});
 assert.deepEqual(f.apply({rows:[],catalog:['123']}),{error:'CHALLENGE_REQUIRED'});
 assert.equal(f.clicks(),0);
});

test('hidden, foreign-origin, Fresh, or dialog products cannot authorize an Ozon option click',()=>{
 const observed=fixture().read();
 for(const options of [
  {anchors:[{href:product(123),hidden:true}]},
  {anchors:[{href:product(123,'https://retailer.example.test')}]},
  {anchors:[{href:product(123)+'?miniapp=supermarket'}]},
  {anchors:[{href:product(123),excluded:true}]},
  {anchors:[{href:product(123),hidden:true},{href:product(123,'https://retailer.example.test')}]},
  {rootCount:0},{rootCount:2},{rootVisible:false},
 ]){
  const f=fixture(options);
  assert.deepEqual(f.read().catalog,[]);
  assert.deepEqual(f.apply(observed),{error:'SEARCH_REFERENCE_EXPIRED'});
  assert.equal(f.clicks(),0);
 }
});

test('only the live visible native result identity binds an unchanged option',()=>{
 const f=fixture({anchors:[{href:product(9),hidden:true},{href:product(123)},{href:product(123)},{href:product(8,'https://retailer.example.test')}]});
 const snapshot=f.read();
 assert.deepEqual(snapshot.catalog,['123']);
 assert.equal(snapshot.rows[0].selected,false);
 assert.deepEqual(f.apply(snapshot),{attempted:true});
 assert.equal(f.read().rows[0].selected,true);
 assert.deepEqual(f.apply(snapshot),{error:'SEARCH_REFERENCE_EXPIRED'});
 assert.equal(f.clicks(),1);
});

function workflow({radio=false,onClick=()=>{},onControls=()=>{},onReadback=()=>{}}={}){
 const row=(group,label,type,field,value,selected=false)=>({group,label,type,field,value,selected});
 const original=['123','124'];
 const initialRows=[row('Бренд','Первая ферма','checkbox','brand','first'),row('Жирность','2,5%',radio?'radio':'checkbox','fat','2.5',true),
  ...(radio?[row('Жирность','3,2%','radio','fat','3.2')]:[])];
 const state={url,documentId:'original',pendingUrl:undefined,time:0,clicks:0,clickAt:0,readbacks:[],
  catalog:original,rows:structuredClone(initialRows)};
 const tab=()=>({id:1,url:state.url,pendingUrl:state.pendingUrl,status:'complete',incognito:false});
 const api={extension:{inIncognitoContext:false},permissions:{contains:async()=>true},
  tabs:{create:async ({url:next})=>{state.url=next;return tab();},get:async()=>tab()},
  scripting:{executeScript:async({func,args:[arg],target})=>{
   const documentId=state.documentId,common={page_url:state.url,delivery_context:{label:'Fixture',document_ready:'complete'}};
   const items=catalog=>catalog.map(sku=>({url:product(sku),name:'Fixture '+sku,image_url:'https://ir.ozone.ru/example.jpg'}));
   let result;
   if(func.name==='ozonControls'){
    if(arg.action){
     assert.deepEqual(target.documentIds,[documentId]);
     const chosen=state.rows[arg.action.index];
     if(chosen.type==='radio')for(const option of state.rows)if(option.group===chosen.group)option.selected=option===chosen;
     if(chosen.type==='checkbox')chosen.selected=!chosen.selected;
     state.clickAt=state.time;state.clicks++;
     state.catalog=[String(124+state.clicks*2),String(125+state.clicks*2)];
     onClick(state);
     result={attempted:true};
    }else{
     result={rows:structuredClone(state.rows),catalog:state.catalog.slice()};
     if(state.clicks)onControls(state,result);
    }
   }else if(arg.kind==='delivery')result={...common,delivery:{label:'Fixture'}};
   else if(arg.kind==='filters')result={...common,filters:[{label:'Бренд',options:[state.rows[0]]}]};
   else{
    result={...common,items:items(state.catalog.slice(0,arg.limit))};
    if(state.clicks){
     const read={target,result,documentId,now:state.time};
     state.readbacks.push(read);
     onReadback(state,read);
     return [{frameId:0,documentId:read.documentId,result:read.result}];
    }
   }
   return [{frameId:0,documentId,result}];
  }}};
 const adapter=new BrowserAdapter(api,['ozon'],{clock:()=>state.time,sleep:async ms=>{state.time+=ms;}});
 const discover=()=>adapter.execute('get_browser_search_filters',{store:'ozon',query:'fixture'});
 const apply=(data,group=0,option=0,options)=>adapter.execute('apply_ozon_filter',{
  store:'ozon',search_ref:data.search_ref,option_ref:data.filters[group].options[option].option_ref
 },options);
 return {state,adapter,original,discover,apply};
}

test('delayed catalog, temporary missing controls and an unsettled catalog read retry only reads',async()=>{
 const f=workflow({
  onClick(state){state.url+='&brand=first';},
  onControls(state,result){
   const since=state.time-state.clickAt;
   if(since===250)result.rows=[];
   if(since===500)result.catalog=['123','124'];
  },
  onReadback(state,read){if(state.readbacks.length===1)read.result={error:'CATALOG_NOT_READY'};},
 });
 const before=await f.discover(),applied=await f.apply(before);
 assert.equal(f.state.clicks,1);
 assert.equal(applied.applied,true);
 assert.notEqual(applied.search_ref,before.search_ref);
 assert.deepEqual(applied.items.map(item=>item.sku),['126','127']);
 assert.deepEqual(applied.filters.map(group=>group.options[0].selected),[true,true]);
 assert.deepEqual(f.state.readbacks.map(({now,target})=>[now,target.documentIds]),[[750,['original']],[1000,['original']]]);
 const key='ozon|'+applied.items[0].url;
 assert.equal(f.adapter.refs.has(key),true);
 assert.equal(f.adapter.images.get(key).snapshot.documentId,'original');
 await assert.rejects(f.apply(before),/SEARCH_REFERENCE_EXPIRED/);
 assert.equal(f.state.clicks,1);
});

test('unchanged membership including a reorder and an unexpected selected group stay unconfirmed',async()=>{
 for(const mode of ['same','reorder','extra','other_group']){
  const f=workflow({onControls(state,result){
   if(mode==='same')result.catalog=['123','124'];
   if(mode==='reorder')result.catalog=['124','123'];
   if(mode==='extra')result.rows.push({group:'Состав',label:'Иной',field:'ingredients',value:'other',type:'checkbox',selected:true});
   if(mode==='other_group')result.rows[1].selected=false;
  }});
  const before=await f.discover();
  await assert.rejects(f.apply(before),/FILTER_CHANGE_UNCONFIRMED/);
  assert.equal(f.state.readbacks.length,0);
  await assert.rejects(f.apply(before),/SEARCH_REFERENCE_EXPIRED/);
  assert.equal(f.state.clicks,1);
 }
});

test('same-URL reload or different route cannot confirm, even when options and catalog appear changed',async()=>{
 for(const timing of ['before','after','route','pending','during','wrong_frame']){
  const f=workflow({
   onClick(state){
    if(timing==='after')state.documentId='replacement';
    if(timing==='route')state.url=state.url.replace('/search/','/category/molochnye-produkty-123/');
    if(timing==='pending')state.pendingUrl=state.url+'&page=2';
   },
   onReadback(state,read){
    if(timing==='during')state.documentId='replacement';
    if(timing==='wrong_frame')read.documentId='replacement';
   },
  });
  const before=await f.discover();
  if(timing==='before')f.state.documentId='replacement';
  await assert.rejects(f.apply(before),timing==='before'?/SEARCH_REFERENCE_EXPIRED/:/FILTER_CHANGE_UNCONFIRMED/);
  if(timing!=='before')assert.equal(f.adapter.filterSnapshot,null);
  assert.equal(f.adapter.refs.has('ozon|'+new URL(product(126)).href),false);
  await assert.rejects(f.apply(before),/SEARCH_REFERENCE_EXPIRED/);
  assert.equal(f.state.clicks,timing==='before'?0:1);
 }
});

test('select one radio and clear one checkbox without losing the other group',async()=>{
 const f=workflow({radio:true});
 const start=await f.discover(),selected=await f.apply(start);
 const radio=await f.apply(selected,1,1);
 assert.deepEqual(radio.filters.map(group=>group.options.map(option=>option.selected)),[[true],[false,true]]);
 assert.equal(radio.filters[1].options[1].option_ref,null);
 const reset=await f.apply(radio);
 assert.deepEqual(reset.filters.map(group=>group.options.map(option=>option.selected)),[[false],[false,true]]);
 assert.equal(f.state.clicks,3);
 await assert.rejects(f.apply(radio),/SEARCH_REFERENCE_EXPIRED/);
 assert.equal(f.state.clicks,3);
});

test('expiry during catalog proof, lost acknowledgement and post-click challenge never replay a click',async()=>{
 for(const mode of ['deadline','lost','challenge']){
  const f=workflow({
   onClick(){if(mode==='lost')throw Error('lost acknowledgement');},
   onControls(state,result){if(mode==='challenge')result.error='CHALLENGE_REQUIRED';},
   onReadback(state){if(mode==='deadline')state.time=1000;},
  });
  const before=await f.discover();
  const error={deadline:/FILTER_CHANGE_UNCONFIRMED/,lost:/BROWSER_REQUEST_FAILED/,challenge:/CHALLENGE_REQUIRED/}[mode];
  await assert.rejects(f.apply(before,0,0,{operationDeadline:1000}),error);
  if(mode!=='challenge')await assert.rejects(f.apply(before),/SEARCH_REFERENCE_EXPIRED/);
  assert.equal(f.adapter.filterSnapshot,null);
  assert.equal(f.adapter.refs.has('ozon|'+new URL(product(126)).href),false);
  assert.equal(f.state.clicks,1);
 }
});
