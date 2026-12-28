// Public search and category grids only; storefront homepages can contain recommendations.
export const PHARMACY_STORES={
 eapteka:{
  title:'ЕАПТЕКА',hosts:['www.eapteka.ru','eapteka.ru'],root:'https://www.eapteka.ru/',search:'/search/',query:'q',
  product:/^\/(?:spb\/)?goods\/id[1-9][0-9]{0,11}\/?$/,
  catalog:/^\/(?:spb\/)?(?:search|goods(?:\/(?:drugs|vitaminy_i_bad|beauty|gigiena|linzy|mother|medical|ortopedicheskie_izdeliya|zootovary|produkty_pitaniya|pribory_i_meditsinskaya_tekhnika|sale|premium|active_ingredient|brand|manufacturer|analogs)(?:\/[a-z0-9][a-z0-9_-]*)*)?)\/?$/,
  card:'.listing.cc-group article.listing-card',name:'.listing-card__title-link',price:'.listing-card__price-new[data-price]',
  pdpPrice:'.offer-tools__price-wrap .offer-tools__price_num-strong[data-price]'
 },
 apteka_ru:{
  title:'Apteka.ru',hosts:['apteka.ru'],root:'https://apteka.ru/',search:'/search/',query:'q',
  product:/^\/product\/(?:[a-z0-9][a-z0-9-]*-)?[0-9a-f]{24}\/?$/,
  catalog:/^\/(?:search|category\/(?:allergy|baby-child|basic_care|derma_cosmetics|devices|diabet|diet|eye|hygiene|joint_diseases|losing_weight|medical_products|medicines|orthopedics|orvi|vitamin-mineral)(?:\/[a-z0-9][a-z0-9_-]*)*)\/?$/,
  card:'.CardsGrid .catalog-card',name:'.catalog-card__name:not(:empty), .catalog-card__link[title]',price:'.catalog-card__price .card-price__summary .UiMoney',
  pdpPrice:'.ViewProductPage .ProductOfferExp__priceMain > .UiMoney, .ViewProductPage .product-panel-purchase__big-price .UiMoney'
 },
 zdravcity:{
  title:'Здравсити',hosts:['zdravcity.ru'],root:'https://zdravcity.ru/',search:'/search/',query:'what',
  product:/^\/p_[a-z0-9][a-z0-9-]*-[0-9]{7}\.html$/,
  catalog:/^\/(?:search|catalog(?:\/(?:aptechnaja-kosmetika|bad|gigiena|kosmetika|lekarstvennye-preparaty|mama-i-malysh|medicinskie-izdelija|medtehnika|optika|ortopedicheskie-tovary|predohranenie-i-beremennost|vetapteka|zdorovoe-pitanie)(?:\/[a-z0-9][a-z0-9-]*)*(?:\/r_[a-z0-9][a-z0-9-]*)?)?)\/?$/,
  card:'[class^="ProductsList_list-grid__"] [class^="Horizontal_horizontal__"]',name:'a[class^="Horizontal_horizontal-title__"]',price:'[class*="Horizontal_horizontal-price-main__"] [class^="Price_price-main__"]',
  pdpPrice:'[class^="Purchase_purchase__"] [class^="Price_price-main__"]'
 }
};
