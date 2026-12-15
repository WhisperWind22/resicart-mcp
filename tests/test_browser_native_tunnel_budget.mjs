import test from 'node:test';
import assert from 'node:assert/strict';
import {Tunnel,envelope} from '../extensions/resicart-browser-mcp/tunnel.mjs';

const config={tunnelId:'tunnel_'+'a'.repeat(32),apiKey:'test-local-key-not-real'};
const command={request_id:'r1',shard_token:'opaque',command_type:'jsonrpc',channel:'main',jsonrpc:{jsonrpc:'2.0',method:'ping',id:1}};
const reply=text=>({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text}]}});
const available=8*1024*1024-Buffer.byteLength(JSON.stringify(envelope(command,reply(''))));

for(const overflow of [0,1])test(`UTF-8 envelope ${overflow?'one byte over':'at'} 8 MiB is handled once on redelivery`,async()=>{
 const bytes=available+overflow,text='я'.repeat(Math.floor(bytes/2))+'a'.repeat(bytes%2);
 let calls=0;const posts=[];
 const tunnel=new Tunnel(config,{handle:async()=>{calls++;return reply(text);}},
  {fetcher:async(_url,{body})=>{posts.push(body);return new Response(null,{status:204});}});
 await tunnel.process(command,performance.now());
 await tunnel.process({...command,shard_token:'another'},performance.now());tunnel.stop();
 assert.equal(calls,1);assert.equal(posts.length,2);assert.equal(posts[0],posts[1]);
 const out=JSON.parse(posts[0]);
 if(overflow){
  assert.equal(out.resp_code,502);assert.equal(out.resp_json.error.code,-32603);
  assert.ok(Buffer.byteLength(posts[0])<1024);
 }else{
  assert.equal(out.resp_code,200);assert.equal(Buffer.byteLength(posts[0]),8*1024*1024);
  assert.equal(out.resp_json.result.content[0].text,text);
 }
});

test('the larger response budget does not permit polls over 1 MiB',async()=>{
 const json=JSON.stringify({commands:[command]}),oversize=1024*1024+1;
 for(const declared of [true,false]){
  let calls=0;
  const tunnel=new Tunnel(config,{handle:async()=>{calls++;return reply('');}},
   {fetcher:async()=>declared?new Response(json,{headers:{'Content-Length':String(oversize)}}):new Response(json.padEnd(oversize)),
    onState:code=>{if(code==='CONNECTED')tunnel.stop();}});
  await tunnel.run();
  assert.equal(tunnel.diagnosticsStatus().last_error,'TUNNEL_PROTOCOL_ERROR');assert.equal(calls,0);
 }
});
