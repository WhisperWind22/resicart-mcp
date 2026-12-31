import assert from 'node:assert/strict';
import test from 'node:test';
import {searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';
import {BrowserAdapter} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {MCP} from '../extensions/resicart-browser-mcp/protocol.mjs';
import { GROCERY_STORES } from '../extensions/resicart-browser-mcp/grocery-stores.mjs';

const examples = {
  vkusvill: {
    products: ['https://vkusvill.ru/goods/moloko-2-36296/'],
    catalogs: ['/goods/', '/goods/molochnye-produkty-yaytso/moloko-slivki-sgushchyenka'],
    search: 'https://vkusvill.ru/search?q=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/card/', '/personal/orders/', '/goods/moloko-2-36296/reviews/'],
  },
  perekrestok: {
    products: [
      'https://perekrestok.ru/product/moloko-detskoe-ultrapasterizovannoe-3-2-sarafanovo--3645807',
      'https://www.perekrestok.ru/cat/114/p/moloko-domik-v-derevne-pasterizovannoe-2-5-1-4l-3467790',
    ],
    catalogs: ['/catalog/moloko--268C62126', '/cat/c/114/moloko', '/cat/mc/113/moloko-syr-ajca', '/cat/search?search=молоко'],
    search: 'https://www.perekrestok.ru/search?text=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/cat/search/orders', '/cat/b/10310/prostokvasino/cart', '/cat/114/p/moloko-domik-v-derevne-pasterizovannoe-2-5-1-4l-3467790/reviews'],
  },
  pyaterochka: {
    products: ['https://5ka.ru/product/moloko-krasnaya-tsena-1-5-bzmzh-970ml--2111189'],
    catalogs: ['/catalog/moloko--251C51947/', '/tags/moloko-2-litra'],
    search: 'https://5ka.ru/search/?text=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/catalog/orders', '/search/orders', '/product/moloko-krasnaya-tsena-1-5-bzmzh-970ml--2111189/reviews'],
  },
  magnit: {
    products: ['https://magnit.ru/product/1000143306-domik_v_derevne_moloko_past_2_5_1_4l_pl_but_vbd_6'],
    catalogs: ['/catalog', '/catalog/64039-testmmmoloko_i_slivki'],
    search: 'https://magnit.ru/search?term=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/magnit-id/anti-fraud', '/catalog/orders', '/product/edit/1000143306'],
  },
  kuper: {
    products: [
      'https://kuper.ru/products/245938-moloko-0-5-ul-trapasterizovannoe-1-l-parmalat-bzmzh-ba4e418',
      'https://kuper.ru/svoyakopeika/moloko-2-5-ul-trapasterizovannoe-1-l-bol-shaya-kruzhka-e46b4c3',
      'https://kuper.ru/metro/moloko-pasterizovannoe-prostokvashino-3-4-4-5-bzmzh-ohlazhdennoe-930-ml',
    ],
    catalogs: ['/categories/moloko', '/categories/moloko/sf/moloko-obezzhirennoye', '/metro/c/moloko-sir-yajtsa-rastitelnie-produkti-5e3add5/moloko-ff6a59e'],
    search: 'https://web.kuper.ru/multisearch?q=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/transfer/to_b2b', '/unknown-retailer/moloko-2-5-e46b4c3', '/metro/my-account', '/metro/checkout', '/categories/moloko/orders'],
  },
  lenta: {
    products: ['https://lenta.com/product/moloko-bezlaktoznoe-upast-18-bez-zmzh-rossiya-950g-721842/'],
    catalogs: ['/catalog/', '/catalog/moloko-128', '/search/молоко/'],
    search: 'https://lenta.com/search/%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE/',
    rejected: ['/my-account/notification/', '/basket/', '/search/молоко/orders', '/search/молоко%2Forders/', '/search/молоко%5Corders/'],
  },
  auchan: {
    products: ['https://auchan.ru/product/moloko-bezlakt-3-2-1l-mol-mir/'],
    catalogs: ['/catalog/moloko-syr-yayca/', '/catalog/moloko-syr-yayca/moloko-slivki-molochnye-kokteyli-i-sguschennoe-moloko/moloko/f/zhirnost=3-2/'],
    search: 'https://www.auchan.ru/search/?query=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE&correction=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/brands/account/', '/catalog/moloko-syr-yayca/f/zhirnost=3-2/checkout/', '/product/moloko-bezlakt-3-2-1l-mol-mir/reviews/'],
  },
  metro: {
    products: ['https://online.metro-cc.ru/products/moloko-parmalat-protein-ultrapasterizovannoe-bezlaktoznoe-18-500ml'],
    catalogs: ['/category/molochnye-prodkuty-syry-i-yayca', '/category/rybnye/ikra', '/dynamic/moloko-500-ml-28409'],
    search: 'https://online.metro-cc.ru/search?q=%D0%BC%D0%BE%D0%BB%D0%BE%D0%BA%D0%BE',
    rejected: ['/b2bexpress', '/dynamic/cart', '/products/moloko-parmalat-protein-ultrapasterizovannoe-bezlaktoznoe-18-500ml/reviews/'],
  },
};

for (const [id, fixture] of Object.entries(examples)) {
  test(`${id}: public product, catalog and search routes are distinct from personal routes`, () => {
    const config = GROCERY_STORES[id];
    for (const raw of fixture.products) {
      const url = new URL(raw);
      assert.ok(config.hosts.includes(url.hostname), raw);
      assert.match(decodeURI(url.pathname), config.product, raw);
      assert.doesNotMatch(url.pathname, config.catalog, raw);
      assert.doesNotMatch(decodeURI(url.pathname) + '/reviews', config.product, raw);
    }

    for (const raw of fixture.catalogs) {
      const url = new URL(raw, config.root);
      assert.match(url.pathname, config.catalog, raw);
      assert.doesNotMatch(decodeURI(url.pathname), config.product, raw);
    }

    const query = 'молоко';
    const search = new URL(searchURL(id, query));
    assert.equal(search.href, fixture.search);
    assert.match(search.pathname, config.catalog);
    assert.doesNotMatch(decodeURI(search.pathname), config.product);

    const root = new URL(config.root);
    assert.equal(search.origin, root.origin);
    assert.ok(config.hosts.includes(root.hostname));
    assert.ok(!config.hosts.includes(`${root.hostname}.example.test`));

    for (const path of ['/account', '/cart', '/checkout', '/orders', '/address', ...fixture.rejected]) {
      const { pathname } = new URL(path, config.root);
      assert.doesNotMatch(pathname, config.catalog, path);
      assert.doesNotMatch(decodeURI(pathname), config.product, path);
    }
  });
}

function adapterFixture(stores) {
  const tabs = new Map();
  let observe, now = 0;
  const api = {
    extension: {inIncognitoContext: false},
    permissions: {contains: async () => true},
    tabs: {
      create: async options => {
        const tab = {id: tabs.size + 1, status: 'complete', incognito: false, ...options};
        tabs.set(tab.id, tab);
        return {...tab};
      },
      get: async id => ({...tabs.get(id)}),
      update: async (id, options) => ({...Object.assign(tabs.get(id), options)}),
    },
    scripting: {
      executeScript: async ({target, args: [{kind}]}) => {
        const url = tabs.get(target.tabId).url;
        return [{frameId: 0, documentId: url, result: {page_url: url, items: observe(kind, url)}}];
      },
    },
  };
  return {
    adapter: new BrowserAdapter(api, stores, {clock: () => now, sleep: async ms => { now += ms; }}),
    rows: items => { observe = () => items; },
    observe: reader => { observe = reader; },
    advance: ms => { now += ms; },
  };
}

function card(url, amount, name = 'Молоко 1 л') {
  const price_text = `${amount} ₽`;
  return {url, name, price_text, price_source: 'visible_dom', price_candidates: [{text: price_text, source: 'visible_dom'}]};
}

test('loose produce estimate stays separate from a purchasable pack and respects price conditions', async () => {
  const {adapter, rows} = adapterFixture(['vkusvill']);
  const mcp = new MCP(adapter);
  const loose = (sku, price_text, name='Морковь мытая') => ({
    url:`https://vkusvill.ru/goods/carrot-${sku}/`, name, price_text, price_source:'visible_dom',
    price_candidates:[{text:price_text,source:'visible_dom'}],
  });
  const search = async (amount, rules) => {
    const line = {query:'морковь',need:{amount,unit:'g'},...(rules?{rules}:{})};
    const response = await mcp.handle({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'search_grocery_list',arguments:{store:'vkusvill',lines:[line]}}});
    return response.result.structuredContent.lines[0];
  };
  const offers = [loose(401,'68,01 ₽ /кг'),loose(402,'45 ₽ /кг по карте'),loose(403,'30 ₽ /кг','Морковь ~600 г'),
    loose(406,'29 ₽ /кг','Морковь ~600 граммов')];
  rows(offers);
  const result = await search(500);
  assert.equal(result.cheapest,null);
  assert.equal(result.weight_estimate.estimated_minor,3401);
  assert.equal(result.weight_estimate.applied,false);
  assert.equal((await search(500,{brands:['Неизвестно']})).weight_estimate,undefined);
  rows([...offers,card('https://vkusvill.ru/goods/carrot-404/',98,'Морковь мытая, 600 г')]);
  const both = await search(500);
  assert.equal(both.cheapest.goods_minor,9800);
  assert.equal(both.weight_estimate.per_kg_minor,6801);
  rows([loose(405,'100000000 ₽ /кг')]);
  assert.equal((await search(10000000)).weight_estimate,undefined);
});

test('a search limit is applied before matching; original rank survives filtering', async () => {
  const {adapter, rows} = adapterFixture(['vkusvill']);
  rows([card('https://vkusvill.ru/goods/milk-101/',10,'Шоколад молочный, 1 л'),
    card('https://vkusvill.ru/goods/milk-102/',99),card('https://vkusvill.ru/goods/milk-103/',5)]);
  const r=await new MCP(adapter).handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'search_grocery_list',
    arguments:{store:'vkusvill',search_limit:2,lines:[{query:'молоко',need:{amount:1,unit:'pcs'}}]}}});
  const line=r.result.structuredContent.lines[0];
  assert.equal(line.scanned,2);
  assert.equal(line.cheapest.goods_minor,9900);
  assert.equal(line.candidates[0].rank,2);
});

test('a failed middle catalog does not replace earlier offers or drop the next grocery search', async () => {
  const {adapter, observe} = adapterFixture(['vkusvill']);
  observe((kind, url) => {
    const q = new URL(url).searchParams.get('q');
    if (q === 'молоко') return [card('https://vkusvill.ru/goods/milk-121/', 96)];
    if (q === 'хлопья овсяные') return [
      card('https://vkusvill.ru/goods/mask-551/', 10, 'Овсяные хлопья для лица 500 г'),
      card('https://vkusvill.ru/goods/oats-552/', 65, 'Хлопья овсяные, 400 г'),
    ];
    return [];
  });
  const lines = [
    {query:'молоко', need:{amount:2000, unit:'ml'}},
    {query:'несуществующий товар', need:{amount:1, unit:'pcs'}},
    {query:'хлопья овсяные', need:{amount:500, unit:'g'}},
  ];
  const reply = await new MCP(adapter).handle({jsonrpc:'2.0', id:1, method:'tools/call',
    params:{name:'search_grocery_list', arguments:{store:'vkusvill', lines}}});
  const result = reply.result.structuredContent;
  assert.equal(result.lines[0].cheapest.goods_minor, 19200);
  assert.equal(result.lines[1].reason, 'catalog_not_ready');
  assert.equal(result.lines[2].cheapest.goods_minor, 13000);
  assert.equal(result.lines[2].matched, 1);
});

test('aborting after the DOM read cannot replace an earlier grocery price or repopulate a closed adapter', async () => {
  for (const mode of ['cancel', 'cursor', 'close']) {
    const {adapter, rows} = adapterFixture(['magnit']);
    const [url, other] = [1, 2].map(n => `https://magnit.ru/product/${n}-milk`);
    const args = {store: 'magnit', query: 'milk', limit: 1};
    rows([card(url, 89), card(other, 105)]);
    const first = await adapter.execute('search_browser_products', args);
    if (mode === 'cursor') args.cursor = first.next_cursor;
    const controller = new AbortController();
    const {tabs, scripting} = adapter.api;
    const read = scripting.executeScript, get = tabs.get;
    rows([card(url, 1), card(other, 1)]);
    scripting.executeScript = async request => {
      const result = await read(request);
      tabs.get = async id => {
        if (mode === 'close') adapter.close();
        else controller.abort();
        return get(id);
      };
      return result;
    };
    await assert.rejects(adapter.execute('search_browser_products', args, {signal: controller.signal}), /STOPPED/);
    const key = `magnit|${url}`;
    assert.equal(adapter.groceryOffers.get(key)?.price_text, mode === 'close' ? undefined : '89 ₽');
    assert.equal(adapter.refs.has(key), mode !== 'close');
  }
});

test('only guest grocery stores keep validated public offer snapshots', async () => {
  const {adapter, rows} = adapterFixture(Object.keys(examples));
  for (const [store, {products: [url]}] of Object.entries(examples)) {
    const row = card(`${url}?marker=private`, 89);
    row.price_candidates = [
      {text: '89 ₽', source: 'visible_dom', private: true},
      {text: '1 ₽', source: 'private'},
      {text: '2 ₽\u0000', source: 'visible_dom'},
    ];
    rows([{name: 'Некорректный адрес', url: new URL('/account', url).href}, {...row, description: 'Not an offer field'}]);
    const result = await adapter.execute('search_browser_products', {store, query: 'молоко'});
    assert.equal(result.items[0].url, url);
  }
  assert.deepEqual(adapter.groceryOffers, new Map(['vkusvill', 'magnit', 'lenta', 'auchan', 'metro'].map(store => [
    `${store}|${examples[store].products[0]}`,
    {
      name: 'Молоко 1 л', pack: {unit: 'ml', amount: 1000},
      price_text: '89 ₽',
      prices: [{amount: 89, currency: 'RUB', kind: 'unknown', condition_text: null, unit: null, source: 'visible_dom'}],
    },
  ])));
  adapter.close();
  assert.equal(adapter.groceryOffers.size, 0);
});

test('a changed grocery price expires the cursor and old quotes until an explicit new search', async () => {
  const {adapter, rows} = adapterFixture(['magnit']);
  const [one, two, three] = [1, 2, 3].map(n => `https://magnit.ru/product/${n}-moloko`);
  const args = {store: 'magnit', query: 'молоко', limit: 1};
  rows([card(one, 89), card(two, 90)]);
  const first = await adapter.execute('search_browser_products', args);
  const key = `magnit|${one}`;
  rows([{url: one, name: 'Молоко без цены'}, card(two, 109), card(three, 119)]);
  await assert.rejects(adapter.execute('search_browser_products', {...args, cursor: first.next_cursor}), /SEARCH_CURSOR_EXPIRED/);
  assert.throws(() => adapter.resolveProduct('magnit', two), /PRODUCT_REFERENCE_EXPIRED/);
  assert.equal(adapter.groceryOffers.has(key), false);
  assert.equal(adapter.groceryOffers.has(`magnit|${three}`), false);
  const fresh = await adapter.execute('search_browser_products', args);
  const second = await adapter.execute('search_browser_products', {...args, cursor: fresh.next_cursor});
  assert.equal(second.items[0].price_text, '109 ₽');
  assert.deepEqual(adapter.groceryOffers.get(key), {name: 'Молоко без цены', price_text: null, prices: []});
  assert.equal(adapter.groceryOffers.get(`magnit|${two}`).prices[0].amount, 109);
  assert.equal(adapter.groceryOffers.get(`magnit|${three}`).prices[0].amount, 119);
  assert.equal(adapter.resolveProduct('magnit', three), three);
});

test('catalog and a partial PDP comparison replace offers without sharing returned price objects', async () => {
  const {adapter, rows, observe} = adapterFixture(['magnit']);
  const [one, two] = [1, 2].map(n => `https://magnit.ru/product/${n}-moloko`);
  const key = url => `magnit|${url}`;
  const store = 'magnit';
  rows([card(one, 89), card(two, 99)]);
  await adapter.execute('search_browser_products', {store, query: 'молоко'});
  rows([card(one, 109), card(two, 119)]);
  const catalog = await adapter.execute('read_browser_catalog', {store});
  catalog.items[0].prices[0].amount = 1;
  catalog.items[0].prices.push({amount: 2});
  assert.deepEqual(adapter.groceryOffers.get(key(one)).prices.map(price => price.amount), [109]);

  observe((kind, url) => kind === 'product' && url === one
    ? [{url: one, name: 'Молоко другого объёма', price_text: 'x'.repeat(181)}]
    : [card(one, 3)]);
  const partial = await adapter.execute('compare_browser_products', {store, urls: [one, two]});
  assert.deepEqual(partial.items.map(item => item.url), [one]);
  assert.deepEqual(partial.errors.map(({url, error}) => ({url, error})), [{url: two, error: 'PAGE_CHANGED'}]);
  assert.deepEqual(adapter.groceryOffers.get(key(one)), {name: 'Молоко другого объёма', price_text: null, prices: []});
  assert.equal(adapter.groceryOffers.get(key(two)).prices[0].amount, 119);
});

test('grocery offer snapshots leave with evicted and expired product references', async () => {
  const {adapter, rows, advance} = adapterFixture(['magnit']);
  const store = 'magnit';
  const url = n => `https://magnit.ru/product/${n}-moloko`;
  const key = n => `${store}|${url(n)}`;
  rows([card(url(1), 89)]);
  await adapter.execute('search_browser_products', {store, query: 'молоко'});
  for (let start = 2; start <= 482; start += 30) {
    advance(1);
    rows(Array.from({length: 30}, (_, i) => card(url(start + i), 99)));
    await adapter.execute('read_browser_catalog', {store, limit: 30});
  }
  assert.equal(adapter.groceryOffers.has(key(1)), false);
  await assert.rejects(adapter.execute('get_browser_product', {store, url: url(1)}), /PRODUCT_REFERENCE_EXPIRED/);
  assert.equal(adapter.groceryOffers.get(key(511)).prices[0].amount, 99);

  advance(600000);
  rows([card(url(512), 109)]);
  await adapter.execute('read_browser_catalog', {store});
  assert.deepEqual([...adapter.groceryOffers.keys()], [key(512)]);
  advance(600000);
  await assert.rejects(adapter.execute('get_browser_product', {store, url: url(512)}), /PRODUCT_REFERENCE_EXPIRED/);
  assert.equal(adapter.groceryOffers.has(key(512)), false);
});
