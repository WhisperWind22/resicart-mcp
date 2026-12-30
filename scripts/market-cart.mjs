// Local operator only. No registration in the read-only browser MCP.
import {createHash, randomBytes} from 'node:crypto';
import {mkdirSync, openSync, closeSync, fsyncSync, writeFileSync, lstatSync, unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {productIdentity, productURL} from '../extensions/resicart-browser-mcp/schema.mjs';
import {connect} from './market-browser-relay.mjs';
import {cartPage as market} from './cart-yandex_market.mjs';
import {cartPage as wb} from './cart-wildberries.mjs';

const sites = new Map([
  ['yandex_market', ['https://market.yandex.ru/my/cart', market]],
  ['wildberries', ['https://www.wildberries.ru/lk/basket', wb]],
]);
const stop = code => { throw new Error(code); };
const validID = id => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id);
const validVariant = s => typeof s === 'string' && /^[a-zA-Z0-9._:=-]{0,256}$/.test(s);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function rowsOf(snapshot) {
  const rows = snapshot?.rows;
  if (!Array.isArray(rows) || rows.length > 200 || rows.some(r => !validID(r?.id) || !validVariant(r.variant)
    || (r.unavailable === true ? r.qty !== null || r.selected !== null
      : !Number.isSafeInteger(r.qty) || r.qty < 1 || r.qty > 10000 || ![true, false, null].includes(r.selected)))
    || new Set(rows.map(r => r.id)).size !== rows.length) stop('INCOMPLETE_CART');
  return rows.map(({id, variant, qty, selected}) => ({id, variant, qty, selected})).sort((a,b) => a.id.localeCompare(b.id));
}

// No product navigation, offer metadata or mutation callbacks.
export async function countCard(cdp, pin, id, readCart) {
  if (!validID(id) || !cdp.instance || pin !== digest(cdp.instance)) stop('RELAY_CHANGED');
  const rows = rowsOf(await readCart());
  if (digest(rowsOf(await readCart())) !== digest(rows)) stop('CART_CHANGED');
  const row = rows.find(item => item.id === id);
  if (row?.qty === null) stop('ITEM_UNAVAILABLE');
  return {status:'count', id, quantity:row?.qty ?? 0};
}

// Never decrement, remove, change selections or compensate for a failed click.
export async function prepare({store, id, quantity, inspect, open, confirm, claim}) {
  if (!validID(id) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) stop('INVALID_ARGUMENTS');
  const read = async kind => {
    const page = await open(kind);
    try { return page.value; } finally { await page.close(); }
  };
  let before = rowsOf(await read('cart'));
  let existing = before.find(r => r.id === id);
  if (existing?.qty === null) stop('ITEM_UNAVAILABLE');
  const start = existing?.qty ?? 0;
  if (start > quantity) stop('DECREASE_REFUSED');
  if (start === quantity) return {status:'already_present', id, variant:existing.variant, quantity};
  const product = existing ? null : await read('product');
  if (!existing && (product?.id !== id || !validVariant(product.variant) || typeof product.title !== 'string'
    || !product.title.trim() || product.title.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(product.title)
    || !(product.price === null || Number.isSafeInteger(product.price) && product.price > 0))) stop('AMBIGUOUS_PRODUCT');
  let variant = existing?.variant ?? product.variant;
  if (store === 'yandex_market' && !variant) stop('AMBIGUOUS_PRODUCT');
  const plan = {id, variant, from:start, to:quantity, ...(product ? {title:product.title, price:product.price} : {})};
  if (inspect) return {status:'preview', ...plan};
  const expires = Date.now() + 120000;
  if (!await confirm(plan)) stop('NOT_CONFIRMED');
  const release = claim(digest({before, plan}));
  let uncertain = false;
  try {
    while ((existing?.qty ?? 0) < quantity) {
      const cart = await open('cart');
      let after;
      try {
        if (digest(rowsOf(cart.value)) !== digest(before)) stop('CART_CHANGED');
        const target = existing ? cart : await open('product');
        try {
          if (!existing && digest(target.value) !== digest(product)) stop('PRODUCT_CHANGED');
          if (!existing && digest(rowsOf(await cart.refresh())) !== digest(before)) stop('CART_CHANGED');
          if (Date.now() >= expires) stop('PLAN_EXPIRED');
          uncertain = true;
          await target.click(existing ? 'increment' : 'add');
          // A disabled/disappearing PDP button is not a receipt. Keep the
          // mutation tab alive until independently loaded carts agree.
          const until = Date.now()+20000;
          do {
            const observed = rowsOf(await read('cart'));
            if (digest(observed) !== digest(before)) {
              after = observed;
              break;
            }
            await delay(350);
          } while (Date.now() < until);
          if (!after) stop('READBACK_TIMEOUT');
        } finally { if (target !== cart) await target.close(); }
      } finally { await cart.close(); }
      if (digest(rowsOf(await read('cart'))) !== digest(after)) stop('READBACK_UNSTABLE');
      const updated = after.find(r => r.id === id);
      // Single-option WB pages can disclose the numeric size only in the
      // cart link. Bind it once, only for a new row after two identical reads.
      if (!existing && store === 'wildberries' && variant === '' && validID(updated?.variant)) {
        variant = updated.variant;
      }
      if (!updated || updated.qty !== (existing?.qty ?? 0) + 1 || updated.variant !== variant
        || (existing && updated.selected !== existing.selected)
        || digest(after.filter(r => r.id !== id)) !== digest(before.filter(r => r.id !== id))) stop('READBACK_MISMATCH');
      before = after;
      existing = updated;
      uncertain = false;
    }
    return {status:'verified', id, quantity};
  } catch (error) {
    if (uncertain) stop('UNKNOWN_RECONCILE_CART');
    if ((existing?.qty ?? 0) > start) return {status:'partial', id, lastVerified:existing.qty, requested:quantity};
    throw error;
  } finally { if (!uncertain) release(); }
}

// Keep the tab and isolated execution context pinned between observation and click.
export async function ownedPage(cdp, url, adapter, kind, id) {
  if (!validID(id)) stop('INVALID_ARGUMENTS');
  // WB defers unavailable rows while hidden. Never assume an unmounted
  // section is empty just because stock rows are already visible.
  const foreground = adapter === wb && kind === 'cart';
  const {targetId} = await cdp.request('Target.createTarget', {url:'about:blank', background:!foreground});
  const close = () => cdp.request('Target.closeTarget', {targetId});
  try {
    const {sessionId} = await cdp.request('Target.attachToTarget', {targetId, flatten:true});
    const rpc = (name, params) => cdp.request(name, params, sessionId, 10000);
    const nav = await rpc('Page.navigate', {url});
    if (!nav.loaderId || nav.isDownload || nav.errorText) stop('NAVIGATION_FAILED');
    const deadline = Date.now()+12000;
    let contextId, scrolled = false;
    async function evaluate(action, expected) {
      const frame = (await rpc('Page.getFrameTree', {})).frameTree.frame;
      // Page.navigate may return before the original blank document is replaced.
      if (contextId === undefined && frame.id === nav.frameId && frame.url === 'about:blank'
          && !frame.urlFragment && frame.loaderId !== nav.loaderId) return null;
      if (frame.loaderId !== nav.loaderId || frame.id !== nav.frameId || frame.url !== url || frame.urlFragment) stop('PAGE_CHANGED');
      contextId ??= (await rpc('Page.createIsolatedWorld', {frameId:frame.id})).executionContextId;
      if (!Number.isInteger(contextId)) stop('NO_ISOLATION');
      if (!scrolled && foreground) {
        const ready = await rpc('Runtime.evaluate', {contextId, returnByValue:true, expression:`(()=>{
          const section = document.querySelector('main .basket-page .j-basket-section-not-available');
          if (!section || document.readyState !== 'complete' || document.hidden) return false;
          section.scrollIntoView({block:'center',behavior:'instant'});
          return true;
        })()`});
        if (ready.result?.value === true) {
          scrolled = true;
          await delay(750);
        }
      }
      const expression = `(${adapter})(${JSON.stringify({kind,id,action,expected})})`;
      const reply = await rpc('Runtime.evaluate', {contextId, expression, returnByValue:true});
      if (reply.exceptionDetails) stop('PAGE_UNAVAILABLE');
      if (reply.result.value?.blocked === 'DIALOG_OPEN') stop('DIALOG_OPEN');
      return reply.result.value;
    }
    const refresh = () => evaluate('read');
    let previous;
    do {
      const value = await refresh();
      if (value && digest(value) === previous) {
        return {value, close, refresh, async click(action) {
          if (action === 'increment') {
            // The lazy section can be below the target. Bring the matching
            // row back into view; the adapter still revalidates all rows.
            const scroll = `(() => {
              const selector = ${foreground} ? '.j-b-basket-item' : '[data-auto="CartItem"]';
              const rows = [...document.querySelectorAll(selector)].filter(row =>
                [...row.querySelectorAll('a[href]')].some(a => {
                  const path = new URL(a.href).pathname;
                  return ${foreground} ? path === '/catalog/${id}/detail.aspx' : path.endsWith('/${id}');
                }));
              if (rows.length === 1) rows[0].scrollIntoView({block:'center',behavior:'instant'});
            })()`;
            await rpc('Runtime.evaluate', {contextId, expression:scroll, returnByValue:true});
          }
          if ((await evaluate(action,value))?.clicked !== true) stop('CLICK_UNCONFIRMED');
          // Let the store complete its own asynchronous cart update before closing the tab.
          const end = Date.now()+8000;
          do {
            await delay(200);
            const next = await refresh();
            if (kind === 'cart' && next?.rows?.some(r => r.id === id && r.qty === value.rows.find(v => v.id === id).qty+1)) return;
            if (kind === 'product' && !next) return;
          } while (Date.now() < end);
        }};
      }
      previous = value ? digest(value) : undefined;
      await delay(250);
    } while (Date.now() < deadline);
    stop(kind === 'cart' ? 'CART_NOT_VERIFIED' : 'PRODUCT_NOT_VERIFIED');
  } catch (error) { await close(); throw error; }
}

const dir = join(homedir(), '.resicart-cart');
const pending = store => join(dir, store+'.pending');

function lock(store, hash) {
  try { mkdirSync(dir,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077)) stop('PRIVATE_DIRECTORY_REQUIRED');
  const path = pending(store);
  const sync = () => { const fd = openSync(dir,'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
  let fd;
  try { fd = openSync(path,'wx',0o600); } catch { stop('PENDING_RECONCILE_CART'); }
  try { writeFileSync(fd,hash); fsyncSync(fd); } finally { closeSync(fd); }
  sync();
  return () => { unlinkSync(path); sync(); };
}

async function main() {
  const [mode, port, store, url, qty, ...extra] = process.argv.slice(2);
  if (extra.length || !['count','preview','apply'].includes(mode) || !sites.has(store) || !/^\d{4,5}$/.test(port) || +port<1024 || +port>65535
      || !/^(?:[1-9]|1\d|20)$/.test(qty) || !url || url.length>1500 || productURL(store,url)!==url) stop('INVALID_ARGUMENTS');
  const id = productIdentity(store,url);
  if (!validID(id)) stop('INVALID_ARGUMENTS');
  if (mode==='apply' && (!process.stdin.isTTY || !process.stdout.isTTY)) stop('LOCAL_TTY_REQUIRED');
  if (mode === 'apply' && lstatSync(pending(store), {throwIfNoEntry:false})) stop('PENDING_RECONCILE_CART');
  const [cart, adapter] = sites.get(store);
  const cdp = await connect(Number(port));
  try {
    if (mode === 'count') {
      return await countCard(cdp, process.env.RESICART_RELAY_SHA256, id, async () => {
        const page = await ownedPage(cdp, cart, adapter, 'cart', id);
        try { return page.value; } finally { await page.close(); }
      });
    }
    return await prepare({store, id, quantity:Number(qty), inspect:mode==='preview',
      open:kind => ownedPage(cdp,kind==='cart'?cart:url,adapter,kind,id), claim:hash => lock(store,hash),
      async confirm(plan) {
        const code = `CART ${store} ${id} ${qty} ${randomBytes(4).toString('hex')}`;
        const rl = createInterface({input:process.stdin,output:process.stdout});
        try {
          console.log(`Relay 127.0.0.1:${port} (${digest(cdp.instance).slice(0,12)}). Check the profile, variant and final quantity. Cart only; no checkout.`, JSON.stringify(plan));
          return await rl.question(`Type ${code} to apply: `,{signal:AbortSignal.timeout(120000)}) === code;
        } finally { rl.close(); }
      }});
  } finally { cdp.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await main();
    console.log(JSON.stringify(result));
    if (result.status === 'partial') process.exitCode = 1;
  }
  catch (e) { console.error(JSON.stringify({error:/^[A-Z_]{3,50}$/.test(e.message) ? e.message : 'CART_UNAVAILABLE'})); process.exitCode=1; }
}
