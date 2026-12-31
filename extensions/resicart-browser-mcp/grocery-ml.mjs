/** Chrome isolated-world entry point: rendered PDP data only; no fetch, storage or UI actions. */
export function readGroceryDetails({store, expectedURL, kind, limit}) {
  const page_url = location.href;
  if (page_url !== expectedURL) return {error:'PAGE_CHANGED'};
  const url = new URL(page_url);
  const magnit = store === 'magnit';
  const host = magnit ? 'magnit.ru' : store === 'lenta' ? 'lenta.com' : null;
  if (url.protocol !== 'https:' || url.hostname !== host || url.port || url.username || url.password) return {error:'WRONG_PAGE'};

  const shown = el => {
    if (!el?.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return false;
    for (let node = el; node; node = node.parentElement) {
      if (node.matches('[hidden], [aria-hidden="true"], [inert], template, .swiper-slide-duplicate') ||
          getComputedStyle(node).opacity === '0') return false;
    }
    return true;
  };
  const one = (root, selector) => {
    if (!root) return null;
    let found = null;
    for (const el of root.querySelectorAll(selector)) {
      if (!shown(el)) continue;
      if (found) return null;
      found = el;
    }
    return found;
  };
  const compact = value => value.toWellFormed().replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
  const text = (el, max = 4000) => shown(el) && el.innerText ? compact(el.innerText).slice(0, max) : '';
  const unclippedText = (el, scope) => {
    for (let node = el; node && node !== scope; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1 && /^(?:hidden|clip)$/.test(getComputedStyle(node).overflowY)) return '';
    }
    return text(el);
  };
  const labeled = (root, selector, label) => {
    const matches = [...root?.querySelectorAll(selector) ?? []].filter(el => text(el) === label);
    return matches.length === 1 ? matches[0] : null;
  };
  const challenge = /(?:captcha|проверка браузера|доступ ограничен|подтвердите,? что вы (?:человек|не робот)|access denied|just a moment|verify you are human)/i;
  if (/\/(?:captcha|challenge)(?:\/|$)/i.test(url.pathname) || /^\s*HTTP\s+403\s*$/i.test(document.title) || challenge.test(document.title) ||
      [...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="challenge"], form[action*="captcha"]')].some(shown) ||
      [...document.querySelectorAll('h1, h2, [role="alert"]')].some(el => challenge.test(text(el, 200)))) return {error:'CHALLENGE_REQUIRED'};

  const sku = (magnit ? /^\/product\/(\d+)-[a-z0-9_-]+\/?$/ : /^\/product\/[a-z0-9-]+-(\d+)\/?$/).exec(url.pathname)?.[1];
  if (!sku || url.search || url.hash || !['details','images','reviews'].includes(kind)) return {error:'WRONG_PAGE'};
  const canonical = document.querySelector('link[rel="canonical"]')?.href;
  if (canonical && canonical.replace(/\/$/, '') !== page_url.replace(/\/$/, '')) return {error:'WRONG_PAGE'};
  if (/^(?:404|(?:страница|товар) не найден[ао]?|page not found)(?=$|[\s—:!.,])/i.test(document.title)) return {error:'WRONG_PAGE'};
  const owner = one(document, magnit ? '.product-details-page .unit-product-details' : 'lu-product-page > lu-product-page-desktop');
  if (!text(one(owner, magnit ? '.unit-product-details__offer .product-details-header h1' :
    ':scope > section > .columns .right-column__content > lu-product-page-name-new > h1'))) return {error:'CATALOG_NOT_READY'};
  if (magnit) {
    if (!canonical) return {error:'CATALOG_NOT_READY'};
    const articleLabel = labeled(owner, '.product-details-parameters-list__item > span:first-child', 'Артикул');
    const article = text(articleLabel?.parentElement.lastElementChild, 100);
    if (article && article !== sku) return {error:'WRONG_PAGE'};
  } else {
    const article = text(one(owner, ':scope > section > .breadcrumbs-row > .product-article'), 100);
    if (!article) return {error:'CATALOG_NOT_READY'};
    if (/^Арт\. (\d+)$/i.exec(article)?.[1] !== sku) return {error:'WRONG_PAGE'};
  }

  const bound = (max, value = max) => Number.isInteger(value) ? Math.min(max, Math.max(0, value)) : max;
  const imageURLs = (root, selectors, max, isReview = false) => {
    const images = new Map();
    if (!max) return [];
    for (const selector of selectors) for (const img of root.querySelectorAll(selector)) {
      if (!shown(img)) continue;
      const src = img.getAttribute('src');
      if (!src?.startsWith('https://') || src.length > 600 || /[?#\s\\]/.test(src)) continue;
      let photo;
      try { photo = new URL(src); } catch { continue; }
      if (photo.href !== src || photo.port || photo.username || photo.password) continue;
      let key;
      if (isReview) {
        if (photo.hostname !== 'ugc-media.prod.ya.magnit.ru' ||
            !/^\/reviews\/x200\/[a-z0-9]{2}\/[a-z0-9]{2}\/[a-z0-9]{24,64}\.jpeg$/.test(photo.pathname)) continue;
        key = photo.pathname;
      } else if (magnit) {
        // The fixed-length imgproxy segment identifies a public CDN rendition, not a URL parameter.
        if (photo.hostname !== 'images-foodtech.magnit.ru') continue;
        const match = /^\/[A-Za-z0-9_-]{43}\/rs:fit:1600:1600\/plain\/s3:\/\/img-dostavka\/catalog\/(pim\/goods\/(\d+)\/image\/[0-9a-f]{32}|uf\/[0-9a-f]{3}\/[0-9a-f]{32}\/[0-9a-f]{32})\.(?:jpeg|jpg|png)@webp$/.exec(photo.pathname);
        if (!match || (match[2] && match[2] !== sku)) continue;
        key = match[1];
      } else {
        if (photo.hostname !== 'cdn.api.lenta.com') continue;
        const match = /^\/resample\/webp\/(?:250x250|900x900)\/photo\/(\d+)\/catalog-image\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(?:png|jpg|jpeg)$/.exec(photo.pathname);
        if (!match || match[1] !== sku) continue;
        key = match[2];
      }
      if (!images.has(key)) images.set(key, src);
      if (images.size === max) return [...images.values()];
    }
    return [...images.values()];
  };
  const score = text => {
    if (!/^[0-5](?:[.,]\d{1,2})?$/.test(text)) return null;
    const value = Number(text.replace(',', '.'));
    return value > 0 && value <= 5 ? value : null;
  };
  const reviewScope = magnit ? one(owner, '.product-details-parameters-full__tab-content > .reviews > .pl-reviews-item-carousel') :
    one(owner, ':scope > section > .columns > .left-column > div > lu-product-reviews-desktop');

  if (kind === 'reviews') {
    if (!reviewScope) return {error:'REVIEWS_NOT_OBSERVED'};
    const rows = reviewScope.querySelectorAll(magnit ? '.pl-reviews-item-carousel__slide > .pl-reviews-item-carousel__review' :
      '.reviews-container > lu-product-review > .review-container');
    const max = bound(150, limit), reviews = [];
    for (const row of rows) {
      if (reviews.length >= max) break;
      if (!shown(row)) continue;
      const reviewText = unclippedText(one(row, magnit ? '.pl-reviews-item__comment-inner' : ':scope > .review-text'), row);
      const date = text(one(row, magnit ? '.pl-reviews-item__rating > span' : '.review-header .review-date'), 100);
      const stars = [...row.querySelectorAll(magnit ? '.pl-reviews-item__rating .pl-rating-stars__item' : '.review-header lu-rating .rating-stars > lu-icon')].filter(shown);
      const active = stars.filter(el => magnit ? el.querySelector('svg path[fill="#FEB622"]') : el.querySelector('.rating-active-16')).length;
      // Only claim the evidenced glyphs. Unknown layouts are not star values.
      const inactive = magnit ? stars.filter(el => el.querySelector('svg path[fill="#D7D6D6"]')).length : 0;
      const rating = stars.length === 5 && active > 0 && active + inactive === 5 ? active : null;
      const image_urls = magnit ? imageURLs(row, [':scope > .pl-reviews-item__gallery > img.pl-reviews-item__gallery-item'], 4, true) : [];
      if (reviewText || date || rating || image_urls.length) reviews.push({review_id:null,text:reviewText || null,
        rating,date_text:date || null,variant_text:null,image_urls});
    }
    if (!reviews.length && max !== 0) return {error:'REVIEWS_NOT_OBSERVED'};
    return {page_url,product_url:page_url,reviews};
  }

  const gallery = magnit ? one(owner, '.unit-product-details__gallery-container .product-details-gallery__main-swiper') :
    one(owner, ':scope > section > .columns > .left-column lui-gallery section.gallery');
  const image_urls = gallery ? imageURLs(gallery, magnit ? ['img.product-details-gallery__slide-image'] :
    ['.big-image img', '.nav-button img'], bound(30, limit)) : [];
  if (kind === 'images') return {page_url,image_urls};

  let ingredients = null, basis = '', rating = null;
  const values = {};
  const nutrients = new Map([['ккал','energy_kcal'], ['белки','protein_g'], ['жиры','fat_g'], ['углеводы','carbs_g']]);
  const storeValue = (label, value) => {
    const key = nutrients.get(label.toLowerCase());
    if (!key) return;
    const match = (key === 'energy_kcal' ? /^(\d{1,5}(?:[.,]\d{1,4})?)(?: *ккал)?$/i :
      /^(\d{1,5}(?:[.,]\d{1,4})?)(?: *г)?$/i).exec(value);
    if (match) values[key] = match[1].replace(',', '.');
  };
  const aggregate = (valueText, countText, countLabel) => {
    const value = score(valueText);
    if (value === null) return null;
    const count = new RegExp(`^(\\d{1,15}|\\d{1,3}(?: \\d{3}){1,4}) ${countLabel}(?=$| · )`, 'i').exec(countText)?.[1];
    return {value,count:count ? Number(count.replaceAll(' ', '')) : null,source:'visible_dom'};
  };
  if (magnit) {
    const section = one(owner, '.product-details-parameters-short');
    const label = labeled(section, '.product-details-parameters-short__block-title', 'Состав');
    const short = label && unclippedText(one(label.parentElement, ':scope > .pl-expanded-section .pl-expanded-section__content'), section);
    const full = short ? null : one(owner, '.product-details-parameters-full__tab-content');
    const fullLabel = labeled(full, '.product-details-parameters-full__item > .pl-text-title-medium', 'Состав');
    ingredients = short || (fullLabel && unclippedText(one(fullLabel.parentElement, ':scope > .product-details-parameters-full__item-content'), full)) || null;
    const nutrition = one(owner, '.product-details-nutrition-facts');
    basis = /^Пищевая ценность ((?:на|в) \d+ (?:граммах|г|мл))$/i.exec(text(one(nutrition, '.product-details-nutrition-facts__title')))?.[1] ?? '';
    for (const row of nutrition?.querySelectorAll('.product-details-nutrition-facts__list-item') ?? []) {
      storeValue(text(row.firstElementChild), text(row.lastElementChild));
    }
    const summary = one(owner, '.unit-product-details__offer .pl-reviews-product-summary');
    const summaryLink = summary?.closest('a')?.href;
    if (!summaryLink || summaryLink === `${url.origin}${url.pathname.replace(/\/$/, '')}/reviews`) {
      rating = aggregate(text(one(summary, ':scope > span.pl-text-title-small')), text(one(summary, ':scope > button')), 'оцен(?:ка|ки|ок)');
    }
  } else {
    const about = one(owner, ':scope > section > .columns .right-column__content lu-about-product-detail > section.about-product-detail');
    const label = labeled(about, ':scope > .about-product-line > h2.about-product-header', 'Состав');
    ingredients = (label && unclippedText(one(label.parentElement.nextElementSibling, 'lui-spoiler .about-product-text'), about)) || null;
    const macros = about?.querySelector(':scope > lu-about-product-macros');
    if (/^пищевая ценность$/i.test(text(one(macros, '.about-product-header')))) {
      const label = text(one(macros, '.about-product-subtitle'));
      if (/^на \d+\s*(?:г|мл)(?: продукта)?$/i.test(label)) basis = label;
      const list = text(one(macros, ':scope > .about-product-info'));
      if (!list) {
        for (const badge of macros.querySelectorAll(':scope > .macros > lu-macros-product-badge')) {
          storeValue(text(one(badge, ':scope > .macros-attribute')), text(one(badge, ':scope > .macros-value')));
        }
      }
      for (const row of list.split(/,(?=\s*[а-яё])/i)) {
        const match = /^(Белки|Жиры|Углеводы|Ккал)\s*[–—:-]\s*(.+)$/i.exec(row.trim());
        if (match) storeValue(match[1], match[2]);
      }
    }
    const summary = one(reviewScope, '.reviews-header > .product-rating-and-votes');
    rating = aggregate(text(one(summary, '.rating-number')), text(one(summary, ':scope > .votes-count')), 'отзыв(?:а|ов)?');
  }
  const nutrition = basis && Object.keys(values).length ? {basis,...values} : null;
  return {page_url,ingredients,nutrition,rating,image_urls};
}

/** Open only Magnit's inline review tab; do not follow its separate /reviews link. */
export function revealGroceryReviews({store, expectedURL}) {
  if (store !== 'magnit' || location.href !== expectedURL) return {opened:false};
  const url = new URL(location.href);
  if (url.origin !== 'https://magnit.ru' || url.username || url.password || url.search || url.hash ||
      !/^\/product\/\d+-[a-z0-9_-]+\/?$/.test(url.pathname) ||
      document.querySelector('link[rel="canonical"]')?.href.replace(/\/$/, '') !== expectedURL.replace(/\/$/, '') ||
      /^\s*HTTP\s+403\s*$|captcha|проверка браузера|доступ ограничен|access denied|just a moment/i.test(document.title)) return {opened:false};
  const visible = el => {
    if (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible') return false;
    for (let node = el; node; node = node.parentElement) {
      if (node.matches('[hidden], [aria-hidden="true"], [inert], template') || getComputedStyle(node).opacity === '0') return false;
    }
    return true;
  };
  if ([...document.querySelectorAll('iframe[src*="captcha"], iframe[src*="challenge"], form[action*="captcha"]')].some(visible)) return {opened:false};
  const owners = [...document.querySelectorAll('.product-details-page .unit-product-details')].filter(visible);
  if (owners.length !== 1 || ![...owners[0].querySelectorAll('.unit-product-details__offer .product-details-header h1')].some(visible)) return {opened:false};
  const tabs = [...owners[0].querySelectorAll('.product-details-parameters-full > .product-details-parameters-full__tabs > span.product-details-parameters-full__tab')]
    .filter(el => visible(el) && !el.closest('a, button, form') && /^Отзывы\s*\([1-9]\d*\)\s*(?:[0-5](?:[.,]\d{1,2})?)?$/i.test(el.innerText.trim()));
  if (tabs.length !== 1 || tabs[0].classList.contains('product-details-parameters-full__tab--active')) return {opened:false};
  tabs[0].click();
  return {opened:true};
}
