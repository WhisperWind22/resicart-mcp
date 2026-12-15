import test from 'node:test';
import assert from 'node:assert/strict';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {fetchProductImage,publicImageURL,MAX_IMAGE_BYTES} from '../extensions/resicart-browser-mcp/product-image.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
const product='https://www.ozon.ru/product/fixture-123/';
const imageURL='https://ir.ozone.ru/s3/multimedia/fixture.jpg';
const jpeg=Uint8Array.of(255,216,255,224,0,4,0,0,255,217);
const png=Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,0);
const webp=new Uint8Array([...new TextEncoder().encode('RIFF'),0,0,0,0,...new TextEncoder().encode('WEBP')]);
const response=(bytes=jpeg,mime='image/jpeg',extra={})=>new Response(bytes,{headers:{'Content-Type':mime,...extra}});
function fixture({image=imageURL,fetcher=async()=>response(),imagePermission=true}={}){
 let time=100;const requests=[];const pages=new Map();
 const api={extension:{inIncognitoContext:false},permissions:{contains:async p=>p.origins.includes('https://*.ozone.ru/*')?imagePermission:true},
  tabs:{create:async o=>{const t={id:1,url:o.url,status:'complete',incognito:false};pages.set(1,t);return {...t}},get:async id=>({...pages.get(id)}),update:async(id,o)=>{Object.assign(pages.get(id),o);return {...pages.get(id)}}},
  scripting:{executeScript:async o=>[{frameId:0,result:{page_url:pages.get(o.target.tabId).url,items:[{url:product,name:'Fixture',image_url:image}]}}]}};
 const a=new BrowserAdapter(api,['ozon'],{clock:()=>time,imageFetcher:async(url,options)=>{requests.push({url,options});return fetcher(url,options)}});
 return {a,requests,advance:ms=>time+=ms,issue:()=>a.execute('search_browser_products',{store:'ozon',query:'fixture',limit:1})};
}
test('image tool fetches only the observed public CDN image without credentials or redirects',async()=>{
 const f=fixture();await f.issue();const out=await f.a.execute('view_browser_product_image',{store:'ozon',url:product});
 assert.deepEqual(Buffer.from(out.image.data,'base64'),Buffer.from(jpeg));assert.equal(out.image.mimeType,'image/jpeg');
 assert.equal(out.metadata.source,'observed_public_cdn');assert.equal(out.metadata.address_verified,false);assert.equal(out.metadata.stock_verified,false);
 assert.equal(f.requests.length,1);const request=f.requests[0];assert.equal(request.url,imageURL);assert.equal(request.options.credentials,'omit');assert.equal(request.options.redirect,'error');assert.equal(request.options.referrerPolicy,'no-referrer');assert.equal(request.options.headers,undefined);assert.ok(request.options.signal instanceof AbortSignal);
});
test('unissued, foreign, missing-image and expired product references never make a network request',async()=>{
 const f=fixture();await assert.rejects(f.a.execute('view_browser_product_image',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);await f.issue();
 await assert.rejects(f.a.execute('view_browser_product_image',{store:'ozon',url:'https://www.ozon.ru/product/foreign-456/'}),/PRODUCT_REFERENCE_EXPIRED/);
 await assert.rejects(f.a.execute('view_browser_product_image',{store:'ozon',url:'https://evil.test/product/123/'}),/INVALID_ARGUMENTS/);
 f.advance(600000);await assert.rejects(f.a.execute('view_browser_product_image',{store:'ozon',url:product}),/PRODUCT_REFERENCE_EXPIRED/);assert.equal(f.requests.length,0);
 for(const image of [null,'https://ir.ozone.ru.evil.test/1.jpg','https://random.ozone.ru/1.jpg']){
  const x=fixture({image});await x.issue();await assert.rejects(x.a.execute('view_browser_product_image',{store:'ozon',url:product}),/IMAGE_NOT_AVAILABLE/);assert.equal(x.requests.length,0);
 }
});
test('missing photo origin permission and pre-aborted operations do not fetch',async()=>{
 const f=fixture({imagePermission:false});await f.issue();await assert.rejects(f.a.execute('view_browser_product_image',{store:'ozon',url:product}),/IMAGE_PERMISSION_REQUIRED/);assert.equal(f.requests.length,0);
 const g=fixture();await g.issue();const stop=new AbortController();stop.abort();await assert.rejects(g.a.execute('view_browser_product_image',{store:'ozon',url:product},{signal:stop.signal}),/STOPPED/);assert.equal(g.requests.length,0);
});
test('media helper validates JPEG, PNG and WebP MIME against their signatures',async()=>{
 for(const [bytes,mime]of [[jpeg,'image/jpeg'],[png,'image/png'],[webp,'image/webp']])assert.equal((await fetchProductImage('ozon',imageURL,{fetcher:async()=>response(bytes,mime)})).mimeType,mime);
 for(const [bytes,mime]of [[jpeg,'image/png'],[png,'image/jpeg'],[new TextEncoder().encode('<html>denied</html>'),'image/jpeg'],[jpeg,'text/html'],[jpeg,'image/svg+xml']])await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>response(bytes,mime)}),/IMAGE_TYPE_UNSUPPORTED/);
});
test('regional WB access is restricted to exact photo hosts and gallery paths',async()=>{
 const src='https://mow-basket-cdn-04.geobasket.ru/vol0/part0/123/images/big/1.webp';
 assert.equal(publicImageURL('wildberries',src),src);
 for(const bad of [src.replace('.ru/','.ru.evil.test/'),src.replace('mow-basket-cdn-04','static'),src.replace('/images/','/private/'),src+'?data=1']){
  assert.equal(publicImageURL('wildberries',bad),null);
 }
 assert.equal(publicImageURL('lamoda',src),null);
});
test('observed Lamoda binary CDN responses derive raster MIME only from supported signatures',async()=>{
 const url='https://a.lmcdn.ru/product/M/P/fixture.jpg';
 for(const [bytes,mime] of [[jpeg,'image/jpeg'],[png,'image/png'],[webp,'image/webp']]){
  let fetched=0;
  const out=await fetchProductImage('lamoda',url,{fetcher:async(u,o)=>{fetched++;assert.equal(u,url);assert.equal(o.credentials,'omit');assert.equal(o.redirect,'error');return response(bytes,'application/octet-stream');}});
  assert.equal(out.mimeType,mime);assert.deepEqual(Buffer.from(out.data,'base64'),Buffer.from(bytes));assert.equal(fetched,1);
 }
 for(const bytes of [new TextEncoder().encode('<html>denied</html>'),new TextEncoder().encode('<svg/>'),new Uint8Array(),jpeg.slice(0,2)])await assert.rejects(fetchProductImage('lamoda',url,{fetcher:async()=>response(bytes,'application/octet-stream')}),/IMAGE_TYPE_UNSUPPORTED/);
 // Observed binary metadata is a Lamoda exception, not permission to sniff HTML or every merchant.
 for(const mime of ['text/html','image/svg+xml','image/png'])await assert.rejects(fetchProductImage('lamoda',url,{fetcher:async()=>response(jpeg,mime)}),/IMAGE_TYPE_UNSUPPORTED/);
 await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>response(jpeg,'application/octet-stream')}),/IMAGE_TYPE_UNSUPPORTED/);
});
test('media helper refuses content length and streamed overflow with bounded body cancellation',async()=>{
 await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>response(jpeg,'image/jpeg',{'Content-Length':String(MAX_IMAGE_BYTES+1)})}),/IMAGE_TOO_LARGE/);
 let cancelled=false;const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(MAX_IMAGE_BYTES));c.enqueue(Uint8Array.of(1));},cancel(){cancelled=true}});
 await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>new Response(stream,{headers:{'Content-Type':'image/jpeg'}})}),/IMAGE_TOO_LARGE/);assert.equal(cancelled,true);
});
test('media fetch rejects redirects, changed final URL and non-OK response',async()=>{
 for(const mutation of [r=>Object.defineProperty(r,'redirected',{value:true}),r=>Object.defineProperty(r,'url',{value:'https://evil.test/1.jpg'})]){
  const r=response();mutation(r);await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>r}),/IMAGE_NOT_AVAILABLE/);
 }
 await assert.rejects(fetchProductImage('ozon',imageURL,{fetcher:async()=>new Response('denied',{status:403})}),/IMAGE_NOT_AVAILABLE/);
});
test('fixed CDN host policy excludes credential/query URLs and broad Yandex domains',()=>{
 for(const url of ['https://user@ir.ozone.ru/1.jpg','https://ir.ozone.ru/1.jpg?token=private','https://ir.ozone.ru:444/1.jpg','http://ir.ozone.ru/1.jpg'])assert.equal(publicImageURL('ozon',url),null);
 assert.equal(publicImageURL('lavka','https://mail.yandex.ru/1.jpg'),null);assert.equal(publicImageURL('lavka','https://avatars.mds.yandex.net/get-grocery-goods/fixture/100x100'),'https://avatars.mds.yandex.net/get-grocery-goods/fixture/100x100');
});
const call=(name,args)=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
test('chat previews follow the exact item order even when a CDN request fails',async()=>{
 const f=fixture({fetcher:async url=>url.endsWith('/2.jpg')?response(png,'image/png'):new Response(null,{status:403})});
 const rows=Array.from({length:5},(_,i)=>({name:'Item '+i,url:`https://www.ozon.ru/product/item-${100+i}/`,
  image_url:i===1?'https://evil.test/1.jpg':`https://ir.ozone.ru/${i}.jpg`}));
 f.a.api.scripting.executeScript=async o=>[{frameId:0,result:{page_url:o.args[0].expectedURL,items:rows}}];
 const m=new MCP(f.a),{result}=await m.handle(call('search_products',{query:'fixture',limit:5}));
 assert.equal(result.isError,false);
 assert.deepEqual(result.structuredContent.items.map(x=>x.name),rows.map(x=>x.name));
 assert.deepEqual(f.requests.map(r=>r.url).sort(),[rows[0].image_url,rows[2].image_url,rows[3].image_url]);
 const encoded=Buffer.from(png).toString('base64');
 assert.deepEqual(result._meta.previews,[null,null,{type:'image',mimeType:'image/png',data:encoded},null]);
 assert.ok(!JSON.stringify(result.structuredContent).includes(encoded));
 assert.ok(!result.content[0].text.includes(encoded));
 for(const {options} of f.requests){assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');}
});
test('photo permissions are enforced for automatic previews without losing search results',async()=>{
 for(const revoke of [false,true]){
  const f=fixture({imagePermission:revoke,fetcher:async()=>{f.a.api.permissions.contains=async()=>false;return response();}});
  const {result}=await new MCP(f.a).handle(call('search_browser_products',{store:'ozon',query:'fixture'}));
  assert.equal(result.structuredContent.items[0].url,product);
  assert.equal(result._meta,undefined);assert.equal(f.requests.length,revoke?1:0);
 }
});
test('product and comparison previews use only the current observed gallery',async()=>{
 const f=fixture();await f.issue();const m=new MCP(f.a);
 for(const [name,args] of [['get_product',{product:'123'}],['compare_browser_products',{store:'ozon',urls:[product]}]]){
  const {result}=await m.handle(call(name,args));
  assert.equal(result.structuredContent.items[0].url,product);
  assert.equal(result._meta.previews[0].data,Buffer.from(jpeg).toString('base64'));
 }
});
test('ImageContent is present once and is not copied into structuredContent or text',async()=>{
 const f=fixture();await f.issue();const m=new MCP(f.a);const r=await m.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'view_browser_product_image',arguments:{store:'ozon',url:product}}});
 assert.equal(r.result.isError,false);assert.equal(r.result.content[0].type,'image');assert.equal(r.result.content[1].type,'text');assert.equal(r.result.structuredContent.data,undefined);assert.equal(r.result.structuredContent.image,undefined);assert.ok(!r.result.content[1].text.includes(r.result.content[0].data));
});
test('a full-size explicit photo retains its bytes without duplicate base64',async()=>{
 const bytes=new Uint8Array(1024*1024);bytes.set(jpeg);bytes[bytes.length-1]=217;
 const f=fixture({fetcher:async()=>response(bytes)});await f.issue();
 const result=await new MCP(f.a).handle(call('view_browser_product_image',{store:'ozon',url:product}));
 const image=result.result.content[0];
 assert.equal(image.type,'image');assert.deepEqual(Buffer.from(image.data,'base64'),Buffer.from(bytes.buffer));
 assert.ok(Buffer.byteLength(JSON.stringify(result))<image.data.length+4096);
});

const avif=Uint8Array.of(0,0,0,24,...new TextEncoder().encode('ftypavif'),0,0,0,0,...new TextEncoder().encode('avifmif1'));
function browserCodec({width=600,height=600,output=webp,mime='image/webp',decode,encode}={}){
 const saved=new Map(['createImageBitmap','OffscreenCanvas'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 const stats={decoded:0,closed:0,drawn:0,encoded:0};
 globalThis.createImageBitmap=async blob=>{stats.decoded++;assert.equal(blob.type,'image/avif');return decode?decode(stats):{width,height,close(){stats.closed++;}};};
 globalThis.OffscreenCanvas=class{
  constructor(w,h){assert.equal(w,width);assert.equal(h,height);}
  getContext(type){assert.equal(type,'2d');return {drawImage(){stats.drawn++;}};}
  async convertToBlob(options){stats.encoded++;assert.equal(options.type,'image/webp');return encode?encode(stats):new Blob([output],{type:mime});}
 };
 return {stats,restore(){for(const[k,v]of saved){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}}};
}
const avifFetch=options=>fetchProductImage('lavka','https://avatars.mds.yandex.net/get-grocery-goods/fixture/600x600-avif',{fetcher:async()=>response(avif,'image/avif'),...options});
test('observed AVIF uses one bounded native conversion to supported image content',async()=>{
 const c=browserCodec();let fetched=0;
 try{
  const out=await avifFetch({fetcher:async(url,o)=>{fetched++;assert.equal(o.credentials,'omit');assert.equal(o.redirect,'error');return response(avif,'image/avif');}});
  assert.equal(out.mimeType,'image/webp');assert.deepEqual(Buffer.from(out.data,'base64'),Buffer.from(webp));assert.equal(fetched,1);
  assert.deepEqual(c.stats,{decoded:1,closed:1,drawn:1,encoded:1});
 }finally{c.restore();}
});
test('automatic previews still reject converted photos above 96 KiB',async()=>{
 const output=new Uint8Array(96*1024+1);output.set(webp);
 const c=browserCodec({width:360,height:360,output});
 try{
  await assert.rejects(avifFetch({preview:true}),/IMAGE_TOO_LARGE/);
  assert.equal(c.stats.closed,1);
 }finally{c.restore();}
});
test('AVIF signatures reject truncated boxes, animated brands and disguised data before decoding',async()=>{
 const c=browserCodec();
 try{
  const oversized=avif.slice();oversized[3]=28;
  const animated=avif.slice();animated.set(new TextEncoder().encode('avis'),16);
  const wrong=avif.slice();wrong.set(new TextEncoder().encode('heic'),8);wrong.set(new TextEncoder().encode('heic'),16);
  for(const bytes of [jpeg,avif.slice(0,16),oversized,animated,wrong])await assert.rejects(avifFetch({fetcher:async()=>response(bytes,'image/avif')}),/IMAGE_TYPE_UNSUPPORTED/);
  assert.equal(c.stats.decoded,0);
 }finally{c.restore();}
});
test('AVIF conversion requires native codecs and refuses oversized source bodies',async()=>{
 await assert.rejects(avifFetch(),/IMAGE_TYPE_UNSUPPORTED/);
 const c=browserCodec();
 try{
  await assert.rejects(avifFetch({fetcher:async()=>response(avif,'image/avif',{'Content-Length':String(MAX_IMAGE_BYTES+1)})}),/IMAGE_TOO_LARGE/);
  assert.equal(c.stats.decoded,0);
 }finally{c.restore();}
});
test('AVIF dimensions are bounded before canvas allocation and bitmaps always close',async()=>{
 for(const[width,height]of [[4097,1],[4096,4096],[0,1],[1,NaN],[1.5,2]]){
  const c=browserCodec({width,height});
  try{await assert.rejects(avifFetch(),/IMAGE_TOO_LARGE/);assert.equal(c.stats.closed,1);assert.equal(c.stats.drawn,0);assert.equal(c.stats.encoded,0);}
  finally{c.restore();}
 }
});
test('AVIF conversion rejects invalid output MIME, signature and encoded length',async()=>{
 for(const options of [{mime:'image/svg+xml'},{output:jpeg,mime:'image/webp'},{output:new Uint8Array(MAX_IMAGE_BYTES+1)}]){
  const c=browserCodec(options);
  try{await assert.rejects(avifFetch(),/IMAGE_TYPE_UNSUPPORTED|IMAGE_TOO_LARGE/);assert.equal(c.stats.closed,1);}
  finally{c.restore();}
 }
});
test('AVIF abort stops waiting for decode and closes a late bitmap without encoding',async()=>{
 let finish,entered;const started=new Promise(resolve=>entered=resolve),stop=new AbortController();
 const c=browserCodec({decode:stats=>{entered();return new Promise(resolve=>finish=()=>resolve({width:600,height:600,close(){stats.closed++;}}));}});
 try{
  const pending=avifFetch({signal:stop.signal});await started;stop.abort();
  await assert.rejects(pending,/STOPPED/);assert.equal(c.stats.closed,0);finish();await Promise.resolve();await Promise.resolve();
  assert.equal(c.stats.closed,1);assert.equal(c.stats.encoded,0);
 }finally{c.restore();}
});
test('AVIF encoding respects the original fetch deadline and closes the bitmap',async t=>{
 const deadline=new AbortController();t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
 let entered,finish;const started=new Promise(resolve=>entered=resolve);
 const c=browserCodec({encode:()=>{entered();return new Promise(resolve=>finish=()=>resolve(new Blob([webp],{type:'image/webp'})));}});
 try{
  const pending=avifFetch();await started;deadline.abort();await assert.rejects(pending,/BROWSER_TIMEOUT/);
  assert.equal(c.stats.closed,1);finish();await Promise.resolve();assert.equal(c.stats.closed,1);
 }finally{c.restore();}
});
test('AVIF decode and encode failures are safe errors and release decoded resources',async()=>{
 const decoder=browserCodec({decode:()=>{throw Error('private decoder detail');}});
 try{await assert.rejects(avifFetch(),/^Error: IMAGE_NOT_AVAILABLE$/);}finally{decoder.restore();}
 const encoder=browserCodec({encode:()=>{throw Error('private canvas detail');}});
 try{await assert.rejects(avifFetch(),/^Error: IMAGE_NOT_AVAILABLE$/);assert.equal(encoder.stats.closed,1);}finally{encoder.restore();}
});
