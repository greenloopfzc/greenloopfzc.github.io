(() => {
  'use strict';
  if(window.GREENLOOP_SUSPICIOUS_BADGE)return;window.GREENLOOP_SUSPICIOUS_BADGE=true;
  let busy=false,locked=false,pageHidden=false,epoch=0;
  function display(data){if(locked||pageHidden||!window.GREENLOOP_CAN?.('view','suspicious_activity'))return;const link=document.querySelector('.sidebar-nav a[href="suspicious-activity.html"]');if(!link)return;let badge=link.querySelector('.sa-alert-count');if(!badge){badge=document.createElement('span');badge.className='nav-count sa-alert-count';badge.style.cssText='margin-left:auto;min-width:21px;height:21px;border-radius:999px;padding:0 6px;flex-shrink:0;box-sizing:border-box;white-space:nowrap;background:#b65343;color:white;text-align:center;font-size:11px;font-weight:800;line-height:21px;box-shadow:0 2px 5px #75453644';link.append(badge);}badge.textContent=String(data.new);badge.hidden=!data.new;badge.setAttribute('aria-label',`${data.new} unreviewed activity alerts`);}
  async function refresh(){
    if(busy||locked||pageHidden||!window.GREENLOOP_CAN?.('view','suspicious_activity'))return;
    busy=true;
    const requestEpoch=epoch;
    try{
      const result=await window.GREENLOOP_GET_CLIENT().rpc('get_suspicious_summary_v1');
      if(requestEpoch===epoch&&!result.error&&result.data)display(result.data);
    }catch{}finally{busy=false;}
  }
  function clear(){epoch++;document.querySelector('.sidebar-nav .sa-alert-count')?.remove();}
  document.addEventListener('greenloop:refresh-sidebar-counts',refresh);
  window.addEventListener('greenloop:permissions-changed',clear);
  window.addEventListener('greenloop:signed-out',clear);
  window.addEventListener('greenloop:office-locked',()=>{locked=true;clear();});
  window.addEventListener('pagehide',()=>{pageHidden=true;epoch++;});
  window.addEventListener('pageshow',event=>{pageHidden=false;if(event.persisted)void refresh();});
  (async()=>{await window.GREENLOOP_ACCESS_READY;await refresh();})();
})();
