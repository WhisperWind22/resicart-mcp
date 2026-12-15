/** Isolated-world search input only. No arbitrary clicks, submit, fetch or storage. */
export function setLavkaQuery({expectedURL,query}){
 if(location.href!==expectedURL)return {error:'PAGE_CHANGED'};
 const u=new URL(location.href);
 if(u.origin!=='https://lavka.yandex.ru'||u.hash||!/^\/(?:search\/?)?$/.test(u.pathname))return {error:'WRONG_PAGE'};
 if(typeof query!=='string'||!query.length||query.length>200||/[\x00-\x1f\x7f]/.test(query))return {error:'INVALID_ARGUMENTS'};
 const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).display!=='none'&&getComputedStyle(e).visibility!=='hidden';
 const text=(document.title+' '+(document.body?.innerText??'').slice(0,1000));
 if(/подтвердите,? что вы|проверка браузера|captcha|access denied|verify you are human/i.test(text)||[...document.querySelectorAll('iframe[src*="captcha"],iframe[src*="challenge"]')].some(visible))return {error:'CHALLENGE_REQUIRED'};
 if([...document.querySelectorAll('input[type="password"]')].some(visible))return {error:'LOGIN_REQUIRED'};
 const inputs=[...document.querySelectorAll('input[type="search"],input[role="searchbox"],input[placeholder*="Поиск"],input[placeholder*="Найти"]')].filter(e=>visible(e)&&!e.disabled&&!e.readOnly);
 if(inputs.length!==1)return {error:'SEARCH_UI_REQUIRED'};
 const input=inputs[0];
 if(input.type==='password'||input.closest('[data-testid="checkout"],[data-testid="cart"],form[action*="checkout"]'))return {error:'SEARCH_UI_REQUIRED'};
 const scope=u.pathname==='/'?'main':'main [data-testid="search-result"]';
 const urls=[...document.querySelectorAll(scope+' [data-testid="product-card"] a[href]')].slice(0,2500).filter(visible).map(a=>{try{const x=new URL(a.href);if(x.origin!==u.origin||x.hash||!/^\/(?:(?:supermarket\/)?good|product|products|item|goods)\/[a-zA-Z0-9_-]+\/?$/.test(x.pathname))return null;x.search='';return x.href;}catch{return null;}}).filter(Boolean);
 const before_signature=[...new Set(urls)].sort().join('\n');
 const previous_query=input.value;
 const document_ready=['loading','interactive','complete'].includes(document.readyState)?document.readyState:null;
 // Visible SSR inputs may precede the active search handler. This refusal is
 // pre-mutation: the adapter may wait for readiness without replaying input.
 if(document_ready!=='complete')return {error:'CATALOG_NOT_READY',mutation_started:false,document_ready,
  previous_query_empty:previous_query==='',input_connected:input.isConnected===true,post_input_matches_query:input.value===query,changed:false};
 const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')?.set;
 if(!set)return {error:'SEARCH_UI_REQUIRED'};
 set.call(input,query);
 input.dispatchEvent(new Event('input',{bubbles:true}));
 input.dispatchEvent(new Event('change',{bubbles:true}));
 // React-style onChange search is supported. No generic form submission or
 // Enter key: an unknown form could change checkout/account state.
 if(location.href!==expectedURL){
  const next=new URL(location.href);
  if(next.origin!==u.origin||next.username||next.password||next.port||next.hash||!/^\/search\/?$/.test(next.pathname)||next.searchParams.size!==1||next.searchParams.getAll('text').length!==1||next.searchParams.get('text')!==query)return {error:'PAGE_CHANGED'};
 }
 if(input.value!==query)return {error:'SEARCH_QUERY_UNVERIFIED'};
 return {page_url:location.href,previous_query,before_signature,query,changed:previous_query!==query,
  document_ready,previous_query_empty:previous_query==='',input_connected:input.isConnected===true,post_input_matches_query:input.value===query};
}
