import {comparisonPrice} from '../extensions/resicart-browser-mcp/market-search.mjs';

// Invoked only inside the isolated world of the owned, URL-pinned tab.
export function publicEvidence(args, result, advance) {
  if (location.href !== args.expectedURL) return {error: 'PAGE_CHANGED'};
  const {store, kind} = args;
  const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === 'visible' &&
    getComputedStyle(node).display !== 'none';
  const score = value => /^(?:[0-4](?:[.,]\d{1,2})?|5(?:[.,]0{1,2})?)$/.test(String(value).trim()) ?
    Number(String(value).trim().replace(',', '.')) : null;
  const count = value => /^\d{1,10}$/.test(String(value).trim()) && Number(value) <= 1e9 ? Number(value) : null;
  const parseURL = value => {
    if (typeof value !== 'string' || !value) return null;
    try {
      const u = new URL(value, location.href);
      if (u.protocol !== 'https:' || u.host !== location.host || u.username || u.password || u.hash) return null;
      if (store === 'aliexpress') u.pathname = u.pathname.replace(/^\/item\/[01]_/, '/item/');
      return u.pathname.replace(/\/$/, '');
    } catch { return null; }
  };
  if (kind === 'product') {
    const row = result.items[0];
    const path = parseURL(row.url);
    const products = [];
    for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 8)) {
      if (script.textContent.length > 131072) continue;
      try {
        const value = JSON.parse(script.textContent);
        const graph = Array.isArray(value) ? value : (value?.['@graph'] ?? [value]);
        if (!Array.isArray(graph)) continue;
        for (const node of graph.slice(0, 30)) {
          if (!node || ![node['@type']].flat().includes('Product') || typeof node.url !== 'string' ||
              node.url.includes('?') || !path || parseURL(node.url) !== path) continue;
          products.push(node);
        }
      } catch { /* Ignore malformed page data. */ }
    }
    if (products.length !== 1) return {};
    const p = products[0];
    // No seller SKU, title, arbitrary JSON or user data enters identity evidence.
    const field = value => typeof value === 'string' && /^[\p{L}\p{N}._/ -]{1,100}$/u.test(value) ? value : null;
    return {identity_evidence: {
      gtins: [...new Set([p.gtin, p.gtin8, p.gtin12, p.gtin13, p.gtin14].map(field).filter(Boolean))],
      mpn: field(p.mpn), brand: field(typeof p.brand === 'string' ? p.brand : p.brand?.name),
    }, review_count: count(p.aggregateRating?.reviewCount)};
  }
  if (kind !== 'catalog') return {};
  const selectors = {
    ozon: '#paginator[data-widget="infiniteVirtualPaginator"] #contentScrollPaginator .tile-root[data-index]',
    wildberries: 'main .product-card, main [data-testid="product-card"], main article',
    lamoda: '[data-testid="product-card"], .x-product-card',
    yandex_market: '[data-auto="searchOrganic"] [data-zone-name="productSnippet"]',
    aliexpress: '[data-type="UniversalSnippet"]',
  };
  const productPath = {
    ozon: /^\/product\/[^/]+$/,
    wildberries: /^\/catalog\/\d+\/detail\.aspx$/,
    lamoda: /^\/p\/[^/]+\/[^/]+$/,
    yandex_market: /^\/(?:card\/|product--)[a-z0-9-]+\/\d+$/,
    aliexpress: /^\/item\/\d+\.html$/,
  }[store];
  const rows = new Map(result.items.map(row => [parseURL(row.url), row]));
  rows.delete(null);
  const cards = document.querySelectorAll(selectors[store]);
  if (cards.length > 500) return advance ? {attempted: false} : {};
  const ratings = new Map();
  let tail;
  for (const card of cards) {
    if (!visible(card) || card.closest('header, nav, aside, dialog, [role="dialog"], [data-widget*="cart" i]')) continue;
    const anchors = card.querySelectorAll('a[href]');
    if (anchors.length > 30) continue;
    const outer = card.closest('a[href]');
    const links = [outer, ...anchors].filter(Boolean).map(a => parseURL(a.href)).filter(path => productPath.test(path ?? ''));
    const distinct = [...new Set(links)];
    if (distinct.length !== 1) continue;
    const path = distinct[0], row = rows.get(path);
    if (!row) continue;
    if (card === cards[cards.length - 1]) tail = {card, url: row.url};
    if (advance) continue;
    const nodes = row.rating ? [] :
      card.querySelectorAll('[itemprop="ratingValue"], [data-testid="product-rating"], [data-auto="ratingValue"], .product-card__rating');
    const value = row.rating?.value ?? (nodes.length === 1 && visible(nodes[0]) ?
      score(nodes[0].getAttribute('content') ?? nodes[0].innerText) : null);
    const counters = card.querySelectorAll('[itemprop="reviewCount"], [data-testid="product-review-count"], [data-auto="reviewsCount"], [data-auto="review-count"]');
    const label = counters.length === 1 && visible(counters[0]) ? (counters[0].getAttribute('content') ?? counters[0].innerText) : '';
    const reviews = count(label.trim().replace(/\s+(?:отзыв(?:ов|а)?|reviews?)$/iu, '').replace(/[ \u00a0\u202f]/g, ''));
    if (value === null && reviews === null) continue;
    if (ratings.has(path)) ratings.set(path, null);
    else ratings.set(path, {url: row.url, rating: value === null ? null : {value}, review_count: reviews});
  }
  if (advance) {
    if (!tail || tail.url !== advance || !tail.card.isConnected || location.href !== args.expectedURL) return {attempted: false};
    tail.card.scrollIntoView({block: 'end', behavior: 'instant'});
    return location.href === args.expectedURL ? {attempted: true} : {error: 'PAGE_CHANGED'};
  }
  return {ratings: [...ratings.values()].filter(Boolean), tail_url: tail?.url ?? null};
}

export function withinBudget(item, maxPrice) {
  const price = comparisonPrice(item);
  return price !== null && price <= maxPrice;
}

export function identityEvidence(value) {
  const word = s => typeof s === 'string' && /^[\p{L}\p{N}._/ -]{1,100}$/u.test(s) && s.trim() ? s.trim() : null;
  const gtins = [];
  for (const code of Array.isArray(value?.gtins) ? value.gtins.slice(0, 5) : []) {
    if (typeof code !== 'string' || !/^(?:\d{8}|\d{12,14})$/.test(code) || /^0+$/.test(code)) continue;
    const sum = [...code].reverse().reduce((n, digit, i) => n + Number(digit) * (i % 2 ? 3 : 1), 0);
    if (sum % 10 === 0) gtins.push(code.padStart(14, '0'));
  }
  const mpn = word(value?.mpn), brand = word(value?.brand);
  return {gtins: [...new Set(gtins)], mpn, brand, source: 'product_bound_json_ld'};
}
