import test from 'node:test';
import assert from 'node:assert/strict';
import {RETAIL_STORES} from '../extensions/resicart-browser-mcp/retail-stores.mjs';

const fixtures = {
  dns: {
    search: 'https://www.dns-shop.ru/search/?q=ноутбук',
    products: [
      'https://www.dns-shop.ru/product/49172afd28f9ed20/1000-gb-25-sata-nakopitel-samsung-870-evo-mz-77e1t0bw/',
      'https://www.dns-shop.ru/product/9e6ead551871ed20',
    ],
    catalogs: ['/catalog/8a9ddfba20724e77/ssd-nakopiteli/'],
    rejected: ['/product/characteristics/184d257ee33aed20/500-gb-ssd/', '/product/9e6ead551871ed20/account', '/catalog/settings', '/order/checkout/'],
  },
  citilink: {
    search: 'https://www.citilink.ru/search/?text=ssd',
    products: ['https://www.citilink.ru/product/nakopitel-ssd-kingston-pcie-4-0-x4-1tb-snv3s-1000g-nv3-m-2-2280-2054925/'],
    catalogs: ['/catalog/ssd-nakopiteli/'],
    rejected: ['/profile/wishlist/', '/order/', '/product/not-a-product/otzyvy/'],
  },
  mvideo: {
    search: 'https://www.mvideo.ru/search?q=монитор 32 4K 144Гц',
    products: ['https://www.mvideo.ru/products/401079629'],
    catalogs: ['/catalog/televizory-i-video', '/televizory-i-cifrovoe-tv-1/televizory-65?from=ed', '/tags/smartfony-iphone-15---15-plus'],
    rejected: ['/my-account', '/wish-list', '/products/401079629/shopdirections', '/product-list-page'],
  },
  eldorado: {
    search: 'https://www.eldorado.ru/search?q=Samsung+Galaxy+A56',
    products: [
      'https://eldorado.ru/products/405730703',
      'https://www.eldorado.ru/cat/detail/vosstanovlennyy-smartfon-samsung-galaxy-a54-8-256gb-awesome-violet-otlichnyy',
    ],
    catalogs: ['/catalog/761', '/c/smartfony/tag/apple-iphone-air/'],
    rejected: ['/personal/', '/search/catalog.php', '/cat/detail/account/', '/cat/detail/product/reviews'],
  },
  lemanapro: {
    search: 'https://lemanapro.ru/search/?q=шуруповерт',
    products: [
      'https://lemanapro.ru/product/kraska-dlya-sten-i-potolkov-teks-profi-moyushchayasya-glubokomatovaya-cvet-belyy-baza-a-9-l-88243182/',
      'https://spb.lemanapro.ru/product/kraska-interernaya-prestizh-matovaya-belaya-baza-a-9-l-92950240/',
    ],
    catalogs: ['/catalogue/kraski-dlya-sten-i-potolkov/vodostoykie'],
    rejected: ['/cabinet/orders/', '/product/kraska-interernyaya-linnimax-litex-7-91793678/otzyvy/', '/product/artikul-12/'],
  },
  petrovich: {
    search: 'https://petrovich.ru/search/?q=цемент',
    products: ['https://petrovich.ru/product/853478/', 'https://moscow.petrovich.ru/product/1130647/'],
    catalogs: ['/catalog/12111/'],
    rejected: ['/loyalties/club/', '/catalog/history/', '/product/853478/analogs/'],
  },
  vseinstrumenti: {
    search: 'https://www.vseinstrumenti.ru/search/?what=дрель',
    products: ['https://www.vseinstrumenti.ru/product/udarnaya-drel-makita-hp1640-60650/'],
    catalogs: ['/category/udarnye-dreli-13/', '/category/perforatory-32/bosch-3/', '/tag-page/udarnye-dreli-professionalnye-19682'],
    rejected: ['/personal/', '/category/udarnye-dreli-13/orders/', '/product/udarnaya-drel-makita-hp1640-60650/reviews/'],
  },
};

const privateOrUnrelated = ['/account/', '/login/', '/cart/', '/checkout/', '/api/search/', '/search/history/'];

for (const [id, {search, products, catalogs, rejected}] of Object.entries(fixtures)) {
  test(`${id}: only public search, catalog and product routes qualify`, () => {
    const config = RETAIL_STORES[id];
    const expected = new URL(search);
    const generated = new URL(config.search, config.root);
    for (const value of expected.searchParams.values()) {
      generated.searchParams.set(config.query, value);
    }
    expected.search = expected.searchParams.toString();
    assert.equal(generated.href, expected.href);

    for (const value of [generated, ...catalogs]) {
      const {pathname} = new URL(value, config.root);
      assert.match(pathname, config.catalog);
      assert.doesNotMatch(decodeURI(pathname), config.product);
    }
    for (const value of products) {
      const {hostname, pathname} = new URL(value);
      assert.ok(config.hosts.includes(hostname), hostname);
      assert.match(decodeURI(pathname), config.product);
      assert.doesNotMatch(pathname, config.catalog);
      for (const suffix of ['/reviews', '%2Faccount', '%0A']) {
        assert.doesNotMatch(decodeURI(pathname.replace(/\/$/, '') + suffix), config.product);
      }
    }
    for (const pathname of [...privateOrUnrelated, ...rejected]) {
      assert.doesNotMatch(pathname, config.catalog);
      assert.doesNotMatch(decodeURI(pathname), config.product);
    }
  });
}
