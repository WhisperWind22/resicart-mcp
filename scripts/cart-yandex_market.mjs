export function cartPage(args) {
  if (!args || typeof args !== 'object') return null;
  const own = (object, key) => Object.getOwnPropertyDescriptor(object, key)?.value;
  const kind = own(args, 'kind');
  const id = own(args, 'id');
  const action = own(args, 'action');
  if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id) ||
      !(kind === 'cart' && (action === 'read' || action === 'increment') ||
        kind === 'product' && (action === 'read' || action === 'add'))) return null;

  const href = location.href;
  const url = new URL(href);
  if (url.origin !== 'https://market.yandex.ru' || url.username || url.password ||
      document.readyState !== 'complete') return null;
  const cardId = path => /^\/card\/[^/]+\/([1-9]\d{0,19})$/.exec(path)?.[1];
  if (kind === 'cart' ? href !== 'https://market.yandex.ru/my/cart' : cardId(url.pathname) !== id) return null;

  const blocked = '[hidden],[inert],[aria-hidden="true"]';
  const busy = '[aria-busy="true"],[role="progressbar"],[data-auto*="skeleton" i],[data-auto*="loader" i]';
  const text = node => (node?.textContent ?? '').replace(/\s+/gu, ' ').trim();
  const rendered = node => {
    if (!node?.isConnected || node.closest(blocked) || !node.getClientRects().length) return false;
    if (getComputedStyle(node).visibility !== 'visible') return false;
    for (let e = node; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (style.display === 'none' || style.opacity === '0' || style.contentVisibility === 'hidden') return false;
    }
    return true;
  };
  const all = (root, selector) => [...root.querySelectorAll(selector)];
  const one = (root, selector) => {
    const matches = all(root, selector).filter(rendered);
    return matches.length === 1 ? matches[0] : null;
  };
  const emptySelector = '[data-zone-name="CartEmpty"][data-baobab-name="emptyCart"]';
  const listSelector = '[data-auto="CartList"]';
  const rowSelector = '[data-auto="CartItem"]';
  const feedSelector = '[data-zone-name="feedbox"]';
  const cartSections = `${emptySelector},${listSelector},${rowSelector}`;
  const recommendationLoader = node => !node.closest(cartSections) &&
    (node.closest(feedSelector) ||
      node.matches('[data-auto="rollSkeleton"]') && !node.matches('[aria-busy="true"],[role="progressbar"]'));
  const main = one(document, 'main');
  if (!main && action === 'read' && one(document, '[role="dialog"]') &&
      document.querySelector('main[aria-hidden="true"],main[inert]')) return {blocked:'DIALOG_OPEN'};
  if (!main || main.closest(busy) || all(main, busy).some(node =>
    rendered(node) && !(kind === 'cart' && recommendationLoader(node)))) return null;

  const isActionable = button => {
    if (!rendered(button) || button.form || button.matches(':disabled') ||
        button.closest('[aria-disabled="true"],a,form,[role="button"]') ||
        getComputedStyle(button).pointerEvents === 'none') return false;
    const {left, right, top, bottom} = button.getBoundingClientRect();
    const x1 = Math.max(left, 0), y1 = Math.max(top, 0);
    const x2 = Math.min(right, innerWidth), y2 = Math.min(bottom, innerHeight);
    if (!(x1 < x2 && y1 < y2)) return false;
    return button.contains(document.elementFromPoint((x1 + x2) / 2, (y1 + y2) / 2));
  };
  const isJSONSnapshot = (expected, snapshot) => {
    if (snapshot === null || typeof snapshot !== 'object') return expected === snapshot;
    if (!expected || typeof expected !== 'object') return false;
    const prototype = Object.getPrototypeOf(expected);
    if (Array.isArray(snapshot) ? !Array.isArray(expected) || prototype !== Array.prototype :
      prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(expected);
    const snapshotKeys = Reflect.ownKeys(snapshot);
    return keys.length === snapshotKeys.length && keys.every((key, i) => {
      if (key !== snapshotKeys[i]) return false;
      const descriptor = Object.getOwnPropertyDescriptor(expected, key);
      return descriptor.enumerable === Object.getOwnPropertyDescriptor(snapshot, key).enumerable &&
        Object.hasOwn(descriptor, 'value') && isJSONSnapshot(descriptor.value, snapshot[key]);
    });
  };
  const apply = (snapshot, button) => {
    if (action === 'read') return snapshot;
    const expected = own(args, 'expected');
    if (!button || !isJSONSnapshot(expected, snapshot) ||
        JSON.stringify(expected) !== JSON.stringify(snapshot) ||
        location.href !== href || !isActionable(button)) return null;
    button.click();
    return {clicked: true};
  };
  const offerToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
  const conflictingVariant = params =>
    ['sku', 'skuId', 'offerId', 'wareId', 'marketSku'].some(key => params.has(key));
  const wareId = element => {
    const raw = element.getAttribute('data-zone-data');
    if (!raw || raw.length > 16384) return null;
    let data;
    try { data = JSON.parse(raw); } catch { return null; }
    const token = data && own(data, 'wareId');
    return offerToken(token) ? token : null;
  };
  const integer = value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;

  if (kind === 'cart') {
    const empty = all(main, emptySelector);
    const itemLinks = all(main, 'a[href*="/card/"]').filter(link => !link.closest(feedSelector));
    const lists = all(main, listSelector);
    if (empty.length) {
      const panel = empty.length === 1 && rendered(empty[0]) && one(empty[0], '[data-auto="empty-cart"]');
      const heading = panel && one(panel, 'h5');
      if (action !== 'read' || !heading || !/^корзина (?:пуста|пустая)[.!]?$/iu.test(text(heading)) ||
          lists.length || itemLinks.length || main.querySelector(rowSelector)) return null;
      return {rows: []};
    }

    // Nonempty DOM was not available for inspection. Require an explicit
    // full-cart unit count, not the checkout/selected count, and reconcile it
    // against every row; never infer completeness from the visible links alone.
    const list = lists.length === 1 && lists[0];
    const count = list && one(list, '[data-auto="cart-items-count"]');
    const total = count && integer(text(count));
    const rowNodes = all(main, rowSelector);
    if (!total || !rowNodes.length || !rendered(list) ||
        main.querySelector('[rel="next"],[data-auto="cart-load-more"],[data-auto="cart-pagination"]') ||
        itemLinks.some(link => !list.contains(link) || !link.closest(rowSelector))) return null;

    const rows = [];
    const identities = new Set();
    let units = 0;
    let matches = 0;
    let target;
    for (const row of rowNodes) {
      if (!list.contains(row) || !rendered(row) || row.parentElement.closest(rowSelector)) return null;
      const controls = all(row, '[data-auto="count-selector"]');
      const amount = controls.length === 1 && one(controls[0], '[data-auto="count-value"]');
      const qty = amount && integer(text(amount));
      if (!qty) return null;

      let rowId;
      let token = wareId(row);
      if (row.hasAttribute('data-zone-data') && !token) return null;
      const links = all(row, 'a[href*="/card/"]');
      if (!links.some(rendered)) return null;
      for (const link of links) {
        const route = URL.parse(link.href);
        if (!route || route.origin !== url.origin || route.username || route.password ||
            conflictingVariant(route.searchParams)) return null;
        const linkId = cardId(route.pathname);
        if (!linkId || rowId && rowId !== linkId) return null;
        rowId = linkId;
        const offers = route.searchParams.getAll('do-waremd5');
        if (offers.length) {
          if (offers.length !== 1 || !offerToken(offers[0]) || token && token !== offers[0]) return null;
          token = offers[0];
        }
      }
      if (!token) return null;
      const variant = `wareId:${token}`;
      const identity = `${rowId}/${variant}`;
      if (identities.has(identity)) return null;
      identities.add(identity);

      const boxes = all(row, 'input[type="checkbox"],[role="checkbox"]');
      let selected = null;
      if (boxes.length > 1 || boxes.length === 1 && !rendered(boxes[0])) return null;
      if (boxes.length === 1) {
        const box = boxes[0];
        if (box.matches('input[type="checkbox"]')) {
          if (box.indeterminate) return null;
          selected = box.checked;
        } else {
          const checked = box.getAttribute('aria-checked');
          if (checked !== 'true' && checked !== 'false') return null;
          selected = checked === 'true';
        }
      }
      rows.push({id: rowId, qty, selected, variant});
      units += qty;
      if (rowId === id && ++matches === 1 && action === 'increment') {
        const plus = all(controls[0], 'button[data-auto="plus-button"]').filter(rendered);
        if (plus.length === 1 && qty < Number.MAX_SAFE_INTEGER) {
          const label = plus[0].getAttribute('aria-label');
          const caption = text(plus[0]);
          if (caption === '+' && label === null ||
              (caption === '' || caption === '+') && label === 'Увеличить количество') target = plus[0];
        }
      }
    }
    if (units !== total || action === 'increment' && matches !== 1) return null;
    return apply({rows}, target);
  }

  const canonical = all(document, 'link[rel="canonical"]');
  if (canonical.length !== 1 || canonical[0].href !== `${url.origin}${url.pathname}`) return null;
  const product = one(main, '[data-auto="product-page"]');
  const heading = product && one(product, 'h1[data-auto="productCardTitle"]');
  const title = text(heading).slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  if (!title || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(title)) return null;

  const addLabel = /^(?:добавить )?в корзину$/iu;
  const actionsSelector = '[data-auto="default-offer-actions"]';
  const actions = all(product, actionsSelector).filter(node => rendered(node) && !node.closest('[data-auto="sticky-offer"]'));
  if (actions.length !== 1) return null;
  const offer = actions[0].closest('[data-zone-name="productSnippet"][data-baobab-name="productSnippet"]');
  if (!offer || !product.contains(offer)) return null;
  const candidates = all(actions[0], 'button[data-auto="cartButton"]').filter(rendered);
  if (candidates.length !== 1) return null;
  const button = candidates[0];
  const aria = button.getAttribute('aria-label');
  if (!addLabel.test(text(button)) || (aria !== null && !addLabel.test(aria.replace(/\s+/gu, ' ').trim())) ||
      !isActionable(button)) return null;
  // The sticky copy is not a second target; reject when it competes with the primary control.
  if (all(product, 'button[data-auto="cartButton"]').some(other =>
    other !== button && other.closest(actionsSelector) && isActionable(other))) return null;

  const token = wareId(offer);
  if (!token) return null;
  const offers = url.searchParams.getAll('do-waremd5');
  if (offers.length > 1 || offers.length === 1 && offers[0] !== token || conflictingVariant(url.searchParams)) return null;

  const prices = all(offer, '[data-auto="snippet-price-current"]').filter(rendered);
  if (prices.length > 1) return null;
  const amount = /^(0|[1-9]\d*|[1-9]\d{0,2}(?: \d{3})+) ?₽$/u.exec(text(prices[0]));
  const rubles = amount ? Number(amount[1].replaceAll(' ', '')) : NaN;
  return apply({id, variant: `wareId:${token}`, price: Number.isSafeInteger(rubles) ? rubles : null, title}, button);
}
