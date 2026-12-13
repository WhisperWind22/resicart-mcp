import {withLavkaParentCookies} from './lavka-cookies.mjs';
/** Explicit cookie import from the chosen browser context; no background crawl or profile-file access. */
import {NativeImportError} from './native-bridge.mjs';
export const STORES=Object.freeze({
 ozon:{title:'Ozon',hosts:['www.ozon.ru','ozon.ru'],domain:'ozon.ru'},
 ozon_fresh:{title:'Ozon Fresh',hosts:['www.ozon.ru','ozon.ru'],domain:'ozon.ru'},
 wildberries:{title:'Wildberries',hosts:['www.wildberries.ru','wildberries.ru'],domain:'wildberries.ru'},
 lavka:{title:'Яндекс Лавка',hosts:['lavka.yandex.ru'],domain:'lavka.yandex.ru'},
 lamoda:{title:'Lamoda',hosts:['www.lamoda.ru','lamoda.ru'],domain:'lamoda.ru'},
 samokat:{title:'Самокат',hosts:['samokat.ru','www.samokat.ru','web.samokat.ru'],domain:'samokat.ru'},
 kuper:{title:'Купер',hosts:['kuper.ru','www.kuper.ru','web.kuper.ru'],domain:'kuper.ru'},
 lenta:{title:'Лента',hosts:['lenta.com','www.lenta.com'],domain:'lenta.com'},
 perekrestok:{title:'Перекрёсток',hosts:['perekrestok.ru','www.perekrestok.ru'],domain:'perekrestok.ru'},
 pyaterochka:{title:'Пятёрочка',hosts:['5ka.ru','www.5ka.ru'],domain:'5ka.ru'},
 magnit:{title:'Магнит',hosts:['magnit.ru','www.magnit.ru','dostavka.magnit.ru'],domain:'magnit.ru'},
 dixy:{title:'Дикси',hosts:['dixy.ru','www.dixy.ru','dostavka.dixy.ru'],domain:'dixy.ru'},
 aliexpress:{title:'AliExpress RU',hosts:['aliexpress.ru','www.aliexpress.ru'],domain:'aliexpress.ru'}
});
const ACCOUNT=new Set(['ozon','wildberries','lavka','lamoda']);
const SSO=new Set(['Session_id','sessionid2','yandexuid','L']);
export function validateBrowserSource(value){
 if(value!=='profile'&&value!=='incognito')throw new Error('BROWSER_SOURCE_INVALID');
 return value;
}
export function matches(tab,store,{allowRegularOzon=false,scope='catalog',context='home',browserSource}={}){
 const regular=allowRegularOzon===true&&store==='ozon'&&scope==='catalog'&&context==='home';
 try{const sourceOK=browserSource===undefined?(tab.incognito===true||regular&&tab.incognito===false):
  tab.incognito===(validateBrowserSource(browserSource)==='incognito');
 const u=new URL(tab.url);return Number.isInteger(tab.id)&&sourceOK&&u.protocol==='https:'&&
 !u.username&&!u.password&&!u.port&&STORES[store]?.hosts.includes(u.hostname);}catch{return false;}
}
export function permissions(store,sso=false){
 const s=STORES[store];if(!s)throw new Error('UNKNOWN_STORE');
 return {permissions:['cookies'],origins:[`https://${s.domain==='lavka.yandex.ru'?'lavka.yandex.ru':'*.'+s.domain}/*`,
 ...(store==='lavka'&&sso===true?['https://*.yandex.ru/*']:[])]};
}
export async function collect(api,store,{context='home',scope='catalog',accountConsent=false,ssoConsent=false,userAgent,tabId,allowRegularOzon=false,browserSource}={}){
 if(!Object.hasOwn(STORES,store)||!['catalog','account'].includes(scope))throw new Error('STORE_SCOPE_INVALID');
 if(!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(context))throw new Error('CONTEXT_INVALID');
 if(scope==='account'&&(!ACCOUNT.has(store)||accountConsent!==true))throw new Error('ACCOUNT_CONSENT_REQUIRED');
 if(ssoConsent&&(store!=='lavka'||scope!=='account'))throw new Error('SSO_CONSENT_INVALID');
 if(store==='wildberries'&&scope==='catalog')throw new Error('WB_REQUEST_CAPTURE_REQUIRED');
 if(tabId!==undefined&&(!Number.isInteger(tabId)||tabId<0))throw new Error('TAB_ID_INVALID');
 const explicitSource=browserSource!==undefined;
 const expectedIncognito=explicitSource?validateBrowserSource(browserSource)==='incognito':null;
 if(explicitSource&&api.extension?.inIncognitoContext!==expectedIncognito)
  throw new Error(expectedIncognito?'INCOGNITO_REQUIRED':'PROFILE_REQUIRED');
 const readTab=async()=>tabId===undefined?(await api.tabs.query({active:true,currentWindow:true}))[0]:api.tabs.get(tabId);
 const tab=await readTab();
 const regular=!explicitSource&&allowRegularOzon===true&&store==='ozon'&&scope==='catalog'&&context==='home'&&
  api.extension?.inIncognitoContext===false;
 if(explicitSource){if(tab?.incognito!==expectedIncognito)throw new Error('STORE_TAB_MISMATCH');}
 else if(tab?.incognito!==true&&!(regular&&tab?.incognito===false))throw new Error('INCOGNITO_REQUIRED');
 if(regular&&tab.incognito!==false)throw new Error('STORE_TAB_MISMATCH');
 const matchOptions={allowRegularOzon:regular,scope,context,browserSource};
 if(!matches(tab,store,matchOptions))throw new Error('STORE_TAB_MISMATCH');
 const jars=(await api.cookies.getAllCookieStores()).filter(j=>j.tabIds.includes(tab.id));
 if(jars.length!==1)throw new Error('COOKIE_STORE_AMBIGUOUS');
 const details={domain:STORES[store].domain,storeId:jars[0].id};
 let all=await api.cookies.getAll(details);
 if(store==='lavka')all=withLavkaParentCookies(all,
   await api.cookies.getAll({url:'https://lavka.yandex.ru/',storeId:jars[0].id}),jars[0].id);
 if(store==='ozon'||store==='ozon_fresh')all=all.concat(await api.cookies.getAll({...details,
    partitionKey:{topLevelSite:'https://ozon.ru',hasCrossSiteAncestor:false}}));
 if(ssoConsent)all=all.concat((await api.cookies.getAll({domain:'yandex.ru',storeId:jars[0].id}))
   .filter(c=>c.domain==='.yandex.ru'&&SSO.has(c.name)));
 const domains=new Set(STORES[store].hosts.flatMap(h=>[h,'.'+h]));
 const cookies=[];const seen=new Map();
 for(const c of all){
  if(!domains.has(c.domain)&&!(ssoConsent&&c.domain==='.yandex.ru'&&SSO.has(c.name)))continue;
  if(c.storeId!==jars[0].id)throw new Error('COOKIE_STORE_CHANGED');
  if(c.partitionKey!==undefined&&( !['ozon','ozon_fresh'].includes(store)||!c.secure||
     c.partitionKey.topLevelSite!=='https://ozon.ru'||c.partitionKey.hasCrossSiteAncestor!==false||
     Object.keys(c.partitionKey).some(k=>!['topLevelSite','hasCrossSiteAncestor'].includes(k))))throw new Error('COOKIE_PARTITION_DENIED');
  const out={name:c.name,value:c.value,domain:c.domain,path:c.path,secure:c.secure,httpOnly:c.httpOnly,
    hostOnly:c.hostOnly,sameSite:c.sameSite,session:c.session};
  if(c.expirationDate!==undefined)out.expires=c.expirationDate;
  if(c.partitionKey!==undefined)out.partitionKey={...c.partitionKey};
  const key=JSON.stringify([c.domain,c.path,c.name,c.partitionKey??null]);
  if(seen.has(key)){if(seen.get(key)!==JSON.stringify(out))throw new Error('COOKIE_CHANGED_DURING_CAPTURE');continue;}
  seen.set(key,JSON.stringify(out));cookies.push(out);
 }
 if(!cookies.length||cookies.length>512)throw new Error('COOKIES_MISSING_OR_TOO_MANY');
 const current=await readTab();
 if(current?.id!==tab.id||current.url!==tab.url||current.windowId!==tab.windowId||current.incognito!==tab.incognito||!matches(current,store,matchOptions))throw new Error('TAB_CHANGED');
 const currentJars=(await api.cookies.getAllCookieStores()).filter(j=>j.tabIds.includes(tab.id));
 if(currentJars.length!==1||currentJars[0].id!==jars[0].id)throw new Error('COOKIE_STORE_CHANGED');
 const snapshot={version:1,store,context_id:context,scope,incognito:tab.incognito,captured_at:Date.now()/1000,
    account_consent:scope==='account',yandex_sso_consent:ssoConsent===true,user_agent:userAgent,cookies,
    ...(explicitSource?{browser_source:browserSource}:{})};
 if(new TextEncoder().encode(JSON.stringify(snapshot)).length>512*1024)throw new Error('SNAPSHOT_TOO_LARGE');
 return snapshot;
}
export const validReloadStrategy = (strategy,scope) =>
 ['restart_required','new_account_reader_per_call'].includes(strategy)||
 (scope==='catalog'&&strategy==='native_live_reload');
export async function send(api,snapshot,{onRequest=()=>{}}={}){
 const requestId=crypto.randomUUID();let r;
 try{Promise.resolve(onRequest(requestId)).catch(()=>{});}catch{/* Observability cannot gate an import. */}
 try{r=await api.runtime.sendNativeMessage('com.localcart.wb_session',{
    version:1,operation:'import_store',request_id:requestId,context_id:snapshot.context_id,snapshot});}
 catch{throw new Error('NATIVE_HELPER_UNAVAILABLE');}
 const keys=new Set(['version','request_id','imported','store','scope','context_id','live_verified',
  'authenticated_verified','reload_strategy','address_verification_required','error']);
 if(!r||Object.keys(r).some(k=>!keys.has(k))||r.version!==1||r.request_id!==requestId||
    r.store!==snapshot.store||r.scope!==snapshot.scope||r.context_id!==snapshot.context_id||
    r.live_verified!==false||r.authenticated_verified!==false||![true,false,null].includes(r.imported)||
    ('reload_strategy' in r&&!validReloadStrategy(r.reload_strategy,snapshot.scope))||
    ('address_verification_required' in r&&typeof r.address_verification_required!=='boolean')||
    ('error' in r&&(typeof r.error!=='string'||!/^[A-Z][A-Z0-9_]{2,80}$/.test(r.error))))throw new Error('NATIVE_RECEIPT_INVALID');
 if('error' in r)throw new NativeImportError(r);
 if(r.imported!==true)throw new Error('NATIVE_RECEIPT_INVALID');
 if(!validReloadStrategy(r.reload_strategy,snapshot.scope))throw new Error('NATIVE_RECEIPT_INVALID');
 return r;
}
