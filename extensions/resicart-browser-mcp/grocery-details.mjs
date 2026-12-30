import {fail,plain,text,productURL} from './schema.mjs';
import {imageList} from './observations.mjs';
import {readGroceryDetails as vkusvill} from './grocery-vv.mjs';
import {readGroceryDetails as magnitLenta} from './grocery-ml.mjs';
import {readGroceryDetails as auchanMetro} from './grocery-am.mjs';
import {readGroceryDetails as lavka} from './grocery-lavka.mjs';
import {readSamokatGallery} from './samokat-gallery.mjs';

const readers={lavka,vkusvill,magnit:magnitLenta,lenta:magnitLenta,auchan:auchanMetro,metro:auchanMetro};
export function groceryScript(store,kind,expectedURL,limit){
 productURL(store,expectedURL);
 const func=store==='samokat'&&kind==='images'?readSamokatGallery:readers[store];
 return {func,args:[{store,kind,expectedURL,limit}]};
}

// Preserve the merchant's basis and decimals; a serving is not necessarily 100 g.
function nutrition(value){
 if(!plain(value))return null;
 const result={};
 for(const key of ['energy_kcal','protein_g','fat_g','carbs_g']){
  const amount=value[key];
  if(typeof amount==='string'&&/^\d{1,6}(?:[.,]\d{1,6})?$/u.test(amount))result[key]=amount;
 }
 if(!Object.keys(result).length)return null;
 return {basis:text(value.basis,100)?value.basis:null,...result};
}

export function groceryResult(store,raw,expected){
 if(!plain(raw)||raw.page_url!==expected)fail('PAGE_CHANGED');
 const r=raw.rating;
 const rating=plain(r)&&r.source==='visible_dom'&&Number.isFinite(r.value)&&r.value>=0&&r.value<=5?
  {value:r.value,count:Number.isSafeInteger(r.count)&&r.count>=0&&r.count<=1e9?r.count:null}:null;
 return {store,url:productURL(store,expected),ingredients:text(raw.ingredients,4000)?raw.ingredients:null,
  nutrition:nutrition(raw.nutrition),rating,photo_count:imageList(store,raw.image_urls,30).length,
  ...(['auchan','metro'].includes(store)&&Array.isArray(raw.nutrition_labels)?
   {nutrition_labels:raw.nutrition_labels.slice(0,5).filter(label=>text(label,100)),units_or_basis_unverified:true}:{}),
  source:'visible_dom',complete:false,observed_at:new Date().toISOString()};
}
