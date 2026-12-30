import test from 'node:test';
import assert from 'node:assert/strict';
import {PHARMACY_STORES} from '../extensions/resicart-browser-mcp/pharmacy-stores.mjs';

const fixtures={
 eapteka:{
  search:'https://www.eapteka.ru/search/?q=ибупрофен+400',
  products:['/goods/id517876/','/goods/id518460'],
  categories:['/goods/','/goods/drugs/pain/inflammation/','/goods/active_ingredient/ibuprofen/'],
  rejected:['/personal/cart/','/personal/favourite/','/goods/personal/','/goods/id517876/reviews/','/goods/id517876%2Fcheckout/']
 },
 apteka_ru:{
  search:'https://apteka.ru/search/?q=ибупрофен+400',
  products:['/product/paraczetamol-500-mg-20-sht-tabletki-68a8a41099593048ebb040b8/','/product/68b12a0e6ffa5a902abc0d68/'],
  categories:['/category/allergy/','/category/allergy/intername/bilastin/'],
  rejected:['/order/','/category/profile/','/product/cart/','/product/paraczetamol-500-mg-20-sht-tabletki-68a8a41099593048ebb040b8/reviews/','/product/68b12a0e6ffa5a902abc0d68%2Forders/']
 },
 zdravcity:{
  search:'https://zdravcity.ru/search/?what=ибупрофен+400',
  products:['/p_paracetamol-tab-500mg-n20-0017504.html','/p_nurofen-jekspress-forte-kaps-400mg-n20-0013941.html'],
  categories:['/catalog','/catalog/lekarstvennye-preparaty/','/catalog/lekarstvennye-preparaty/obezbolivajuschie-spazmolitiki-anestetiki/r_vladimir/'],
  rejected:['/prescriptions/','/catalog/favorites/','/p_orders.html','/p_paracetamol-tab-500mg-n20-0017504.html/orders','/p_paracetamol-tab-500mg-n20-0017504.html%2Forders']
 }
};

for(const [id,{search,products,categories,rejected}] of Object.entries(fixtures)){
 const config=PHARMACY_STORES[id];
 test(`${id}: uses the public search endpoint and correct query parameter`,()=>{
  const url=new URL(config.search,config.root);
  url.searchParams.set(config.query,'ибупрофен 400');
  assert.equal(url.href,new URL(search).href);
  assert.ok(config.hosts.includes(url.hostname));
  assert.match(url.pathname,config.catalog);
  assert.doesNotMatch(decodeURI(url.pathname),config.product);
 });

 test(`${id}: separates public listing and product routes from private pages`,()=>{
  for(const path of products){
   const pathname=new URL(path,config.root).pathname;
   assert.match(decodeURI(pathname),config.product);
   assert.doesNotMatch(pathname,config.catalog);
  }
  for(const path of categories){
   const pathname=new URL(path,config.root).pathname;
   assert.match(pathname,config.catalog);
   assert.doesNotMatch(decodeURI(pathname),config.product);
  }
  for(const path of ['/', '/account/', '/profile/orders/', '/personal/addresses/', '/cart/', '/checkout/', '/favorites/', '/search/history/', '/search/a/../orders/', '/search%2Fhistory/',...rejected]){
   const pathname=new URL(path,config.root).pathname;
   assert.doesNotMatch(pathname,config.catalog);
   assert.doesNotMatch(decodeURI(pathname),config.product);
  }
 });
}
