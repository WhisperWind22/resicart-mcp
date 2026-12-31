import {tools} from './tool-definitions.mjs';

// Opt in by name: a read-only hint alone also covers one-shot account data.
// The generic browser tools cover the marketplace-specific HTTP aliases.
const allowed=new Set([
 'localcart_echo','browser_store_status','search_browser_products','search_marketplaces','compare_market_offers',
 'search_ozon_fresh_products','read_browser_catalog','get_browser_product','compare_browser_products',
 'get_browser_reviews','view_browser_review_images','view_browser_product_images',
 'get_grocery_details','search_grocery_list','select_grocery_list','plan_grocery_list','compare_grocery_lists','compare_grocery_orders','get_browser_delivery_context'
]);
export const bridgeTools=Object.freeze(tools.filter(t=>allowed.has(t.name)&&t.annotations.readOnlyHint===true));
export const bridgeAllows=name=>bridgeTools.some(t=>t.name===name);
