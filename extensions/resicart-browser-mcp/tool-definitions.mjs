import {STORES,groceryListStores,groceryReaderStores,groceryGalleryStores} from './schema.mjs';
import {gallery} from './product-gallery.mjs';
const string={type:'string',minLength:1,maxLength:200};
const store={type:'string',enum:Object.keys(STORES)};
const limit={type:'integer',minimum:1,maximum:30,default:10};
const product={type:'string',minLength:1,maxLength:2000};
const products={type:'array',minItems:1,maxItems:10,items:product};
const marketplace={type:'string',enum:['ozon','aliexpress','wildberries','yandex_market']};
const orderStore={type:'string',enum:['vkusvill','lavka',...marketplace.enum]};
const variantId={type:'string',minLength:1,maxLength:22};
const imageLimit={type:'integer',minimum:1,maximum:4,default:4};
const imageOffset={type:'integer',minimum:0,maximum:29,default:0,description:'Zero-based position in the observed product gallery, e.g. 4 for the fifth shot.'};
export const fashionStore={type:'string',enum:['wildberries','lamoda','aliexpress']};
const addressStore={type:'string',enum:['ozon','lavka']};
const lavkaFormat={type:'string',enum:['nearby','large'],description:'nearby = Лавка у дома (малая), large = Большая Лавка.'};
const formatAction={readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true};
const groceryPrice={type:'number',minimum:0.01,maximum:100000000,description:'RUB, ordinary visible price only.'};
const groceryFilters={title_contains:{type:'string',minLength:1,maxLength:100},min_price:groceryPrice,max_price:groceryPrice};
export const imageTools=new Set(['view_browser_review_images','view_browser_product_image','view_browser_product_images','view_product_images','view_grocery_product_images']);
export const productTools=new Set(['search_marketplaces','apply_ozon_filter','search_browser_products','search_ozon_fresh_products','read_browser_catalog','get_browser_product',
 'search_products','search_fashion_products','get_product','get_fashion_product','compare_browser_products','compare_products','search_grocery_products']);
const galleryMeta={ui:{resourceUri:gallery.uri},'openai/outputTemplate':gallery.uri};
export const statusTools=new Set(['browser_store_status','get_delivery_contexts','get_fashion_status','get_grocery_status']);
const detail={type:'string',enum:['brief','full'],default:'brief'};
export const catalogLimit={...limit,default:5};
const tool=(name,description,properties,required=[])=>{
 if(productTools.has(name)||statusTools.has(name)){
  properties={...properties,detail};
  if(properties.limit)properties.limit=catalogLimit;
 }
 return {name,description,
 ...(productTools.has(name)||imageTools.has(name)?{_meta:galleryMeta}:{}),
 inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true}};
};
const groceryList={
 store:{type:'string',enum:groceryListStores},
 payment:{type:'string',enum:['ordinary','store_card'],default:'ordinary',description:'store_card only for Lenta when explicitly requested (С Картой №1).'},
 items:{type:'array',minItems:1,maxItems:20,items:{type:'object',additionalProperties:false,required:['url','quantity'],properties:{url:product,quantity:{type:'integer',minimum:1,maximum:99}}}}
};
const goodsBudget={type:'integer',minimum:0,maximum:1000000000};
const terms={type:'array',minItems:1,maxItems:10,items:{...string,maxLength:80}};
const fat={type:'number',minimum:0,maximum:100};
const measure=units=>({type:'object',additionalProperties:false,required:['amount','unit'],properties:{
 amount:{type:'integer',minimum:1,maximum:10000000},unit:{type:'string',enum:units}}});
const groceryRules={type:'object',additionalProperties:false,required:[],properties:{
 labels:{type:'array',minItems:1,maxItems:4,items:{type:'string',enum:['lactose_free','gluten_free','sugar_free','no_added_sugar']}},
 brands:terms,excluded_brands:terms,excluded_ingredients:terms,allowed_urls:products,
 fat_min_pct:fat,fat_max_pct:fat,pack:measure(['g','ml'])
}};
const selectionLine={type:'object',additionalProperties:false,required:['need','urls'],properties:{
 need:{...measure(['g','ml','pcs','pieces']),description:'pcs counts whole packs; pieces counts individual items in explicitly numbered packs, e.g. 10 eggs.'},urls:products,rules:groceryRules,preferred_brands:terms
}};
const selectionGroup={type:'object',additionalProperties:false,required:['lines'],properties:{
 rules:groceryRules,lines:{type:'array',minItems:1,maxItems:20,items:selectionLine}
}};
const orderStoreQuote={type:'object',additionalProperties:false,required:['store'],properties:{
 store:groceryList.store,payment:groceryList.payment,
 guest_only:{type:'boolean',description:'Samokat only: use only prices observed with the visible sign-in button in the catalog. Does not sign out or change the address. Set terms.delivery_minor to 0 for user-specified free delivery.'},
 fixed_fees:{type:'boolean',description:'Only true when fees_minor is confirmed fixed for any order size, including a split. Otherwise single-store quotes only.'},
 context_revision:{...string,description:'Lavka only: reuse recent observed delivery terms from get_browser_delivery_context.'},
 terms:{type:'object',additionalProperties:false,required:[],description:'Caller scenario, kopecks. Only use explicitly supplied conditions. Never fill unknown costs with zero.',properties:{
  minimum_minor:goodsBudget,fees_minor:{...goodsBudget,description:'All mandatory charges including packaging, excluding delivery.'},delivery_minor:goodsBudget,
  tariffs:{type:'array',minItems:1,maxItems:8,description:'Instead of fixed delivery. Increasing inclusive goods thresholds.',
   items:{type:'object',additionalProperties:false,required:['from_minor','delivery_minor'],properties:{from_minor:goodsBudget,delivery_minor:goodsBudget}}}
 }}
}};
const orderLine={type:'object',additionalProperties:false,required:['need','urls_by_store'],properties:{
 need:selectionLine.properties.need,rules:groceryRules,preferred_brands:terms,
 urls_by_store:{type:'array',minItems:1,maxItems:5,items:{...products,minItems:0},
  description:'One URL array per store, in stores order. Empty when no equivalent product is observed.'}
}};
const orderGroup={type:'object',additionalProperties:false,required:['lines'],properties:{
 rules:groceryRules,lines:{type:'array',minItems:1,maxItems:12,items:orderLine}
}};
const offerTarget={
 type:'object',additionalProperties:false,required:['product_type','model'],
 properties:{
  product_type:{...string,description:'Product class as displayed, e.g. Смартфон. Not a search sentence.'},
  model:{...string,description:'Exact manufacturer model or article, not the marketplace SKU.'},
  brand:string,color:string,size:string,bundle:string,storage_gb:{type:'integer',minimum:1,maximum:65536},
  ram_gb:{type:'integer',minimum:1,maximum:65536},
  pack:{type:'object',additionalProperties:false,required:['amount','unit'],
   properties:{amount:{type:'integer',minimum:1,maximum:10000000},unit:{type:'string',enum:['g','ml']}}}
 }
};
const marketOffer={type:'object',additionalProperties:false,required:['store','url'],
 properties:{store:{type:'string',enum:['ozon','wildberries','yandex_market']},url:product}};
export const tools=Object.freeze([
 tool('search_grocery_list','Search up to five grocery needs in one store. Review title matches before comparing orders. weight_estimate is indicative only, never a pack or order quote. No automatic substitution, account, address or cart action.',{
  store:{type:'string',enum:['lavka','samokat','vkusvill']},rules:groceryRules,detail,
  guest_only:{type:'boolean',description:'Samokat only. Exclude offers without the catalog sign-in prompt.'},
  search_limit:{type:'integer',minimum:1,maximum:20,default:20,description:'Maximum returned catalog cards per query before title matching.'},
  lines:{type:'array',minItems:1,maxItems:5,items:{type:'object',required:['query','need'],additionalProperties:false,
   properties:{query:string,need:selectionLine.properties.need,rules:groceryRules,preferred_brands:terms}}}
 },['store','lines']),
 tool('compare_grocery_orders','Estimate one store or compare up to 5 using recent equivalent products, including guest catalogs. Max 12 lines total, 20 URLs/store. Cheapest eligible SKU per line. Include minimum, mandatory fees and delivery in kopecks only when known. Caller scenarios, not verified checkout. No cart change.',{
  stores:{type:'array',minItems:1,maxItems:5,items:orderStoreQuote},rules:groceryRules,
  max_total_minor:{...goodsBudget,description:'Whole order budget in kopecks including delivery and fees. Annotates single and split totals; does not filter the ranking.'},
  max_premium_minor:{...goodsBudget,description:'Explicit extra cost allowed for preferred brands versus the same store total. Requires max_total_minor and fixed_fees:true. Separate proposal only, not applied to ranking or split.'},
  preview:{type:'boolean',default:false,description:'Show selected products, whole packs and proportional excess value for each proposal. No cart actions.'},
  groups:{type:'array',minItems:1,maxItems:12,items:orderGroup},detail
 },['stores','groups']),
 tool('select_grocery_list','Choose whole packs from up to 20 recent URLs in one store, grouped by category. Supply only equivalent candidates per line. Hard rules accumulate across list, group and line. Use allowed_urls for exact products, preferred_brands only for soft preferences. pcs counts packs. Call get_grocery_details first for ingredients. Local observations, not allergy clearance, stock, checkout or delivery.',{
  store:groceryList.store,payment:groceryList.payment,rules:groceryRules,groups:{type:'array',minItems:1,maxItems:20,items:selectionGroup},detail
 },['store','groups']),
 tool('compare_market_offers','Reopen 2–5 recent product links from search_marketplaces across at least two stores. Supply all required variant details. Only exact matches with comparable ordinary prices can rank. Alternatives must be explicitly approved; never assume a substitute. No checkout or stock verification.',{
  offers:{type:'array',minItems:2,maxItems:5,items:marketOffer},target:offerTarget,
  alternatives:{type:'array',minItems:1,maxItems:3,items:offerTarget}
 },['offers','target']),
 tool('get_grocery_details','Ingredients, nutrition with observed basis, rating and photo count from a recent grocery URL. Missing fields are unknown. Request reviews and images separately.',{store:{type:'string',enum:['ozon','ozon_fresh','samokat',...groceryReaderStores]},url:product},['store','url']),
 tool('plan_grocery_list','Estimate whole packs from exact URLs observed in this connection within 10 min. Kopecks, no delivery. Unknown price: partial sum only. No shop request or cart change.',{...groceryList,max_goods_minor:goodsBudget},['store','items']),
 tool('compare_grocery_lists','Compare 2–5 stores. Align equivalent products by position, using recent URLs. Kopecks excluding delivery. No automatic substitutions or cart changes. Ranking requires matching pack totals and known prices.',{
  lists:{type:'array',minItems:2,maxItems:5,items:{type:'object',properties:groceryList,required:['store','items'],additionalProperties:false}},
  max_goods_minor:goodsBudget,detail
 },['lists']),
 tool('list_browser_order_variants','Read exact public option IDs for a recent marketplace product URL. Optional variant_id probes a user-selected size or offer ID. No guessing: only options verified on this page are listed. Other colors may need a separate product URL. Does not add or guarantee stock.',{
  store:marketplace,url:product,variant_id:variantId
 },['store','url']),
 {...tool('read_browser_cart','One-time read of the exact basket approved in Chrome for this connection. Only on explicit request. No address or payment data. Prices in kopecks; max_total_minor checks the total including observed delivery and VkusVill packaging. Lavka includes pack size. No profile data. Null means unknown, not free. No checkout, stock or final price guarantee. Never retry automatically.',{
  store:orderStore,max_total_minor:{type:'integer',minimum:0,maximum:1000000000}
 },['store']),annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:false,openWorldHint:true}},
 {...tool('propose_browser_cart_edit','On explicit request only: stage one exact cart SKU and its desired final quantity (0 removes the line). Requires local permission for the current basket. No store write or checkout here: the user must review and confirm in ResiCart. Do not guess SKUs or retry.',{
  store:marketplace,
  sku:{type:'string',minLength:1,maxLength:20},quantity:{type:'integer',minimum:0,maximum:10}
 },['store','sku','quantity']),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true}},
 {...tool('prepare_browser_order','WRITES to a signed-in cart after separate local opt-in. Empty cart by default. Fresh requires an empty cart and exact Fresh offers, no variants. Ozon, AliExpress RU, Wildberries and Yandex Market allow new SKUs alongside a locally approved unchanged cart. Never retry, edit existing rows or change selection. WB main shop only. Only on explicit request for these exact recent product URLs and integer quantities, at most 10 units. Never submits. Review in the extension. Checkout and payment are manual on marketplaces and Lavka. Marketplace limits cover the cart before delivery, not the eventual checkout price. For a size or color choice pass variant_id from list_browser_order_variants for this exact URL within 10 minutes; never guess or substitute. On failure inspect cart; do not retry.',{
  store:{type:'string',enum:[...orderStore.enum,'ozon_fresh']},
  items:{type:'array',minItems:1,maxItems:5,items:{type:'object',additionalProperties:false,required:['url','quantity'],properties:{url:product,quantity:{type:'integer',minimum:1,maximum:10},variant_id:variantId}}}
 },['store','items']),annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true}},
 tool('localcart_echo','Connectivity check; no shop access.',{text:string},['text']),
 tool('browser_store_status','Local connection, not login. Diagnostics on failure or detail=full.',{}),
 tool('search_browser_products','Search selected stores. For open-catalog-only stores use search_marketplaces. Public catalogs provide titles, links and visible prices, not stock. Keep cursor query and limit fixed. One observed tail scroll on supported marketplaces. CAPTCHA/login needs user action.',{store,query:string,limit,cursor:string},['store','query']),
 tool('search_ozon_fresh_products','Verified Fresh offers only. Local filters over observed cards. Cursor keeps filters and may follow a verified next page or scroll once. No marketplace fallback.',{query:string,limit,cursor:string,...groceryFilters},['query']),
 tool('read_browser_catalog','Read loaded cards without a new search.',{store,limit},['store']),
 tool('get_browser_product','Recent product URL. Check quote against expected_address. Use detail=full for complete observed fields and longer descriptions.',{store,url:product,expected_address:string},['store','url']),
 tool('view_browser_product_image','One public preview from a product URL with an image returned within 10 minutes.',{store,url:product},['store','url']),
 tool('search_products','Ozon browser search. Fixed-limit cursor, buffer then one verified scroll. No server filters.',{query:string,limit,cursor:string},['query']),
 tool('search_fashion_products','WB, Lamoda or AliExpress browser search. Bounded continuation; variant when observed.',{store:fashionStore,query:string,limit,cursor:string},['store','query']),
 tool('browser_capabilities','Feature matrix, not live status.',{}),
 tool('get_product','Ozon card by recent URL/SKU. Use detail=full for longer descriptions.',{product},['product']),
 tool('get_fashion_product','Fashion card by recent URL/SKU. Variant when observed. Use detail=full for longer descriptions.',{store:fashionStore,product},['store','product']),
 tool('compare_browser_products','Compare recent products. Optional expected_address checks each Ozon, Fresh or Lavka quote without changing the address.',{store,urls:products,expected_address:string},['store','urls']),
 tool('compare_products','Compare Ozon/Fresh references. Preserve Fresh URLs; numeric SKUs prefer Ozon. Per-item errors.',{products},['products']),
 tool('get_browser_reviews','Partial reviews, variant unknown. Custom sort or photos_only uses only loaded reviews, not site ordering. Default Ozon/Fresh may scroll.',{
  store,url:product,limit,cursor:string,sort:{type:'string',enum:['observed','rating_asc','rating_desc','photos_first']},photos_only:{type:'boolean'},detail
 },['store','url']),
 tool('view_browser_review_images','Photos by review_ref from get_browser_reviews in the same document within 10 minutes. Variant unknown.',{store,review_ref:string,limit:imageLimit},['store','review_ref']),
 tool('get_reviews','Partial Ozon reviews by recent URL/SKU with bounded scrolling. Use review_ref for photos.',{product,limit,detail},['product']),
 tool('get_store_reviews','Loaded reviews by recent URL/SKU. Ozon/Fresh may scroll. No sorting or variant guarantee.',{store,product,limit,detail},['store','product']),
 tool('view_browser_product_images','Inspect photos by recent URL/SKU. Opens the product if needed. Pass next_offset until null.',{store,url:product,limit:imageLimit,offset:imageOffset},['store','url']),
 tool('view_product_images','Ozon photos by recent URL/SKU. Continue with next_offset until null.',{product,limit:imageLimit,offset:imageOffset},['product']),
 tool('view_grocery_product_images','Grocery photos by recent reference. Use next_offset to continue.',{store:{type:'string',enum:groceryGalleryStores},product,limit:imageLimit,offset:imageOffset},['store','product']),
 {...tool('set_lavka_format','Switch Yandex Lavka only on explicit request, without searching. Confirm the native header selection. Does not change address or cart. Read current format via get_browser_delivery_context(store=lavka).',{lavka_format:lavkaFormat},['lavka_format']),annotations:formatAction},
 {...tool('search_grocery_products','Search Samokat or Lavka. Samokat pages only the observed grid; no address or stock confirmation. Lavka only: default current keeps the selection. Only if requested, switch to nearby or large before searching. To compare both, call twice and retain the results separately. The last format stays selected. Check format_verified; no stock or address guarantee. Local filters over observed cards. Cursor keeps filters and may scroll once.',{store:{type:'string',enum:['lavka','samokat']},query:string,limit,cursor:string,...groceryFilters,lavka_format:{...lavkaFormat,enum:['current',...lavkaFormat.enum],default:'current'}},['store','query']),annotations:formatAction},
 tool('get_browser_delivery_context','Read the current delivery building without changing it. For Ozon/Fresh may open the native address picker to verify the selected courier row. Optional expected_address compares city/street/house and corpus. Lavka compares the displayed building; item stock remains unknown.',{store,expected_address:string},['store']),
 tool('find_lavka_address','Search Yandex Lavka for a NEW delivery building, including typos. Enter city, street and house only. Does not confirm or save. Show the returned addresses and warn that applying a choice may save it. Wait for explicit user confirmation even for a single result. Then use set_browser_delivery_address with the exact address and choice_id within five minutes.',{address:string},['address']),
 {...tool('set_browser_delivery_address','Change delivery only on explicit request. Ozon uses courier search. Lavka: use saved_name for a saved building or exact address and choice_id from find_lavka_address after confirmation for a NEW building (may save). Never guess a correction. Verify with get_browser_delivery_context(expected_address). For unknown repeat identical arguments only to check. No apartment or recipient details.',{store:addressStore,address:string,choice_id:{type:'string',minLength:36,maxLength:36},saved_name:{...string,maxLength:60}},['store','address']),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true}},
 tool('get_browser_delivery_operation','Read the last local address operation status and ID for the specified store.',{store:addressStore},['store']),
 tool('get_ozon_delivery_selection','Inspect whether a native Ozon courier address is selected. Optional expected_address checks an exact building. Never changes the address.',{expected_address:string}),
 tool('get_search_filters','Discover visible Ozon filters; only options with option_ref may be toggled.',{query:string},['query']),
 {...tool('apply_ozon_filter','Toggle one checkbox or select one radio from the latest get_search_filters. Reuse only fresh returned refs. Do not repeat an uncertain change.',{search_ref:string,option_ref:string,limit},['search_ref','option_ref']),annotations:{...formatAction,idempotentHint:false}},
 tool('search_marketplaces','Local filters and cursor over up to 30 cards/store. Repeat query and ordered stores. Prices in RUB. unit_price needs pack_unit g or ml. Samokat: site search plus all query words in the title.',{
  stores:{type:'array',minItems:1,maxItems:8,items:store},query:string,limit,cursor:string,
  min_price:{type:'number',minimum:0,maximum:100000000},min_reviews:{type:'integer',minimum:0,maximum:1000000000},brand:{...string,maxLength:100},pack_unit:{type:'string',enum:['g','ml']},
  sort:{type:'string',enum:['relevance','price','price_desc','unit_price','rating','popularity']},payment:{type:'string',enum:['ordinary','store_card','wallet','subscription']},
  max_price:{type:'number',minimum:0.01,maximum:100000000},min_rating:{type:'number',minimum:0,maximum:5}
 },['stores','query']),
 tool('get_fashion_status','Local fashion connections, not merchant login.',{}),
 tool('get_grocery_status','Local grocery connections, not merchant login.',{}),
 tool('get_delivery_contexts','Local connections only. Use get_browser_delivery_context for address checks.',{})
]);
