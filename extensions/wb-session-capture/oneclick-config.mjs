import {jsonEqual} from './json-equal.mjs';
/** Saved source and one-use manual launch tickets, without dashboard side effects. */
import {validateBrowserSource} from './stores.mjs';
import {connections} from './oneclick.mjs';

export const TICKET='localcart.oneclick.launch.v1';
export const PREFERENCES='localcart.oneclick.preferences.v1';

export async function loadBrowserSource(storage){
 const p=(await storage.get(PREFERENCES))[PREFERENCES];
 if(p===undefined)return 'profile';
 if(!p||p.version!==1||Object.keys(p).sort().join(',')!=='browserSource,version')throw Error('BROWSER_SOURCE_INVALID');
 return validateBrowserSource(p.browserSource);
}

export async function consumeTicket(storage,nonce,jobs,browserSource,now=Date.now()){
 const t=(await storage.get(TICKET))[TICKET];
 if(!['profile','incognito'].includes(browserSource)||!t||Object.keys(t).sort().join(',')!=='browserSource,jobs,nonce,resume,until,version'||typeof nonce!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(nonce)||nonce!==t.nonce||t.version!==2||t.browserSource!==browserSource||typeof t.resume!=='boolean'||!Number.isFinite(t.until)||t.until<now||t.until>now+120000||
  !jsonEqual(t.jobs,connections(jobs)))return false;
 await storage.remove(TICKET);return {resume:t.resume};
}
