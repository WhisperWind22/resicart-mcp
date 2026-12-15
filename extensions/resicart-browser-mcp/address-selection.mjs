import {fail,plain} from './schema.mjs';

const JOURNAL='browserMcpAddressSelection';

// Shared by replacement adapters during a worker lifecycle.
const locks=new WeakSet();

export async function addressOperation(api,store,work){
 const storage=api.storage?.local;
 if(!storage||locks.has(storage))fail('ADDRESS_OPERATION_BUSY');
 locks.add(storage);
 try{
  await storage.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  const data=await storage.get(JOURNAL);
  if(!plain(data))fail('ADDRESS_JOURNAL_INVALID');
  const journal=Object.hasOwn(data,JOURNAL)?data[JOURNAL]:{};
  if(!plain(journal)||Object.entries(journal).some(([key,row])=>
   !['ozon','lavka'].includes(key)||!plain(row)||Object.keys(row).length!==3||
   typeof row.operation_id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.operation_id)||
   typeof row.digest!=='string'||!/^[0-9a-f]{64}$/.test(row.digest)||
   !['unknown','observed'].includes(row.status)))fail('ADDRESS_JOURNAL_INVALID');
  return await work({
   current:journal[store]??null,
   async save(row){
    await storage.set({[JOURNAL]:{...journal,[store]:row}});
    journal[store]=row;
   }
  });
 }finally{locks.delete(storage);}
}

export async function addressDigest(value){
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
 return Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
}

// Also validate the text before it is sent to the merchant form.
export function addressQuery(value){
 return typeof value==='string'&&value.isWellFormed()&&value.length<=200&&/[\p{L}]{2}/u.test(value)&&
  /^[\p{L}\p{M}0-9 .,/–-]+$/u.test(value)&&
  !/(?:^|[,.\s])(?:кв(?:артира)?|офис|этаж|подъезд|домофон)(?=[.,\s]|$)/iu.test(value)&&
  !/,\s*(?:д(?:ом)?\.?\s*)?\d+[а-яa-z]?(?:\s*(?:к\.?|корп\.?|корпус)\s*\d+[а-яa-z]?)?\s*,\s*\d/iu.test(value);
}

// Only parse a building, preserving the locality, corpus and structure.
// The provider can omit the city in a header; that abbreviated text cannot
// establish an explicitly requested city.
export function canonicalDeliveryBuilding(value){
 if(!addressQuery(value))return null;
 const normalized=value.toLowerCase().replaceAll('ё','е').trim().replace(/\s+/g,' ')
  .replace(/^россия\s*,\s*/u,'')
  .replace(/(^|[ ,])(?:пр-кт\.?|пр-т\.?|просп\.)(?=[ ,]|$)/gu,'$1проспект')
  .replace(/(^|[ ,])ул\.(?=[ ,]|$)/gu,'$1улица')
  .replace(/(\d[а-яa-z]?)\s*,?\s*(?:корпус|корп\.?|к\.?)\s*(?=\d)/gu,'$1к')
  .replace(/(\d[а-яa-z]?)\s*(?:строение|стр\.?|с\.?)\s*(?=\d)/gu,'$1с');
 const parts=normalized.match(/^(.*?)(?:\s*,\s*(?:д(?:ом)?\.?\s*)?|\s+д(?:ом)?\.?\s*|\s+)(\d+[а-яa-z]?(?:\/\d+[а-яa-z]?)?(?:к\d+[а-яa-z]?)?(?:с\d+[а-яa-z]?)?)$/u);
 if(!parts)return null;
 const segments=parts[1].split(',').map(part=>part.trim());
 if(segments.length>2||segments.some(part=>!part||!/\p{L}/u.test(part)))return null;
 const locality=segments.length===1?segments[0].match(/^(санкт-петербург|москва)\s+(.*)$/u):null;
 const city=segments.length===2?segments[0].replace(/^(?:г\.\s*|г\s+|город\s+)(?=[а-я])/u,'').trim():locality?.[1]??null;
 const street=locality?.[2]??segments.at(-1),house=parts[2];
 return city===''||!/\p{L}/u.test(street)?null:{city,street,house};
}

export function matchDeliveryBuilding(expected,observed){
 const wanted=canonicalDeliveryBuilding(expected),actual=canonicalDeliveryBuilding(observed);
 if(!wanted||!actual)return 'unverified';
 if(wanted.street!==actual.street||wanted.house!==actual.house||wanted.city&&actual.city&&wanted.city!==actual.city)return 'mismatch';
 return wanted.city&&!actual.city?'unverified':'match';
}

// Serialized into Chrome's isolated world. All selectors and actions are fixed.
export function addressUI({store,expectedURL,step,address,saved_name,readback=false,query}){
 const read=step==='read_open'||step==='read_selected';
 const ozon=store==='ozon'||store==='ozon_fresh';
 const normalize=value=>{
  if(typeof value!=='string'||value.length>200||!value.isWellFormed())return '';
  return value.trim().toLowerCase().replace(/ё/g,'е').replace(/(^|[ ,])(?:пр-кт\.?|пр-т\.?|просп\.)(?=[ ,]|$)/g,'$1проспект')
   .replace(/(\d[а-яa-z]?)\s*,?\s*(?:корпус|корп\.?|к\.?)\s*(\d)/g,'$1к$2')
   .replace(/^россия,\s*/g,'').replace(/^санкт-петербург[\s,]+|[\s,]+санкт-петербург$/g,'')
   .replace(/\s*,\s*/g,',').replace(/\s+/g,' ').trim();
 };
 const wanted=normalize(address);
 const building=value=>{
  const parts=normalize(value).match(/^(.*?)(?:,(?:д(?:ом)?\.? +)?| +д(?:ом)?\.? +)(\d+[а-яa-z]?(?:к\d+[а-яa-z]?)?)$/iu);
  return parts&&/\p{L}/u.test(parts[1])?parts[1]+','+parts[2]:'';
 };
 const wantedBuilding=building(address);
 const u=new URL(location.href);
 const hosts=(store==='ozon'||read&&ozon)?['ozon.ru','www.ozon.ru']:store==='lavka'?['lavka.yandex.ru']:[];
 if(location.href!==expectedURL||u.protocol!=='https:'||!hosts.includes(u.hostname)||u.username||u.password||u.port||
  read&&(u.hash||!ozon||store==='ozon_fresh'&&(u.searchParams.getAll('miniapp').length!==1||u.searchParams.get('miniapp')!=='supermarket')||
   store==='ozon'&&u.searchParams.has('miniapp')))
  return {state:'wrong_page'};
 const visible=node=>!!node&&node.isConnected&&node.getClientRects().length>0&&
  getComputedStyle(node).visibility==='visible'&&!node.closest('[hidden],[inert]');
 const nodes=(root,selector)=>[...root.querySelectorAll(selector)].filter(visible);
 const unique=(root,selector)=>{const matches=nodes(root,selector);return matches.length===1?matches[0]:null;};
 const caption=node=>node?.innerText?.replace(/\s+/g,' ').trim()??'';
 const click=node=>{
  if(!visible(node)||node.disabled||node.getAttribute('aria-disabled')==='true')return {state:'unavailable'};
  node.click();
  return {state:'dispatched'};
 };
 if(/captcha|challenge|\/login/i.test(u.pathname)||
  /подозрительная активность|подтвердите,? что вы|access denied|verify you are human/i.test((document.title??'')+' '+(document.body?.innerText??'').slice(0,1000))||
  nodes(document,'iframe[src*="captcha"],iframe[src*="challenge"],input[type="password"]').length)return {state:'blocked'};
 if(!read&&!wanted)return {state:'unavailable'};
 const header=ozon
  ?unique(document,'header[data-widget="header"] [data-widget="addressBookBarWeb"]')
  :unique(document,'header[data-testid="headerArea"] [data-testid="header-address-selection-button"]');
 const matches=value=>!!wantedBuilding&&building(value)===wantedBuilding;
 // Keep visible locality and street labels when the merchant asks for a more specific query.
 const safeLabel=value=>value.length<=200&&/[\p{L}]{2}/u.test(value)&&/^[\p{L}\p{M}0-9 .,/–-]+$/u.test(value)&&
  !/(?:^|[,.\s])(?:кв(?:артира)?|офис|этаж|подъезд|домофон)(?=[.,\s]|$)/iu.test(value)&&
  !/,\s*(?:д(?:ом)?\.?\s*)?\d+[а-яa-z]?(?:\s*(?:к\.?|корп\.?|корпус)\s*\d+[а-яa-z]?)?\s*,\s*\d/iu.test(value)?value:null;
 const alternatives=values=>{
  const seen=new Set(),candidates=[];
  for(const value of values){
   if(!value)continue;
   const key=building(value)||normalize(value)||value.toLowerCase();
   if(seen.has(key))continue;
   seen.add(key);candidates.push({address:value});
   if(candidates.length===5)break;
  }
  return candidates.length?{state:'suggestions',candidates}:{state:'not_found'};
 };
 if(store==='lavka'){
  const modal=unique(document,'[data-testid="modal"][role="dialog"][aria-modal="true"][aria-hidden="false"] [data-testid="my-addresses-modal"]');
  const map=unique(document,'[role="dialog"][aria-modal="true"][aria-label="Укажите ваш адрес"] [data-testid="address-select-modal"]');
  if(step==='map_open'){
   if(map)return {state:'ready'};
   if(!modal)return {state:'waiting'};
   const add=unique(modal,'button[data-testid="add-address"]');
   return caption(add)==='Добавить новый'?click(add):{state:'waiting'};
  }
  if(['map_input','map_list','map_select','map_ready','map_accept'].includes(step)){
   if(!map)return {state:'waiting'};
   const field=unique(map,'input[type="search"][role="combobox"][data-testid="address-input"]');
   if(!field||field.disabled||field.readOnly)return {state:'waiting'};
   const list=unique(map,'ul[role="listbox"][data-testid="suggest-list"]');
   if(step==='map_input'){
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
    if(!setter||!safeLabel(query))return {state:'unavailable'};
    field.focus();
    setter.call(field,query);
    field.dispatchEvent(new Event('input',{bubbles:true}));
    return {state:field.value===query?'dispatched':'unavailable'};
   }
   if(step==='map_ready'||step==='map_accept'){
    const ok=unique(map,'button[type="button"][data-testid="accept-address-button"]');
    if(list||field.value!==address||!ok||ok.disabled||caption(ok)!=='Ок')return {state:'waiting'};
    return step==='map_accept'?click(ok):{state:'ready'};
   }
   if(field.value!==query)return {state:'wrong_page'};
   if(!list)return {state:'waiting'};
   const options=nodes(list,'li[role="option"][data-testid="suggest-item"]');
   if(options.length>30)return {state:'unavailable'};
   const matches=[];
   for(const option of options){
    const street=unique(option,'[data-testid="suggest-item-address"]'),city=street?.nextElementSibling;
    if(!visible(city)||!option.contains(city))continue;
    const line=caption(street),place=caption(city);
    if(!/^[\p{L} .–-]+$/u.test(place)||!/^.+,\s*\d+[а-яa-z]?(?:\/\d+)?(?:к\d+)?(?:с\d+)?$/iu.test(line))continue;
    const label=safeLabel(place+', '+line);
    if(label)matches.push({option,label});
   }
   if(step==='map_list')return matches.length?alternatives(matches.map(x=>x.label)):{state:'waiting'};
   const selected=matches.filter(x=>x.label===address);
   return selected.length===1?click(selected[0].option):{state:'not_found'};
  }
  if(step==='observe'){
   if(modal||map)return {state:'waiting'};
   if(matches(caption(header)))return {state:'observed'};
   if(saved_name&&caption(header)===saved_name)return {state:'named'};
   if(readback&&!saved_name&&caption(header)&&caption(header).length<=60&&!building(caption(header)))
    return {state:'named',name:caption(header)};
   return {state:'waiting'};
  }
  if(step==='open'||step==='open_after_terms'||step==='dismiss_terms'){
   if(map&&query)return {state:'ready'};
   if(modal)return {state:'ready'};
   // Only the information panel opened by get_browser_delivery_context
   // can be dismissed. Never accept an offer or close an unknown dialog.
   const dialogs=nodes(document,'[role="dialog"]:not([aria-hidden="true"])');
   if(dialogs.length){
    const dialog=dialogs.length===1&&dialogs[0];
    if(!dialog||!dialog.matches('[data-testid="modal"][aria-modal="true"][aria-hidden="false"]')||
     caption(unique(dialog,'[data-testid="delivery-conditions"] > h3'))!=='Условия доставки')return {state:'blocked'};
    if(step==='open_after_terms')return {state:'waiting'};
    const close=unique(dialog,'button[type="button"][data-testid="modal-close-button"][aria-label="Закрыть модальное окно"]');
    return click(close).state==='dispatched'?{state:'dismissed'}:{state:'blocked'};
   }
   return step==='dismiss_terms'?{state:'ready'}:click(header);
  }
  if(!modal)return {state:'waiting'};
  const list=unique(modal,'[data-testid="delivery-address-list"]');
  if(!list)return {state:'waiting'};
  const rows=nodes(list,'[role="listitem"][data-testid="address-item"]');
  if(!rows.length||rows.length>30)return {state:'unavailable'};
  const verify=step==='verify_named'||step==='read_named';
  const candidates=rows.map(row=>{
   const button=unique(row,'button[type="button"][class^="addressBlock__"]');
   const title=button&&unique(button,'[data-testid="item-title"]');
   const street=button&&unique(button,'[data-testid="street-or-fallback"]');
   const house=street&&street.nextElementSibling;
   if(!house?.matches('[data-testid="address-except-street"]')||!visible(house))return null;
   const suffix=caption(house).match(/^,\s*(\d+[а-яa-z]?(?:\s*(?:к\.?|корпус)\s*\d+[а-яa-z]?)?)(?=,|$)/i);
   if(!suffix||saved_name&&caption(title)!==saved_name)return null;
   const label=safeLabel(caption(street)+', '+suffix[1]);
   return label&&building(label)?{button,label,street:caption(street)}:null;
  }).filter(Boolean);
  const exact=candidates.filter(candidate=>matches(candidate.label));
  if(verify){
   // Count even the rows whose house cannot be parsed. A duplicate name
   // must never make an otherwise ambiguous header look verified.
   const uniqueName=saved_name&&rows.filter(row=>caption(unique(row,'[data-testid="item-title"]'))===saved_name).length===1;
   const dialog=modal.closest('[role="dialog"]');
   const close=dialog&&unique(dialog,'button[type="button"][data-testid="modal-close-button"][aria-label="Закрыть модальное окно"]');
   if(close)click(close);
   if(!uniqueName||candidates.length!==1)return {state:'ambiguous'};
   if(step==='read_named')return {state:'saved',building:candidates[0].label};
   return {state:exact.length===1?'observed':'not_found'};
  }
  if(exact.length>1)return {state:'ambiguous'};
  if(exact.length===1)return step==='commit'?click(exact[0].button):{state:'ready'};
  if(step==='commit')return {state:'not_found'};
  const streetText=value=>(building(value).replace(/,[^,]+$/,'')||normalize(value))
   .replace(/(^|[ ,])(?:улица|ул\.?|проспект|переулок|пер\.?|набережная|наб\.?|шоссе|бульвар)(?=[ ,]|$)/g,'$1')
   .replace(/[,. ]+/g,' ').trim();
  // Bare house numbers and a missing street type are hints, never permission
  // to click. Strip the number only for ranking saved street suggestions.
  const requestedStreet=streetText(wantedBuilding?address:wanted.replace(/\s+\d+[а-яa-z]?(?:к\d+[а-яa-z]?)?$/u,''));
  // A partial name or one edit only suggests a matching saved street. It never selects its row.
  const nearStreet=value=>{
   const candidate=streetText(value);
   if(requestedStreet.length<4||candidate.length<4)return false;
   if(candidate.startsWith(requestedStreet))return true;
   if(Math.abs(candidate.length-requestedStreet.length)>1)return false;
   const [short,long]=candidate.length<=requestedStreet.length?[candidate,requestedStreet]:[requestedStreet,candidate];
   let i=0,j=0,edits=0;
   while(i<short.length&&j<long.length){
    if(short[i]===long[j]){i++;j++;continue;}
    if(++edits>1)return false;
    if(short.length===long.length){
     // Adjacent transposition, for example «Тестосвкий».
     if(short[i]===long[j+1]&&short[i+1]===long[j]){i+=2;j+=2;continue;}
     i++;
    }
    j++;
   }
   return edits+long.length-j<=1;
  };
  return alternatives(candidates.filter(candidate=>nearStreet(candidate.street)).map(candidate=>candidate.label));
 }

 const book=unique(document,'[data-widget="commonAddressBook"]');
 const panel=unique(document,'[data-widget="addressEditLayoutLeft"]');
 if(read){
  if(!header||nodes(document,'[data-widget="addressEditLayoutLeft"]').length)return {state:'waiting'};
  const books=nodes(document,'[data-widget="commonAddressBook"]');
  if(books.length>1)return {state:'unavailable'};
  const unset=nodes(header,'.checkout_a4r button').filter(node=>caption(node)==='Укажите адрес');
  if(unset.length>1)return {state:'unavailable'};
  const shown=nodes(header,'.checkout_a4r[data-content]');
  if(shown.length>1)return {state:'unavailable'};
  const label=safeLabel(caption(shown[0]??header));
  if(unset.length===1)return {state:label&&building(label)?'waiting':'not_selected'};
  if(!label||!building(label))return {state:'waiting'};
  if(step==='read_open'){
   if(book)return {state:'ready'};
   const control=unique(header,'.checkout_a4r[action],.checkout_ar4[action]:has(> .checkout_a4r[data-content])');
   return control?click(control):{state:'waiting'};
  }
  if(!book)return {state:'waiting'};
  const selected=nodes(book,'.checkout_at5');
  if(selected.length!==1)return {state:'waiting'};
  const row=selected[0],mode=caption(unique(row,'header .tsCompactControl500Medium'));
  if(mode!=='Доставка по адресу')return {state:'unavailable'};
  const exact=safeLabel(caption(unique(row,'.checkout_s9a .tsBody400Small')));
  if(!exact||!building(exact))return {state:'waiting'};
  const parts=value=>value.replace(/^россия,\s*/iu,'').split(',');
  // Compare the street and house when the provider abbreviates the header.
  // Two explicit localities must still agree.
  const exactParts=parts(exact),headerParts=parts(label);
  const abbreviated=exactParts.length===3&&headerParts.length===2&&building(exactParts.slice(1).join(','))===building(label);
  if(building(exact)!==building(label)&&!abbreviated)return {state:'waiting'};
  return {state:'selected',building:exact,header:label,mode:'courier'};
 }
 if(step==='observe'){
  if(!book)return {state:'waiting'};
  const selected=nodes(book,'.checkout_at5');
  if(selected.length!==1)return {state:'waiting'};
  const row=selected[0];
  const mode=unique(row,'header .tsCompactControl500Medium');
  const exact=unique(row,'.checkout_s9a .tsBody400Small');
  return {state:caption(mode)==='Доставка по адресу'&&matches(caption(exact))&&matches(caption(header))?'observed':'waiting'};
 }
 if(step==='open'){
  if(book||panel)return {state:'ready'};
  if(!header)return {state:'waiting'};
  const unset=nodes(header,'.checkout_a4r button').filter(node=>caption(node)==='Укажите адрес');
  if(unset.length>1)return {state:'unavailable'};
  const control=unset[0]??unique(header,'.checkout_a4r[action],.checkout_ar4[action]:has(> .checkout_a4r[data-content])');
  return control?click(control):{state:'waiting'};
 }
 if(step==='wizard'){
  if(panel)return {state:'ready'};
  if(!book)return {state:'waiting'};
  const buttons=nodes(book,'button').filter(node=>/^Выбрать(?: другой)? адрес доставки, пункт выдачи, постамат$/.test(caption(node)));
  if(!buttons.length)return {state:'waiting'};
  return click(buttons.length===1?buttons[0]:null);
 }
 if(!panel)return {state:'waiting'};
 const selector=unique(panel,'[data-widget="addressEditSelector"]');
 const couriers=selector?nodes(selector,'[tabindex="0"]').filter(node=>caption(node)==='Курьером'):[];
 const courier=couriers.length===1?couriers[0]:null;
 const activeCourier=courier?.classList.contains('b1c5_7_12-a8');
 if(step==='courier'){
  if(!couriers.length)return {state:'waiting'};
  return activeCourier?{state:'ready'}:click(courier);
 }
 const form=unique(panel,'[data-widget="addressEditForm"]');
 if(!form)return {state:'waiting'};
 const field=unique(form,'[label="Адрес"] textarea');
 const control=unique(panel,'[data-widget="addressEditConfirmButton"] button');
 const suggestionSelector='body > .vue-portal-target > [data-popper-placement="bottom-start"]:not([data-popper-reference-hidden]) .b35_6_5-a';
 if(step==='commit'){
  const heading=unique(form,'.checkout_q0a [type="header"] .p5b3_12_0-b');
  return caption(heading)==='Уточните адрес доставки'&&matches(field?.value)&&
   caption(control)==='Сохранить адрес'?click(control):{state:'waiting'};
 }
 if(step==='input'){
  if(!activeCourier||caption(control)!=='Продолжить'||!field||field.disabled||field.readOnly)return {state:'waiting'};
  const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')?.set;
  if(!set)return {state:'unavailable'};
  field.focus();set.call(field,address);field.dispatchEvent(new Event('input',{bubbles:true}));
  return {state:'dispatched'};
 }
 if(step==='candidate'||step==='select'){
  if(!activeCourier||!field||normalize(field.value)!==wanted)return {state:'waiting'};
  const candidates=nodes(document,suggestionSelector);
  if(candidates.length>30)return {state:'unavailable'};
  const labels=candidates.map(node=>safeLabel(caption(unique(node,'span.b35_6_5-b0.tsCompact400Small'))));
  const exact=candidates.filter((node,index)=>matches(labels[index])&&
   (!/санкт-петербург/i.test(address)||/санкт-петербург/i.test(labels[index])));
  if(exact.length>1)return {state:'ambiguous'};
  if(exact.length===1)return step==='select'?click(exact[0]):{state:'ready'};
  if(step==='candidate'){
   if(labels.some(Boolean))return alternatives(labels);
   if(caption(control)==='Продолжить')return {state:'waiting',query_observed:true};
  }
  return {state:'waiting'};
 }

 if(step==='continue')return activeCourier&&matches(field?.value)&&!nodes(document,suggestionSelector).length&&
  caption(control)==='Продолжить'?click(control):{state:'waiting'};
 return {state:'unavailable'};
}
