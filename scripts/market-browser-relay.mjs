// Local stdio launcher helper. CDP is never exposed as an MCP tool.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {imageList, supplementalResult} from '../extensions/resicart-browser-mcp/observations.mjs';
import {fetchProductImage} from '../extensions/resicart-browser-mcp/product-image.mjs';
import {scrollOzonSearch} from '../extensions/resicart-browser-mcp/search-navigation.mjs';
import {aliReviewProduct, challengeURL, fail, ozonReviewProduct, plain, productIdentity, productURL,
  samePageURL, sameProductURL, searchURL, storeURL, text} from '../extensions/resicart-browser-mcp/schema.mjs';
import {comparisonPrice} from '../extensions/resicart-browser-mcp/market-search.mjs';
import {observeOffer} from '../extensions/resicart-browser-mcp/offer-match.mjs';
import {identityEvidence, publicEvidence, withinBudget} from './market-browser-observations.mjs';

const stores = new Set(['ozon', 'aliexpress', 'wildberries', 'lamoda', 'yandex_market']);
const payments = new Set(['ordinary', 'store_card', 'wallet', 'promo', 'subscription']);
const bodyErrors = new Set(['CATALOG_NOT_READY', 'CHALLENGE_REQUIRED', 'LOGIN_REQUIRED', 'PAGE_CHANGED', 'WRONG_PAGE', 'REVIEWS_NOT_OBSERVED']);
const transportErrors = new Set(['RELAY_UNAVAILABLE', 'RELAY_CHANGED', 'BROWSER_TIMEOUT', 'BROWSER_REQUEST_FAILED', 'INVALID_ARGUMENTS',
  'IMAGE_NOT_AVAILABLE', 'IMAGE_TYPE_UNSUPPORTED', 'IMAGE_TOO_LARGE', ...bodyErrors]);
const safeError = error => transportErrors.has(error?.message) ? error.message : 'BROWSER_REQUEST_FAILED';

export async function connect(port) {
  const base = `127.0.0.1:${port}`;
  const endpoint = `ws://${base}/cdp`;
  try {
    const response = await fetch(`http://${base}/json/version`, {redirect: 'error', signal: AbortSignal.timeout(3000)});
    if (!response.ok) fail('RELAY_UNAVAILABLE');
    const version = await response.json();
    if (!text(version.ompRelayInstance, 256) || version.webSocketDebuggerUrl !== endpoint) fail('RELAY_UNAVAILABLE');
    const socket = new WebSocket(endpoint);
    try {
      await exchange(socket, 'open', () => true);
    } catch {
      socket.close();
      fail('RELAY_UNAVAILABLE');
    }
    let id = 0;
    return {
      instance: version.ompRelayInstance,
      close: () => socket.close(),
      request(method, params, sessionId, timeout) {
        const current = ++id;
        return exchange(socket, 'message', ({data}) => {
          if (typeof data !== 'string' || data.length > 262144) return;
          const reply = JSON.parse(data);
          if (reply.id !== current) return;
          if (reply.error || !reply.result) fail('BROWSER_REQUEST_FAILED');
          return reply.result;
        }, () => socket.send(JSON.stringify({id: current, method, params, sessionId})), timeout);
      },
    };
  } catch {
    fail('RELAY_UNAVAILABLE');
  }
}

function exchange(socket, event, select, start, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const finish = callback => value => {
      clearTimeout(timer);
      listeners.abort();
      callback(value);
    };
    const done = finish(resolve);
    const failed = finish(reject);
    const timer = setTimeout(() => failed(new Error('BROWSER_TIMEOUT')), timeout);
    const opts = {signal: listeners.signal};
    socket.addEventListener('close', () => failed(new Error('BROWSER_REQUEST_FAILED')), opts);
    socket.addEventListener('error', () => failed(new Error('BROWSER_REQUEST_FAILED')), opts);
    socket.addEventListener(event, value => {
      try {
        const selected = select(value);
        if (selected !== undefined) done(selected);
      } catch (error) {
        failed(error);
      }
    }, opts);
    try { start?.(); } catch (error) { failed(error); }
  });
}

function pickupDate(value) {
  if (typeof value !== 'string' || value.length > 16) return null;
  const match = value.match(/^([1-9]|[12]\d|3[01]) (янв(?:аря)?|фев(?:раля)?|мар(?:та)?|апр(?:еля)?|мая|июн(?:я)?|июл(?:я)?|авг(?:уста)?|сен(?:т(?:ября)?)?|окт(?:ября)?|ноя(?:бря)?|дек(?:абря)?)\.?$/iu);
  return match ? `${match[1]} ${match[2].toLowerCase()}` : null;
}

// Runs inside the owned tab; only the validated date and fee cross CDP.
function readPickupSummary({store, expectedURL}, dateOf) {
  const visible = node => {
    if (!node.getClientRects().length || node.checkVisibility?.({opacityProperty: true, visibilityProperty: true}) === false)
      return false;
    const style = getComputedStyle(node);
    return style.visibility === 'visible' && style.display !== 'none' && style.opacity !== '0';
  };
  const unique = (root, selector, accepts = visible) => {
    const nodes = root.querySelectorAll(selector);
    if (nodes.length > 20) return null;
    let match;
    for (const node of nodes) {
      if (!accepts(node)) continue;
      if (match) return null;
      match = node;
    }
    return match ?? null;
  };
  const caption = node => node?.innerText?.replace(/\s+/g, ' ').trim() ?? '';
  const feeOf = value => {
    if (/^(?:входит в заказ|бесплатно)$/iu.test(value)) return 0;
    const match = value.match(/^\+?(\d{1,8}|\d{1,2}(?: \d{3}){1,2})(?:[,.](\d{1,2}))? ?₽$/u);
    return match ? Number(`${match[1].replaceAll(' ', '')}.${match[2] ?? '0'}`) : null;
  };
  const offer = (dateText, feeText) => {
    const date = dateOf(dateText), fee = feeOf(feeText);
    return date !== null && fee !== null ? {date, fee} : null;
  };
  const pickup = /^(?:(?:в )?пункт(?:ы)? выдачи(?: и постаматы)?|пвз|(?:в )?постамат(?:ы)?)$/iu;
  if (location.href !== expectedURL) return null;
  let summary;
  if (store === 'ozon') {
    const root = unique(document, '[data-widget="webStickyColumn"]',
      node => visible(node) && caption(unique(node, 'h2')) === 'Доставка и возврат');
    if (!root) return null;
    const rows = root.querySelectorAll('div:has(> span > span.tsCompact400Small):has(> span > span.tsBody300XSmall)');
    if (rows.length > 20) return null;
    for (const row of rows) {
      if (row.querySelector('.pdp_t7') || !visible(row)) continue; // Never read the address row.
      const body = unique(row, ':scope > span:has(> span.tsCompact400Small)');
      if (!body) continue;
      const method = caption(unique(body, ':scope > span.tsCompact400Small'));
      if (!pickup.test(method)) continue;
      if (summary !== undefined) return null;
      const when = caption(unique(body, ':scope > span.tsBody300XSmall'));
      const cost = caption(unique(row, ':scope > div [title]'));
      const compact = value => value.replaceAll(' ', '');
      if (compact(caption(row)) !== compact(method + when + cost)) return null;
      summary = offer(when.replace(/^(?:сегодня|завтра|послезавтра), /iu, ''), cost);
    }
  } else if (store === 'yandex_market') {
    const root = unique(document, '[data-auto="product-page"] [data-zone-name="main"] [data-auto="snippet-delivery-options"][data-zone-name="snippetDeliveryOptions"]');
    if (!root) return null;
    const text = root.innerText;
    if (!text || text.length > 1500) return null;
    const lines = text.split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (lines[0] !== 'Доставка Маркета') return null;
    for (let i = 1; i < lines.length; i++) {
      const comma = lines[i].indexOf(', ');
      if (comma < 0 || !pickup.test(lines[i].slice(comma + 2))) continue;
      if (summary !== undefined) return null;
      const price = lines[i + 1] ?? '';
      summary = offer(lines[i].slice(0, comma), lines[i + 2] === '₽' ? `${price} ₽` : price);
    }
  }
  return location.href === expectedURL ? summary ?? null : null;
}

// Fixed checked-in projection. A product navigation hint is private to the
// launcher. No account, reviewer identity, address or raw delivery data.
function project(reader, evidence, args, advance, pickup, dateOf) {
  const result = reader(args);
  if (result.error) return {error: result.error, native_review_route_observed: result.native_review_route_observed === true};
  if (args.store === 'ozon' && args.kind === 'catalog' && !result.search_navigation?.root_present)
    return {error: 'CATALOG_NOT_READY'};
  if (args.kind === 'reviews') return {page_url: result.page_url, product_url: result.product_url,
    reviews: result.reviews.map(row => ({review_id: row.review_id, text: row.text, rating: row.rating,
      date_text: row.date_text, variant_text: row.variant_text}))};
  const extra = args.unified ? evidence(args, result, advance) : {};
  if (advance) return extra;
  const projected = {page_url: result.page_url, ...extra, ...(pickup ? {pickup: pickup(args, dateOf)} : {}),
    search_navigation: result.search_navigation, items: result.items.map(row => ({
    name: row.name, url: row.url, price_text: row.price_text, price_source: row.price_source,
    price_candidates: row.price_candidates, image_url: row.image_url, image_urls: row.image_urls,
    brand: row.brand, description: row.description, description_source: row.description_source,
    description_truncated: row.description_truncated, characteristics: row.characteristics, rating: row.rating,
    selected_variant: row.selected_variant, image_variant_id: row.image_variant_id, price_variant_id: row.price_variant_id,
    ...(args.unified && args.kind === 'product' && row.variant_unresolved === true ? {variant_unresolved: true} : {}),
    ...(args.store === 'aliexpress' && args.kind === 'catalog' ? {navigation_url: row.navigation_url} : {}),
  }))};
  // The price often mounts before pickup. Stay in this isolated document and
  // only return a fresh projection once the widget settles or the budget ends.
  if (pickup && !projected.pickup && typeof MutationObserver !== 'undefined' && document.body) {
    return new Promise(resolve => {
      let timer;
      const finish = () => {
        observer.disconnect();
        clearTimeout(timer);
        clearTimeout(deadline);
        const current = project(reader, evidence, args, advance);
        resolve(current.error ? current : {...current, pickup: pickup(args, dateOf)});
      };
      const observer = new MutationObserver(() => {
        if (!timer) timer = setTimeout(() => {
          timer = undefined;
          if (pickup(args, dateOf)) finish();
        }, 120);
      });
      const deadline = setTimeout(finish, 1800);
      observer.observe(document.body, {subtree: true, childList: true, characterData: true});
    });
  }
  return projected;
}

function aliNavigation(base, candidate) {
  if (typeof candidate !== 'string' || !candidate.startsWith(base + '?sku_id=')) return null;
  return /^[1-9][0-9]{0,19}$/.test(candidate.slice(base.length + 8)) ? candidate : null;
}

function matches(store, target, actual, kind) {
  if (samePageURL(store, target, actual)) return true;
  if (store === 'ozon' && kind === 'reviews' && ozonReviewProduct(target))
    return sameProductURL(store, ozonReviewProduct(target), ozonReviewProduct(actual));
  if (store !== 'aliexpress' || kind !== 'product' || !storeURL(store, actual)) return false;
  try {
    // A bare AliExpress PDP can hydrate its default SKU. An observed native
    // SKU selection, by contrast, must never be replaced with another variant.
    const base = productURL(store, target);
    return target === base && aliNavigation(base, actual) !== null;
  } catch { return false; }
}

function catalogMetadata(result, items, store) {
  const ratings = new Map();
  for (const observation of result.ratings ?? []) {
    if (!plain(observation) || ratings.has(observation.url)) continue;
    ratings.set(observation.url, observation);
  }
  const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e9 ? value : null;
  const navigation = Object.create(null);
  for (const item of items) {
    const measured = ratings.get(item.url);
    item.review_count = count(measured?.review_count);
    const value = measured?.rating?.value;
    if (!item.rating && Number.isFinite(value) && value >= 0 && value <= 5)
      item.rating = {value, count: item.review_count, scope: 'unknown', source: 'visible_dom'};
    if (store !== 'aliexpress') continue;
    const matching = result.items.filter(row => row.url === item.url).map(row => aliNavigation(item.url, row.navigation_url));
    if (matching.length && matching.every(value => value && value === matching[0])) navigation[item.url] = matching[0];
  }
  return navigation;
}

export async function readOwnedTab(cdp, target, kind, limit, {store = 'ozon', settleMs = 6500,
  unified = false, loadMore = false, pickupSummary = false, payment = 'ordinary'} = {}) {
  const observePickup = pickupSummary && unified && kind === 'product' && (store === 'ozon' || store === 'yandex_market');
  const {targetId} = await cdp.request('Target.createTarget', {url: 'about:blank', background: true});
  let failed = false;
  try {
    const {sessionId} = await cdp.request('Target.attachToTarget', {targetId, flatten: true});
    const request = (method, params, timeout) => cdp.request(method, params, sessionId, timeout);
    const nav = await request('Page.navigate', {url: target}, 12000);
    if (nav.errorText || nav.isDownload || !nav.loaderId) fail('BROWSER_REQUEST_FAILED');
    const frame = async () => (await request('Page.getFrameTree', {})).frameTree.frame;
    const frameURL = f => f.url + (f.urlFragment ?? '');
    const sameDocument = (a, b) => a.id === b.id && a.loaderId === b.loaderId && frameURL(a) === frameURL(b);
    const read = (contextId, expression) => request('Runtime.evaluate', {contextId, expression, returnByValue: true,
      ...(observePickup ? {awaitPromise: true} : {})});
    const pickupArgs = observePickup ? `,${readPickupSummary},${pickupDate}` : '';
    const projection = (args, advance) =>
      `(${project})(${readPage},${publicEvidence},${JSON.stringify(args)},${JSON.stringify(advance)}${pickupArgs})`;
    const deadline = performance.now() + settleMs;
    const pending = kind === 'reviews' ? 'REVIEWS_NOT_OBSERVED' : 'CATALOG_NOT_READY';
    let seenPage = false;
    let current;
    let nativeReviews = false;
    let priceDeadline;
    async function collect(before, {canonicalRedirect = false} = {}) {
      const expectedURL = frameURL(before);
      const args = {store, kind, limit, expectedURL, searchCollection: kind === 'catalog', publicProductOnly: true, unified};
      let response, contextId;
      try {
        ({executionContextId: contextId} = await request('Page.createIsolatedWorld', {
          frameId: before.id, worldName: 'resicart-market-read-only',
        }));
        response = await read(contextId, projection(args));
      } catch (error) {
        if (error?.message !== 'BROWSER_REQUEST_FAILED') throw error;
        // A canonical transition can destroy the context between the frame reads.
      }
      const raw = response?.result?.value;
      if (raw?.error === 'CHALLENGE_REQUIRED' || raw?.error === 'LOGIN_REQUIRED') fail(raw.error);
      let after = await frame();
      // During Ozon category prediction the isolated world can see the new URL
      // before CDP updates its frame tree. Wait for the commit, not another read
      // of the rejected document. Same-URL reloads still fail below.
      if (canonicalRedirect && store === 'ozon' && kind === 'catalog' && raw?.error === 'PAGE_CHANGED') {
        const commitDeadline = Math.min(deadline, performance.now() + 500);
        while (sameDocument(before, after) && performance.now() < commitDeadline) {
          await wait(50);
          after = await frame();
        }
      }
      if (!sameDocument(before, after)) {
        if (canonicalRedirect && after.id === before.id && frameURL(after) !== expectedURL &&
            matches(store, target, frameURL(after), kind)) return null;
        fail('PAGE_CHANGED');
      }
      if (response?.exceptionDetails || !raw) fail('BROWSER_REQUEST_FAILED');
      if (raw.error === pending) {
        nativeReviews ||= raw.native_review_route_observed === true;
        return null;
      }
      if (raw.error) fail(bodyErrors.has(raw.error) ? raw.error : 'BROWSER_REQUEST_FAILED');
      if (kind === 'reviews') {
        const validated = supplementalResult(store, raw, expectedURL, 'reviews', limit);
        const base = ozonReviewProduct(target) ?? aliReviewProduct(target) ?? target;
        if (!sameProductURL(store, base, validated.product_url)) fail('PAGE_CHANGED');
        validated.reviews = validated.reviews.map(({review_id: _id, image_urls: _images, ...row}) => row);
        return {validated};
      }
      const validated = validatePageResult(store, raw, expectedURL, limit, limit > 30 ? 500 : 30);
      if (kind === 'product' && (validated.items.length !== 1 || !sameProductURL(store, target, validated.items[0].url)))
        fail('PAGE_CHANGED');
      validated.items = validated.items.map(({delivery: _delivery, ...item}) => item);
      const navigation = unified && kind === 'catalog' ? catalogMetadata(raw, validated.items, store) : {};
      if (unified && kind === 'product') {
        const item = validated.items[0];
        item.identity_evidence = identityEvidence(raw.identity_evidence);
        item.standard_visible_price_rub = comparisonPrice(item);
        item.variant_evidence = observeOffer(item);
        // A variant binding covers the primary caption, not nearby visible amounts.
        const unbound = item.variant_unresolved || (item.selected_variant && (
          item.price_variant_id !== item.selected_variant.id ||
          item.price_candidates.some(p => p.source === 'visible_dom' && p.text !== item.price_text)));
        const ambiguous = item.prices.some(p => p.source === 'visible_dom' && p.amount === null);
        item.comparison_price_rub = unbound || ambiguous ? null :
          payment === 'ordinary' ? item.standard_visible_price_rub : comparisonPrice(item, payment);
        item.review_count = Number.isSafeInteger(raw.review_count) && raw.review_count >= 0 && raw.review_count <= 1e9 ? raw.review_count : null;
        if (observePickup) {
          const date = pickupDate(raw.pickup?.date), fee = raw.pickup?.fee;
          item.pickup = date !== null && Number.isFinite(fee) && fee >= 0 && fee < 1e8 ? {date, fee} : null;
        }
      }
      return {validated, navigation, before, contextId, args, raw};
    }
    do {
      const before = await frame();
      const url = frameURL(before);
      if (!seenPage && url === 'about:blank') {
        await wait(250);
        continue;
      }
      if (!matches(store, target, url, kind)) {
        if (challengeURL(store, url)) fail('CHALLENGE_REQUIRED');
        if (storeURL(store, url)) {
          const path = new URL(url).pathname;
          if (/captcha|smartcaptcha|challenge/i.test(path)) fail('CHALLENGE_REQUIRED');
          if (/\/(?:login|signin|auth)(?:\/|$)/i.test(path)) fail('LOGIN_REQUIRED');
        }
        fail('PAGE_CHANGED');
      }
      seenPage = true;
      current = await collect(before, {canonicalRedirect: true});
      if (current) {
        if (store !== 'aliexpress' || kind !== 'product' || current.validated.items[0].price_text) break;
        // AliExpress mounts the price after the title, even at readyState=complete.
        // Wait in this same tab; a missing price must not discard an otherwise valid card.
        priceDeadline ??= Math.min(deadline, performance.now() + 2500);
        if (performance.now() + 250 >= priceDeadline) break;
      }
      if (nativeReviews && store === 'ozon' && kind === 'reviews' && !ozonReviewProduct(target)) {
        // The public reviews route was observed for this exact PDP. No click,
        // retry on challenge or unrelated URL is permitted.
        return {next_reviews_page: productURL(store, target).replace(/\/?$/, '/reviews/')};
      }
      await wait(250);
    } while (performance.now() < deadline);
    if (!current) fail(pending);
    if (!unified || kind !== 'catalog') return current.validated;
    const collected = new Map(), navigation = Object.create(null);
    const append = ({validated, navigation: hints}) => {
      for (const item of validated.items) {
        const identity = productIdentity(store, item.url);
        if (!collected.has(identity)) {
          collected.set(identity, item);
          if (hints[item.url]) navigation[item.url] = hints[item.url];
        } else {
          const previous = collected.get(identity);
          if (store === 'aliexpress' && navigation[previous.url] !== hints[item.url]) delete navigation[previous.url];
        }
      }
    };
    append(current);
    let loading = loadMore ? 'tail_unavailable' : 'not_requested';
    if (loadMore) {
      // One bound, non-clicking action. Poll only this document and count only
      // new validated store IDs, including on virtualized catalogs.
      if (store === 'ozon' && current.raw.search_navigation?.tail_sku && current.raw.search_navigation.document_visibility === 'hidden') {
        if (!sameDocument(current.before, await frame())) fail('PAGE_CHANGED');
        // The explicit load_more option permits activating only this temporary
        // Ozon tab so that the shared reader's visibility guard can pass.
        await cdp.request('Target.activateTarget', {targetId});
        for (let attempt = 0; attempt < 3; attempt++) {
          await wait(150);
          const before = await frame();
          if (!sameDocument(current.before, before)) fail('PAGE_CHANGED');
          const active = await collect(before);
          if (!active) continue;
          append(active);
          current = active;
          if (active.raw.search_navigation?.document_visibility === 'visible') break;
        }
      }
      const tail = store === 'ozon' ? current.raw.search_navigation?.tail_sku : current.raw.tail_url;
      if (tail) {
        if (!sameDocument(current.before, await frame())) fail('PAGE_CHANGED');
        const expression = store === 'ozon' ? `(${scrollOzonSearch})(${JSON.stringify({store,
          expectedURL: current.args.expectedURL, expectedTailSKU: tail})})` : projection(current.args, tail);
        const response = await read(current.contextId, expression);
        const ack = response?.result?.value;
        if (response?.exceptionDetails || !plain(ack)) fail('BROWSER_REQUEST_FAILED');
        if (!sameDocument(current.before, await frame())) fail('PAGE_CHANGED');
        if (ack.error && ack.error !== 'CATALOG_NOT_READY') fail(bodyErrors.has(ack.error) ? ack.error : 'BROWSER_REQUEST_FAILED');
        if (ack.attempted === true) {
          loading = 'no_new_items_observed';
          for (let attempt = 0; attempt < 5; attempt++) {
            await wait(300);
            const before = await frame();
            if (!sameDocument(current.before, before)) fail('PAGE_CHANGED');
            const batch = await collect(before);
            if (!batch) continue;
            const previous = collected.size;
            append(batch);
            if (collected.size > previous) { loading = 'new_items_observed'; break; }
          }
        }
      }
    }
    return {...current.validated, items: [...collected.values()], loading, _navigation: navigation};
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      const closed = await cdp.request('Target.closeTarget', {targetId});
      if (closed.success !== true) fail('BROWSER_REQUEST_FAILED');
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

function readOptions(input, store) {
  return {store, settleMs: store === 'ozon' ? 6500 : 12500, unified: input.unified === true};
}

export async function runRequest(cdp, input) {
  if (input.operation === 'status') return {relay_available: true};
  if (input.expected_instance && input.expected_instance !== cdp.instance) fail('RELAY_CHANGED');
  if (input.operation === 'search_many') {
    const {query, max_price: cap, min_rating: rating, sort, payment = 'ordinary', load_more: loadMore} = input;
    if (!Array.isArray(input.stores) || !input.stores.length || new Set(input.stores).size !== input.stores.length ||
        input.stores.some(store => !stores.has(store)) || !text(query) || !query.trim() ||
        cap != null && (!Number.isInteger(cap) || cap < 1 || cap > 100000000) ||
        rating != null && (!Number.isFinite(rating) || rating < 0 || rating > 5) ||
        !['relevance', 'price_asc', 'rating_desc', 'popularity_desc'].includes(sort) ||
        !payments.has(payment) || typeof loadMore !== 'boolean') fail('INVALID_ARGUMENTS');
    const batches = await Promise.all(input.stores.map(async store => {
      try {
        return await readOwnedTab(cdp, searchURL(store, query), 'catalog', 60, {store, settleMs: readOptions(input, store).settleMs,
          unified: true, loadMore});
      } catch (error) { return {store, error: safeError(error)}; }
    }));
    const statuses = batches.map(({store, loading, items, error}) => error ? {store, error} : {store, loading, observed: items.length});
    const good = batches.filter(batch => !batch.error);
    const items = [];
    const maxRows = Math.max(0, ...good.map(batch => batch.items.length));
    for (let rank = 0; rank < maxRows; rank++) for (const batch of good) {
      const row = batch.items[rank];
      if (!row) continue;
      const price = comparisonPrice(row, payment);
      if (cap != null && (price === null || price > cap) || rating != null && (row.rating == null || row.rating.value < rating)) continue;
      items.push({...row, store: batch.store, comparison_price_rub: price});
    }
    const metric = {price_asc: item => item.comparison_price_rub, rating_desc: item => item.rating?.value,
      popularity_desc: item => item.review_count}[sort];
    if (metric) items.sort((a, b) => {
      const x = metric(a), y = metric(b);
      if (x == null) return y == null ? 0 : 1;
      if (y == null) return -1;
      return sort === 'price_asc' ? x - y : y - x;
    });
    return {items, stores: statuses, sort, payment, complete: false, address_verified: false, source: 'browser_dom',
      observed_at: new Date().toISOString(), _navigation: Object.assign(Object.create(null), ...good.map(batch => batch._navigation)),
      note: 'Only collected cards; relevance interleaves store ranks. Popularity is observed review count, not sales. Unknown prices or ratings are not filter matches.'};
  }
  const store = input.store ?? 'ozon';
  if (!stores.has(store) || !['search', 'product', 'reviews', 'photos'].includes(input.operation)) fail('INVALID_ARGUMENTS');
  const opts = readOptions(input, store);
  if (input.operation === 'search') {
    const {query, limit, max_price: cap} = input;
    if (!text(query) || !query.trim() || !Number.isInteger(limit) || limit < 1 || limit > 30 ||
        cap != null && (!Number.isInteger(cap) || cap < 1 || cap > 100000000)) fail('INVALID_ARGUMENTS');
    const data = await readOwnedTab(cdp, searchURL(store, query), 'catalog', cap == null ? limit : 30, opts);
    if (cap != null) {
      data.items = data.items.filter(item => withinBudget(item, cap)).slice(0, limit);
      data.max_price = cap;
    }
    return data;
  }
  const base = productURL(store, input.url);
  const native = store === 'aliexpress' ? aliNavigation(base, input.navigation_url) : null;
  if (input.navigation_url != null && !native) fail('INVALID_ARGUMENTS');
  if (input.operation === 'reviews') {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 30) fail('INVALID_ARGUMENTS');
    const target = store === 'aliexpress' ? base.replace(/\.html$/, '/reviews') : base;
    const data = await readOwnedTab(cdp, target, 'reviews', input.limit, opts);
    return data.next_reviews_page ? readOwnedTab(cdp, data.next_reviews_page, 'reviews', input.limit, opts) : data;
  }
  if (input.operation === 'product') {
    const {payment = 'ordinary'} = input;
    if (opts.unified && !payments.has(payment)) fail('INVALID_ARGUMENTS');
    return readOwnedTab(cdp, native ?? base, 'product', 1, {...opts, payment, pickupSummary: input.pickup_summary === true});
  }
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 4) fail('INVALID_ARGUMENTS');
  const data = await readOwnedTab(cdp, native ?? base, 'product', 1, opts);
  const item = data.items[0];
  const urls = imageList(store, item.image_urls.length ? item.image_urls : [item.image_url], input.limit);
  if (!urls.length) fail('IMAGE_NOT_AVAILABLE');
  const observations = await Promise.all(urls.map(async url => {
    try { return await fetchProductImage(store, url); }
    catch (error) { return {error: safeError(error)}; }
  }));
  const images = observations.filter(row => !row.error);
  return {store, product_url: item.url, source: 'observed_public_cdn', images, returned: images.length,
    errors: observations.flatMap((row, i) => row.error ? [{index: i, error: row.error}] : []), complete: false,
    ...(item.selected_variant ? {selected_variant: item.selected_variant, image_variant_id: item.image_variant_id} : {}),
    address_verified: false, stock_verified: false, variant_verified: false};
}

async function main() {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('INVALID_ARGUMENTS');
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (!plain(input)) fail('INVALID_ARGUMENTS');
  const cdp = await connect(port);
  try { return {...await runRequest(cdp, input), _relay_instance: cdp.instance}; }
  finally { cdp.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await main())); }
  catch (error) { console.log(JSON.stringify({error: safeError(error)})); }
}
