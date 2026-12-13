import test from 'node:test';
import assert from 'node:assert/strict';
import {Tunnel} from '../extensions/resicart-browser-mcp/tunnel.mjs';
const config={tunnelId:'tunnel_'+'a'.repeat(32),apiKey:'test-local-key-not-real'};
test('unavailable network stops after six consecutive poll failures',async()=>{
 let polls=0,waits=0;const states=[];
 const t=new Tunnel(config,{}, {fetcher:async()=>{polls++;throw Error('network');},
  sleep:async()=>{if(++waits>=8)t.stop();},onState:s=>states.push(s.code)});
 await t.run();assert.equal(polls,6);assert.equal(waits,5);assert.equal(states.at(-1),'TUNNEL_NETWORK_ERROR');
});
test('a successful poll resets the bounded network failure streak',async()=>{
 let polls=0,waits=0;
 const t=new Tunnel(config,{}, {fetcher:async()=>{if(++polls===4)return new Response(null,{status:204});throw Error('network');},
  sleep:async()=>{if(++waits>=15)t.stop();}});
 await t.run();assert.equal(polls,10);
});
test('invalid tunnel JSON is terminal instead of a perpetual reconnect loop',async()=>{
 let polls=0,waits=0;const states=[];
 const t=new Tunnel(config,{}, {fetcher:async()=>{polls++;return new Response('{broken');},
  sleep:async()=>{if(++waits>=8)t.stop();},onState:s=>states.push(s.code)});
 await t.run();assert.equal(polls,1);assert.equal(waits,0);assert.equal(states.at(-1),'TUNNEL_PROTOCOL_ERROR');
});
