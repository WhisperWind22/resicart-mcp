import assert from 'node:assert/strict';
import test from 'node:test';
import {searchURL} from '../extensions/resicart-browser-mcp/schema.mjs';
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
