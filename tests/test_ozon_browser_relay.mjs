import test from 'node:test';
import assert from 'node:assert/strict';
import {readOwnedTab, withinBudget} from '../scripts/ozon-browser-relay.mjs';
import {searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';

const target = 'https://www.ozon.ru/search/?text=beacon';
const product = 'https://www.ozon.ru/product/beacon-123/';
const frame = {id: 'root', loaderId: 'document-1', url: target};
const row = {url: product, name: 'Beacon', price_text: '3 990 ₽ без карты', price_source: 'visible_dom',
  price_candidates: [{text: '3 990 ₽ без карты', source: 'visible_dom'}], delivery: {to_text: 'Private fixture'}};
const result = {page_url: target, items: [row]};

function fixture({frames = [frame, frame], value = result} = {}) {
  const calls = [];
  return {
    calls,
    async request(method, params, sessionId) {
      calls.push({method, params, sessionId});
      switch (method) {
        case 'Target.createTarget': return {targetId: 'owned'};
        case 'Target.attachToTarget': return {sessionId: 'owned-session'};
        case 'Page.navigate': return {loaderId: frames[0].loaderId};
        case 'Page.getFrameTree': return {frameTree: {frame: frames.shift()}};
        case 'Page.createIsolatedWorld': return {executionContextId: 7};
        case 'Runtime.evaluate': return {result: {value: typeof value === 'function' ? value(sessionId) : value}};
        case 'Target.closeTarget': return {success: true};
        default: assert.fail(method);
      }
    },
  };
}

test('uses an isolated world in one owned background tab and returns only public observations', async () => {
  const cdp = fixture({frames: [frame, frame]});
  const data = await readOwnedTab(cdp, target, 'catalog', 10);
  assert.deepEqual(cdp.calls[0].params, {url: 'about:blank', background: true});
  assert.equal(cdp.calls.find(x => x.method === 'Target.attachToTarget').params.targetId, 'owned');
  assert.ok(cdp.calls.filter(x => x.method.startsWith('Page.') || x.method.startsWith('Runtime.'))
    .every(x => x.sessionId === 'owned-session'));
  assert.equal(cdp.calls.find(x => x.method === 'Runtime.evaluate').params.contextId, 7);
  assert.deepEqual(cdp.calls.at(-1).params, {targetId: 'owned'});
  assert.equal(data.items[0].url, product);
  assert.equal(data.items[0].prices[0].amount, 3990);
  assert.equal(data.complete, false);
  assert.equal(data.address_verified, false);
  assert.equal('delivery' in data.items[0], false);
});

test('does not inspect an off-origin redirect or different query', async () => {
  for (const url of ['https://other.example/search/?text=beacon', 'https://www.ozon.ru/search/?text=unrelated',
    'https://www.ozon.ru/search/?text=beacon&text=beacon']) {
    const cdp = fixture({frames: [{...frame, url}]});
    await assert.rejects(readOwnedTab(cdp, target, 'catalog', 10), /PAGE_CHANGED/);
    assert.ok(!cdp.calls.some(x => x.method === 'Runtime.evaluate'));
    assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
  }
});

test('reads only the new document after a recognized category prediction', async () => {
  const predicted = {...frame, loaderId: 'canonical',
    url: 'https://www.ozon.ru/category/home-123/?category_was_predicted=true&deny_category_prediction=true&text=beacon'};
  let readCount = 0;
  const cdp = fixture({frames: [frame, predicted, predicted, predicted],
    value: () => ++readCount === 1 ? {...result, items: [{...row, name: 'stale'}]} : {...result, page_url: predicted.url},
  });
  const data = await readOwnedTab(cdp, target, 'catalog', 10);
  assert.equal(data.items[0].name, 'Beacon');
  assert.equal(cdp.calls.filter(x => x.method === 'Page.navigate').length, 1);
});

test('does not return results from a replaced document at the same URL', async () => {
  const cdp = fixture({frames: [frame, {...frame, loaderId: 'document-2'}]});
  await assert.rejects(readOwnedTab(cdp, target, 'catalog', 10), /PAGE_CHANGED/);
  assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
});

test('a challenge or sign-in stops after a single browser read', async () => {
  for (const error of ['CHALLENGE_REQUIRED', 'LOGIN_REQUIRED']) {
    const cdp = fixture({frames: [frame, frame], value: {error}});
    await assert.rejects(readOwnedTab(cdp, target, 'catalog', 10), new RegExp(error));
    assert.equal(cdp.calls.filter(x => x.method === 'Page.navigate').length, 1);
    assert.equal(cdp.calls.filter(x => x.method === 'Runtime.evaluate').length, 1);
    assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
  }
});

test('a product response must identify the requested Ozon SKU', async () => {
  const productFrame = {...frame, url: product};
  const cdp = fixture({frames: [productFrame, productFrame], value: {
    page_url: product, items: [{...row, url: 'https://www.ozon.ru/product/other-456/'}],
  }});
  await assert.rejects(readOwnedTab(cdp, product, 'product', 1), /PAGE_CHANGED/);
});

for (const [store, url] of Object.entries({
  aliexpress: 'https://aliexpress.ru/item/1005001234567890.html',
  wildberries: 'https://www.wildberries.ru/catalog/123/detail.aspx',
  lamoda: 'https://www.lamoda.ru/p/mp002x/fixture/',
  yandex_market: 'https://market.yandex.ru/card/fixture/123',
})) {
  test(`reads only ${store} products from the configured search page`, async () => {
    const search = searchURL(store, 'beacon');
    const page = {...frame, url: search};
    const cdp = fixture({frames: [page, page], value: {
      page_url: search, items: [{...row, url}, row],
    }});
    const data = await readOwnedTab(cdp, search, 'catalog', 10, {store});
    assert.equal(data.store, store);
    assert.deepEqual(data.items.map(item => item.url), [url]);
    assert.equal(cdp.calls.find(x => x.method === 'Page.navigate').params.url, search);
  });
}

test('a Lamoda native security redirect stops before any DOM evaluation', async () => {
  const search = searchURL('lamoda', 'beacon');
  const cdp = fixture({frames: [{...frame, url: 'https://www.lamoda.ru/xpvnsulc/'}]});
  await assert.rejects(readOwnedTab(cdp, search, 'catalog', 10, {store: 'lamoda'}), /CHALLENGE_REQUIRED/);
  assert.ok(!cdp.calls.some(x => x.method === 'Runtime.evaluate'));
  assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
});

test('the price cap is inclusive but does not treat conditional, non-ruble or unseen prices as matches', () => {
  const price = {source: 'visible_dom', currency: 'RUB', kind: 'unknown', amount: 4000};
  const admits = change => withinBudget({prices: [{...price, ...change}]}, 4000);
  assert.equal(admits({}), true);
  for (const change of [{amount: 4000.01}, {amount: null}, {amount: 0}, {kind: 'store_card'},
    {kind: 'installment'}, {source: 'json_ld'}, {currency: 'USD'}]) assert.equal(admits(change), false);
});
