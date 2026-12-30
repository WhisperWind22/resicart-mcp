// Serialized into the isolated world. The second argument selects pure URL
// validation for the worker; the one-argument call only reads the paginator.
export function freshNextPage({expectedURL,expectedQuery},candidate){
 const reading=arguments.length===1;
 const page_url=reading?location.href:null;
 const empty=()=>reading?{page_url:location.href,next_url:null}:null;
 const validURL=value=>typeof value==='string'&&value.length>0&&value.length<=32768&&
  !/[\x00-\x20\x7f#\\]|%(?![\da-fA-F]{2})/.test(value)&&value.isWellFormed();
 const parse=(value,base)=>{
  try{decodeURI(value);return new URL(value,base);}catch{return null;}
 };
 if(reading&&page_url!==expectedURL||!validURL(expectedURL)||typeof expectedQuery!=='string'||
  !expectedQuery.trim()||expectedQuery.length>200||/[\x00-\x1f\x7f]/.test(expectedQuery)||!expectedQuery.isWellFormed())return empty();
 const current=parse(expectedURL);
 if(!current||current.protocol!=='https:'||!['www.ozon.ru','ozon.ru'].includes(current.host)||
  !expectedURL.startsWith(current.origin+current.pathname+'?'))return empty();
 const previous=current.searchParams;
 const exact=(params,key,value)=>params.getAll(key).length===1&&params.get(key)===value;
 if(!exact(previous,'miniapp','supermarket')||!exact(previous,'text',expectedQuery))return empty();
 const freshRoute=/^\/category\/(?:supermarket-[a-zA-Z0-9_-]+|hleb-94622000)\/?$/.test(current.pathname)||
  exact(previous,'deny_category_prediction','true')&&(
   exact(previous,'category_was_predicted','true')&&current.pathname==='/category/frukty-i-yagody-92012000/'||
   exact(previous,'brand_was_predicted','true')&&/^\/category\/supermarket-25000\/[a-z0-9][a-z0-9-]*-[0-9]+\/$/.test(current.pathname));
 if(!freshRoute)return empty();
 const additions=[
  ['layout_page_index',/^\d+$/u],['page',/^2$/u],['paginator_token',/^\d{7}$/u],
  ['search_page_state',/^[a-zA-Z0-9._~=-]{136}$/u],['start_page_id',/^[a-zA-Z0-9._~=-]{32}$/u],
 ];
 if(additions.some(([key])=>previous.has(key)))return empty();
 if(reading){
  const nodes=document.querySelectorAll('[id^="state-infiniteVirtualPaginator-"][data-state]');
  if(nodes.length!==1)return empty();
  const raw=nodes[0].getAttribute('data-state');
  if(typeof raw!=='string'||raw.length>524288)return empty();
  try{
   const state=JSON.parse(raw);
   if(!state||!Object.hasOwn(state,'nextPage'))return empty();
   candidate=state.nextPage;
  }catch{return empty();}
 }
 if(!validURL(candidate))return empty();
 // Resolve the exact observed URL; never synthesize path, flags or pagination
 // values. Reject URL normalization tricks before resolving a relative link.
 const question=candidate.indexOf('?');
 if(question===-1)return empty();
 const head=candidate.slice(0,question);
 if(head!==current.pathname&&head!==current.origin+current.pathname)return empty();
 const next=parse(candidate,current);
 if(!next||next.origin!==current.origin||next.pathname!==current.pathname)return empty();
 const params=next.searchParams;
 if(params.size!==previous.size+additions.length||additions.some(([key,pattern])=>{
  const values=params.getAll(key);
  return values.length!==1||!pattern.test(values[0]);
 }))return empty();
 for(const key of new Set(previous.keys())){
  const before=previous.getAll(key),after=params.getAll(key);
  if(before.length!==after.length||before.some((value,i)=>value!==after[i]))return empty();
 }
 if(!reading)return next.href;
 return location.href===page_url?{page_url,next_url:next.href}:{page_url:location.href,next_url:null};
}

export function validFreshNext(current,next,query){
 return freshNextPage({expectedURL:current,expectedQuery:query},next)!==null;
}
