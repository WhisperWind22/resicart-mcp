import test from 'node:test';
import assert from 'node:assert/strict';
import {readLocalConfig} from '../extensions/resicart-browser-mcp/config-file.mjs';
const config={tunnelId:'tunnel_'+'a'.repeat(32),apiKey:'synthetic-local-runtime-key'};
const file=raw=>({size:new TextEncoder().encode(raw).length,text:async()=>raw});
test('local pairing file returns only the fixed tunnel configuration',async()=>{
 assert.deepEqual(await readLocalConfig(file(JSON.stringify(config))),config);
});
test('invalid, oversized and foreign-endpoint files fail without echoing credentials',async()=>{
 for(const input of [null,file('invalid '+config.apiKey),file(JSON.stringify({...config,baseURL:'https://foreign.test'})),{size:2049,text:async()=>{throw Error('must not read');}},file(JSON.stringify({...config,apiKey:'bad\nheader'}))]){
  await assert.rejects(readLocalConfig(input),e=>e.message==='INVALID_ARGUMENTS'&&!String(e).includes(config.apiKey));
 }
});
test('byte limit is rechecked after async file read',async()=>{
 await assert.rejects(readLocalConfig({size:10,text:async()=>JSON.stringify({...config,apiKey:'x'.repeat(2100)})}),/INVALID_ARGUMENTS/);
});
