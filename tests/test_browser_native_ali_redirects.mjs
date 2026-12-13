import test from 'node:test';
import assert from 'node:assert/strict';
import {samePageURL,searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';
test('AliExpress observed first-page intermediate URL preserves the exact query',()=>{
 const expected=searchURL('aliexpress','shirt');
 assert.equal(samePageURL('aliexpress',expected,expected+'&g=y&page=1'),true);
 assert.equal(samePageURL('aliexpress',expected,expected+'&page=1&g=y'),true);
 assert.equal(samePageURL('aliexpress',expected,expected+'&g=y&page=1&searchInfo=fixture'),true);
 for(const suffix of ['&g=y','&page=1','&g=n&page=1','&g=y&page=2','&g=y&page=1&g=y','&g=y&page=1&page=1','&g=y&page=1&searchInfo=','&g=y&page=1&filter=1','&g=y&page=1&SearchText=other']){
  assert.equal(samePageURL('aliexpress',expected,expected+suffix),false,suffix);
 }
 assert.equal(samePageURL('aliexpress',expected,searchURL('aliexpress','other')+'&g=y&page=1'),false);
 assert.equal(samePageURL('aliexpress',expected,expected.replace('aliexpress.ru','www.aliexpress.ru')+'&g=y&page=1'),false);
});
