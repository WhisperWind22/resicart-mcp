import {VERSION} from './schema.mjs';
/** Implementation scope, never a live readiness or merchant-support claim. */
export function capabilities(){
 return {version:VERSION,transport:'chrome-extension',runtime:'browser_read_only',
  validation:'offline_regressions; merchant acceptance required',
  implemented:{catalog:'up to 500 mounted Ozon cards or 30 other-store cards per snapshot; partial, never a complete catalogue',
   search_continuation:'fixed-limit buffer first; at most one proven Ozon virtual-paginator scroll per call; no end-of-catalogue inference',
   product:'public visible fields plus explicitly bound JSON-LD; variants/stock unknown',
   comparison:'up to 10 fresh product references; conditional prices not directly comparable',
   price_observations:'bounded catalog/PDP candidates normalized conservatively; amount/currency/condition/source only when explicit; no final-price or variant proof',
   product_delivery:'visible native PDP delivery options for Ozon/Fresh, Lamoda and AliExpress; WB caption only; Lavka not observed; raw dates/fees, no selected-address, checkout or stock proof',
   product_gallery:'MCP Apps: previews for the first 4 rows; view_browser_product_images returns up to 4 photos per call with next_offset. Ozon/WB/Lamoda open the product page for up to 30 observed shots.',
   reviews:'Ozon/Fresh owned-tab activation and exact native review-section reveal after readiness; up to 30 per batch; bounded native Ozon/Fresh tail scrolling, deduplication and fixed-limit cursors; variant/purchase scope unknown',
   aliexpress_reviews:'native same-product review page; first loaded page only; public text, ratings, dates, variant labels and attached photos when observed',
   review_images:'up to 4 observed CDN photos by document-bound review_ref within 10 minutes',
   filter_discovery:'visible Ozon controls only; no application or AND/OR guarantee',
   delivery:'visible header label with context_revision; observed label change/loss revokes stale references and cursors; not verified house/courier/stock',
   lavka_delivery_terms:'explicit delivery-context command may open the native information panel once; observed order-level options and tariff captions, no option selection, threshold calculation or SKU/address/stock guarantee',
   address_selection:'Ozon courier building, Lavka saved address or confirmed find_lavka_address choice (may save). Persistent uncertain-operation lock and readback.',
   ozon_fresh:'native supermarket search and per-offer SKU/schema proof; public PDP/photos; search buffer-only cursor; reviews in bounded batches; no verified stock/address',
   lavka_search:'current by default; set_lavka_format or search_grocery_products can select nearby or large. Native radio readback, query echo and format-specific product links; no generic submit'},
  stores:['ozon','ozon_fresh','wildberries','lamoda','lavka','aliexpress'],
  unsupported:['filter_application','search_sort','search_pagination','review_sort','review_pagination',
   'address_validation','other_grocery_stores','account_history','cart','checkout','payment'],
  ordinary_catalog_requires_address:false,
  warning:'Schema exposure and passing fixture tests do not prove compatibility with current merchant DOM. Unknown, not observed and blocked results remain explicit.'};
}
