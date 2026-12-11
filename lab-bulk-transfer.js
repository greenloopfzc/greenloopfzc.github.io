/* A scanned handover list; completion uses the existing Lab action grant. */
(() => {
  'use strict';
  let root,context,epoch=0,rows=[],queue=[],processing=false,working=false,pending=null,needsRecheck=false,scanRows=[],lastCapture=-Infinity;
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const canEdit=()=>window.GREENLOOP_PAGE_ACCESS?.pageKey==='lab_glass'&&window.GREENLOOP_PAGE_ACCESS?.canEdit===true&&window.GREENLOOP_CAN?.('entry','lab_glass')===true;
  const alive=revision=>revision===epoch&&root?.isConnected&&canEdit();
  const client=()=>window.GREENLOOP_GET_CLIENT();
  const el=id=>root?.querySelector('[data-lbt-'+id+']');
  function message(text='',error=false){if(!root)return;const host=el('message');host.textContent=text;host.classList.toggle('is-error',error);host.hidden=!text;}
  function dirty(){return context?.hasDrafts?.()===true;}
  function render(){
    if(!root)return;
    const ready=rows.filter(row=>row.ready&&!row.verification_pending).length,busy=working||processing,locked=working||!!pending;
    context?.onBusy?.(locked);
    el('count').textContent=String(rows.length);el('summary').textContent=`${rows.length} phone${rows.length===1?'':'s'} · ${ready} ready${queue.length?' · '+queue.length+' scans queued':''}`;
    el('rows').innerHTML=scanRows.length?scanRows.map((entry,i)=>{
      const r=entry.phone;
      if(!r)return '<tr class="'+(entry.issue?'lbt-scan-error':'lbt-scan-loading')+'"><td>'+(i+1)+'</td><td><strong>'+esc(entry.imei)+'</strong></td><td colspan="7">'+esc(entry.issue?[entry.issue.reason,entry.issue.stage&&'Current stage: '+entry.issue.stage].filter(Boolean).join(' · '):'Loading…')+'</td></tr>';
      return `<tr class="${r.verification_pending?'lbt-unverified':r.ready?'lbt-ready':'lbt-blocked'}"><td>${i+1}</td><td><strong>${esc(r.imei)}</strong></td><td>${esc(r.model||'—')}</td><td>${esc(r.storage_gb?Number(r.storage_gb)>=1024&&Number(r.storage_gb)%1024===0?Number(r.storage_gb)/1024+' TB':r.storage_gb+' GB':'—')}</td><td>${esc(r.color||'—')}</td><td>${esc(r.technician||'Unassigned')}</td><td>${esc(r.supplier_code||'—')}</td><td><span class="lbt-state">${r.verification_pending?'Recheck required':r.ready?'Ready for Final QC':'Not ready'}</span>${r.reasons?.length?`<small>${esc(r.reasons.join(' '))}</small>`:''}</td><td><button type="button" class="secondary-button" data-lbt-remove="${esc(r.device_id)}" data-capability="entry" data-capability-page="lab_glass"${busy||locked?' disabled':''} aria-label="Remove ${esc(r.imei)} from this transfer list">Remove</button></td></tr>`;}).join(''):'<tr><td colspan="9" class="lbt-empty">Scan or enter the completed phones to prepare a handover.</td></tr>';
    el('scan').disabled=locked||!canEdit();el('add').disabled=locked||!canEdit();
    el('recheck').disabled=busy||locked||!rows.length||!canEdit();
    el('transfer').disabled=busy||!canEdit()||!rows.length||queue.length>0||(!pending&&(needsRecheck||ready!==rows.length));
    el('transfer').textContent=working?'Transferring…':pending?'Retry Transfer to Final QC':'Transfer All to Final QC';
    el('close').disabled=busy||!!pending;
  }
  const readiness=()=>window.GREENLOOP_LAB_TRANSFER;
  function focus(){if(!root||el('scan').disabled)return;el('scan').focus();}
  function enqueueMany(values,rejected=[]){
    if(!canEdit()||working||pending)return;
    if(dirty()){message('Save or discard the changed Lab lines before preparing a bulk transfer.',true);return;}
    el('scan').value='';lastCapture=performance.now();
    for(const item of rejected)scanRows.push({imei:item.imei,issue:{reason:item.message}});
    for(const value of values){
      const imei=String(value??'').trim();if(!imei)continue;
      const entry={imei};scanRows.push(entry);
      if(!/^[0-9]{15}$/.test(imei)){entry.issue={reason:'Use one complete 15-digit IMEI.'};continue;}
      if(scanRows.some(row=>row!==entry&&row.imei===imei&&!row.issue)){entry.issue={reason:'Duplicate IMEI in this tray.'};continue;}
      queue.push(entry);
    }
    render();focus();void drain();
  }
  function enqueue(value){enqueueMany([value]);}
  async function drain(){
    if(processing)return;processing=true;const revision=epoch;render();
    try{while(queue.length&&alive(revision)){
      const entry=queue.shift();
      try{
        const current=()=>alive(revision);
        const identities=await window.GREENLOOP_IMEI_CANONICAL.resolve([entry.imei],current);
        if(!current())return;
        const identity=identities.get(entry.imei);
        if(!identity)throw Error('Phone identity check stopped. Scan again.');
        const phone=await readiness().check(identity.imei,current);if(!phone||!alive(revision))return;
        if(rows.some(row=>row.device_id===phone.device_id||row.imei===phone.imei))entry.issue={reason:'Duplicate IMEI in this tray.'};
        else if(!phone.ready)entry.issue=readiness().issue(phone,entry.imei);
        else{entry.imei=phone.imei;entry.phone=phone;rows.push(phone);}
      }catch(error){if(!alive(revision))return;entry.issue=readiness().errorIssue(entry.imei,error);}
      render();
    }}finally{if(alive(revision)){processing=false;render();}}
  }
  async function recheck(){
    if(processing||working||pending||!canEdit())return;
    if(dirty()){message('Save or discard the changed Lab lines before rechecking.',true);return;}
    processing=true;const revision=epoch,checked=[],issues=[];render();let failed=false;
    try{for(const row of rows){
      try{const phone=await readiness().check(row.imei,()=>alive(revision));if(!phone||!alive(revision))return;if(phone.ready)checked.push(phone);else issues.push(readiness().issue(phone,row.imei));}
      catch(error){if(!alive(revision))return;checked.push({...row,verification_pending:true});failed=true;issues.push({...readiness().errorIssue(row.imei,error),reason:(error.message||'Could not recheck this phone.')+' Prepared phone retained; recheck before transfer.'});}
    }
    const byDevice=new Map(checked.map(row=>[row.device_id,row]));
    const byImei=new Map(issues.map(issue=>[issue.imei,issue]));
    for(const entry of scanRows){if(!entry.phone)continue;entry.phone=byDevice.get(entry.phone.device_id);if(!entry.phone)entry.issue=byImei.get(entry.imei)||{reason:'Phone no longer available for transfer.'};}
    rows=checked;needsRecheck=failed;message(failed?'Readiness could not be confirmed. Recheck before transfer.':issues.length?'Unavailable phones removed. Remaining phones are ready.':'All phones are ready. You can transfer the list.',failed||issues.length>0);render();
    if(issues.length)await readiness().show(issues,{input:el('scan'),isCurrent:()=>alive(revision),summary:'Recheck required. Unverified phones are kept.'});
    }finally{if(alive(revision)){processing=false;render();focus();}}
  }
  async function transfer(){
    if(working||processing||queue.length||!canEdit()||!rows.length)return;
    if(dirty()){message('Save or discard the changed Lab lines before transfer.',true);return;}
    if(!pending&&(needsRecheck||rows.some(row=>!row.ready)))return;
    pending ||= {p_request_id:crypto.randomUUID(),p_items:rows.slice(0,500).map(row=>({imei:row.imei,step_id:row.step_id,selection_token:row.selection_token}))};
    working=true;let continueTransfer=false;const revision=epoch;render();message('Transferring all phones to Final QC…');
    try{
      const r=await client().rpc('transfer_lab_bulk_to_final_qc_v1',pending);if(!alive(revision))return;
      if(r.error){
        // A database rejection is rolled back. A lost connection may have committed;
        // keep its exact request key and command for an idempotent retry.
        if(/^(?:[0-9A-Z]{5})$/.test(r.error.code||'')&&!/^PGRST/.test(r.error.code)&&!['55P03','57014','40003'].includes(r.error.code)){pending=null;needsRecheck=true;message((r.error.message||'Transfer was rejected.')+' Recheck the list before trying again.',true);await readiness().show([readiness().errorIssue((r.error.message||'').match(/\b\d{15}\b/)?.[0]||'Selected phones',r.error)],{input:el('scan'),isCurrent:()=>alive(revision),title:'Transfer rejected',summary:'Transfer rejected. Recheck the saved list.'});}
        else message((r.error.message||'Connection interrupted.')+' Retry this same transfer to confirm its result. Keep this page open.',true);
        return;
      }
      const result=r.data,expected=pending.p_items.map(row=>row.imei).sort();
      if(!result||result.transfer_id!==pending.p_request_id||result.status!=='final_qc_pending'||result.transferred_count!==expected.length||!Array.isArray(result.imeis)||JSON.stringify([...result.imeis].sort())!==JSON.stringify(expected)){
        message('The transfer result could not be confirmed. Retry this same transfer to check its saved result.',true);return;
      }
      const count=result.transferred_count,done=new Set(expected);rows=rows.filter(row=>!done.has(row.imei));scanRows=scanRows.filter(entry=>!entry.phone||!done.has(entry.phone.imei));pending=null;needsRecheck=false;continueTransfer=rows.length>0;
      message(`${count} phone${count===1?'':'s'} transferred to Final QC.${rows.length?' '+rows.length+' remaining phones will transfer next.':''}`);
      document.dispatchEvent(new CustomEvent('greenloop:notifications-changed'));
      try{await context?.onTransferred?.(result);}catch{if(alive(revision))message(`${count} phones transferred to Final QC. Refresh the workbench to update its cards.`);}
    }catch(error){if(alive(revision))message((error.message||'Connection interrupted.')+' Retry this same transfer to confirm its result. Keep this page open.',true);}
    finally{if(alive(revision)){working=false;render();if(!pending)focus();}}
    if(continueTransfer&&alive(revision))await transfer();
  }
  function mount(host,options={}){
    unmount();if(!host||window.location.hash.toLowerCase()==='#frame'||window.GREENLOOP_PAGE_ACCESS?.pageKey!=='lab_glass')return;
    context=options;root=document.createElement('section');root.className='lab-bulk-transfer';host.append(root);
    root.innerHTML=`<button type="button" class="lbt-launch" data-lbt-open data-capability="view" data-capability-page="lab_glass" aria-expanded="false" aria-controls="lab-bulk-panel"><span class="lbt-icon" aria-hidden="true">⇥</span><span><strong>Bulk Transfer to Final QC</strong><small>Scan completed phones and hand them over together.</small></span><span class="lbt-launch-count" data-lbt-count>0</span><span aria-hidden="true">→</span></button>
      <div id="lab-bulk-panel" data-lbt-panel hidden><div class="lbt-panel-heading"><h2>Completed phones handover</h2><button type="button" class="secondary-button" data-lbt-close data-capability="view" data-capability-page="lab_glass">Close</button></div>
      <form class="lbt-scan-form" data-lbt-form><label for="lab-bulk-imei">Scan or enter IMEI<input id="lab-bulk-imei" data-lbt-scan data-rapid-imei data-capability="entry" data-capability-page="lab_glass" inputmode="numeric" autocomplete="off" placeholder="15-digit IMEI" maxlength="15"></label><button type="submit" class="primary-button" data-lbt-add data-capability="entry" data-capability-page="lab_glass">Add phone</button></form>
      <p class="lbt-message" data-lbt-message role="status" aria-live="polite" hidden></p><div class="lbt-toolbar"><strong data-lbt-summary>0 phones · 0 ready</strong><div><button type="button" class="secondary-button" data-lbt-recheck data-capability="entry" data-capability-page="lab_glass">Recheck list</button><button type="button" class="primary-button" data-lbt-transfer data-capability="entry" data-capability-page="lab_glass">Transfer All to Final QC</button></div></div>
      <div class="lbt-table-scroll"><table class="lbt-table"><thead><tr><th>#</th><th>IMEI</th><th>Model</th><th>GB</th><th>Color</th><th>Technician</th><th>Supplier code</th><th>Readiness</th><th>List</th></tr></thead><tbody data-lbt-rows></tbody></table></div></div>`;
    el('open').addEventListener('click',()=>{if(dirty()){message('Save or discard changed Lab lines before preparing a bulk transfer.',true);el('panel').hidden=false;el('open').setAttribute('aria-expanded','true');return;}const open=el('panel').hidden;if((working||pending)&&!open)return;el('panel').hidden=!open;el('open').setAttribute('aria-expanded',String(open));if(open)focus();});
    el('close').addEventListener('click',()=>{if(working||pending||processing)return;el('panel').hidden=true;el('open').setAttribute('aria-expanded','false');el('open').focus();});
    el('form').addEventListener('submit',event=>{event.preventDefault();enqueue(el('scan').value);});
    el('scan').addEventListener('input',()=>{if(/^[0-9]{15}$/.test(el('scan').value.trim()))enqueue(el('scan').value);});
    el('scan').addEventListener('keydown',event=>{if(event.key==='Tab'&&!el('scan').value&&performance.now()-lastCapture<250)event.preventDefault();});
    el('scan').addEventListener('paste',event=>{const text=event.clipboardData?.getData('text')||'';if(!/[\s,;]+/.test(text.trim()))return;event.preventDefault();const parsed=window.GREENLOOP_BULK_IMEI.parse(text);enqueueMany(parsed.valid,parsed.rejected);});
    el('recheck').addEventListener('click',recheck);el('transfer').addEventListener('click',transfer);
    root.addEventListener('click',event=>{const button=event.target.closest('[data-lbt-remove]');if(!button||processing||working||pending||!canEdit())return;rows=rows.filter(row=>row.device_id!==button.dataset.lbtRemove);scanRows=scanRows.filter(entry=>entry.phone?.device_id!==button.dataset.lbtRemove);render();});
    if(options.standalone){root.classList.add('lbt-standalone');el('open').hidden=true;el('close').hidden=true;el('panel').hidden=false;}
    render();if(options.standalone)focus();
  }
  function unmount(){epoch++;context?.onBusy?.(false);root?.remove();root=null;context=null;rows=[];queue=[];processing=false;working=false;pending=null;needsRecheck=false;scanRows=[];lastCapture=-Infinity;}
  for(const event of ['greenloop:office-locked','greenloop:signed-out','pagehide'])window.addEventListener(event,unmount);
  window.addEventListener('greenloop:permissions-changed',()=>{if(!canEdit())unmount();});
  window.addEventListener('beforeunload',event=>{if(working||pending){event.preventDefault();event.returnValue='';}});
  window.GREENLOOP_LAB_BULK={mount,unmount,isBusy:()=>working||!!pending};
})();
