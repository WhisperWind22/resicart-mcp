// Local stdio launcher helper. CDP is never exposed as an MCP tool.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {readPage} from '../extensions/resicart-browser-mcp/page-reader.mjs';
import {validatePageResult} from '../extensions/resicart-browser-mcp/adapter.mjs';
import {challengeURL, fail, productURL, samePageURL, searchURL, storeURL} from '../extensions/resicart-browser-mcp/schema.mjs';

const stores = new Set(['ozon', 'aliexpress', 'wildberries', 'lamoda', 'yandex_market']);
const bodyErrors = new Set(['CATALOG_NOT_READY', 'CHALLENGE_REQUIRED', 'LOGIN_REQUIRED', 'PAGE_CHANGED', 'WRONG_PAGE']);
const transportErrors = new Set(['RELAY_UNAVAILABLE', 'BROWSER_TIMEOUT', 'BROWSER_REQUEST_FAILED', 'INVALID_ARGUMENTS', ...bodyErrors]);

async function connect(port) {
  const base = `127.0.0.1:${port}`;
  const endpoint = `ws://${base}/cdp`;
  try {
    const response = await fetch(`http://${base}/json/version`, {redirect: 'error', signal: AbortSignal.timeout(3000)});
    if (!response.ok) fail('RELAY_UNAVAILABLE');
    const version = await response.json();
    if (typeof version.ompRelayInstance !== 'string' || !version.ompRelayInstance || version.webSocketDebuggerUrl !== endpoint)
      fail('RELAY_UNAVAILABLE');
    const socket = new WebSocket(endpoint);
    try {
      await exchange(socket, 'open', () => true);
    } catch {
      socket.close();
      throw new Error('RELAY_UNAVAILABLE');
    }
    let id = 0;
    return {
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

// Only this checked-in function is executed in the isolated world. Project
// public product fields before the result crosses into the relay process.
function project(reader, args) {
  const result = reader(args);
  if (result.error) return {error: result.error};
  if (args.store === 'ozon' && args.kind === 'catalog' && !result.search_navigation?.root_present)
    return {error: 'CATALOG_NOT_READY'};
  return {page_url: result.page_url, items: result.items.map(row => ({
    name: row.name, url: row.url, price_text: row.price_text, price_source: row.price_source,
    price_candidates: row.price_candidates, image_url: row.image_url, image_urls: row.image_urls,
    brand: row.brand, description: row.description, description_source: row.description_source,
    description_truncated: row.description_truncated, characteristics: row.characteristics, rating: row.rating,
  }))};
}

export async function readOwnedTab(cdp, target, kind, limit, {store = 'ozon', settleMs = 6500} = {}) {
  const created = await cdp.request('Target.createTarget', {url: 'about:blank', background: true});
  const targetId = created.targetId;
  try {
    const {sessionId} = await cdp.request('Target.attachToTarget', {targetId, flatten: true});
    const request = (method, params, timeout) => cdp.request(method, params, sessionId, timeout);
    const nav = await request('Page.navigate', {url: target}, 12000);
    if (nav.errorText || nav.isDownload || !nav.loaderId) fail('BROWSER_REQUEST_FAILED');
    const frame = async () => (await request('Page.getFrameTree', {})).frameTree.frame;
    const frameURL = f => f.url + (f.urlFragment ?? '');
    const deadline = performance.now() + settleMs;
    let seenPage = false;
    do {
      const before = await frame();
      const expectedURL = frameURL(before);
      if (!seenPage && expectedURL === 'about:blank') {
        await wait(250);
        continue;
      }
      if (!samePageURL(store, target, expectedURL)) {
        if (challengeURL(store, expectedURL)) fail('CHALLENGE_REQUIRED');
        if (storeURL(store, expectedURL)) {
          const path = new URL(expectedURL).pathname;
          if (/captcha|smartcaptcha|challenge/i.test(path)) fail('CHALLENGE_REQUIRED');
          if (/\/(?:login|signin|auth)(?:\/|$)/i.test(path)) fail('LOGIN_REQUIRED');
        }
        fail('PAGE_CHANGED');
      }
      seenPage = true;
      let response;
      try {
        const {executionContextId: contextId} = await request('Page.createIsolatedWorld', {
          frameId: before.id, worldName: 'resicart-ozon-read-only',
        });
        const args = {store, kind, limit, expectedURL, searchCollection: kind === 'catalog', publicProductOnly: true};
        response = await request('Runtime.evaluate', {
          contextId, expression: `(${project})(${readPage},${JSON.stringify(args)})`, returnByValue: true,
        });
      } catch (error) {
        if (error?.message !== 'BROWSER_REQUEST_FAILED') throw error;
        // CDP loses the read's context if a canonical redirect commits mid-call.
      }
      const result = response?.result?.value;
      if (result?.error === 'CHALLENGE_REQUIRED' || result?.error === 'LOGIN_REQUIRED') fail(result.error);
      const after = await frame();
      if (after.id !== before.id) fail('PAGE_CHANGED');
      if (after.loaderId !== before.loaderId || frameURL(after) !== expectedURL) {
        if (frameURL(after) !== expectedURL && samePageURL(store, target, frameURL(after))) continue;
        fail('PAGE_CHANGED');
      }
      if (response?.exceptionDetails || !result) fail('BROWSER_REQUEST_FAILED');
      if (result.error !== 'CATALOG_NOT_READY') {
        if (result.error) fail(bodyErrors.has(result.error) ? result.error : 'BROWSER_REQUEST_FAILED');
        const validated = validatePageResult(store, result, expectedURL, limit);
        if (kind === 'product' && (validated.items.length !== 1 || !samePageURL(store, target, validated.items[0].url)))
          fail('PAGE_CHANGED');
        return {...validated, items: validated.items.map(({delivery: _delivery, ...item}) => item)};
      }
      await wait(250);
    } while (performance.now() < deadline);
    fail('CATALOG_NOT_READY');
  } finally {
    await cdp.request('Target.closeTarget', {targetId});
  }
}

export function withinBudget(item, maxPrice) {
  return item.prices.some(price => price.source === 'visible_dom' && price.currency === 'RUB' &&
    price.kind === 'unknown' && price.amount > 0 && price.amount <= maxPrice);
}

async function main() {
   const port = Number(process.argv[2]);
   if (!Number.isInteger(port) || port < 1 || port > 65535) fail('INVALID_ARGUMENTS');
   const input = JSON.parse(readFileSync(0, 'utf8'));
  const search = input.operation === 'search';
  const store = input.store ?? 'ozon';
  if (!stores.has(store) || (!search && input.operation !== 'product')) fail('INVALID_ARGUMENTS');
  const target = search ? searchURL(store, input.query) : productURL(store, input.url);
  const limit = search ? input.limit : 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) fail('INVALID_ARGUMENTS');
  const cdp = await connect(port);
  try {
    const result = await readOwnedTab(cdp, target, search ? 'catalog' : 'product',
      search && input.max_price !== null ? 30 : limit, {store, settleMs: store === 'ozon' ? 6500 : 12500});
    if (search && input.max_price !== null) {
      result.items = result.items.filter(item => withinBudget(item, input.max_price)).slice(0, limit);
      result.max_price = input.max_price;
    }
    return result;
  } finally {
    cdp.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main()));
  } catch (error) {
    console.log(JSON.stringify({error: transportErrors.has(error?.message) ? error.message : 'BROWSER_REQUEST_FAILED'}));
  }
}
