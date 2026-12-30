import {abort,validatePageResult} from './browser-observations.mjs';
import {fail} from './schema.mjs';
import {readPage} from './page-reader.mjs';
import {freshNextPage,validFreshNext} from './search-fresh-page.mjs';

// The full search page owns the query and channel proof. Its native nextPage
// can render only a grid, without the search bar. Never persist or return its URL.
export async function readFreshContinuation(adapter,snapshot,signal,deadline){
 const store='ozon_fresh',api=adapter.api;
 const {tabID,documentId,documentURL,query}=snapshot;
 const guard=async()=>{
  abort(signal);if(adapter.closed)fail('STOPPED');
  await adapter.permitted(store);abort(signal);
  if(adapter.clock()>=deadline)fail('BROWSER_TIMEOUT');
 };
 if(!documentId)fail('SEARCH_CURSOR_EXPIRED');
 await guard();
 const [source]=await api.scripting.executeScript({target:{tabId:tabID,documentIds:[documentId]},world:'ISOLATED',
  func:freshNextPage,args:[{expectedURL:documentURL,expectedQuery:query}]});
 const url=source?.result?.next_url;
 if(source?.frameId!==0||source.documentId!==documentId||source.result?.page_url!==documentURL||
  !validFreshNext(documentURL,url,query))fail('SEARCH_CURSOR_EXPIRED');
 const parent=await adapter.tab(store);
 if(parent.id!==tabID||parent.url!==documentURL||parent.pendingUrl)fail('SEARCH_CURSOR_EXPIRED');
 await guard();
 const {id}=await api.tabs.create({url,active:false});
 try{
  for(;;){
   await guard();
   const tab=await api.tabs.get(id);
   if(tab.incognito!==false)fail('WRONG_PAGE');
   if(tab.pendingUrl&&tab.pendingUrl!==url||!tab.pendingUrl&&tab.url&&tab.url!==url)fail('SEARCH_CURSOR_EXPIRED');
   if(tab.status==='complete'&&tab.url===url&&!tab.pendingUrl)break;
   await adapter.sleep(200,signal);
  }
  await guard();
  const [frame]=await api.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:'ISOLATED',func:readPage,
   args:[{store,kind:'catalog',expectedURL:url,expectedQuery:query,limit:500,freshFragment:true}]});
  const after=await api.tabs.get(id);
  await guard();
  if(after.url!==url||after.pendingUrl||frame?.frameId!==0||!frame.documentId)fail('SEARCH_CURSOR_EXPIRED');
  const result=validatePageResult(store,frame.result,url,500,500);
  if(frame.result.search_query!==query)fail('SEARCH_CURSOR_EXPIRED');
  return result;
 }finally{
  const tab=await api.tabs.get(id).catch(()=>null);
  if(tab&&!tab.active&&(tab.pendingUrl||tab.url)===url)await api.tabs.remove(id);
 }
}
