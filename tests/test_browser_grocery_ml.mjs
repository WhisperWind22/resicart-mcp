import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readGroceryDetails, revealGroceryReviews} from '../extensions/resicart-browser-mcp/grocery-ml.mjs';

const magnit = 'https://magnit.ru/product/100-test-product';
const lenta = 'https://lenta.com/product/test-product-200/';
const run = (fn, href, args, document) => JSON.parse(JSON.stringify(vm.runInNewContext(`(${fn})(args)`, {
  URL, location:{href}, args, document,
})));

test('stale URL aborts both serialized entry points before accessing the page', () => {
  const args = {store:'magnit',expectedURL:magnit,kind:'details'};
  assert.deepEqual(run(readGroceryDetails, `${magnit}/reviews`, args), {error:'PAGE_CHANGED'});
  assert.deepEqual(run(revealGroceryReviews, `${magnit}/reviews`, args), {opened:false});
});

test('matching URL does not admit wrong store, insecure URL, lookalike or another route', () => {
  const document = {title:'',querySelectorAll:() => []};
  for (const href of [lenta, magnit.replace('https','http'), magnit.replace('.ru','.ru.example'),
    `${magnit}/reviews`, `${magnit}?product=200`, 'https://magnit.ru/search']) {
    assert.deepEqual(run(readGroceryDetails, href, {store:'magnit',expectedURL:href,kind:'images'}, document), {error:'WRONG_PAGE'});
    assert.deepEqual(run(revealGroceryReviews, href, {store:'magnit',expectedURL:href}, document), {opened:false});
  }
});

test('challenge title wins over a valid PDP route; an unrendered PDP never becomes a positive result', () => {
  const args = {store:'lenta',expectedURL:lenta,kind:'reviews'};
  const document = {title:'Проверка браузера',querySelectorAll:() => [],querySelector:() => null};
  assert.deepEqual(run(readGroceryDetails, lenta, args, document), {error:'CHALLENGE_REQUIRED'});
  document.title = 'Товар не найден';
  assert.deepEqual(run(readGroceryDetails, lenta, args, document), {error:'WRONG_PAGE'});
  document.title = '';
  assert.deepEqual(run(readGroceryDetails, lenta, args, document), {error:'CATALOG_NOT_READY'});
});

test('stale canonical ownership rejects an otherwise matching matched route', () => {
  const document = {title:'', querySelectorAll:() => [], querySelector:() => ({href:'https://magnit.ru/product/200-other'})};
  const args = {store:'magnit',expectedURL:magnit,kind:'details'};
  assert.deepEqual(run(readGroceryDetails, magnit, args, document), {error:'WRONG_PAGE'});
  assert.deepEqual(run(revealGroceryReviews, magnit, args, document), {opened:false});
});
