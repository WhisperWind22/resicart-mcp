import test from 'node:test';
import assert from 'node:assert/strict';
import {jsonEqual} from '../extensions/wb-session-capture/json-equal.mjs';

test('nested JSON objects ignore only dictionary key order',()=>{
 assert.equal(jsonEqual({jobs:[{a:1,b:false}],v:null},{v:null,jobs:[{b:false,a:1}]}),true);
});
test('array order and length remain significant',()=>{
 assert.equal(jsonEqual([1,2],[2,1]),false);
 assert.equal(jsonEqual([1],[1,2]),false);
 assert.equal(jsonEqual(new Array(1),new Array(2)),false);
 assert.equal(jsonEqual([],{}),false);
});
test('changed values, additional keys and value types remain significant',()=>{
 for(const [a,b] of [[{a:true},{a:false}],[{a:1},{a:'1'}],[{a:null},{}],[{a:1},{a:1,b:2}],[null,{}]])
  assert.equal(jsonEqual(a,b),false);
});
