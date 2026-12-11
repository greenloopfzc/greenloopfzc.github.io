/* B-DEPT work tray: scanning selects existing pending work; it never saves QC. */
(() => {
 'use strict';
 const valid=v=>/^\d{15}$/.test(v),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 function mount({host,getRows,reload,render,start,allowed,blocked,resetDrafts}){
  const panel=document.createElement('section');panel.className='b-dept-scan';panel.setAttribute('aria-label','Scan B-DEPT phones');
  panel.innerHTML='<div class="b-dept-scan-field"><label for="b-dept-scan-imei">Scan / paste IMEIs</label><input id="b-dept-scan-imei" type="text" inputmode="numeric" autocomplete="off" maxlength="15" data-rapid-imei data-b-dept-scan data-imei-scan data-capability="entry" data-capability-page="frame_department" placeholder="Scan a phone or paste an Excel IMEI column"><small>Each scan adds a new line. The scanner stays ready for the next phone.</small></div><div class="b-dept-scan-actions"><button type="button" class="secondary-button" data-frame-show-all data-capability="view" data-capability-page="frame_department" data-search-read-only>Auto Pick</button><button type="button" class="secondary-button" data-frame-clear-tray data-capability="view" data-capability-page="frame_department" data-search-read-only>Clear Tray</button><span data-frame-scan-count role="status" aria-live="polite"></span></div>';
  host.querySelector('#lab-work-filters').before(panel);
  const input=panel.querySelector('input'),count=panel.querySelector('[data-frame-scan-count]');
  let entries=[],selected=true,running=false,resetting=false,ticket=0,stopped=false,loadedAt=0,invalidValues=[],lastCapture=-Infinity;
  // Completed rows are a display-only record of this tray's confirmed transfers.
  const completed=new Map();
  let autoOrder=[];
  const can=()=>!stopped&&!blocked()&&Boolean(window.document?.body?.contains(input))&&allowed(),queue=()=>new Map(getRows().map(r=>[String(r.imei),r]));
  function status(){const loaded=entries.filter(e=>e.state==='loaded').length,done=entries.filter(e=>e.state==='complete').length,bad=entries.filter(e=>e.state==='error').length;count.textContent=selected?`${entries.length} selected · ${loaded} loaded${done?' · '+done+' completed':''}${bad?' · '+bad+' need checking':''}`:'All pending phones loaded'+(completed.size?' · '+completed.size+' completed':'');if(invalidValues.length)count.textContent+=` · ${invalidValues.length} invalid value(s): ${invalidValues.slice(0,3).join(', ')}`;input.disabled=!can();}
  function select(rows){
   if(!selected){
    const byStep=new Map(rows.map(row=>[String(row.step_id),row]));
    for(const [step,saved] of completed){
     const current=byStep.get(step);
     if(current&&current.completion_revision!==saved.completion_revision) completed.delete(step);
     else byStep.set(step,saved);
    }
    autoOrder=[...new Set([...autoOrder,...byStep.keys()])].filter(step=>byStep.has(step));
    return autoOrder.map(step=>byStep.get(step));
   }
   const byImei=new Map(rows.map(row=>[String(row.imei),row]));
   const display=entries.map((entry,i)=>{
    const row=entry.state==='complete'?completed.get(entry.stepId):entry.state==='loaded'?byImei.get(entry.imei):null;
    return row?{...row,scan_line:i+1}:{imei:entry.imei,scan_line:i+1,scan_issue:entry.message||'Checking this phone…',scan_entry:i,scan_loading:entry.state==='checking'};
   });
   return display.concat(Array.from({length:Math.max(1,10-entries.length)},(_,i)=>({scan_empty:true,scan_line:entries.length+i+1})));
  }
  function changed(){if(!window.document?.body?.contains(input)||stopped)return;status();render();}
  async function explain(entry,revision){
   const record=await window.GREENLOOP_IMEI_STAGE_NOTICE?.lookup?.(entry.imei);
   if(revision!==ticket||!can())return;
   entry.record=record;
   if(!record){entry.message='Could not check the current stage. Scan again.';return;}
   entry.message=record.matched_type==='secondary'?`This is IMEI 2 of IMEI 1 ${record.primary_imei||'not recorded'}. Use IMEI 1.`:record?.found?`Current stage: ${window.GREENLOOP_DEPT_NAME(record.current_stage||'not recorded')}. This phone is not available in pending B-DEPT work.`:'IMEI not found in the software.';
  }
  async function process(revision){
   let reloaded=false;
   try{
    while(revision===ticket&&can()){
     const pending=entries.filter(e=>e.state==='checking').slice(0,100);
     if(!pending.length)break;
     const active=()=>revision===ticket&&can();
     try{
      const identities=await window.GREENLOOP_IMEI_CANONICAL.resolve(pending.map(e=>e.imei),active);
      if(!active())return;
      for(const entry of pending){
       const identity=identities.get(entry.imei);
       if(!identity)throw Error('Phone identity check stopped. Scan again.');
       entry.imei=identity.imei;
      }
      const reuse=queue();
      if(!reloaded&&(Date.now()-loadedAt>3000||pending.some(e=>!reuse.has(e.imei)))){await reload();loadedAt=Date.now();reloaded=true;}
      if(!active())return;
      const current=queue(),seen=new Set(entries.filter(e=>e.state==='loaded'||e.state==='complete').map(e=>e.imei));
      const missing=[];
      for(const entry of pending){
       if(seen.has(entry.imei)){entry.state='error';entry.message='Duplicate IMEI in this tray.';continue;}
       seen.add(entry.imei);
       if(current.has(entry.imei)){entry.state='loaded';entry.message='';}else missing.push(entry);
      }
      changed();
      for(const entry of missing){
       await explain(entry,revision);if(!active())return;
       entry.state='error';changed();
      }
     }catch(error){
      if(!active())return;
      for(const entry of pending.filter(e=>e.state==='checking')){entry.state='error';entry.message=error.message||'Could not load this phone. Scan again.';}
      changed();
     }
    }
   }finally{running=false;status();if(can()&&entries.some(e=>e.state==='checking')){running=true;void process(ticket);}}
  }
  function add(values){
   if(resetting||!can())return;
   if(host.querySelector('tr[data-busy="yes"]')){count.textContent='Wait for the current Save to finish, then scan again.';return;}
   const first=!selected||!entries.length;
   if(!selected)entries=autoOrder.filter(step=>completed.has(step))
    .map(step=>({imei:String(completed.get(step).imei),state:'complete',stepId:step}));
   selected=true;
   for(const imei of values)entries.push({imei,state:'checking',message:'Loading…'});
   input.value='';lastCapture=performance.now();
   changed();input.focus();
   if(!running){
    running=true;const revision=ticket;
    void (async()=>{
     try{if(first)await start();}
     catch(error){if(revision===ticket&&can()){for(const e of entries.filter(e=>e.state==='checking')){e.state='error';e.message=error.message||'Could not open the scan tray.';}changed();}}
     await process(revision);
    })();
   }
  }
  function readInput(field) {
   field.value=field.value.replace(/\D/g,'').slice(0,15);
   if(valid(field.value))add([field.value]);
  }
  host.addEventListener('input',event=>{
   if(event.target===input||event.target.matches('[data-frame-empty-imei]'))readInput(event.target);
  });
  host.addEventListener('keydown',event=>{
   if(event.target!==input&&!event.target.matches('[data-frame-empty-imei]'))return;
   if(event.key==='Tab'&&!event.target.value&&performance.now()-lastCapture<250){event.preventDefault();return;}
   if(event.key==='Enter'){event.preventDefault();readInput(event.target);}
  });
  const pasted=e=>{if(e.target!==input&&!e.target.matches('[data-frame-empty-imei]'))return;e.preventDefault();e.stopImmediatePropagation();if(!can())return;const text=e.clipboardData?.getData('text/plain')||e.clipboardData?.getData('text')||'',values=[],issues=[];for(const raw of text.split(/[\s,;]+/)){const value=raw.replace(/^["']|["']$/g,'').replace(/[\u0660-\u0669\u06f0-\u06f9]/g,c=>String(c.charCodeAt(0)-(c.charCodeAt(0)>=0x6f0?0x6f0:0x660)));if(!value||/^imei(?:1)?$/i.test(value))continue;if(valid(value))values.push(value);else issues.push(value);}invalidValues.push(...issues);if(values.length)add(values);else status();};
  window.addEventListener('paste',pasted,true);
  async function resetTray(showPending) {
   if(stopped||blocked()||window.GREENLOOP_CAN?.('view','frame_department')!==true)return;
   const revision=++ticket;
   resetting=true;
   selected=!showPending;entries=[];completed.clear();autoOrder=[];invalidValues=[];input.value='';
   resetDrafts?.();
   try{
    await start();
    if(revision!==ticket||stopped)return;
    changed();
    if(showPending){await reload();if(revision===ticket&&!stopped)changed();}
    else if(can())input.focus();
   }catch(error){if(revision===ticket)count.textContent=error.message||'Pending phones could not load. Try Auto Pick again.';}
   finally{if(revision===ticket)resetting=false;}
  }
  async function loadStock(imeis,active) {
   if(stopped||running||resetting||blocked()||!active())return false;
   if((entries.length||completed.size||invalidValues.length||input.value.trim())&&!window.confirm(`Load ${imeis.length} pending B-DEPT phone(s) and replace the current tray selection?`))return false;
   const revision=++ticket;
   resetting=true;
   try{
    await start();
    if(revision!==ticket||!active()||stopped)return false;
    completed.clear();autoOrder=[];
    entries=imeis.map(imei=>({imei,state:'loaded',message:'',source:'stock'}));
    selected=true;invalidValues=[];input.value='';loadedAt=Date.now();
    changed();
    return true;
   }finally{if(revision===ticket)resetting=false;}
  }
  panel.querySelector('[data-frame-show-all]').onclick=()=>void resetTray(true);
  panel.querySelector('[data-frame-clear-tray]').onclick=()=>void resetTray(false);
  host.addEventListener('click',e=>{const b=e.target.closest('[data-frame-scan-location]');if(!b)return;const item=entries[Number(b.dataset.frameScanLocation)];if(!item?.record||!can())return;void window.GREENLOOP_IMEI_STAGE_NOTICE.show({imei:item.imei,knownRecord:item.record,title:'Phone unavailable in B-DEPT',message:item.message});});
  function stop(){stopped=true;resetting=false;ticket++;entries=[];completed.clear();autoOrder=[];selected=true;status();}
  for(const event of ['greenloop:office-locked','greenloop:signed-out','pagehide'])window.addEventListener(event,stop);
  window.addEventListener('greenloop:permissions-changed',()=>{
   completed.clear();entries=entries.filter(entry=>entry.state!=='complete');
   if(!allowed()){
    stop();
    if(window.GREENLOOP_CAN?.('view','frame_department')===true) render();
    return;
   }
   stopped=false;changed();
  });
  window.addEventListener('pageshow',event=>{if(event.persisted&&window.document?.body?.contains(input)){stopped=false;status();if(can())void reload().then(changed).catch(()=>{});}});
  status();
  return{panel,select,loadStock,sync:status,get busy(){return running||resetting||entries.some(e=>e.state==='checking');},refresh(){loadedAt=Date.now();const current=queue();for(const e of entries)if(e.state==='loaded'&&!current.has(e.imei)){e.state='error';e.message='This phone is no longer pending in B-DEPT. Refresh or check its current location.';}status();},completedRows(){return [...completed.values()];},complete(row){
   const stepId=String(row.step_id);
   completed.set(stepId,{...row,scan_completed:true});
   for(const entry of entries) if(entry.imei===String(row.imei)&&entry.state==='loaded'){
    entry.state='complete';entry.stepId=stepId;
   }
   status();
  },issueMarkup(row){
   if(row.scan_empty)return `<tr class="b-dept-empty-row"><td><input type="text" inputmode="numeric" maxlength="15" autocomplete="off" placeholder="Scan IMEI" aria-label="Scan IMEI line ${row.scan_line}" data-frame-empty-imei data-rapid-imei data-capability="entry" data-capability-page="frame_department" ${can()?'':'disabled'}></td>${Array.from({length:8},()=>'<td>—</td>').join('')}<td><button type="button" class="line-save" disabled>Complete</button></td></tr>`;
   return `<tr class="b-dept-scan-result ${row.scan_loading?"is-loading":"is-error"}"><td colspan="10"><span class="b-dept-scan-line">Line ${row.scan_line}</span><strong>${esc(row.imei)}</strong><span>${esc(row.scan_issue)}</span>${entries[row.scan_entry]?.record?`<button type="button" class="secondary-button" data-frame-scan-location="${row.scan_entry}" data-capability="view" data-capability-page="frame_department" data-search-read-only>Current location</button>`:''}</td></tr>`;}};
 }
 window.GREENLOOP_B_DEPT_SCAN={mount};
})();
