import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {cartPage} from '../scripts/cart-yandex_market.mjs';

const origin = 'https://market.yandex.ru';
const cartURL = `${origin}/my/cart`;
const id = '102946157238';
const offerId = 'test_ware-A';
const cardURL = `${origin}/card/example/${id}`;
const script = new vm.Script(`(${cartPage.toString()})(args)`);
const style = {visibility: 'visible', opacity: '1', contentVisibility: 'visible', display: 'block', pointerEvents: 'auto'};
const viewportRect = {top: 10, bottom: 20, left: 10, right: 20};

// Minimal DOM tree for the native selector subset used by the adapter. A
// missing selector feature throws rather than pretending that nothing matched.
class Element {
  children = [];
  parentElement = null;
  isConnected = true;
  rect = viewportRect;
  style = {...style};
  checked = false;
  indeterminate = false;
  clicks = 0;
  constructor(tag, attrs = {}, value = '') {
    this.tag = tag;
    this.attrs = {...attrs};
    this.value = value;
  }
  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
    return children.at(-1);
  }
  get textContent() { return this.value + this.children.map(child => child.textContent).join(''); }
  get href() { return this.getAttribute('href'); }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  matches(selector) {
    return selector.split(',').some(part => {
      const tag = /^[a-z][a-z0-9-]*/i.exec(part)?.[0];
      if (tag && this.tag !== tag) return false;
      let tail = part.slice(tag?.length ?? 0);
      if (tail === ':disabled') return this.hasAttribute('disabled');
      while (tail) {
        const match = /^\[([\w-]+)(?:([*]?=)"([^"]*)"( i)?)?\]/.exec(tail);
        if (!match) throw new Error(`Unsupported selector: ${selector}`);
        const [pattern, attr, op, expected, insensitive] = match;
        const actual = this.getAttribute(attr);
        if (actual === null || op === '=' && actual !== expected ||
            op === '*=' && !(insensitive ? actual.toLowerCase() : actual).includes(expected)) return false;
        tail = tail.slice(pattern.length);
      }
      return true;
    });
  }
  closest(selector) {
    for (let e = this; e; e = e.parentElement) if (e.matches(selector)) return e;
    return null;
  }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  contains(node) {
    for (let e = node; e; e = e.parentElement) if (e === this) return true;
    return false;
  }
  getClientRects() { return this.rect ? [this.rect] : []; }
  getBoundingClientRect() { return this.rect; }
  click() { this.clicks++; }
}

const el = (tag, attrs, value) => new Element(tag, attrs, value);
const auto = (tag, name, value) => el(tag, {'data-auto': name}, value);
const zone = (name, attrs) => el('div', {'data-zone-name': name, 'data-baobab-name': name, ...attrs});

function page(href = cartURL) {
  const document = el('html');
  document.readyState = 'complete';
  document.elementFromPoint = () => document.hit;
  const main = document.append(el('main'));
  const context = vm.createContext({document, location: {href}, URL, innerWidth: 100, innerHeight: 100,
    getComputedStyle: node => node.style});
  const run = (kind, action = 'read', options = {}) => {
    context.args = vm.runInContext(`(${JSON.stringify({kind, action, id, ...options})})`, context);
    return JSON.parse(JSON.stringify(script.runInContext(context)));
  };
  return {document, main, context, run};
}

function pdp(href) {
  const fixture = page(href ?? cardURL);
  const {main, document} = fixture;
  const canonical = document.append(el('link', {rel: 'canonical', href: cardURL}));
  const root = main.append(auto('div', 'product-page'));
  const title = root.append(auto('h1', 'productCardTitle', '  Тестовый\u00a0товар  '));
  const offer = root.append(zone('productSnippet', {'data-zone-data': JSON.stringify({wareId: offerId, modelId: 123})}));
  const price = offer.append(auto('span', 'snippet-price-current', '12\u2006345\u2006₽'));
  const actions = offer.append(auto('div', 'default-offer-actions'));
  const buyNow = actions.append(auto('button', 'default-offer-buy-now-button', 'Купить сразу'));
  const button = actions.append(auto('button', 'cartButton', 'В\u00a0корзину'));
  const sticky = root.append(auto('section', 'sticky-offer'));
  const stickyActions = sticky.append(auto('div', 'default-offer-actions'));
  const stickyButton = stickyActions.append(auto('button', 'cartButton', 'В корзину'));
  stickyButton.rect = {top: -20, bottom: -10, left: 10, right: 20};
  const rec = root.append(auto('button', 'cartButton', 'В корзину'));
  document.hit = button;
  return {...fixture, canonical, root, title, offer, price, actions, buyNow, button, stickyButton, rec};
}

function emptyCart(href) {
  const fixture = page(href);
  const marker = fixture.main.append(zone('CartEmpty', {'data-baobab-name': 'emptyCart'}));
  const panel = marker.append(auto('div', 'empty-cart'));
  const title = panel.append(el('h5', {}, 'Корзина пустая'));
  const feed = fixture.main.append(zone('feedbox'));
  feed.append(el('a', {href: cardURL}), auto('button', 'cartButton', 'В корзину'));
  return {...fixture, marker, title};
}

function addRow(list, rowId, token, qty, selected) {
  const row = list.append(auto('article', 'CartItem'));
  const url = `${origin}/card/test/${rowId}?do-waremd5=${token}`;
  const link = row.append(el('a', {href: url}, 'Товар'));
  const controls = row.append(auto('div', 'count-selector'));
  const minus = controls.append(auto('button', 'minus-button', '−'));
  const quantity = controls.append(auto('span', 'count-value', qty));
  const plus = controls.append(auto('button', 'plus-button', '+'));
  const box = selected === null ? null : row.append(el('input', {type: 'checkbox'}));
  if (box) box.checked = selected;
  return {row, link, controls, minus, quantity, plus, box};
}

function fullCart() {
  const fixture = page();
  const list = fixture.main.append(auto('section', 'CartList'));
  const count = list.append(auto('span', 'cart-items-count', '3'));
  const a = addRow(list, id, offerId, '2', true);
  const b = addRow(list, '2222', 'test_ware-B', '1', null);
  fixture.document.hit = a.plus;
  const checkout = fixture.main.append(auto('button', 'checkout', 'Оформить'));
  return {...fixture, list, count, a, b, checkout};
}

const productSnapshot = {id, variant: `wareId:${offerId}`, price: 12345, title: 'Тестовый товар'};
const cartSnapshot = {rows: [
  {id, qty: 2, selected: true, variant: `wareId:${offerId}`},
  {id: '2222', qty: 1, selected: null, variant: 'wareId:test_ware-B'},
]};

test('isolated PDP read and add target only the primary exact offer, once', () => {
  const p = pdp(`${cardURL}?do-waremd5=${offerId}`);
  assert.deepEqual(p.run('product'), productSnapshot);
  assert.equal(p.button.clicks, 0);
  assert.deepEqual(p.run('product', 'add', {expected: productSnapshot}), {clicked: true});
  assert.equal(p.button.clicks, 1);
  for (const button of [p.buyNow, p.stickyButton, p.rec]) assert.equal(button.clicks, 0);
});

test('uses only exact integer rubles, limits title, and requires an offer token', () => {
  const p = pdp();
  p.price.value = '12 345,50 ₽';
  p.title.value = 'Я'.repeat(159) + '💡';
  assert.deepEqual(p.run('product'), {...productSnapshot, price: null, title: 'Я'.repeat(159)});
  p.offer.attrs['data-zone-data'] = '{"wareId":"private@invalid.example"}';
  assert.equal(p.run('product'), null);
  p.offer.attrs['data-zone-data'] = '{"modelId":123}';
  assert.equal(p.run('product'), null);
});

test('a blocking dialog is not a verified empty cart', () => {
  const p = emptyCart();
  p.main.attrs['aria-hidden'] = 'true';
  p.document.append(el('div', {role:'dialog'}));
  assert.deepEqual(p.run('cart'), {blocked:'DIALOG_OPEN'});
  assert.equal(p.run('cart','increment',{expected:{rows:[]}}), null);
});

test('proves empty cart independently from recommendation links and loaders and never offers a mutation', () => {
  const p = emptyCart();
  p.main.append(auto('div', 'rollSkeleton'));
  p.main.querySelector('[data-zone-name="feedbox"]').append(auto('div', 'RecommendationLoader'));
  assert.deepEqual(p.run('cart'), {rows: []});
  assert.equal(p.run('cart', 'increment', {expected: {rows: []}}), null);
  assert.equal(emptyCart(`${cartURL}?mode=other`).run('cart'), null);
  p.main.append(el('a', {href: cardURL}));
  assert.equal(p.run('cart'), null);
  const noProof = emptyCart();
  noProof.title.value = 'Корзина';
  assert.equal(noProof.run('cart'), null);
  const loading = emptyCart();
  loading.marker.append(auto('div', 'rollSkeleton'));
  assert.equal(loading.run('cart'), null);
  const busy = emptyCart();
  busy.main.append(el('div', {'data-auto': 'rollSkeleton', 'aria-busy': 'true'}));
  assert.equal(busy.run('cart'), null);
  assert.equal(page().run('cart'), null);
});

test('nonempty read includes selected and unselected/unknown rows; increment targets only requested row', () => {
  const p = fullCart();
  assert.deepEqual(p.run('cart', 'read', {id: '9999'}), cartSnapshot);
  assert.deepEqual(p.run('cart', 'increment', {expected: cartSnapshot}), {clicked: true});
  assert.equal(p.a.plus.clicks, 1);
  for (const control of [p.b.plus, p.a.minus, p.b.minus, p.a.box, p.checkout]) assert.equal(control.clicks, 0);
  const box = p.b.row.append(el('div', {role: 'checkbox', 'aria-checked': 'false'}));
  assert.deepEqual(p.run('cart').rows[1], {...cartSnapshot.rows[1], selected: false});
  box.attrs['aria-checked'] = 'mixed';
  assert.equal(p.run('cart'), null);
});

test('refuses incomplete, contradictory, loading, or ambiguous cart evidence', () => {
  const failures = [
    p => { p.count.value = '4'; },
    p => { p.a.quantity.value = '02'; },
    p => { p.b.row.style.opacity = '0'; },
    p => { p.main.append(auto('button', 'cart-load-more')); },
    p => { p.a.row.attrs['aria-busy'] = 'true'; },
    p => { p.list.append(auto('div', 'CartSkeleton')); },
    p => { p.main.append(el('a', {href: cardURL})); },
    p => { p.a.row.append(el('a', {href: `${origin}/card/other/1234`})); },
    p => { p.a.link.attrs.href = 'https://example.com/card/test/102946157238?do-waremd5=test_ware-A'; },
    p => { p.a.link.attrs.href = 'https://[/card/test/102946157238'; },
    p => { p.a.link.attrs.href = `${cardURL}?do-waremd5=${offerId}&sku=123`; },
    p => { p.a.link.attrs.href = cardURL; },
    p => { p.a.row.attrs['data-zone-data'] = '{"wareId":"different"}'; },
    p => { p.b.link.attrs.href = `${cardURL}?do-waremd5=${offerId}`; },
  ];
  for (const breakCart of failures) {
    const p = fullCart();
    breakCart(p);
    assert.equal(p.run('cart'), null, breakCart.toString());
    assert.equal(p.run('cart', 'increment', {expected: cartSnapshot}), null);
    assert.equal(p.a.plus.clicks, 0);
  }
  const p = fullCart();
  p.b.link.attrs.href = `${cardURL}?do-waremd5=test_ware-B`;
  const current = p.run('cart');
  assert.deepEqual(current.rows.map(row => row.id), [id, id]);
  assert.equal(p.run('cart', 'increment', {expected: current}), null);
});

test('rejects wrong origin, path, ID, offer and wrong action for each kind', () => {
  for (const href of [
    cardURL.replace('https:', 'http:'), cardURL.replace('.ru', '.ru.example'),
    `${origin}/product--example/${id}`, `${cardURL}/details`, `${cardURL}?do-waremd5=wrong`,
    `${cardURL}?do-waremd5=${offerId}&do-waremd5=${offerId}`, `${cardURL}?sku=123`,
  ]) assert.equal(pdp(href).run('product'), null, href);
  const p = pdp();
  assert.equal(p.run('product', 'read', {id: '123'}), null);
  assert.equal(p.run('product', 'read', {id: Number(id)}), null);
  assert.equal(p.run('product', 'increment'), null);
  assert.equal(fullCart().run('cart', 'add'), null);
  assert.equal(fullCart().run('cart', 'increment', {id: '9999', expected: cartSnapshot}), null);
  p.canonical.attrs.href = `${origin}/card/example/123`;
  assert.equal(p.run('product'), null);
});

test('refuses covered, hidden, disabled, submitting, duplicate or mislabeled controls', () => {
  for (const breakButton of [
    (p, b) => { p.document.hit = p.main; },
    (p, b) => { b.attrs['aria-disabled'] = 'true'; },
    (p, b) => { b.parentElement.attrs.inert = ''; },
    (p, b) => { b.attrs.disabled = ''; },
    (p, b) => { b.style.visibility = 'hidden'; },
    (p, b) => { b.style.pointerEvents = 'none'; },
    (p, b) => { b.form = el('form'); },
    (p, b) => { b.parentElement.append(auto('button', b.attrs['data-auto'], b.value)); },
    (p, b) => { b.attrs['aria-label'] = 'Оформить заказ'; },
  ]) {
    const p = pdp();
    breakButton(p, p.button);
    assert.equal(p.run('product', 'add', {expected: productSnapshot}), null, breakButton.toString());
    assert.equal(p.button.clicks, 0);
    const c = fullCart();
    breakButton(c, c.a.plus);
    assert.equal(c.run('cart', 'increment', {expected: cartSnapshot}), null, breakButton.toString());
    assert.equal(c.a.plus.clicks, 0);
  }
  const p = pdp();
  p.document.readyState = 'interactive';
  assert.equal(p.run('product'), null);
  const c = fullCart();
  c.a.plus.attrs['aria-label'] = 'Увеличить количество';
  c.a.plus.value = '−';
  assert.equal(c.run('cart', 'increment', {expected: cartSnapshot}), null);
  assert.equal(c.a.plus.clicks, 0);
});

test('write refuses stale, reordered, inherited or executable expected data', () => {
  const p = pdp();
  const {title, ...rest} = productSnapshot;
  for (const expected of [undefined, null, {title, ...rest}, {...productSnapshot, price: 999}, {...productSnapshot, extra: 0}]) {
    assert.equal(p.run('product', 'add', {expected}), null);
  }
  p.context.args = vm.runInContext(`({kind:'product',action:'add',id:'${id}',expected:{
    ...${JSON.stringify(rest)}, get title(){throw Error('must not be called');}
  }})`, p.context);
  assert.equal(script.runInContext(p.context), null);
  p.context.args = vm.runInContext(`({kind:'product',action:'add',id:'${id}',expected:
    Object.assign(Object.create({toJSON(){throw Error('must not be called');}}), ${JSON.stringify(productSnapshot)})
  })`, p.context);
  assert.equal(script.runInContext(p.context), null);
  assert.equal(p.button.clicks, 0);
  const c = fullCart();
  assert.equal(c.run('cart', 'increment', {expected: {rows: cartSnapshot.rows.toReversed()}}), null);
  const [first, second] = cartSnapshot.rows;
  assert.equal(c.run('cart', 'increment', {expected: {rows: [first, {...second, qty: 2}]}}), null);
  assert.equal(c.a.plus.clicks, 0);
});
