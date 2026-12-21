import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
import {catalogURL, productIdentity, productURL, samePageURL, searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';

const store = 'yandex_market';
const origin = 'https://market.yandex.ru';
const product = origin + '/card/fixture-lamp/103600000001';
const offerMarker = 'fixture_0123456789-xYZ';
const model = origin + '/product--fixture-model/1900000001';
const originPermission = origin + '/*';

function visibleNode(innerText = '', shown = true) {
  return {
    innerText,
    getClientRects: () => shown ? [{width: 80, height: 30}] : [],
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
  };
}

function currentPrice(priceText) {
  return {
    ...visibleNode(priceText),
    nodeType: 1,
    childNodes: [{nodeType: 3, textContent: priceText}],
  };
}

function priceArea(price) {
  const oldPrice = {...visibleNode('2 990 ₽'), nodeType: 1, matches: selector => selector.includes('snippet-price-old')};
  const area = {
    ...visibleNode(price.innerText),
    childNodes: [oldPrice, price],
    querySelectorAll: selector => selector.includes('snippet-price-current') ? [price] : [],
    querySelector: selector => area.querySelectorAll(selector)[0] ?? null,
  };
  return area;
}

const galleryImage = 'https://avatars.mds.yandex.net/get-mpic/fixture/orig';

function catalogLink(href, name, priceText, shown = true, imageHref = href) {
  const title = visibleNode(name);
  const price = currentPrice(priceText);
  const link = {...visibleNode(name, shown), href, title: name, querySelector: selector => selector.includes('snippet-title') ? title : null};
  const image = {...visibleNode(), src: galleryImage + '?fixture=discard'};
  const gallery = {...visibleNode(), href: imageHref, querySelector: selector => selector === 'img' ? image : null};
  const priceZone = priceArea(price);
  const card = {
    ...visibleNode(name, shown),
    querySelector: selector => card.querySelectorAll(selector)[0] ?? null,
    querySelectorAll: selector => {
      if (selector.includes('snippet-link') && selector.includes('snippet-title')) return [title];
      if (selector.includes('snippet-link') || selector === 'a[href]') return [link];
      if (selector.includes('galleryLink')) return [gallery];
      if (selector.includes('snippet-price-current')) return [price];
      if (selector.includes('data-zone-name="price"')) return [priceZone];
      return [];
    },
  };
  title.closest = selector => selector.includes('snippet-link') ? link : null;
  link.closest = selector => selector.includes('productSnippet') ? card : null;
  return {card, link};
}

function merchantDocument(url) {
  const observed = new URL(url);
  url = observed.origin + observed.pathname;
  const isCard = [product, model].includes(url);
  const cards = [
    catalogLink(product + '?cpc=fixture-tracking', 'Fixture lamp', '1 490 ₽'),
    catalogLink(model, 'Fixture model', '700 ₽', true, product),
    catalogLink(origin + '/card/fixture-hidden/103600000002', 'Hidden fixture', '900 ₽', false),
    catalogLink(origin + '/card/fixture-encoded/%31', 'Encoded identity fixture', '900 ₽'),
    catalogLink(origin + '/my/orders', 'Private order fixture', '123 ₽'),
    catalogLink('https://market.yandex.ru.evil.test/card/fixture/103600000001', 'External fixture', '123 ₽'),
  ];
  const outsideResults = catalogLink(origin + '/card/recommendation/103600000003', 'Recommendation fixture', '100 ₽');
  const headline = visibleNode(url === model ? 'Fixture model details' : 'Fixture lamp details');
  const nativePrice = url === product ? currentPrice('1 490 ₽') : null;
  const nativePriceZone = nativePrice ? priceArea(nativePrice) : null;
  const productRoot = {
    ...visibleNode(),
    querySelector: selector => productRoot.querySelectorAll(selector)[0] ?? null,
    querySelectorAll: selector => {
      if (selector.includes('productCardTitle') || selector === 'h1') return [headline];
      if (nativePrice && selector.includes('data-auto="main"')) {
        return selector.includes('snippet-price-current') ? [nativePrice] : [nativePriceZone];
      }
      return [];
    },
  };
  return {
    ...visibleNode(), readyState: 'complete', title: 'Market fixture', body: visibleNode('Market fixture'),
    querySelectorAll: selector => {
      if (!isCard && selector === 'a[href]') return [...cards, outsideResults].map(({link}) => link);
      if (!isCard && selector.includes('searchOrganic') && selector.includes('productSnippet')) return cards.map(({link}) => link);
      if (isCard && selector === 'h1[data-auto="productCardTitle"]') return [headline];
      if (isCard && selector.includes('product-page') && selector.includes('productCardTitle')) return [headline];
      if (isCard && selector.includes('product-page') && selector.includes('data-auto="main"')) return productRoot.querySelectorAll(selector);
      if (isCard && selector.includes('product-page')) return [productRoot];
      if (isCard && selector.includes('price')) return [currentPrice('100 ₽')];
      if (isCard && selector === 'script[type="application/ld+json"]') return [
        {textContent: JSON.stringify({'@type': 'Product', name: 'Different item', url: url + '8', offers: {price: 10, priceCurrency: 'RUB'}})},
        {textContent: JSON.stringify({'@type': 'Product', name: headline.innerText, url, offers: {price: 790, priceCurrency: 'RUB'}})},
      ];
      return [];
    },
  };
}

function fixture({permission = true, stores = [store], redirect = url => url} = {}) {
  const navigations = [];
  const reads = [];
  let tab;
  let now = 1000;
  const api = {
    extension: {inIncognitoContext: false},
    permissions: {contains: async actual => {
      if (actual.origins[0] === 'https://avatars.mds.yandex.net/*') return false;
      assert.deepEqual(actual, {origins: [originPermission]});
      return permission;
    }},
    tabs: {
      create: async ({url}) => {
        navigations.push(url);
        tab = {id: 1, incognito: false, status: 'complete', url: redirect(url)};
        return {...tab};
      },
      get: async () => ({...tab}),
      update: async (id, {url}) => {
        assert.equal(id, tab.id);
        navigations.push(url);
        tab.url = redirect(url);
        return {...tab};
      },
    },
    scripting: {executeScript: async ({func, args, world}) => {
      assert.equal(world, 'ISOLATED');
      reads.push(args[0].kind);
      const previous = {location: globalThis.location, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle};
      try {
        globalThis.location = {href: tab.url};
        globalThis.document = merchantDocument(tab.url);
        globalThis.getComputedStyle = () => ({display: 'block', visibility: 'visible'});
        return [{frameId: 0, result: func(...args)}];
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete globalThis[name];
          else globalThis[name] = value;
        }
      }
    }},
  };
  const mcp = new MCP(new BrowserAdapter(api, stores, {clock: () => now, sleep: async ms => { now += ms; }}));
  const call = (name, args) => mcp.handle({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}});
  return {call, navigations, reads};
}

test('Market confines search and product navigation to public allowlisted routes', () => {
  const query = 'лампа & retpath=https://example.test/';
  const search = new URL(searchURL(store, query));
  assert.equal(search.origin, origin);
  assert.equal(search.pathname, '/search');
  assert.deepEqual([...search.searchParams], [['text', query]]);
  assert.equal(catalogURL(store, search.href), true);
  assert.equal(catalogURL(store, search.href + '&text=duplicated'), false);
  assert.equal(catalogURL(store, origin + '/my/orders'), false);
  for (const url of [product, model]) assert.equal(productURL(store, url + '?cpc=fixture'), url);
  assert.equal(productIdentity(store, product), '103600000001');
  assert.equal(productIdentity(store, model), 'model-1900000001');
  assert.equal(samePageURL(store, product, product.replace('fixture-lamp', 'updated-lamp')), true);
  assert.equal(samePageURL(store, product, product.replace('000001', '000002')), false);
  assert.equal(samePageURL(store, product, product.replace('/card/fixture-lamp/', '/product--fixture-lamp/')), false);
  assert.equal(samePageURL(store, origin + '/card/fixture/31', origin + '/card/fixture/%31'), false);
  for (const url of [
    product.replace('https:', 'http:'), product.replace(origin, origin + ':444'),
    product.replace(origin, 'https://market.yandex.ru@evil.test'),
    product.replace(origin, 'https://market.yandex.ru.evil.test'),
    product.replace(origin, 'https://lavka.yandex.ru'), product + '#reviews',
    origin + '/my/orders', origin + '/card/fixture/../123', origin + '/card/fixture/%31',
  ]) assert.throws(() => productURL(store, url), /INVALID_ARGUMENTS/, url);
});

test('Market is an optional storefront origin and requires both selection and host permission', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../extensions/resicart-browser-mcp/manifest.json', import.meta.url)));
  assert.ok(manifest.optional_host_permissions.includes(originPermission));
  assert.ok(!manifest.host_permissions.includes(originPermission));
  for (const [options, error] of [[{stores: ['lavka']}, 'STORE_NOT_CONNECTED'], [{permission: false}, 'STORE_PERMISSION_REQUIRED']]) {
    const {call, navigations, reads} = fixture(options);
    const response = await call('search_browser_products', {store, query: 'lamp'});
    assert.equal(response.result.structuredContent.error, error);
    assert.deepEqual(navigations, []);
    assert.deepEqual(reads, []);
  }
});

test('Market search, loaded catalog and product share safe read-only MCP routes', async () => {
  const {call, navigations, reads} = fixture();
  const beforeSearch = await call('get_browser_product', {store, url: product});
  assert.equal(beforeSearch.result.structuredContent.error, 'PRODUCT_REFERENCE_EXPIRED');
  assert.deepEqual(navigations, []);
  assert.deepEqual(reads, []);

  const searched = await call('search_browser_products', {store, query: 'lamp', detail: 'full'});
  assert.equal(searched.result.isError, false, JSON.stringify(searched.result));
  const {items, complete, address_verified} = searched.result.structuredContent;
  assert.deepEqual(items.map(({url, name, price_text}) => [url, name, price_text]), [
    [product, 'Fixture lamp', '1 490 ₽'], [model, 'Fixture model', '700 ₽'],
  ]);
  assert.equal(complete, false);
  assert.equal(address_verified, false);
  assert.equal(items[0].available, null);
  assert.equal(items[0].price_verified, false);
  assert.equal(items[0].image_url, galleryImage);
  assert.equal(items[1].image_url, null);

  const loaded = await call('read_browser_catalog', {store});
  assert.equal(loaded.result.isError, false, JSON.stringify(loaded.result));
  assert.deepEqual(navigations, [searchURL(store, 'lamp')]);

  const detail = await call('get_browser_product', {store, url: product, detail: 'full'});
  assert.equal(detail.result.isError, false, JSON.stringify(detail.result));
  const [item] = detail.result.structuredContent.items;
  assert.equal(item.url, product);
  assert.equal(item.name, 'Fixture lamp details');
  assert.equal(item.price_text, '1 490 ₽');
  assert.equal(item.price_source, 'visible_dom');
  assert.equal(item.available, null);
  assert.equal(detail.result.structuredContent.address_verified, false);

  const legacy = await call('get_browser_product', {store, url: model, detail: 'full'});
  assert.equal(legacy.result.isError, false, JSON.stringify(legacy.result));
  assert.equal(legacy.result.structuredContent.items[0].price_text, '790 RUB');
  assert.equal(legacy.result.structuredContent.items[0].price_source, 'json_ld');

  const denied = await call('set_browser_delivery_address', {store, address: 'Fixture address'});
  assert.equal(denied.error.code, -32602);
  assert.deepEqual(navigations, [searchURL(store, 'lamp'), product, model]);
  assert.deepEqual([...new Set(reads)], ['catalog', 'product']);
});

test('Market search pauses on a storefront challenge without a second navigation', async () => {
  const {call, reads, navigations} = fixture({redirect: () => origin + '/showcaptcha'});
  for (const query of ['lamp', 'other lamp']) {
    const response = await call('search_browser_products', {store, query});
    assert.equal(response.result.structuredContent.error, 'CHALLENGE_REQUIRED');
  }
  assert.deepEqual(navigations, [searchURL(store, 'lamp')]);
  assert.deepEqual(reads, []);
});

test('Market accepts a search redirect that appends rs to the unchanged query', async () => {
  const query = 'кабель usb-c';
  const expected = searchURL(store, query);
  const redirected = expected + '&rs=eJx-fixture%2C%2C';
  const {call, navigations, reads} = fixture({redirect: () => redirected});
  const result = await call('search_browser_products', {store, query});
  assert.equal(result.result.isError, false, JSON.stringify(result.result.structuredContent));
  assert.deepEqual(navigations, [expected]);
  assert.ok(reads.length > 0 && reads.every(kind => kind === 'catalog'));
});

test('Market refuses rs redirects that change the query, origin, path or result parameters', async () => {
  const query = 'lamp';
  const expected = searchURL(store, query);
  const redirect = expected + '&rs=eJx-fixture';
  for (const url of [
    redirect.replace('text=lamp', 'text=other'), redirect + '&text=lamp',
    redirect + '&rs=second', redirect + '&page=2', redirect + '&sort=price',
    expected + '&rs=', expected + '&rs=%0A', expected + '&rs=has%20space', expected + '&rs=' + 'x'.repeat(4097),
    redirect.replace('/search?', '/category/fixture?'), redirect + '#results',
    redirect.replace(origin, 'https://market.yandex.ru.evil.test'),
  ]) {
    assert.equal(samePageURL(store, expected, url), false, url.slice(0, 140));
  }
  const {call, reads} = fixture({redirect: () => redirect + '&page=2'});
  const result = await call('search_browser_products', {store, query});
  assert.equal(result.result.structuredContent.error, 'PAGE_CHANGED');
  assert.deepEqual(reads, []);
});

test('Market reads the same product when a bare card selects its default offer', async () => {
  const marked = product + '?do-waremd5=' + offerMarker;
  const {call, navigations, reads} = fixture({redirect: url => url === product ? marked : url});
  assert.equal((await call('search_browser_products', {store, query: 'lamp'})).result.isError, false);
  const card = await call('get_browser_product', {store, url: product, detail: 'full'});
  assert.equal(card.result.isError, false, JSON.stringify(card.result.structuredContent));
  assert.equal(card.result.structuredContent.items[0].url, product);
  assert.ok(reads.includes('product'));
  assert.deepEqual(navigations, [searchURL(store, 'lamp'), product]);
  const directOffer = await call('get_browser_product', {store, url: marked});
  assert.equal(directOffer.result.structuredContent.error, 'INVALID_ARGUMENTS');
});

test('Market card redirect cannot replace the product or add offer selection parameters', () => {
  const marked = product + '?do-waremd5=' + offerMarker;
  for (const url of [
    marked.replace('103600000001', '103600000009'),
    marked.replace('/card/fixture-lamp/', '/product--fixture-lamp/'),
    marked.replace(origin, 'https://market.yandex.ru.evil.test'),
    marked + '&offerId=other', marked + '&do-waremd5=' + offerMarker, marked + '#sale',
    product + '?do-waremd5=short', product + '?do-waremd5=' + 'a'.repeat(23),
  ]) assert.equal(samePageURL(store, product, url), false, url);
});
