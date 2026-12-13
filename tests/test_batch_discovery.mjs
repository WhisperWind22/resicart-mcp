import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {matches} from '../extensions/wb-session-capture/stores.mjs';

const source=await readFile(new URL('../extensions/wb-session-capture/batch-ui.mjs',import.meta.url),'utf8');
const discover=source.slice(source.indexOf('async function discover(){'),source.indexOf('function lockUI('));
async function run(profile,tabs){
 const calls=[];
 const row=()=>({tab:{value:'',options:[],replaceChildren(){this.options=[];},append(o){this.options.push(o);}}});
 const rows=new Map([['ozon',row()],['lavka',row()]]);
 const context={rows,matches,text:(tag,label)=>({tag,label,value:''}),chrome:{extension:{inIncognitoContext:profile},
  tabs:{query:async options=>{calls.push(options);return tabs;}}}};
 vm.runInNewContext(discover+'\nglobalThis.run=discover;',context);await context.run();
 return {calls:JSON.parse(JSON.stringify(calls)),rows};
}
test('normal Ozon discovery requests only the two approved domains and keeps store/profile guards',async()=>{
 const {calls,rows}=await run(false,[
  {id:7,windowId:1,incognito:false,url:'https://ozon.ru/'},
  {id:8,windowId:1,incognito:false,url:'https://www.ozon.ru/category/synthetic/'},
  {id:9,windowId:1,incognito:false,url:'https://lavka.yandex.ru/'},
  {id:10,windowId:1,incognito:false,url:'https://evil.test/'},
  {id:11,windowId:1,incognito:'false',url:'https://ozon.ru/'}]);
 assert.deepEqual(calls,[{url:['https://ozon.ru/*','https://www.ozon.ru/*']}]);
 assert.deepEqual(rows.get('ozon').tab.options.map(o=>o.value),['','7','8']);
 assert.deepEqual(rows.get('lavka').tab.options.map(o=>o.value),['']);
});
test('Incognito discovery preserves the original unfiltered query and Incognito guards',async()=>{
 const {calls,rows}=await run(true,[
  {id:7,windowId:1,incognito:true,url:'https://ozon.ru/'},
  {id:8,windowId:1,incognito:true,url:'https://lavka.yandex.ru/'},
  {id:9,windowId:1,incognito:false,url:'https://ozon.ru/'}]);
 assert.deepEqual(calls,[{}]);
 assert.deepEqual(rows.get('ozon').tab.options.map(o=>o.value),['','7']);
 assert.deepEqual(rows.get('lavka').tab.options.map(o=>o.value),['','8']);
});
