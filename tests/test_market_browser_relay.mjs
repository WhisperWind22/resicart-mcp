import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readOwnedTab, runRequest} from '../scripts/market-browser-relay.mjs';
import {identityEvidence, withinBudget} from '../scripts/market-browser-observations.mjs';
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
        case 'Target.activateTarget': return {};
        case 'Page.navigate': return {loaderId: frames[0].loaderId};
        case 'Page.getFrameTree': return {frameTree: {frame: frames.shift()}};
        case 'Page.createIsolatedWorld': return {executionContextId: 7};
        case 'Runtime.evaluate': return {result: {value: typeof value === 'function' ? await value(params, sessionId) : value}};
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

test('Ozon category prediction can reach the reader before the frame tree commits', async () => {
  const predicted = {...frame, loaderId: 'new',
    url: 'https://www.ozon.ru/category/dom-i-sad-14500/?category_was_predicted=true&deny_category_prediction=true&text=beacon'};
  let reads = 0;
  const cdp = fixture({frames: [frame, frame, frame, predicted, predicted, predicted],
    value: () => ++reads === 1 ? {error: 'PAGE_CHANGED'} : {...result, page_url: predicted.url}});
  const data = await readOwnedTab(cdp, target, 'catalog', 10, {unified: true});
  assert.equal(data.items[0].url, product);
  assert.equal(reads, 2);
  assert.equal(cdp.calls.filter(x => x.method === 'Page.navigate').length, 1);
});

test('a delayed frame update cannot admit a new query, root, filter or same-URL reload', async () => {
  for (const change of [{url: target + 's'}, {url: target + '&brand=123'},
    {id: 'other', url: target + '&from_global=true'}, {loaderId: 'reloaded'}]) {
    const cdp = fixture({frames: [frame, frame, {...frame, ...change}], value: {error: 'PAGE_CHANGED'}});
    await assert.rejects(readOwnedTab(cdp, target, 'catalog', 10), /PAGE_CHANGED/);
    assert.equal(cdp.calls.filter(x => x.method === 'Runtime.evaluate').length, 1);
    assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
  }
});

test('a rejected Ozon document is not read again if no navigation commits', async () => {
  const cdp = fixture({frames: [frame, frame], value: {error: 'PAGE_CHANGED'}});
  await assert.rejects(readOwnedTab(cdp, target, 'catalog', 10, {settleMs: 0}), /PAGE_CHANGED/);
  assert.equal(cdp.calls.filter(x => x.method === 'Runtime.evaluate').length, 1);
  assert.equal(cdp.calls.at(-1).method, 'Target.closeTarget');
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

function deliveryNode(innerText, selectors = {}, hidden = false) {
  return {
    innerText,
    getClientRects: () => hidden ? [] : [{}],
    querySelectorAll: selector => selectors[selector] ?? [],
    querySelector: selector => selectors[selector]?.[0] ?? null,
  };
}

const ozonDeliverySelector = '[data-widget="webStickyColumn"]';
const marketDeliverySelector = '[data-auto="product-page"] [data-zone-name="main"] [data-auto="snippet-delivery-options"][data-zone-name="snippetDeliveryOptions"]';
const marketProduct = 'https://market.yandex.ru/card/beacon/123';
const marketHeading = 'Доставка Маркета\n5 янв, по клику\n0\n₽';
const marketPickup = '5 янв, пункт выдачи\n0\n₽';
const privateCaption = 'Private destination fixture';

function ozonDelivery({method = 'Пункты выдачи и постаматы', date = 'Завтра, 30 декабря',
  fee = 'Входит в заказ', hidden = false, extra = '', duplicate = false} = {}) {
  const option = (method, date, fee, hidden = false, extra = '') => {
    const body = deliveryNode(`${method}\n${date}`, {
      ':scope > span.tsCompact400Small': [deliveryNode(method)],
      ':scope > span.tsBody300XSmall': date ? [deliveryNode(date)] : [],
    });
    return deliveryNode(`${body.innerText}\n${fee}\n${extra}`, {
      ':scope > span:has(> span.tsCompact400Small)': [body],
      ':scope > div [title]': fee ? [deliveryNode(fee)] : [],
    }, hidden);
  };
  const address = deliveryNode(privateCaption, {'.pdp_t7': [deliveryNode(privateCaption)]});
  Object.defineProperty(address, 'innerText', {get: () => assert.fail('pickup collector read the address row')});
  const pickup = option(method, date, fee, hidden, extra);
  const root = deliveryNode('', {
    h2: [deliveryNode('Доставка и возврат')],
    'div:has(> span > span.tsCompact400Small):has(> span > span.tsBody300XSmall)': [address, option('Курьером Ozon', 'Завтра, 30 декабря', '+149 ₽'), pickup, ...(duplicate ? [pickup] : [])],
  });
  Object.defineProperty(root, 'innerText', {get: () => assert.fail('pickup collector read the address-bearing widget text')});
  return root;
}

async function observeProduct({store = 'ozon', url = store === 'ozon' ? product : marketProduct,
  roots = [], late = null, outside = '', productNodes = {}, options = {unified: true, pickup_summary: true}} = {}) {
  const productFrame = {...frame, url};
  const selector = store === 'ozon' ? ozonDeliverySelector : marketDeliverySelector;
  let wire, deliveryReads = 0;
  const document = {
    title: 'Fixture product',
    body: {innerText: outside},
    readyState: 'complete',
    querySelector: () => null,
    querySelectorAll(query) {
      if (query === selector) {
        deliveryReads++;
        return roots;
      }
      const titleSelector = store === 'yandex_market' ? 'h1[data-auto="productCardTitle"]' : 'h1';
      return query === titleSelector ? [deliveryNode('Fixture product')] : productNodes[query] ?? [];
    },
  };
  const cdp = fixture({frames: [productFrame, productFrame], async value({expression, awaitPromise}) {
    if (late) assert.equal(awaitPromise, true);
    wire = JSON.stringify(await runInNewContext(expression, {
      document, location: new URL(url), URL,
      ...(late ? {setTimeout, clearTimeout, MutationObserver: class {
        constructor(fn) { this.fn = fn; }
        observe() { roots.push(late); this.fn(); }
        disconnect() {}
      }} : {}),
      getComputedStyle: () => ({display: 'block', visibility: 'visible', opacity: '1'}),
    }));
    return JSON.parse(wire);
  }});
  const data = await runRequest(cdp, {operation: 'product', store, url, ...options});
  return {item: data.items[0], wire: JSON.parse(wire), deliveryReads};
}

test('pickup can appear after the product price without exposing the delivery address', async () => {
  const {item, wire} = await observeProduct({late: ozonDelivery()});
  assert.deepEqual(item.pickup, {date: '30 декабря', fee: 0});
  assert.doesNotMatch(JSON.stringify(wire), /Private destination fixture/);
});

test('opt-in Ozon pickup returns only the visible pickup date and fee over CDP', async () => {
  for (const [settings, expectedFee] of [[{}, 0], [{method: 'В постамат', fee: '+1 249,50 ₽'}, 1249.5]]) {
    const expected = {date: '30 декабря', fee: expectedFee};
    const {item, wire} = await observeProduct({roots: [ozonDelivery(settings)]});
    assert.deepEqual(item.pickup, expected);
    assert.deepEqual(wire.pickup, expected);
    assert.doesNotMatch(JSON.stringify(wire), /Private destination fixture|Входит в заказ|Курьером Ozon|149 ₽|Доставка и возврат/);
  }
});

test('opt-in Market pickup joins the split ruble fee without copying the delivery block', async () => {
  for (const [option, expected] of [[marketPickup, {date: '5 янв', fee: 0}],
    ['6 янв., постамат\n149 ₽', {date: '6 янв', fee: 149}]]) {
    const root = deliveryNode(`${marketHeading}\n${privateCaption}\n${option}\nБыстрый возврат`);
    const {item, wire} = await observeProduct({store: 'yandex_market', roots: [root]});
    assert.deepEqual(item.pickup, expected);
    assert.deepEqual(wire.pickup, expected);
    assert.doesNotMatch(JSON.stringify(wire), /Private destination fixture|по клику|пункт выдачи|постамат|Быстрый возврат|Доставка Маркета/);
  }
});

test('Ozon ignores lookalike text outside the native widget and rejects hidden or incomplete options', async () => {
  const outside = 'Доставка и возврат\nПункты выдачи и постаматы\nЗавтра, 30 декабря\nВходит в заказ';
  const invalid = [{hidden: true}, {method: 'Курьером Ozon'}, {date: 'Завтра'}, {date: ''}, {fee: ''},
    {fee: 'Неизвестно'}, {fee: '0'}, {fee: 'от 0 ₽'}, {extra: 'Только по подписке'}, {duplicate: true}];
  for (const roots of [[], ...invalid.map(settings => [ozonDelivery(settings)]), [ozonDelivery(), ozonDelivery()]]) {
    const {item, wire} = await observeProduct({roots, outside});
    assert.equal(item.pickup, null);
    assert.equal(wire.pickup, null);
  }
});

test('Market does not use courier pricing, unknown pickup costs, or lookalikes outside delivery', async () => {
  const complete = `${marketHeading}\n${marketPickup}`;
  const invalid = ['5 янв, пункт выдачи', '5 янв, пункт выдачи\n0', '5 янв, пункт выдачи\nУточняется',
    '5 янв, пункт выдачи\n0 ₽ при подписке', 'Завтра, пункт выдачи\n0 ₽', `${marketPickup}\n${marketPickup}`];
  for (const roots of [[], [deliveryNode(complete, {}, true)], [deliveryNode(marketHeading)],
    ...invalid.map(text => [deliveryNode(`${marketHeading}\n${text}`)]), [deliveryNode(complete), deliveryNode(complete)]]) {
    const {item, wire} = await observeProduct({store: 'yandex_market', roots, outside: complete});
    assert.equal(item.pickup, null);
    assert.equal(wire.pickup, null);
  }
});

test('pickup is not read or returned without both boolean flags, or for unsupported stores', async () => {
  for (const opts of [{options: {unified: true}}, {options: {pickup_summary: true}},
    {options: {unified: true, pickup_summary: 'true'}}, {store: 'lamoda', url: 'https://www.lamoda.ru/p/mp002x/fixture/'}]) {
    const {item, wire, deliveryReads} = await observeProduct({roots: [ozonDelivery()], ...opts});
    assert.equal(Object.hasOwn(item, 'pickup'), false);
    assert.equal(Object.hasOwn(wire, 'pickup'), false);
    assert.equal(deliveryReads, 0);
  }
});

test('relay validation does not pass through arbitrary pickup fields or coercible fees', async () => {
  const page = {...frame, url: product};
  for (const [pickup, expected] of [
    [{date: '30 декабря', fee: 0, address: privateCaption}, {date: '30 декабря', fee: 0}],
    [{date: privateCaption, fee: 0}, null],
    [{date: '30 декабря', fee: '0'}, null],
  ]) {
    const cdp = fixture({frames: [page, page], value: {page_url: product, items: [row], pickup}});
    const data = await runRequest(cdp, {operation: 'product', url: product, unified: true, pickup_summary: true});
    assert.deepEqual(data.items[0].pickup, expected);
  }
});

async function readProductRow(fields, options = {}, store = 'ozon', url = product) {
  const page = {...frame, url};
  const cdp = fixture({frames: [page, page], value: {page_url: url, items: [{...row, url, ...fields}]}});
  const data = await runRequest(cdp, {operation: 'product', store, url, unified: true, ...options});
  return data.items[0];
}

const visiblePrice = text => ({text, source: 'visible_dom'});
const blackVariant = {id: 'black', label: 'Чёрный', color: 'Чёрный', size: null, source: 'visible_dom'};

test('comparison preserves manufacturer code case and flags unbound piece counts', async () => {
  for (const count of ['1', '10', '2 шт.']) {
    const {variant_evidence: variant} = await readProductRow({characteristics: [
      {name: 'Артикул производителя', value: 'AB12'},
      {name: 'Количество штук в упаковке', value: count},
    ]});
    assert.equal(variant.article, 'AB12');
    assert.equal(variant.conflicts.includes('pack'), count !== '1');
  }
});

test('unified product reads expose observed, unknown, and conflicting variant dimensions', async () => {
  const fields = {
    name: 'Смартфон Fixture', selected_variant: blackVariant,
    characteristics: [{name: 'Цвет', value: 'Белый'}, {name: 'Внутренняя память', value: '128 ГБ'}],
  };
  const item = await readProductRow(fields);
  assert.equal(item.variant_evidence.product_type, 'смартфон');
  assert.equal(item.variant_evidence.storage_gb, 128);
  assert.equal(item.variant_evidence.model, null);
  assert.equal(item.variant_evidence.color, null);
  assert.ok(item.variant_evidence.unknown.includes('model'));
  assert.ok(item.variant_evidence.unknown.includes('color'));
  assert.deepEqual(item.variant_evidence.conflicts, ['color']);
  assert.equal(Object.hasOwn(item, 'delivery'), false);

  const legacy = await readProductRow(fields, {unified: false});
  assert.equal(Object.hasOwn(legacy, 'variant_evidence'), false);
  assert.equal(Object.hasOwn(legacy, 'comparison_price_rub'), false);
});

test('unified product comparison price uses only the selected payment class', async () => {
  const fields = {price_candidates: [visiblePrice('900 ₽ с Ozon картой 1200 ₽ без Ozon карты'),
    visiblePrice('850 ₽ по промокоду'), visiblePrice('800 ₽ по подписке')]};
  for (const [options, expected] of [[{}, 1200], [{payment: 'ordinary'}, 1200], [{payment: 'store_card'}, 900],
    [{payment: 'wallet'}, null], [{payment: 'promo'}, 850], [{payment: 'subscription'}, 800]]) {
    const item = await readProductRow(fields, options);
    assert.equal(item.comparison_price_rub, expected);
    assert.equal(item.standard_visible_price_rub, 1200);
  }
  const wallet = await readProductRow({price_candidates: [visiblePrice('990 ₽ с WB кошельком')]},
    {payment: 'wallet'}, 'wildberries', 'https://www.wildberries.ru/catalog/123/detail.aspx');
  assert.equal(wallet.comparison_price_rub, 990);
  assert.equal(wallet.standard_visible_price_rub, null);

  const cdp = fixture();
  await assert.rejects(runRequest(cdp, {operation: 'product', url: product, unified: true, payment: 'installment'}),
    /INVALID_ARGUMENTS/);
  assert.equal(cdp.calls.length, 0);
});

test('product comparison price refuses ambiguous captions and amounts not bound to the selected variant', async () => {
  for (const fields of [
    {price_candidates: [...row.price_candidates, visiblePrice('1000–2000 ₽')]},
    {selected_variant: blackVariant},
    {selected_variant: blackVariant, price_variant_id: 'black',
      price_candidates: [...row.price_candidates, visiblePrice('900 ₽ с Ozon картой')]},
  ]) {
    const item = await readProductRow(fields);
    assert.equal(item.standard_visible_price_rub, 3990);
    assert.equal(item.comparison_price_rub, null);
  }
  const bound = await readProductRow({selected_variant: blackVariant, price_variant_id: 'black'});
  assert.equal(bound.comparison_price_rub, 3990);
  const conflict = await readProductRow({price_candidates: [...row.price_candidates, visiblePrice('4000 ₽ без карты')]});
  assert.equal(conflict.comparison_price_rub, null);
});

test('a visible product price cannot be compared while the page variant selection is unresolved', async () => {
  const {item} = await observeProduct({options: {unified: true}, productNodes: {
    '[data-widget="webAspects"] [data-testid="product-variants"]': [deliveryNode('Unselected size')],
    '[data-widget="webPrice"]': [deliveryNode('3990 ₽ без карты')],
  }});
  assert.equal(item.standard_visible_price_rub, 3990);
  assert.equal(item.comparison_price_rub, null);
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
    {kind: 'installment'}, {condition_text: 'неподтверждённое условие'}, {source: 'json_ld'}, {currency: 'USD'}]) assert.equal(admits(change), false);
  assert.equal(withinBudget({prices: [price, {...price, amount: 3900}]}, 4000), false);
  const explicit = {source: 'visible_dom', currency: 'RUB', kind: 'regular', amount: 4000};
  for (const condition_text of ['без карты', 'без Ozon карты'])
    assert.equal(withinBudget({prices: [{...explicit, condition_text}]}, 4000), true);
});

test('AliExpress waits for the price widget after the title without another navigation', async () => {
  const url = 'https://aliexpress.ru/item/1005001234567890.html';
  const page = {...frame, url};
  const rows = [{name: row.name, url}, {...row, url}];
  const cdp = fixture({frames: Array(4).fill(page), value: () => ({page_url: url, items: [rows.shift()]})});
  const data = await runRequest(cdp, {operation: 'product', unified: true, store: 'aliexpress', url});
  assert.equal(data.items[0].price_text, row.price_text);
  assert.equal(cdp.calls.filter(c => c.method === 'Page.navigate').length, 1);
});

test('AliExpress reuses only an explicitly observed listing-bound variant route', async () => {
  const url = 'https://aliexpress.ru/item/1005001234567890.html';
  const navigation = `${url}?sku_id=12345`;
  const page = {...frame, url: navigation};
  const cdp = fixture({frames: [page, page], value: {page_url: navigation, items: [{...row, url}]}});
  const data = await runRequest(cdp, {operation: 'product', unified: true, store: 'aliexpress', url, navigation_url: navigation});
  assert.equal(data.items[0].url, url);
  assert.equal(cdp.calls.find(call => call.method === 'Page.navigate').params.url, navigation);
  await assert.rejects(runRequest(cdp, {operation: 'product', store: 'aliexpress', url,
    navigation_url: `${navigation}&sku_id=2`}), /INVALID_ARGUMENTS/);
});

function manyStoreFixture(pages) {
  const tabs = new Map();
  let serial = 0;
  return {
    calls: [],
    async request(method, params, sessionId) {
      this.calls.push({method, params, sessionId});
      if (method === 'Target.createTarget') return {targetId: `owned-${++serial}`};
      if (method === 'Target.attachToTarget') return {sessionId: params.targetId};
      if (method === 'Page.navigate') {
        tabs.set(sessionId, pages[params.url]);
        return {loaderId: 'document-1'};
      }
      if (method === 'Page.getFrameTree') return {frameTree: {frame: {...frame, url: tabs.get(sessionId).page_url}}};
      if (method === 'Page.createIsolatedWorld') return {executionContextId: 7};
      if (method === 'Runtime.evaluate') return {result: {value: tabs.get(sessionId)}};
      if (method === 'Target.closeTarget') return {success: tabs.delete(params.targetId)};
      assert.fail(method);
    },
  };
}

test('cross-store snapshot filters, deduplicates same SKUs without merging stores, and reports partial failure', async () => {
  const wb = 'https://www.wildberries.ru/catalog/123/detail.aspx';
  const ali = 'https://aliexpress.ru/item/1005001234567890.html';
  const unknown = 'https://www.wildberries.ru/catalog/124/detail.aspx';
  const ozSearch = searchURL('ozon', 'beacon'), wbSearch = searchURL('wildberries', 'beacon');
  const aliSearch = searchURL('aliexpress', 'beacon'), lmSearch = searchURL('lamoda', 'beacon');
  const wbPrice = {text: '2 990 ₽', source: 'visible_dom'};
  const measured = (url, value, n) => ({url, rating: {value}, review_count: n});
  const pages = {
    [ozSearch]: {page_url: ozSearch, items: [row, {...row, url: 'https://ozon.ru/product/same-123/'}],
      ratings: [measured(product, 4.8, 10)]},
    [wbSearch]: {page_url: wbSearch,
      items: [{...row, url: wb, price_candidates: [wbPrice]}, {...row, url: unknown, price_candidates: []}],
      ratings: [measured(wb, 4.2, 200), measured(unknown, 5, 500)]},
    [lmSearch]: {page_url: lmSearch, error: 'CHALLENGE_REQUIRED'},
    [aliSearch]: {page_url: aliSearch, items: [{...row, url: ali, price_candidates: [wbPrice], navigation_url: `${ali}?sku_id=123`}],
      ratings: [measured(ali, 4.9, null)]},
  };
  const cdp = manyStoreFixture(pages);
  const data = await runRequest(cdp, {operation: 'search_many', query: 'beacon',
    stores: ['ozon', 'wildberries', 'lamoda', 'aliexpress'], sort: 'popularity_desc', max_price: 4000, min_rating: 4,
    load_more: false});
  assert.deepEqual(data.items.map(item => [item.store, item.url]), [['wildberries', wb], ['ozon', product], ['aliexpress', ali]]);
  assert.equal(data._navigation[ali], `${ali}?sku_id=123`);
  assert.equal(data.stores.find(item => item.store === 'lamoda').error, 'CHALLENGE_REQUIRED');
  assert.equal(data.complete, false);
  assert.equal(cdp.calls.filter(call => call.method === 'Page.navigate').length, 4);
  assert.equal(cdp.calls.filter(call => call.method === 'Target.closeTarget').length, 4);
});

test('bounded loading only captures new validated items on the original document', async () => {
  const wb = 'https://www.wildberries.ru/catalog/123/detail.aspx';
  const next = 'https://www.wildberries.ru/catalog/124/detail.aspx';
  const url = searchURL('wildberries', 'beacon');
  const bound = {...frame, url};
  let reads = 0;
  const cdp = fixture({frames: Array(6).fill(bound), value: () => {
    reads++;
    if (reads === 2) return {attempted: true};
    return {page_url: url, items: [{...row, url: wb}, ...(reads >= 3 ? [{...row, url: next}] : [])], tail_url: wb};
  }});
  const data = await readOwnedTab(cdp, url, 'catalog', 60, {store: 'wildberries', unified: true, loadMore: true});
  assert.equal(data.loading, 'new_items_observed');
  assert.deepEqual(data.items.map(item => item.url), [wb, next]);
  assert.equal(cdp.calls.filter(call => call.method === 'Page.navigate').length, 1);
});

test('reviews have to belong to the observed product and strip reviewer identifiers and media', async () => {
  const url = 'https://aliexpress.ru/item/1005001234567890.html';
  const route = url.slice(0, -'.html'.length) + '/reviews';
  const page = {...frame, url: `${route}?sku_id=123`};
  const value = {page_url: page.url, product_url: url, reviews: [{review_id: 'id-for-dedup', text: 'Public review',
    rating: 5, author: 'Private fixture value', image_urls: ['https://ae01.alicdn.com/fixture.jpg']}]};
  const cdp = fixture({frames: [page, page], value});
  const data = await runRequest(cdp, {operation: 'reviews', store: 'aliexpress', url, limit: 1});
  assert.deepEqual(data.reviews, [{text: 'Public review', rating: 5, date_text: null, variant_text: null,
    scope: 'unknown', purchase_verified: false}]);
  const other = fixture({frames: [page, page], value: {...value, product_url: 'https://aliexpress.ru/item/1005001234567891.html'}});
  await assert.rejects(runRequest(other, {operation: 'reviews', store: 'aliexpress', url, limit: 1}), /PAGE_CHANGED/);
});

test('portable GTIN evidence requires a valid check digit and normalizes leading zeros', () => {
  const evidence = identityEvidence({gtins: ['4006381333931', '04006381333931', '4006381333932', '00000000', 4006381333931],
    brand: 'Fixture', mpn: 'AX-7'});
  assert.deepEqual(evidence.gtins, ['04006381333931']);
  assert.equal(evidence.mpn, 'AX-7');
});

test('search budgets and ascending price compare only the selected payment class', async () => {
  const url = searchURL('ozon', 'beacon');
  const other = 'https://www.ozon.ru/product/other-456/';
  const candidate = text => ({text, source: 'visible_dom'});
  const cdp = manyStoreFixture({[url]: {page_url: url, items: [
    {...row, price_candidates: [candidate('800 ₽ по подписке'), candidate('900 ₽ с Ozon картой'), candidate('1200 ₽ без Ozon карты')]},
    {...row, url: other, price_candidates: [candidate('700 ₽')]},
  ]}});
  const search = {operation: 'search_many', query: 'beacon', stores: ['ozon'], sort: 'price_asc', max_price: 1000, load_more: false};
  const ordinary = await runRequest(cdp, search);
  assert.deepEqual(ordinary.items.map(item => [item.url, item.comparison_price_rub]), [[other, 700]]);
  const subscription = await runRequest(cdp, {...search, payment: 'subscription'});
  assert.deepEqual(subscription.items.map(item => [item.url, item.comparison_price_rub]), [[product, 800]]);
});

test('explicit Ozon loading activates only the owned tab and reads new items on the same document', async () => {
  let reads = 0;
  const next = 'https://www.ozon.ru/product/next-124/';
  const cdp = fixture({frames: Array(9).fill(frame), value: () => {
    reads++;
    if (reads === 3) return {attempted: true, outcome: 'dispatched', page_url: target};
    return {...result, search_navigation: {tail_sku: '123', document_visibility: reads === 1 ? 'hidden' : 'visible'},
      items: reads < 4 ? [row] : [row, {...row, url: next}]};
  }});
  const data = await readOwnedTab(cdp, target, 'catalog', 60, {unified: true, loadMore: true});
  assert.deepEqual(data.items.map(item => item.url), [product, next]);
  assert.deepEqual(cdp.calls.filter(call => call.method === 'Target.activateTarget').map(call => call.params), [{targetId: 'owned'}]);
});

test('photos fetch only deduplicated allowlisted bytes from the exact product gallery', async t => {
  const photo = 'https://ir.ozone.ru/fixture.jpg';
  const page = {...frame, url: product};
  const cdp = fixture({frames: [page, page], value: {page_url: product,
    items: [{...row, image_urls: [photo, photo, 'https://elsewhere.example/not-allowed.jpg']}] }});
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(Uint8Array.of(255, 216, 255, 217), {headers: {'content-type': 'image/jpeg'}}));
  const data = await runRequest(cdp, {operation: 'photos', unified: true, store: 'ozon', url: product, limit: 4});
  assert.deepEqual(data.images, [{type: 'image', data: '/9j/2Q==', mimeType: 'image/jpeg'}]);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, photo);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
});
