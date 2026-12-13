import test from 'node:test';
import assert from 'node:assert/strict';
import {samePageURL} from '../extensions/resicart-browser-mcp/schema.mjs';

test('Ozon observed share marker preserves only the same product identity',()=>{
 const target='https://www.ozon.ru/product/fixture-shirt-123/';
 for(const origin of ['https://www.ozon.ru','https://ozon.ru']){
  assert.equal(samePageURL('ozon',target,origin+'/product/fixture-shirt-123/?sh=fixture123'),true);
  assert.equal(samePageURL('ozon',target,origin+'/product/canonical-shirt-123/?sh=fixture123'),true);
 }
 for(const suffix of ['?sh=','?sh=one&sh=two','?sh=one&variant=2','?sh=one&seller=2','?sh=https%3A%2F%2Fevil.test','?sh='+ 'a'.repeat(65),'?other=one','#review']){
  assert.equal(samePageURL('ozon',target,'https://ozon.ru/product/fixture-shirt-123/'+suffix),false,suffix);
 }
 assert.equal(samePageURL('ozon',target,'https://ozon.ru/product/fixture-shirt-456/?sh=fixture123'),false);
 assert.equal(samePageURL('ozon',target,'https://evil.test/product/fixture-shirt-123/?sh=fixture123'),false);
 assert.equal(samePageURL('ozon',target+'?variant=2','https://ozon.ru/product/fixture-shirt-123/?sh=fixture123'),false);
 assert.equal(samePageURL('ozon','https://www.ozon.ru/search/?text=shirt','https://ozon.ru/search/?text=shirt&sh=fixture123'),false);
});
