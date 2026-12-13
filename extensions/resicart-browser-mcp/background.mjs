import {Connection} from './connection.mjs';
const connection=new Connection(chrome);
connection.listen();
// Also recover after an extension reload or a new service-worker incarnation.
connection.restore().catch(()=>{});
chrome.action.onClicked.addListener(async()=>{
 const url=chrome.runtime.getURL('connect.html');
 const pages=await chrome.tabs.query({url}).catch(()=>[]);
 if(pages.length)await chrome.tabs.update(pages[0].id,{active:true});
 else await chrome.tabs.create({url,active:true});
});
