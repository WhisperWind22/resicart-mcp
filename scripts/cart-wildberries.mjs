// Runs synchronously in an isolated browser world after serialization with toString().
export function cartPage(args) {
  const origin = 'https://www.wildberries.ru';
  const fields = value => {
    if (value === null || typeof value !== 'object') return null;
    try {
      return Object.getOwnPropertyDescriptors(value);
    } catch {
      return null;
    }
  };
  const ownValue = (record, name) => {
    const field = Object.hasOwn(record, name) && record[name];
    return field && Object.hasOwn(field, 'value') ? field.value : undefined;
  };
  const input = fields(args);
  if (!input) return null;
  const kind = ownValue(input, 'kind');
  const id = ownValue(input, 'id');
  const action = ownValue(input, 'action');
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(id)) return null;
  if (kind === 'cart' ? action !== 'read' && action !== 'increment'
    : kind !== 'product' || (action !== 'read' && action !== 'add')) return null;

  const url = kind === 'cart' ? `${origin}/lk/basket` : `${origin}/catalog/${id}/detail.aspx`;
  if (location.href !== url || document.readyState !== 'complete') return null;

  const only = (scope, selector) => {
    const nodes = scope.querySelectorAll(selector);
    return nodes.length === 1 ? nodes[0] : null;
  };
  const shown = node => node?.isConnected && node.checkVisibility({
    opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true,
  }) && node.getClientRects().length > 0;
  const text = node => node.innerText.replace(/\s+/gu, ' ').trim();
  const loading = root => root.closest('[aria-busy="true"]') || Array.from(root.querySelectorAll(
    '[aria-busy="true"], .loader, .lazy-loader, [class*="skeleton" i]',
  )).some(shown);
  const button = node => shown(node) && node.matches('button[type="button"]');
  const enabled = node => !node.matches(':disabled, [data-disabled]:not([data-disabled="false"])') &&
    !node.closest('[inert], [aria-disabled="true"]');

  // Project only plain JSON fields of the same shape into a safe copy. In
  // particular a caller cannot add getters or a toJSON hook to forge consent.
  const mismatch = Symbol();
  const copyExpected = (actual, value) => {
    if (actual === null || typeof actual !== 'object') return actual === value ? value : mismatch;
    const isArray = Array.isArray(actual);
    const record = fields(value);
    if (!record || isArray !== Array.isArray(value)) return mismatch;
    const keys = Reflect.ownKeys(record);
    const length = isArray ? keys.length - 1 : keys.length;
    if (Object.keys(actual).length !== length ||
        (isArray && (keys[length] !== 'length' || ownValue(record, 'length') !== length))) return mismatch;
    const copy = isArray ? [] : Object.create(null);
    for (let i = 0; i < length; i++) {
      const key = keys[i];
      if (!Object.hasOwn(actual, key) || !record[key].enumerable) return mismatch;
      const next = copyExpected(actual[key], ownValue(record, key));
      if (next === mismatch) return mismatch;
      copy[key] = next;
    }
    return copy;
  };
  const click = (control, snapshot) => {
    if (!enabled(control)) return null;
    const expected = copyExpected(snapshot, ownValue(input, 'expected'));
    if (expected === mismatch || JSON.stringify(expected) !== JSON.stringify(snapshot)) return null;
    const rect = control.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, document.documentElement.clientWidth);
    const bottom = Math.min(rect.bottom, document.documentElement.clientHeight);
    if (left >= right || top >= bottom ||
        !control.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) return null;
    control.click();
    return {clicked: true};
  };

  if (kind === 'cart') {
    const basket = only(document, 'main .basket-page');
    if (!shown(basket) || !basket.matches('.j-b-lk-basket.basket-page--redesign.desktop') || loading(basket)) return null;
    const [content, loader, ...other] = basket.children;
    if (!shown(content) || other.length || (loader && !loader.matches('.loader'))) return null;
    const stock = only(content, '.j-basket-container');
    if (!stock) {
      const [emptyShell, ...recommendations] = content.children;
      if (action !== 'read' || !emptyShell?.matches('.emptyBasket') ||
          recommendations.some(node => !node.matches('.basket-page__recommend')) ||
          basket.querySelectorAll('.j-b-basket-item, .j-basket-container, .j-basket-section-not-available').length) return null;
      const empty = only(content, '.basket-page__basket-empty.basket-empty');
      if (!shown(emptyShell) || !shown(empty) || !emptyShell.contains(empty)) return null;
      const heading = only(empty, 'h1');
      return shown(heading) && text(heading) === 'В корзине пока пусто' ? {rows: []} : null;
    }

    // Observed populated React layout: one stock list and a settled
    // unavailable section. Refuse partial and changed layouts.
    const form = only(content, '[class*="basketFormContent--"]');
    const unavailable = only(basket, '.j-basket-section-not-available');
    const stockSection = stock.parentElement;
    if (!shown(form) || !shown(stock) || !unavailable || form.children.length !== 2 ||
        form.children[0] !== stockSection || form.children[1] !== unavailable ||
        stockSection.children.length !== 2 || stockSection.children[1] !== stock ||
        !only(stockSection.children[0], 'h3[class*="basketHeader--"]')) return null;
    // A bare container was observed before the lazy sentinel mounted. Only a
    // resolved section (or a plain empty wrapper) can establish completeness.
    if (unavailable.childElementCount !== 1) return null;
    const wrapper = unavailable.firstElementChild;
    let outOfStock = null;
    if (wrapper.matches('[class*="basketListUnavailable--"]')) {
      const section = wrapper.firstElementChild;
      if (!shown(wrapper) || wrapper.childElementCount !== 1 || !section.matches('[class*="basketSection--"]') ||
          section.childElementCount !== 2 || !section.firstElementChild.matches('[class*="sectionHeader--"]')) return null;
      outOfStock = section.children[1];
      if (!outOfStock.matches('[class*="basketItemsOutOfStockList--"]') || !shown(outOfStock) ||
          !outOfStock.childElementCount ||
          unavailable.querySelectorAll('[class*="listItemWrap--"]').length !== outOfStock.childElementCount) return null;
    } else if (wrapper.localName !== 'div' || wrapper.getAttributeNames().length ||
        wrapper.childElementCount || wrapper.textContent.trim() || unavailable.textContent.trim()) return null;
    const list = stock.firstElementChild;
    if (stock.children.length !== 1 || !list.matches('[class*="basketItemsInStockList--"]') ||
        !shown(list) || !list.children.length ||
        basket.querySelectorAll('.j-b-basket-item').length !== list.children.length ||
        basket.querySelectorAll('.basket-empty, [aria-expanded="false"][aria-controls], [class*="pagination" i], [class*="loadMore" i], [class*="virtualList" i]').length) return null;

    const rows = [];
    const variantsByID = new Map();
    const identify = row => {
      const link = only(row, 'a[class*="goodInfoTitle--"][href]');
      if (!shown(link)) return null;
      const href = link.href;
      const match = /^https:\/\/www\.wildberries\.ru\/catalog\/([1-9][0-9]{0,15})\/detail\.aspx(?:\?size=([1-9][0-9]{0,15}))?$/.exec(href);
      if (!match) return null;
      const rowId = match[1];

      // Do not return basket row IDs. Only explicit numeric article variant IDs
      // are safe to expose; a visible variant UI without one is ambiguous.
      const skuAttrs = ['data-chrt-id', 'data-offer-id', 'data-sku'];
      let variant = match[2] ?? '';
      const carriers = row.querySelectorAll('[data-chrt-id], [data-offer-id], [data-sku]');
      for (const carrier of [row, ...carriers]) {
        for (const name of skuAttrs) {
          const token = carrier.getAttribute(name);
          if (token === null) continue;
          if (!/^[1-9][0-9]{0,15}$/.test(token) || (variant && token !== variant)) return null;
          variant = token;
        }
      }
      if (!variant &&
          row.querySelectorAll('[class*="goodInfoSize--"], [class*="goodInfoColor--"], [class*="goodInfoVariant--"], [data-variant-id]').length) return null;
      const seen = variantsByID.get(rowId);
      if (seen) {
        if (!variant || seen.has('') || seen.has(variant)) return null;
        seen.add(variant);
      } else {
        variantsByID.set(rowId, new Set([variant]));
      }
      return {id: rowId, variant};
    };
    let target = null;
    let matching = 0;
    for (const row of list.children) {
      if (!shown(row) || !row.matches('.j-b-basket-item')) return null;
      const identity = identify(row);
      if (!identity) return null;
      const counter = only(row, '.mo-input-count');
      if (!shown(counter)) return null;
      const quantity = only(counter, '.mo-input-count__control input, input.mo-input-count__control');
      const plus = only(counter, '.mo-input-count__action_end');
      if (!shown(quantity) || !button(plus) || !/^[1-9][0-9]*$/.test(quantity.value) ||
          quantity.value !== quantity.getAttribute('value')) return null;
      const qty = Number(quantity.value);
      if (!Number.isSafeInteger(qty)) return null;

      let selected = null;
      const checks = row.querySelectorAll('input[type="checkbox"], [role="checkbox"]');
      if (checks.length > 1) return null;
      if (checks.length) {
        const checkbox = checks[0];
        if (!shown(checkbox)) return null;
        if (checkbox.matches('input[type="checkbox"]')) {
          if (!checkbox.indeterminate) selected = checkbox.checked;
        } else {
          const state = checkbox.getAttribute('aria-checked');
          if (state === 'true' || state === 'false') selected = state === 'true';
          else if (state !== 'mixed') return null;
        }
      }
      rows.push({id: identity.id, qty, selected, variant: identity.variant});
      if (identity.id === id) {
        matching++;
        target = plus;
      }
    }
    for (const row of outOfStock?.children ?? []) {
      if (!shown(row) || !row.matches('[class*="listItemWrap--"]') || row.querySelectorAll('.mo-input-count').length) return null;
      const identity = identify(row);
      if (!identity || (action === 'increment' && identity.id === id)) return null;
      rows.push({id: identity.id, qty: null, selected: null, variant: identity.variant, unavailable: true});
    }
    const snapshot = {rows};
    if (action === 'read') return snapshot;
    return matching === 1 ? click(target, snapshot) : null;
  }

  const product = only(document, 'main .product-page');
  if (!shown(product) || product.getAttribute('data-testid') !== id || loading(product)) return null;
  const article = only(product, '[data-testid="cardId"]');
  const titleNode = only(product, '[class*="productHeaderWrap--"] h2');
  if (!shown(article) || text(article) !== id || !shown(titleNode)) return null;
  const title = text(titleNode).slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '');
  if (!title) return null;

  // The observed single-variant layout renders an explicitly empty selector.
  // Populated or absent selectors are not evidence of the chosen SKU.
  const variants = only(product, '[class*="sizesAndColors--"]');
  if (!shown(variants) || variants.childElementCount || variants.textContent.trim()) return null;
  const add = only(product, '[data-testid="add-to-basket-button"]');
  if (!button(add) || !enabled(add) || add.getAttribute('aria-label') !== 'Добавить в корзину' ||
      !['В корзину', 'Добавить в корзину'].includes(text(add))) return null;

  const prices = product.querySelectorAll('[data-testid="product-price-final"]');
  if (prices.length > 1) return null;
  let price = null;
  const cost = prices[0];
  if (shown(cost) && cost.matches('ins')) {
    const match = /^(\d+|\d{1,3}(?: \d{3})+) *₽$/.exec(text(cost));
    if (match) {
      const amount = Number(match[1].replaceAll(' ', ''));
      if (Number.isSafeInteger(amount)) price = amount;
    }
  }
  const snapshot = {id, variant: '', price, title};
  return action === 'read' ? snapshot : click(add, snapshot);
}
