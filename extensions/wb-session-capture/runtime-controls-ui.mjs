import {requestRuntimeControl} from './runtime-controls.mjs';
import {loadAutoStatus} from './oneclick-auto.mjs';

const ERRORS={
  CONTROL_NOT_CONFIGURED:'Перезапуск MCP не настроен. Укажите службу MCP в настройках управляющего хоста по инструкции ResiCart.',
  CONTROL_CONFIG_INVALID:'Настройки управления MCP некорректны. Проверьте конфигурацию управляющего хоста.',
  CONTROL_BUSY:'На хосте уже выполняется другое действие. Дождитесь его завершения.',
  CONTROL_FAILED:'Хост не смог выполнить действие. Проверьте состояние службы MCP и её журнал.',
  NATIVE_REQUEST_INVALID:'Обновите расширение и Native Messaging helper до одной версии.',
  SESSION_TARGET_INVALID:'Проверьте настройки хоста MCP для Native Messaging.',
  CONTROL_OUTCOME_UNKNOWN:'Результат действия неизвестен. Проверьте состояние MCP перед повтором. Автоматического повтора нет.',
};

export function mountRuntimeControls(api,doc,{locks=globalThis.navigator?.locks}={}){
  const reset=doc.getElementById('reset-cooldown'),restart=doc.getElementById('restart-mcp');
  const store=doc.getElementById('cooldown-store'),message=doc.getElementById('runtime-message');
  if(!reset||!restart||!store||!message)return;
  let busy=false;
  const disable=value=>{reset.disabled=value;restart.disabled=value;store.disabled=value;};
  async function run(operation){
    if(busy)return;
    if(!locks?.request){message.textContent='Обновите Chrome: блокировка одновременных действий недоступна.';return;}
    busy=true;disable(true);
    try{
      await locks.request('localcart-session-refresh',{ifAvailable:true},async lock=>{
        if(!lock){message.textContent='Уже выполняется обновление сессий или другое действие. Дождитесь завершения.';return;}
        if(api.storage?.local&&['STARTING','RUNNING'].includes((await loadAutoStatus(api.storage.local)).code)){
          message.textContent='Уже выполняется автоматическое обновление сессий. Дождитесь завершения очереди.';return;
        }
        message.textContent=operation==='reset_cooldown'?'Передаю команду сброса cooldown…':'Перезапускаю MCP…';
        const result=await requestRuntimeControl(api.runtime,operation,{store:store.value});
        if(result.ok===true){
          message.textContent=operation==='reset_cooldown'?
            'Сброс cooldown передан. Работающие процессы снимут локальную паузу при следующем запросе. Магазин может снова ограничить запросы.':
            'MCP перезапущен: служба снова активна. Если клиент потерял соединение, подключитесь к MCP заново.';
        }else message.textContent=result.code==='CONTROL_NOT_CONFIGURED'&&operation==='reset_cooldown'?
          'Хост MCP для сброса cooldown не настроен. Проверьте session-target.json для Native Messaging.':
          ERRORS[result.code]??ERRORS.CONTROL_OUTCOME_UNKNOWN;
      });
    }catch{message.textContent='Не удалось выполнить действие. Проверьте подключение к MCP.';}
    finally{busy=false;disable(false);}
  }
  reset.onclick=()=>run('reset_cooldown');
  restart.onclick=()=>run('restart_mcp');
}
