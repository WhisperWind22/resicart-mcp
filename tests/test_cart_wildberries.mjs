import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {cartPage} from '../scripts/cart-wildberries.mjs';

const origin = 'https://www.wildberries.ru';
const id = '37360121';
const cartArgs = {kind: 'cart', id, action: 'read'};
const productArgs = {kind: 'product', id, action: 'read'};
const expected = {id, variant: '', price: 1234, title: 'Тестовый товар'};
const source = `(${cartPage.toString()})(args)`;

function node({text = '', selectors = [], children = [], attrs = {}, visible = true, queries = {}} = {}) {
  return {
    localName: 'div', innerText: text, textContent: text, attrs, children, visible, queries, selectors,
    isConnected: true, disabled: false, blocked: false, busy: false, clicks: 0,
    rect: {left: 20, top: 20, right: 40, bottom: 40},
    get childElementCount() { return this.children.length; },
    get firstElementChild() { return this.children[0] ?? null; },
    querySelectorAll(selector) { return this.queries[selector] ?? []; },
    checkVisibility() { return this.visible; },
    getClientRects() { return this.visible ? [this.rect] : []; },
    getBoundingClientRect() { return this.rect; },
    getAttribute(name) { return this.attrs[name] ?? null; },
    getAttributeNames() { return Object.keys(this.attrs); },
    matches(selector) {
      if (selector === ':disabled, [data-disabled]:not([data-disabled="false"])') {
        return this.disabled || 'data-disabled' in this.attrs && this.attrs['data-disabled'] !== 'false';
      }
      return this.selectors.includes(selector);
    },
    closest(selector) {
      if (selector === '[aria-busy="true"]') return this.busy ? this : null;
      if (selector === '[inert], [aria-disabled="true"]') return this.blocked ? this : null;
      return null;
    },
    contains(candidate) { return this === candidate || this.children.some(child => child.contains(candidate)); },
    click() { this.clicks++; },
  };
}

function page(path, queries, hit = null) {
  const document = {
    readyState: 'complete',
    documentElement: {clientWidth: 300, clientHeight: 200},
    querySelectorAll: selector => queries[selector] ?? [],
    elementFromPoint: () => document.hit,
    hit,
  };
  const location = {href: origin + path};
  return {
    document, location,
    run(args) {
      const result = runInNewContext(source, {document, location, args});
      return result === null ? null : structuredClone(result);
    },
  };
}

const busySelector = '[aria-busy="true"], .loader, .lazy-loader, [class*="skeleton" i]';
const addSelector = '[data-testid="add-to-basket-button"]';
const priceSelector = '[data-testid="product-price-final"]';

function productPage() {
  const label = node({text: 'Добавить в корзину'});
  const add = node({text: label.innerText, attrs: {'aria-label': label.innerText}, selectors: ['button[type="button"]'], children: [label]});
  const article = node({text: id});
  const title = node({text: '  Тестовый\nтовар '});
  const variants = node();
  const price = node({text: '1\u202f234\u00a0₽', selectors: ['ins']});
  const buyNow = node({text: 'Купить сейчас'});
  const unrelatedAdd = node({text: label.innerText});
  const root = node({attrs: {'data-testid': id}, queries: {
    '[data-testid="cardId"]': [article],
    '[class*="productHeaderWrap--"] h2': [title],
    '[class*="sizesAndColors--"]': [variants],
    [addSelector]: [add],
    [priceSelector]: [price],
    'button': [buyNow, add],
  }});
  return {...page(`/catalog/${id}/detail.aspx`, {'main .product-page': [root], [addSelector]: [unrelatedAdd, add]}, label),
    root, add, buyNow, unrelatedAdd, article, title, variants, price};
}

function emptyCartPage() {
  const heading = node({text: 'В корзине пока пусто'});
  const empty = node({children: [heading], queries: {h1: [heading]}});
  const shell = node({selectors: ['.emptyBasket'], children: [node({children: [empty]})]});
  const recommendation = node({selectors: ['.basket-page__recommend'], children: [node({text: 'В корзину'})]});
  const content = node({children: [shell, recommendation], queries: {'.basket-page__basket-empty.basket-empty': [empty]}});
  const loader = node({selectors: ['.loader'], visible: false});
  const basket = node({selectors: ['.j-b-lk-basket.basket-page--redesign.desktop'], children: [content, loader], queries: {[busySelector]: [loader]}});
  return {...page('/lk/basket', {'main .basket-page': [basket]}), basket, content, empty, heading, loader, recommendation};
}

const counterInputSelector = '.mo-input-count__control input, input.mo-input-count__control';
const rowSelector = '.j-b-basket-item';
const checkboxSelector = 'input[type="checkbox"], [role="checkbox"]';

function stockRow(rowId, qty, {variant = '', selected = null} = {}) {
  const plus = node({selectors: ['button[type="button"]']});
  const minus = node({selectors: ['button[type="button"]']});
  const input = Object.assign(node({attrs: {value: String(qty)}}), {value: String(qty)});
  const counter = node({queries: {
    [counterInputSelector]: [input], '.mo-input-count__action_end': [plus], '.mo-input-count__action_start': [minus],
  }});
  const link = Object.assign(node(), {href: `${origin}/catalog/${rowId}/detail.aspx${variant ? `?size=${variant}` : ''}`});
  const checkbox = Object.assign(node({selectors: ['input[type="checkbox"]']}), {checked: selected, indeterminate: false});
  const row = node({selectors: [rowSelector], queries: {
    'a[class*="goodInfoTitle--"][href]': [link], '.mo-input-count': [counter], [checkboxSelector]: selected === null ? [] : [checkbox],
  }});
  return {row, plus, minus, input, link, checkbox, snapshot: {id: rowId, qty, selected, variant}};
}

function filledCartPage(first = stockRow(id, 1), second = stockRow('1234', 4, {variant: '123456', selected: false})) {
  const rows = [first.row, second.row];
  const list = node({selectors: ['[class*="basketItemsInStockList--"]'], children: [...rows]});
  const stock = node({children: [list]});
  const header = node({queries: {'h3[class*="basketHeader--"]': [node()]}});
  const stockSection = node({children: [header, stock]});
  stock.parentElement = stockSection;
  const unavailable = node({children: [node()]});
  const form = node({children: [stockSection, unavailable]});
  const content = node({children: [form], queries: {'.j-basket-container': [stock], '[class*="basketFormContent--"]': [form]}});
  const basket = node({selectors: ['.j-b-lk-basket.basket-page--redesign.desktop'], children: [content], queries: {
    '.j-basket-section-not-available': [unavailable], [rowSelector]: rows,
  }});
  return {...page('/lk/basket', {'main .basket-page': [basket]}, first.plus),
    first, second, basket, list, unavailable, expected: {rows: [first.snapshot, second.snapshot]}};
}

function addUnavailable(f, outId, variant) {
  const spec = stockRow(outId, 1, {variant});
  spec.row.selectors = ['[class*="listItemWrap--"]'];
  delete spec.row.queries['.mo-input-count'];
  const list = node({selectors: ['[class*="basketItemsOutOfStockList--"]'], children: [spec.row]});
  const header = node({selectors: ['[class*="sectionHeader--"]']});
  const section = node({selectors: ['[class*="basketSection--"]'], children: [header, list]});
  f.unavailable.children = [node({selectors: ['[class*="basketListUnavailable--"]'], children: [section]})];
  f.unavailable.queries['[class*="listItemWrap--"]'] = [spec.row];
  f.expected.rows.push({id: outId, qty: null, selected: null, variant, unavailable: true});
  return {spec, list};
}

test('includes settled unavailable rows without inventing their quantity or selection', () => {
  const f = filledCartPage();
  addUnavailable(f, '5678', '234567');
  assert.deepEqual(f.run(cartArgs), f.expected);
  assert.equal(f.run({...cartArgs, id: '5678', action: 'increment', expected: f.expected}), null);
  assert.equal(f.run({...cartArgs, action: 'increment', expected: {rows: f.expected.rows.slice(0, 2)}}), null);
  assert.equal(f.first.plus.clicks, 0);
  assert.deepEqual(f.run({...cartArgs, action: 'increment', expected: f.expected}), {clicked: true});
  assert.equal(f.first.plus.clicks, 1);
});

test('refuses unknown unavailable items and cross-section target ambiguity', () => {
  const unknown = filledCartPage();
  addUnavailable(unknown, '5678', '234567').list.children.push(node());
  assert.equal(unknown.run(cartArgs), null);
  const duplicate = filledCartPage();
  addUnavailable(duplicate, duplicate.second.snapshot.id, duplicate.second.snapshot.variant);
  assert.equal(duplicate.run(cartArgs), null);
  const ambiguous = filledCartPage(stockRow(id, 1, {variant: '101'}));
  addUnavailable(ambiguous, id, '102');
  assert.deepEqual(ambiguous.run(cartArgs), ambiguous.expected);
  assert.equal(ambiguous.run({...cartArgs, action: 'increment', expected: ambiguous.expected}), null);
  assert.equal(ambiguous.first.plus.clicks, 0);
});

test('reads all stock rows regardless of selection and whether increment is enabled', () => {
  const f = filledCartPage();
  f.first.plus.attrs['data-disabled'] = 'true';
  assert.deepEqual(f.run(cartArgs), f.expected);
  assert.equal(f.run({...cartArgs, action: 'increment', expected: f.expected}), null);
  assert.equal(f.first.plus.clicks, 0);
  assert.equal(f.second.plus.clicks, 0);
});

test('rejects incomplete stock snapshots and nontechnical variants', () => {
  const changes = [
    f => { f.list.children.pop(); },
    f => { f.second.row.visible = false; },
    f => { f.unavailable.children = []; },
    f => { f.unavailable.children = [node({children: [node({attrs: {'aria-hidden': 'true', class: 'lazy-loader'}})]})]; },
    f => { f.basket.queries['.basket-empty, [aria-expanded="false"][aria-controls], [class*="pagination" i], [class*="loadMore" i], [class*="virtualList" i]'] = [node()]; },
    f => { f.second.input.value = '3'; },
    f => { f.second.input.value = f.second.input.attrs.value = '9007199254740992'; },
    f => { f.second.row.attrs['data-chrt-id'] = 'arbitrary-user-token'; },
    f => { f.second.row.attrs['data-offer-id'] = '9999'; },
    f => { f.first.link.href += '?size=123&other=456'; },
    f => { f.first.link.href += '?size=private-token'; },
    f => { f.first.link.href = f.first.link.href.replace(origin, `${origin}.invalid`); },
  ];
  for (const change of changes) {
    const f = filledCartPage();
    change(f);
    assert.equal(f.run(cartArgs), null);
    assert.equal(f.run({...cartArgs, action: 'increment', expected: f.expected}), null);
    assert.equal(f.first.plus.clicks, 0);
  }
});

test('rejects duplicate row identities and never increments an ambiguous article', () => {
  const duplicate = filledCartPage(stockRow(id, 1), stockRow(id, 2));
  assert.equal(duplicate.run(cartArgs), null);
  const unidentified = filledCartPage(stockRow(id, 1), stockRow(id, 2, {variant: '101'}));
  assert.equal(unidentified.run(cartArgs), null);
  const f = filledCartPage(stockRow(id, 1, {variant: '101'}), stockRow(id, 2, {variant: '102'}));
  assert.deepEqual(f.run(cartArgs), f.expected);
  assert.equal(f.run({...cartArgs, action: 'increment', expected: f.expected}), null);
  assert.equal(f.first.plus.clicks, 0);
  assert.equal(f.second.plus.clicks, 0);
});

test('increments only the identified row and only after matching every row in order', () => {
  const f = filledCartPage();
  const args = {...cartArgs, action: 'increment'};
  const [first, second] = f.expected.rows;
  for (const rows of [[first], [second, first], [first, {...second, selected: true}], [first, {...second, qty: 5}]]) {
    assert.equal(f.run({...args, expected: {rows}}), null);
  }
  assert.equal(f.run({...args, id: '9999', expected: f.expected}), null);
  f.document.hit = f.second.plus;
  assert.equal(f.run({...args, expected: f.expected}), null);
  assert.equal(f.first.plus.clicks, 0);
  f.document.hit = f.first.plus;
  assert.deepEqual(f.run({...args, expected: f.expected}), {clicked: true});
  assert.equal(f.first.plus.clicks, 1);
  assert.equal(f.first.minus.clicks, 0);
  assert.equal(f.second.plus.clicks, 0);
  assert.equal(f.second.checkbox.clicks, 0);
});

test('reads the explicitly empty cart but not recommendations as cart rows', () => {
  const fixture = emptyCartPage();
  assert.deepEqual(fixture.run(cartArgs), {rows: []});
  assert.equal(fixture.run({...cartArgs, action: 'increment', expected: {rows: []}}), null);
  assert.equal(fixture.recommendation.children[0].clicks, 0);
});

test('refuses unknown, partially loaded, hidden and contradictory basket layouts', () => {
  const changes = [
    f => { f.content.children[0] = node(); },
    f => { f.content.children.push(node()); },
    f => { f.heading.innerText = 'Корзина'; },
    f => { f.empty.visible = false; },
    f => { f.loader.visible = true; },
    f => { f.basket.busy = true; },
    f => { f.document.readyState = 'interactive'; },
    f => { f.location.href += '/'; },
    f => { f.location.href = 'https://wildberries.ru/lk/basket'; },
  ];
  for (const change of changes) {
    const fixture = emptyCartPage();
    change(fixture);
    assert.equal(fixture.run(cartArgs), null);
  }
});

test('reads the isolated exact product, normalizes rubles and bounds the title', () => {
  const f = productPage();
  assert.deepEqual(f.run(productArgs), expected);
  f.title.innerText = `${'x'.repeat(159)}🧪suffix`;
  f.price.innerText = '1 23 ₽';
  assert.deepEqual(f.run(productArgs), {...expected, price: null, title: 'x'.repeat(159)});
  assert.equal(f.add.clicks, 0);
});

test('refuses stale article, wrong route, ambiguous variants, price and add button', () => {
  const changes = [
    f => { f.article.innerText = '1234'; },
    f => { f.root.attrs['data-testid'] = '1234'; },
    f => { f.location.href = f.location.href.replace(id, '1234'); },
    f => { f.location.href += '?size=123'; },
    f => { f.location.href = f.location.href.replace('www.wildberries.ru', 'www.wildberries.ru.invalid'); },
    f => { f.variants.children.push(node()); },
    f => { f.variants.textContent = '42'; },
    f => { f.variants.visible = false; },
    f => { f.root.queries[addSelector].push(f.unrelatedAdd); },
    f => { f.root.queries[priceSelector].push(f.price); },
    f => { f.root.queries[busySelector] = [node()]; },
    f => { f.add.attrs['aria-label'] = 'Купить сейчас'; },
    f => { f.add.selectors = []; },
    f => { f.add.disabled = true; },
    f => { f.add.blocked = true; },
  ];
  for (const change of changes) {
    const fixture = productPage();
    change(fixture);
    assert.equal(fixture.run(productArgs), null);
    assert.equal(fixture.run({...productArgs, action: 'add', expected}), null);
    assert.equal(fixture.add.clicks, 0);
  }
});

test('requires the exact expected JSON snapshot, without executing getters', () => {
  const f = productPage();
  const guarded = {id, variant: '', price: 1234, get title() { assert.fail('getter was invoked'); }};
  for (const snapshot of [undefined, null, {...expected, price: 1233}, {...expected, extra: true},
    {id, price: 1234, variant: '', title: expected.title}, guarded,
    {...expected, toJSON() { assert.fail('toJSON was called'); }}]) {
    assert.equal(f.run({...productArgs, action: 'add', expected: snapshot}), null);
  }
  assert.equal(f.add.clicks, 0);
  assert.equal(f.run({kind: 'product', id, get action() { assert.fail('getter was invoked'); }}), null);
  for (const invalid of [null, {kind: 'product', id: `${id}\n`, action: 'read'},
    {...productArgs, id: Number(id)}, {...productArgs, action: 'increment'}, {...cartArgs, action: 'add'}]) {
    assert.equal(f.run(invalid), null);
  }
});

test('performs one click only with a matching live unobstructed button', () => {
  const f = productPage();
  const args = {...productArgs, action: 'add', expected};
  const label = f.add.children[0];
  f.document.hit = f.buyNow;
  assert.equal(f.run(args), null);
  f.document.hit = label;
  const oldRect = f.add.rect;
  f.add.rect = {left: 20, right: 40, top: 300, bottom: 320};
  assert.equal(f.run(args), null);
  f.add.rect = oldRect;
  assert.equal(f.add.clicks, 0);
  assert.deepEqual(f.run(args), {clicked: true});
  assert.equal(f.add.clicks, 1);
  assert.equal(f.buyNow.clicks, 0);
  assert.equal(f.unrelatedAdd.clicks, 0);
});
