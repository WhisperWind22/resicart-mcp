import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {MAX_IMAGE_BYTES} from '../extensions/resicart-browser-mcp/product-image.mjs';
import {MCP,tools} from '../extensions/resicart-browser-mcp/protocol.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {validateConfig,deadlineFor,envelope,Tunnel} from '../extensions/resicart-browser-mcp/tunnel.mjs';
const id='tunnel_'+ 'a'.repeat(32);
const config={tunnelId:id,apiKey:'test-local-key-not-real'};
const rpc=(method,params={},id=1)=>({jsonrpc:'2.0',id,method,params});
const command=(m=rpc('ping'))=>({request_id:'r1',shard_token:'opaque',command_type:'jsonrpc',channel:'main',jsonrpc:m});
test('guest grocery plans reject supplied prices, cart commands and invalid quantities before reading a store',async()=>{
 const m=new MCP({permitted:()=>assert.fail('invalid inputs may not access stores')});
 const line={url:'https://magnit.ru/product/123-milk',quantity:1};
 const call=extra=>m.handle(rpc('tools/call',{name:'plan_grocery_list',arguments:{store:'magnit',items:[line],...extra}}));
 for(const extra of [{store:'ozon'},{submit:true},{payment:'wallet'},{max_goods_minor:-1},{items:[]},
  {items:Array(21).fill(line)},{items:[{...line,price_text:'1 ₽'}]},...[0,0.5,100].map(quantity=>({items:[{...line,quantity}]}))]){
  assert.equal((await call(extra)).error.code,-32602);
 }
});
test('Lavka preparation accepts only current observed product links, never a checkout path or a remote confirmation',async()=>{
 let count=0;
 const a=new BrowserAdapter({extension:{inIncognitoContext:false}},['lavka'],{clock:()=>5});
 const url='https://lavka.yandex.ru/good/fixture-salt';
 a.refs.set('lavka|'+url,10);
 a.orders=new Map([['lavka',{prepare:async()=>{count++;return {state:'review_required',store:'lavka'};}}]]);
 const m=new MCP(a);
 const call=(name,item,more={})=>m.handle(rpc('tools/call',{name,arguments:{store:'lavka',items:[item],...more}}));
 const item={url,quantity:1};
 for(const name of ['order-handoff','order-submit','submit_browser_order'])assert.equal((await call(name,item)).error.code,-32602);
 for(const invalid of [{...item,confirmed:true},{...item,quantity:0},{...item,quantity:1.5}])
  assert.equal((await call('prepare_browser_order',invalid)).error.code,-32602);
 for(const link of [url+'-other','https://lavka.yandex.ru/check','https://vkusvill.ru/goods/fixture-125/'])
  assert.equal((await call('prepare_browser_order',{...item,url:link})).result.isError,true);
 assert.equal(count,0);
 assert.equal((await call('prepare_browser_order',item)).result.structuredContent.state,'review_required');
 a.refs.set('lavka|'+url,5);
 assert.equal((await call('prepare_browser_order',item)).result.structuredContent.error,'PRODUCT_REFERENCE_EXPIRED');
 assert.equal(count,1);
});
for(const [store,url] of [['ozon','https://www.ozon.ru/product/fixture-123/'],['aliexpress','https://aliexpress.ru/item/123456789.html']]){
 test(`${store}: only a fresh product reference can reach preparation; chat cannot opt into existing carts`,async()=>{
  const adapter=new BrowserAdapter({extension:{inIncognitoContext:false}},[store],{clock:()=>5});
  const received=[];
  adapter.orders=new Map([[store,{prepare:async lines=>{received.push(lines);return {state:'review_required',store};}}]]);
  const m=new MCP(adapter),items=[{url,quantity:1}];
  const call=(extra={})=>m.handle(rpc('tools/call',{name:'prepare_browser_order',arguments:{store,items,...extra}}));
  assert.equal((await call()).result.structuredContent.error,'PRODUCT_REFERENCE_EXPIRED');
  adapter.refs.set(store+'|'+url,10);
  for(const extra of [{allow_existing:true},{limit_minor:1},{items:[{...items[0],allow_existing:true}]}])
   assert.equal((await call(extra)).error.code,-32602);
  assert.deepEqual(received,[]);
  assert.deepEqual((await call()).result.structuredContent,{state:'review_required',store});
  assert.deepEqual(received,[items]);
 });
}
test('cart disclosure is scoped and cannot be granted through tools; variant lookup needs a recent product',async()=>{
 const store='ozon',url='https://www.ozon.ru/product/fixture-123/';
 const a=new BrowserAdapter({extension:{inIncognitoContext:false}},[store],{clock:()=>5});
 a.orders=new Map([[store,{readCart:async()=>{throw Error('CART_SHARE_REQUIRED');},
  variants:async(link,{variant_id})=>({url:link,selected_id:variant_id,variants:[{id:'456',url:'https://www.ozon.ru/product/fixture-456/'}]})}]]);
 const m=new MCP(a),call=(name,extra)=>m.handle(rpc('tools/call',{name,arguments:{store,...extra}}));
 for(const name of ['cart-preview','cart-share','cart-discard'])assert.equal((await call(name)).error.code,-32602);
 for(const input of [{nonce:'123'},{store:'ozon_fresh'},{max_total_minor:-10},{approved:true}])
  assert.equal((await call('read_browser_cart',input)).error.code,-32602);
 assert.equal((await call('read_browser_cart')).result.structuredContent.error,'CART_SHARE_REQUIRED');
 const variants=()=>call('list_browser_order_variants',{url,variant_id:'123'});
 assert.equal((await variants()).result.structuredContent.error,'PRODUCT_REFERENCE_EXPIRED');
 a.refs.set(store+'|'+url,10);
 assert.equal((await variants()).result.structuredContent.selected_id,'123');
 assert.equal(a.resolveProduct(store,'456'),'https://www.ozon.ru/product/fixture-456/');
});

test('the cart proposal tool cannot supply its own confirmation or delete a group',async()=>{
 const m=new MCP({stores:['ozon'],orders:new Map([['ozon',{
  proposeEdit:async(sku,quantity)=>{assert.equal(sku,'54321');assert.equal(quantity,0);return {state:'confirmation_required',store:'ozon'};}
 }]])});
 const call=(extra={},name='propose_browser_cart_edit')=>m.handle(rpc('tools/call',{name,arguments:{store:'ozon',sku:'54321',quantity:0,...extra}}));
 for(const extra of [{nonce:'no'},{confirm:true},{store:'lavka'},{quantity:-1},{quantity:0.5},{sku:['54321']}])
  assert.equal((await call(extra)).error.code,-32602);
 assert.equal((await call({},'order-apply')).error.code,-32602);
 assert.deepEqual((await call()).result.structuredContent,{state:'confirmation_required',store:'ozon'});
});

test('address and format selection are disclosed as actions, ordinary searches remain read-only',async()=>{
 const m=new MCP({status:async()=>({}),execute:async()=>({})});
 const r=await m.handle(rpc('initialize',{protocolVersion:'2025-11-25'}));
 assert.equal(r.result.protocolVersion,'2025-11-25');
 assert.deepEqual(tools.filter(t=>!t.annotations.readOnlyHint).map(t=>t.name).sort(),['apply_ozon_filter','prepare_browser_order','propose_browser_cart_edit','search_grocery_products','set_browser_delivery_address','set_lavka_format']);
 assert.equal(tools.find(t=>t.name==='apply_ozon_filter').annotations.idempotentHint,false);
 assert.equal(tools.find(t=>t.name==='search_browser_products').annotations.readOnlyHint,true);
 assert.equal(tools.find(t=>t.name==='set_browser_delivery_address').annotations.idempotentHint,false);
 assert.ok(!(await m.handle(rpc('tools/list'))).error);
});
test('a host can discover and read the product gallery, never arbitrary resources',async()=>{
 const m=new MCP({});
 const {result:{tools}}=await m.handle(rpc('tools/list'));
 const uri=tools.find(t=>t.name==='search_browser_products')._meta.ui.resourceUri;
 assert.ok(uri.startsWith('ui://'));
 assert.equal(tools.find(t=>t.name==='view_browser_product_images')._meta.ui.resourceUri,uri);
 const list=await m.handle(rpc('resources/list'));
 assert.ok(list.result.resources.some(resource=>resource.uri===uri));
 const {result:{contents:[resource]}}=await m.handle(rpc('resources/read',{uri}));
 assert.equal(resource.mimeType,'text/html;profile=mcp-app');
 assert.deepEqual(resource._meta.ui.csp,{connectDomains:[],resourceDomains:[]});
 for(const other of ['https://evil.test',uri+'?q=1','ui://unknown']){
  const {error}=await m.handle(rpc('resources/read',{uri:other}));
  assert.equal(error.code,-32002);assert.ok(!JSON.stringify(error).includes(other));
 }
});
test('the gallery passes a full-size image block to the browser and rejects oversized data',async()=>{
 const m=new MCP({});
 const uri=tools.find(t=>t.name==='view_browser_product_images')._meta.ui.resourceUri;
 const {result:{contents:[resource]}}=await m.handle(rpc('resources/read',{uri}));
 const element=()=>({children:[],append(child){this.children.push(child);},replaceChildren(...children){this.children=children;}});
 const strip=element(),parent={postMessage(){}},listeners={};
 vm.runInNewContext(resource.text.match(/<script>([\s\S]*?)<\/script>/)[1],{
  parent,window:{},addEventListener:(name,handler)=>{listeners[name]=handler;},
  document:{querySelector:selector=>selector==='main'?strip:element(),createElement:element},Image:class {}
 });
 const photo={type:'image',mimeType:'image/jpeg',data:Buffer.alloc(MAX_IMAGE_BYTES).toString('base64')};
 listeners.message({source:parent,data:{jsonrpc:'2.0',method:'ui/notifications/tool-result',
  params:{content:[photo,{...photo,data:photo.data+'AAAA'}]}}});
 const [full,oversize]=strip.children.map(figure=>figure.children[0]);
 assert.equal(full.children[0].src,'data:image/jpeg;base64,'+photo.data);
 assert.equal(oversize.children.length,0);
});
test('product results count prepared previews without claiming display or exposing image data to the model',async()=>{
 const photo={type:'image',mimeType:'image/png',data:'iVBORw0KGgo='};
 const previews=[photo,null,photo,photo],items=previews.map((_,i)=>({name:`Item ${i}`}));
 const m=new MCP({execute:async(_name,_args,{onPreviews})=>{onPreviews(previews);return {items};}});
 const {result}=await m.handle(rpc('tools/call',{name:'search_products',arguments:{query:'milk'}}));
 const expected={items,gallery:{previews_prepared:3,display:'unknown'}};
 assert.deepEqual(result.structuredContent,expected);
 assert.deepEqual(result.content.map(block=>block.type),['text']);
 assert.deepEqual(JSON.parse(result.content[0].text),expected);
 assert.deepEqual(result._meta.previews,previews);
});
test('brief and full cards share price conditions, delivery evidence, cursor and gallery without mutating cached rows',async()=>{
 const item={name:'Milk',url:'https://www.ozon.ru/product/milk-123/',image_urls:['https://ir.ozone.ru/1.jpg'],
  price_text:'100 ₽',prices:[{amount:100,condition_text:'С картой'}],description:'ж'.repeat(601),
  characteristics:Array.from({length:7},(_,i)=>({name:'Size',value:String(i)})),
  delivery:{status:'observed',options:[{when_text:'Завтра'}],address_verified:false},stock_verified:false};
 const m=new MCP({execute:async()=>({items:[item],next_cursor:'next'})});
 const read=async args=>(await m.handle(rpc('tools/call',{name:'search_products',arguments:{query:'milk',...args}}))).result;
 const result=await read({}),brief=result.structuredContent.items[0];
 assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
 assert.equal(result.structuredContent.next_cursor,'next');
 assert.equal(brief.description,'ж'.repeat(600));assert.equal(brief.description_truncated,true);
 assert.deepEqual(brief.characteristics,item.characteristics.slice(0,6));assert.equal(brief.characteristics_truncated,true);
 assert.deepEqual(brief.prices,item.prices);assert.deepEqual(brief.delivery,item.delivery);
 assert.equal(brief.stock_verified,false);assert.equal(brief.image_urls,undefined);
 const full=(await read({detail:'full'})).structuredContent.items[0];
 assert.deepEqual(full,item);assert.equal(full.description.length,601);assert.equal(full.characteristics.length,7);
});
test('successful MCP status omits diagnostics unless requested; failures retain them',async()=>{
 const a=new BrowserAdapter({extension:{inIncognitoContext:false}},['ozon']),m=new MCP(a);
 const diagnostic={attempt:5,kind:'catalog'};
 a.readDiagnostics.set('ozon',diagnostic);a.states.set('ozon','READ');
 const read=async args=>(await m.handle(rpc('tools/call',{name:'browser_store_status',arguments:args}))).result.structuredContent.stores[0];
 assert.equal((await read({})).read_diagnostics,null);
 assert.deepEqual((await read({detail:'full'})).read_diagnostics,diagnostic);
 a.states.set('ozon','BROWSER_TIMEOUT');a.failures.set('ozon','dom_read');
 assert.deepEqual((await read({})).read_diagnostics,diagnostic);
});
test('a product image URL alone does not count as a prepared preview',async()=>{
 const items=[{name:'Milk',image_url:'https://ir.ozone.ru/1.jpg'}];
 const m=new MCP({execute:async(_name,_args,{onPreviews})=>{onPreviews([null]);return {items};}});
 const {result}=await m.handle(rpc('tools/call',{name:'read_browser_catalog',arguments:{store:'ozon'}}));
 assert.deepEqual(result.structuredContent,{items,gallery:{previews_prepared:0,display:'unknown'}});
 assert.equal(result._meta,undefined);
});
test('oversize previews are discarded before an otherwise valid tunnel response is lost',async()=>{
 const posts=[],text='я'.repeat(4_000_000);
 const t=new Tunnel(config,{handle:async()=>({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}],
  _meta:{previews:Array(4).fill({type:'image',data:'a'.repeat(130000)})}}})},
 {fetcher:async(_url,o)=>{posts.push(JSON.parse(o.body));return Response.json({status:'ok'});}});
 await t.process(command(),performance.now());t.stop();
 assert.equal(posts[0].resp_code,200);
 assert.equal(posts[0].resp_json.result.content[0].text,text);
 assert.equal(posts[0].resp_json.result._meta.previews,undefined);
});
test('unknown tools and unknown fields never reach browser',async()=>{
 let calls=0;const m=new MCP({status:async()=>({}),execute:async()=>{calls++;return {};}});
 for(const params of [{name:'buy',arguments:{}},{name:'search_browser_products',arguments:{store:'ozon',query:'milk',url:'https://evil.test'}}]){
  const r=await m.handle(rpc('tools/call',params));assert.equal(r.error.code,-32602);
 }assert.equal(calls,0);
});
test('error messages do not echo raw merchant exception',async()=>{
 const m=new MCP({status:async()=>({}),execute:async()=>{throw Error('cookie=SECRET');}});
 const r=await m.handle(rpc('tools/call',{name:'read_browser_catalog',arguments:{store:'ozon'}}));
 assert.equal(r.result.isError,true);assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('notification acknowledgment never executes tools',async()=>{
 let n=0;const m=new MCP({execute:async()=>n++});
 assert.equal(await m.handle({jsonrpc:'2.0',method:'tools/call',params:{name:'read_browser_catalog',arguments:{store:'ozon'}}}),null);assert.equal(n,0);
});
test('opaque ID preserved including zero and string',async()=>{
 const m=new MCP({});for(const id of [0,'abc'])assert.equal((await m.handle(rpc('ping',{},id))).id,id);
});
test('tunnel config is origin-fixed and accepts namespaced IDs',()=>{
 assert.equal(validateConfig(config).tunnelId,id);
 assert.ok(validateConfig({...config,tunnelId:'tunnel_ab12_'+'0'.repeat(32)}));
 for(const bad of ['../secret','https://evil.test','tunnel_a'])assert.throws(()=>validateConfig({...config,tunnelId:bad}));
 assert.throws(()=>validateConfig({...config,apiKey:'x\r\nAuthorization:bad'}));
 assert.throws(()=>validateConfig({...config,baseURL:'https://evil.test'}));
});
test('timeout is receipt-relative; malformed uses legacy bounded default',()=>{
 assert.equal(deadlineFor({response_timeout:'3s'},100),3100);
 assert.equal(deadlineFor({response_timeout:'0s'},100),100);
 assert.equal(deadlineFor({response_timeout:'broken'},100),60100);
 assert.equal(deadlineFor({response_timeout:'1ms'},100),101);
});
test('shard token never in JSON body; correct notification and termination ack',()=>{
 const c=command();assert.ok(!JSON.stringify(envelope(c,{jsonrpc:'2.0',id:1,result:{}})).includes('opaque'));
 assert.equal(envelope(c,null).resp_type,'notify_ack');
 assert.equal(envelope({...c,command_type:'session_termination'},null).resp_type,'session_termination_response');
});
test('terminal post retry reuses body without rerunning tool',async()=>{
 let executions=0,posts=[];let failures=1;
 const t=new Tunnel(config,{handle:async()=>{executions++;return {jsonrpc:'2.0',id:1,result:{ok:true}};}},{
  fetcher:async(url,options)=>{posts.push(options);if(failures--)throw Error('network');return new Response('{"status":"ok"}',{status:200});},
  sleep:async()=>{}});
 await t.process(command(),performance.now());assert.equal(executions,1);assert.equal(posts.length,2);assert.equal(posts[0].body,posts[1].body);
 assert.equal(posts[0].headers['X-Tunnel-Shard-Token'],'opaque');
});
test('expired command not executed or posted',async()=>{
 let calls=0;const t=new Tunnel(config,{handle:async()=>calls++},{fetcher:async()=>{calls++;}});
 await t.process({...command(),response_timeout:'0s'},performance.now());assert.equal(calls,0);
});
test('successive MCP clients cannot replay a cached cart read across initialize or termination',async()=>{
 const clients=[],results=[];
 const t=new Tunnel(config,{handle:async(message,{client})=>{
  if(message.method!=='tools/call')return {};
  clients.push(client);return {allowed:clients.length===1};
 }},{fetcher:async(_,options)=>{results.push(JSON.parse(options.body));return new Response('');}});
 const read=command(rpc('tools/call',{name:'read_browser_cart',arguments:{store:'ozon'}}));
 await t.process(read,performance.now());
 for(const boundary of [{...command(),command_type:'session_termination'},command(rpc('initialize'))]){
  await t.process({...boundary,request_id:'boundary'+clients.length},performance.now());
  await t.process(read,performance.now());
  assert.equal(results.at(-1).resp_json.allowed,false);
 }
 assert.equal(new Set(clients).size,3);t.stop();
});

test('duplicate command not executed twice',async()=>{
 let calls=0,posts=0;const t=new Tunnel(config,{handle:async()=>{calls++;return {jsonrpc:'2.0',id:1,result:{}};}},{fetcher:async()=>{posts++;return new Response('{}');}});
 await t.process(command(),performance.now());await t.process(command(),performance.now());assert.equal(calls,1);assert.equal(posts,2);
});
test('401 does not retry and credentials not exposed in status',async()=>{
 const events=[];const t=new Tunnel(config,{},{fetcher:async()=>new Response('secret server body',{status:401}),onState:x=>events.push(x)});
 await t.run();assert.equal(events.at(-1).code,'TUNNEL_AUTH_REQUIRED');assert.ok(!JSON.stringify(events).includes('secret'));
});
test('unsupported channel/type does not reach MCP',async()=>{
 let calls=0;const t=new Tunnel(config,{handle:async()=>calls++},{fetcher:async()=>{calls++;}});
 await t.process({...command(),command_type:'future'},performance.now());await t.process({...command(),channel:'harpoon'},performance.now());assert.equal(calls,0);
});
test('response Retry-After is respected without rerunning MCP',async()=>{
 let n=0,calls=0;const waits=[];const t=new Tunnel(config,{handle:async()=>{calls++;return {jsonrpc:'2.0',id:1,result:{}};}},
 {fetcher:async()=>++n===1?new Response('rate limit',{status:429,headers:{'Retry-After':'3'}}):new Response('{}'),sleep:async ms=>waits.push(ms)});
 await t.process(command(),performance.now());assert.equal(calls,1);assert.ok(waits[0]>=3000);
});
test('404 final response is terminal without another tool call',async()=>{
 let n=0;const t=new Tunnel(config,{handle:async()=>({jsonrpc:'2.0',id:1,result:{}})},{fetcher:async()=>{n++;return new Response('',{status:404});}});
 await t.process(command(),performance.now());assert.equal(n,1);
});
test('poll limit is only a hint: process all commands in envelope',async()=>{
 const replies=[];let polls=0;const t=new Tunnel(config,new MCP({}),{fetcher:async(url,o)=>{
  if(url.includes('/poll'))return ++polls===1?Response.json({commands:[{...command(),request_id:'one'},{...command(rpc('ping',{},2)),request_id:'two'}]}):new Response('',{status:401});
  replies.push(JSON.parse(o.body));return Response.json({status:'ok'});
 }});await t.run();assert.deepEqual(replies.map(x=>x.request_id),['one','two']);
});
test('conflicting duplicate ID never dispatches again',async()=>{
 let calls=0;const events=[];const t=new Tunnel(config,{handle:async()=>{calls++;return {jsonrpc:'2.0',id:1,result:{}};}},{fetcher:async()=>Response.json({status:'ok'}),onState:s=>events.push(s)});
 await t.process(command(),performance.now());await t.process(command(rpc('tools/list')),performance.now());assert.equal(calls,1);assert.equal(events.at(-1).code,'TUNNEL_DUPLICATE_CONFLICT');
});
test('malformed falsy channels are not accepted as the main channel',async()=>{
 let calls=0;const t=new Tunnel(config,{handle:async()=>calls++},{fetcher:async()=>{calls++;}});
 for(const channel of ['',0,false,[]])await t.process({...command(),channel},performance.now());
 assert.equal(calls,0);
});

test('legacy search names forward only to the same browser adapter with explicit store',async()=>{
 const calls=[];const m=new MCP({execute:async(name,args)=>{calls.push({name,args});return {source:'browser_dom',address_verified:false};}});
 const ozon=await m.handle(rpc('tools/call',{name:'search_products',arguments:{query:'milk',limit:1}}));assert.equal(ozon.result.structuredContent.source,'browser_dom');
 assert.deepEqual(calls[0],{name:'search_browser_products',args:{store:'ozon',query:'milk',limit:1}});
 for(const store of ['wildberries','lamoda','aliexpress']){
  const out=await m.handle(rpc('tools/call',{name:'search_fashion_products',arguments:{store,query:'shirt'}}));assert.equal(out.result.isError,false);assert.deepEqual(calls.at(-1),{name:'search_browser_products',args:{store,query:'shirt',limit:5}});
 }
});
test('legacy aliases reject old filters, sources, pagination and address options before any adapter call',async()=>{
 let calls=0;const m=new MCP({execute:async()=>calls++});
 for(const extra of [{sort:'popular'},{filters:[]},{page:2},{offset:0},{delivery_address:'Fixture house'},{available_only:true},{source:'browser_snapshot'},{auto_category:true}]){
  assert.equal((await m.handle(rpc('tools/call',{name:'search_products',arguments:{query:'milk',...extra}}))).error.code,-32602);
  assert.equal((await m.handle(rpc('tools/call',{name:'search_fashion_products',arguments:{store:'lamoda',query:'shirt',...extra}}))).error.code,-32602);
 }
 assert.equal(calls,0);
});
test('legacy connection status is explicitly browser-only and has no merchant execution',async()=>{
 let calls=0;const m=new MCP({status:async()=>({mode:'browser_read_only',stores:[{store:'ozon',address_verified:false}]}),execute:async()=>calls++});
 const out=await m.handle(rpc('tools/call',{name:'get_delivery_contexts',arguments:{}}));assert.equal(out.result.structuredContent.transport,'chrome-extension');assert.equal(out.result.structuredContent.mode,'browser_read_only');assert.equal(calls,0);
 assert.equal((await m.handle(rpc('tools/call',{name:'get_delivery_contexts',arguments:{context_id:'home'}}))).error.code,-32602);
});
test('native browser fetch receives the global receiver rather than the Tunnel instance',async()=>{
 let calls=0;
 const t=new Tunnel(config,{}, {fetcher:async function(){assert.equal(this,globalThis);calls++;return new Response(null,{status:204});}});
 await t.request('/poll',{method:'GET'},performance.now()+1000);
 assert.equal(calls,1);t.stop();
});


test('failed adapter relay returns a bounded terminal failure without retrying execution',async()=>{
 let calls=0;const posts=[];
 const t=new Tunnel(config,{handle:async()=>{calls++;throw Error('cookie=PRIVATE-RELAY-ERROR');}},{fetcher:async(_url,options)=>{posts.push(JSON.parse(options.body));return Response.json({status:'ok'});}});
 const c=command(rpc('ping',{},0));await t.process(c,performance.now());
 assert.equal(calls,1);assert.equal(posts.length,1);assert.equal(posts[0].resp_code,502);assert.equal(posts[0].resp_type,'jsonrpc_response');
 assert.deepEqual(posts[0].resp_json,{jsonrpc:'2.0',id:0,error:{code:-32603,message:'BROWSER_REQUEST_FAILED',data:{tunnel_failure:{version:1,source:'client_internal',upstream_response_received:false}}}});
 assert.ok(!JSON.stringify(posts).includes('PRIVATE'));await t.process(c,performance.now());assert.equal(calls,1);assert.deepEqual(posts[1],posts[0]);t.stop();
});
test('safe failed relay preserves valid IDs, sanitizes invalid IDs and does not fabricate notification replies',async()=>{
 for(const id of ['opaque',null,{},[],true]){
  const posts=[];const t=new Tunnel(config,{handle:async()=>{throw Error('STOPPED');}},{fetcher:async(_url,options)=>{posts.push(JSON.parse(options.body));return Response.json({status:'ok'});}});
  await t.process(command(rpc('ping',{},id)),performance.now());assert.equal(posts.length,1);
  assert.equal(posts[0].resp_json.id,typeof id==='string'?id:null);assert.equal(posts[0].resp_json.error.message,'STOPPED');t.stop();
 }
 let posts=0;const t=new Tunnel(config,{handle:async()=>{throw Error('BROWSER_REQUEST_FAILED');}},{fetcher:async()=>{posts++;return Response.json({status:'ok'});}});
 await t.process(command({jsonrpc:'2.0',method:'notifications/initialized'}),performance.now());assert.equal(posts,0);t.stop();
});
test('aborted or expired adapter failures never post a late synthesized response',async()=>{
 for(const mode of ['stop','deadline']){
  let now=0,posts=0,t;t=new Tunnel(config,{handle:async()=>{if(mode==='stop')t.stop();else now=10;throw Error('BROWSER_REQUEST_FAILED');}},{clock:()=>now,fetcher:async()=>{posts++;return Response.json({status:'ok'});}});
  await t.process({...command(),response_timeout:'1ms'},0);assert.equal(posts,0);t.stop();
 }
});

test('transport diagnostics distinguish polled, dispatched and confirmed work without identifiers',async()=>{
 const posts=[];let polls=0;
 const t=new Tunnel(config,new MCP({}),{fetcher:async(url,o)=>{
  if(url.includes('/poll')){
   if(++polls===1)return new Response(null,{status:204});
   if(polls===2)return Response.json({commands:[command(rpc('ping'))]});
   return new Response(null,{status:401});
  }
  posts.push(o);return Response.json({status:'ok'});
 },sleep:async()=>{}});
 await t.run();const d=t.diagnosticsStatus();
 assert.equal(d.polls_started,3);assert.equal(d.polls_ok,2);assert.equal(d.polls_empty,1);assert.equal(d.commands_received,1);
 assert.equal(d.dispatcher_started,1);assert.equal(d.dispatcher_completed,1);assert.equal(d.dispatcher_failed,0);assert.equal(d.responses_confirmed,1);assert.equal(d.last_response,'ok');assert.equal(d.last_command,'ping');assert.equal(d.last_failure_stage,'poll');
 assert.ok(!JSON.stringify(d).includes(config.apiKey));assert.ok(!JSON.stringify(d).includes('opaque'));assert.ok(!JSON.stringify(d).includes(id));
 d.commands_received=999;t.diagnosticsStatus().last_stage='tampered';assert.equal(t.diagnosticsStatus().commands_received,1);assert.equal(t.diagnosticsStatus().last_stage,'stopped');
 const fresh=new Tunnel(config,{});assert.equal(fresh.diagnosticsStatus().commands_received,0);fresh.stop();
});
test('transport diagnostics retain bounded relay failures and terminal response outcomes',async()=>{
 for(const [status,label]of [[200,'ok'],[404,'gone'],[403,'auth'],[409,'conflict'],[400,'rejected']]){
  const t=new Tunnel(config,{handle:async()=>{throw Error('cookie=PRIVATE-DIAGNOSTIC');}},{fetcher:async()=>new Response(null,{status})});
  await t.process(command(),performance.now());const d=t.diagnosticsStatus();
  assert.equal(d.dispatcher_failed,1);assert.equal(d.last_response,label);assert.ok(!JSON.stringify(d).includes('PRIVATE'));
  assert.equal(d.responses_confirmed,status===200?1:0);assert.equal(d.responses_gone,status===404?1:0);t.stop();
 }
 const t=new Tunnel(config,{});for(let i=0;i<1000001;i++)t.count('polls_started');assert.equal(t.diagnosticsStatus().polls_started,999999);t.stop();
});
