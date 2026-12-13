/** A dedicated tab survives popup closure while native/SSH diagnostics are read. */
const button=document.getElementById('collect-all-diagnostics');
button?.addEventListener('click',async()=>{
 button.disabled=true;
 try{await chrome.tabs.create({url:chrome.runtime.getURL('diagnostics.html')});}
 catch{button.textContent='Не удалось открыть диагностику — повторить';}
 finally{button.disabled=false;}
});
