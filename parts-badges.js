(() => {
'use strict';
let inFlight=false,locked=false,pageHidden=false,epoch=0,lastUser;
const allowed=()=>window.GREENLOOP_PAGE_ACCESS?.pageKey==='parts'&&window.GREENLOOP_CAN?.('view','parts')===true;
const elements=()=>[...document.querySelectorAll('[data-parts-pending]')];
const names={ordered:['Parts Ordered','IMEIs awaiting parts issue'],returned:['Parts Returned','IMEIs awaiting return review'],cancelled:['Cancelled Phones','phones with parts to collect']};
function reset(){for(const el of elements()){el.hidden=false;el.textContent='…';el.dataset.countState='loading';el.title='Checking pending IMEI count';el.closest('button').setAttribute('aria-label',names[el.dataset.partsPending][0]+', checking pending IMEI count');}}
function render(data){const values={};for(const key of ['ordered','returned','cancelled']){const raw=data?.[key];if(!((typeof raw==='number'||typeof raw==='string'&&/^\d+$/.test(raw))&&Number.isSafeInteger(Number(raw))&&Number(raw)>=0))throw new Error('Invalid pending IMEI counts');values[key]=Number(raw);}for(const el of elements()){const n=values[el.dataset.partsPending],label=names[el.dataset.partsPending];el.textContent=n.toLocaleString('en-GB');el.hidden=n===0;el.dataset.countState='ready';el.title=n+' '+label[1];el.closest('button').setAttribute('aria-label',label[0]+', '+n+' '+label[1]);}}
function stale(){for(const el of elements()){el.dataset.countState='stale';el.title='Pending IMEI count temporarily unavailable';el.closest('button').setAttribute('aria-label',names[el.dataset.partsPending][0]+', pending IMEI count temporarily unavailable');}}
async function refresh(){
  if(inFlight||locked||pageHidden||!allowed())return;
  inFlight=true;
  const requestEpoch=epoch;
  let deadline;
  try{
    const result=await Promise.race([GREENLOOP_GET_CLIENT().rpc('get_parts_pending_counts_v2'),new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(new Error('Pending IMEI count request timed out')),10000);
    })]);
    if(requestEpoch!==epoch||locked||pageHidden||!allowed())return;
    if(result.error)throw result.error;
    render(result.data);
  }catch(_){if(requestEpoch===epoch&&!locked&&!pageHidden&&allowed())stale();}
  finally{clearTimeout(deadline);inFlight=false;}
}
function hide(){for(const el of elements()){el.hidden=true;el.textContent='';el.closest('button').setAttribute('aria-label',names[el.dataset.partsPending][0]);}}
async function init(){
  await window.GREENLOOP_ACCESS_READY;
  if(!allowed()||!elements().length)return;
  window.addEventListener('greenloop:office-locked',()=>{locked=true;epoch++;hide();});
  window.addEventListener('greenloop:permissions-changed',()=>{epoch++;hide();});
  window.addEventListener('pagehide',()=>{pageHidden=true;epoch++;});
  window.addEventListener('pageshow',event=>{pageHidden=false;if(event.persisted)void refresh();});
  document.addEventListener('greenloop:refresh-sidebar-counts',refresh);
  GREENLOOP_GET_CLIENT().auth?.onAuthStateChange?.((event,session)=>{
    const user=session?.user?.id||null;
    if(event==='SIGNED_OUT'||(lastUser&&user!==lastUser)){epoch++;hide();}
    lastUser=user;
  });
  reset();
  await refresh();
}
init().catch(()=>stale());
})();
