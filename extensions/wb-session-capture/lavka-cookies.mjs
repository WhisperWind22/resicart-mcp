/** Narrow parent-domain compatibility; never export Yandex account/SSO cookies.
 * Only cookies applicable to the Lavka root URL are considered. Their browser
 * scope is narrowed to the exact Lavka host in the exported snapshot; the
 * browser's original cookies are never changed.
 */
const PARENT_NAMES=new Set(['spravka','yashr','_yasc']);
const HOSTS=new Set(['lavka.yandex.ru','.lavka.yandex.ru']);
export function withLavkaParentCookies(own,effective,storeId){
 if(!Array.isArray(own)||!Array.isArray(effective))throw Error('COOKIES_MISSING_OR_TOO_MANY');
 const result=[...own];
 for(const c of effective){
  if(!c||c.domain!=='.yandex.ru'||c.hostOnly!==false||!PARENT_NAMES.has(c.name)||c.partitionKey!==undefined)continue;
  if(c.storeId!==storeId)throw Error('COOKIE_STORE_CHANGED');
  const conflicts=result.filter(v=>HOSTS.has(v.domain)&&v.name===c.name&&v.path===c.path);
  if(conflicts.length){
   if(conflicts.some(v=>v.value!==c.value))throw Error('COOKIE_NAMESPACE_COLLISION');
   continue; // Same value: retain the original host cookie and its attributes.
  }
  result.push({...c,domain:'lavka.yandex.ru',hostOnly:true});
 }
 return result;
}
