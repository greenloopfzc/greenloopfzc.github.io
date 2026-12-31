(() => {
  'use strict';
  const $=s=>document.querySelector(s),app=$('#box-queue-app'),page=app.dataset.boxPage;
  const filter=$('#box-queue-filter'),list=$('#box-queue-list'),detail=$('#box-queue-detail'),message=$('#box-queue-message');
  const pending=page==='accounts',queueTitle=pending?'Boxes to review':'Exported Boxes';
  const bulkForm=$('#box-bulk-verify'), bulkCustomer=$('#box-bulk-customer');
  const bulkActions=$('[data-box-bulk-actions]');
  let selectableBoxes=new Map(), recheckDialog=null;
  let queueReveal=false,queueCard=false;
  let client,offset=0,total=0,busy=false,generation=0,selected=null,printed=null,canEdit=false;
  const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const dt=v=>v?new Date(v).toLocaleString('en-GB',{timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric'}):'Not recorded';
  const cell=v=>esc(v===null||v===undefined||v===''?'—':v);
  function finalBh(row){
    if(row.final_battery_health_unavailable===true)return 'Not available';
    return Number.isInteger(row.final_battery_health)?row.final_battery_health+'%':'Not recorded';
  }
  const state=v=>({accounts:'Awaiting verification',exported:'Verified',legacy:'Historical box · prior workflow',draft:'Box Entry',recheck:'Recheck'}[v]||v);
  const exportedPrintAllowed=()=>page==='stock_exported'&&window.GREENLOOP_PAGE_ACCESS?.pageKey===page&&window.GREENLOOP_CAN?.('view',page)===true&&window.GREENLOOP_CAN?.('print',page)===true;
  function recheckCapability(box) {
    if (pending && box.state === 'accounts') return 'verify';
    if (!pending && box.state === 'exported' && box.verified_at) return 'recheck_exported';
    return null;
  }
  function recheckControls(box) {
    const capability = recheckCapability(box);
    if (!capability || window.GREENLOOP_CAN?.(capability,page) !== true) return '';
    return `<section class="box-recheck-return" data-capability="${capability}" data-capability-page="${page}"><label>Reason for Recheck<textarea id="box-recheck-reason" rows="2" minlength="2" maxlength="1000" placeholder="Explain what needs to be checked or corrected"></textarea></label><button type="button" class="secondary-button" data-request-box-recheck>Send for Recheck</button></section>`;
  }
  async function rpc(name,args={}){const {data,error}=await client.rpc(name,args);if(error)throw error;return data;}
  const readDetail=id=>rpc(page==='accounts'?'get_accounts_verify_box_detail_v1':'get_box_workflow_v1',{p_box_id:id});
  const detailCurrent=token=>token===generation&&window.GREENLOOP_CAN?.('view',page)===true;
  const canView=()=>window.GREENLOOP_CAN?.('view',page)===true;
  const mayBulkVerify=()=>pending && canEdit && canView() && window.GREENLOOP_CAN?.('verify',page)===true;
  const mayCorrectExported=()=>!pending && canView() && window.GREENLOOP_CAN?.('recheck_exported',page)===true;
  const maySelect=()=>pending ? mayBulkVerify() : exportedPrintAllowed() || mayCorrectExported();
  const canRecheck=box=>{
    const capability=recheckCapability(box);
    return canView() && capability!==null && window.GREENLOOP_CAN?.(capability,page)===true;
  };
  const bulkInputs=()=>Array.from(list.querySelectorAll('[data-box-select]'));
  const selectedBoxes=()=>bulkInputs().filter(input=>input.checked).map(input=>selectableBoxes.get(input.value)).filter(Boolean);
  const boxArgs=boxes=>({p_box_ids:boxes.map(box=>box.id),p_revisions:boxes.map(box=>box.revision)});
  function syncBulkForm() {
    const inputs=bulkInputs();
    const choices=selectedBoxes();
    const allowed=maySelect() && queueReveal;
    const selectAll=list.querySelector('[data-box-select-all]');
    for (const input of inputs) input.disabled=busy || !allowed || !selectableBoxes.has(input.value);
    if (selectAll) {
      selectAll.disabled=busy || !allowed || !inputs.length;
      selectAll.checked=inputs.length>0 && choices.length===inputs.length;
      selectAll.indeterminate=choices.length>0 && choices.length<inputs.length;
    }
    bulkActions.hidden=!allowed;
    const recheck=bulkActions.querySelector('[data-bulk-box-recheck]');
    const recheckAllowed=pending ? mayBulkVerify() : mayCorrectExported();
    const blocked=choices.some(box=>!canRecheck(box));
    recheck.hidden=!recheckAllowed;
    recheck.disabled=busy || !choices.length || blocked;
    const note=bulkActions.querySelector('[data-bulk-box-note]');
    if(note) note.hidden=!recheckAllowed || !blocked;
    for(const button of bulkActions.querySelectorAll('[data-export-selected-boxes]')){
      button.hidden=!exportedPrintAllowed();
      button.disabled=busy || !choices.length;
    }
    if (bulkForm) {
      bulkForm.hidden=!allowed || !choices.length;
      bulkCustomer.disabled=busy || bulkForm.hidden;
      bulkForm.querySelector('button[type=submit]').disabled=busy || bulkForm.hidden;
    }
    const phones=choices.reduce((sum,box)=>sum+box.quantity,0);
    $('#box-bulk-count').textContent=`${choices.length} selected · ${phones.toLocaleString('en-GB')} phone${phones===1?'':'s'}`;
  }
  function notice(text='',error=false){message.textContent=text;message.classList.toggle('is-visible',!!text);message.classList.toggle('is-success',!error);}
  function lock(value){busy=value;queueFilters.setBusy(value);app.setAttribute('aria-busy',String(value));app.querySelectorAll('button').forEach(b=>{if(b.hasAttribute('data-show-box-list')||!b.closest('[data-box-data-table]'))b.disabled=value;});$('#box-queue-prev').disabled=value||offset===0;$('#box-queue-next').disabled=value||offset+50>=total;detail.querySelectorAll('[data-entry-only]').forEach(b=>b.disabled=value||!canEdit);if(page==='stock_exported'){const print=detail.querySelector('[data-print-box]');if(print)print.disabled=value||!exportedPrintAllowed();}syncBulkForm();}
  const queueFilters=window.GREENLOOP_FILTERS.get('box-record-filters',{
    before:filter,sortTarget:list,dateKey:'filter_date',dateLabel:page==='accounts'?'Saved':'Exported',fields:[['state','Status'],['customer_code','Customer code'],['saved_by_name','Saved by'],['verified_by_name','Verified by']],
    onChange:()=>{offset=0;queueReveal=queueCard||Object.values(queueFilters.query()).some(Boolean);return load();}
  });
  filter.hidden=true;
  const queueSummary=document.createElement('div');
  queueSummary.id=pending?'accounts-verify-summary':'exported-boxes-summary';
  queueSummary.dataset.boxListSummary='';
  list.parentElement.before(queueSummary);
  function revealQueue(){list.parentElement.hidden=!queueReveal;if(!queueReveal)list.replaceChildren();syncBulkForm();}
  function renderQueue(rows) {
    const showSelection=maySelect();
    const eligible=showSelection?rows.filter(b=>b.id && Number.isInteger(b.revision) && b.revision>=0
      && Number.isInteger(b.quantity) && b.quantity>0
      && (pending ? b.state==='accounts' : (exportedPrintAllowed() && ['exported','legacy'].includes(b.state)) || canRecheck(b))):[];
    selectableBoxes=new Map(eligible.map(b=>[b.id,b]));
    const selectionAccess=`data-capability="view" data-capability-page="${page}"`;
    const selectionHeader=showSelection?`<th scope="col"><label class="box-select-control"><input type="checkbox" data-box-select-all ${selectionAccess} aria-label="Select all boxes on this page"> Select</label></th>`:'';
    const selectionCell=box=>showSelection?`<td>${selectableBoxes.has(box.id)
      ?`<input type="checkbox" data-box-select ${selectionAccess} value="${esc(box.id)}" aria-label="Select ${esc(box.box_number)}">`:''}</td>`:'';
    list.innerHTML=rows.length?'<div class="box-table-wrap"><table class="box-table"><thead><tr>'+selectionHeader+'<th>Box</th><th>Phones</th><th>Saved · UAE</th><th>Saved by</th><th>Status</th><th>'+ (pending?'Verified':'First exported') +' · UAE</th><th>'+ (pending?'Verified by':'Latest verified by') +'</th><th>Customer</th></tr></thead><tbody>'+rows.map(b=>`<tr>${selectionCell(b)}<td><button type="button" class="quiet-link" data-search-read-only data-open-box="${esc(b.id)}">${cell(b.box_number)}</button></td><td>${cell(b.quantity)}</td><td>${cell(dt(b.saved_at))}</td><td>${cell(b.saved_by_name)}</td><td>${cell(state(b.state))}</td><td>${cell(dt(pending?b.verified_at:b.first_verified_at||b.verified_at))}</td><td>${cell(b.verified_by_name)}</td><td>${cell(b.customer_name||b.customer_code)}</td></tr>`).join('')+'</tbody></table></div>':'<p class="box-empty">No boxes found for these dates.</p>';
  }
  queueSummary.addEventListener('click',e=>{if(busy||!e.target.closest('[data-show-box-list]'))return;queueCard=true;queueReveal=true;load();});
  document.addEventListener('greenloop:accounts-section',e=>{if(page!=='accounts')return;if(e.detail.view!=='verify')generation++;closeRecheckDialog();queueCard=false;queueReveal=false;detail.hidden=true;selected=null;printed=null;revealQueue();if(e.detail.view==='verify'&&!busy){queueFilters.clear();}});
  revealQueue();
  async function load(){
    if(busy)return;const token=++generation;closeRecheckDialog();notice();selectableBoxes.clear();bulkForm?.reset();lock(true);selected=null;printed=null;detail.hidden=true;
    try {
      const data=await rpc('get_sorted_filter_records_v1',{...queueFilters.sortArgs(),p_source:page,p_filters:queueFilters.query(),p_offset:offset,p_limit:50});if(token!==generation)return;
      queueFilters.result(data);total=data.total;renderQueue(data.rows);
      queueFilters.externalFilters([{label:'Card',value:queueCard?queueTitle:'',clear:()=>{queueCard=false;queueReveal=Object.values(queueFilters.query()).some(Boolean);return load();}}]);
      queueSummary.innerHTML=`<button type="button" class="accounts-section-card" data-show-box-list ${pending?'data-show-account-boxes':''} data-capability="view" data-capability-page="${page}" aria-pressed="${queueReveal}"><span class="accounts-card-icon" aria-hidden="true">${pending?'✓':'▣'}</span><strong>${queueTitle}</strong><small>${total.toLocaleString('en-GB')} ${total===1?'box':'boxes'} ${pending?'pending':'exported'}</small></button>`;
      revealQueue();
      $('#box-queue-count').textContent=total?`${offset+1}–${Math.min(offset+50,total)} of ${total} boxes`:'0 boxes';
    }catch(e){if(token===generation){list.innerHTML='';total=0;notice(e.message||'Boxes could not be loaded.',true);}}finally{lock(false);}
  }
  list.addEventListener('change',event=>{
    if (busy || !maySelect()) return;
    if (event.target.matches('[data-box-select-all]')) {
      for (const input of bulkInputs()) input.checked=event.target.checked;
    } else if (!event.target.matches('[data-box-select]')) return;
    if(bulkCustomer) bulkCustomer.innerHTML=window.GREENLOOP_ACCOUNTS.customerOptions(bulkCustomer.value);
    syncBulkForm();
  });
  bulkForm?.addEventListener('submit',async event=>{
    event.preventDefault();
    if (busy || !mayBulkVerify() || !queueReveal) return;
    const boxes=selectedBoxes();
    if (!boxes.length || !bulkForm.reportValidity()) return;
    const customer=bulkCustomer.value;
    const label=bulkCustomer.selectedOptions[0].textContent;
    const count=boxes.length, boxText=`${count} box${count===1?'':'es'}`;
    const numbers=boxes.map(b=>b.box_number).join(', ');
    if (!window.confirm(`Verify ${boxText} for ${label} and move them to Stock Exported?\n\n${numbers}`)) return;
    const token=generation;
    let errorMessage='';
    lock(true);
    try {
      const verified=await rpc('verify_boxes_v1',{
        ...boxArgs(boxes),p_customer_id:customer
      });
      if (verified!==count) throw Error('Verification could not be confirmed. Check the refreshed box list.');
    } catch(error) {
      errorMessage=error.message || 'The selected boxes could not be verified. Check the refreshed box list.';
    } finally {
      lock(false);
    }
    if (!detailCurrent(token) || !mayBulkVerify()) return;
    offset=0;
    const next=token+1;
    await load();
    if (detailCurrent(next)) notice(errorMessage || `${boxText} verified for ${label} and moved to Stock Exported.`,Boolean(errorMessage));
  });
  function closeRecheckDialog() {
    recheckDialog?.close();
    recheckDialog?.remove();
    recheckDialog=null;
  }

  function reviewBulkRecheck() {
    const boxes=selectedBoxes();
    if(busy || !queueReveal || !boxes.length || boxes.some(box=>!canRecheck(box))) return;
    const token=generation;
    const title=pending?'Send Selected for Recheck':'Send Selected for Correction';
    const action=pending?'request_accounts_boxes_recheck_v1':'request_exported_boxes_recheck_v1';
    const dialog=document.createElement('dialog');
    dialog.className='box-bulk-dialog';
    dialog.setAttribute('aria-labelledby','box-bulk-recheck-title');
    const capability=pending?'verify':'recheck_exported';
    dialog.innerHTML=`<form novalidate data-capability="${capability}" data-capability-page="${page}">
      <h2 id="box-bulk-recheck-title">${title}</h2>
      <p>${boxes.length} selected · ${boxes.reduce((count,box)=>count+box.quantity,0).toLocaleString('en-GB')} phones</p>
      <label>Common reason <textarea name="common" maxlength="1000" rows="2" autofocus></textarea></label>
      <div class="box-bulk-recheck-list">${boxes.map(box=>`<label>${esc(box.box_number)} · ${box.quantity} phones
        <input type="text" data-box-reason maxlength="1000" placeholder="Use common reason"></label>`).join('')}</div>
      ${pending?'':'<label class="box-bulk-custody"><input name="inCustody" type="checkbox"> I confirm all selected boxes are physically at Greenloop.</label>'}
      <p role="alert" data-box-bulk-error hidden></p>
      <div class="box-actions">
        <button class="primary-button" type="submit">Send to Box Entry</button>
        <button class="secondary-button" type="button" data-cancel-box-bulk data-capability="view" data-capability-page="${page}">Cancel</button>
      </div>
    </form>`;
    const form=dialog.querySelector('form');
    const errorField=dialog.querySelector('[data-box-bulk-error]');
    const showError=message=>{errorField.textContent=message;errorField.hidden=false;};
    dialog.querySelector('[data-cancel-box-bulk]').addEventListener('click',closeRecheckDialog);
    dialog.addEventListener('cancel',event=>{event.preventDefault();closeRecheckDialog();});
    form.addEventListener('submit',async event=>{
      event.preventDefault();
      if(busy || !detailCurrent(token) || boxes.some(box=>!canRecheck(box))) return;
      const common=form.elements.common.value.trim();
      const reasons=Array.from(form.querySelectorAll('[data-box-reason]'),field=>field.value.trim()||common);
      const invalid=reasons.findIndex(reason=>reason.length<2 || reason.length>1000);
      if(invalid>=0){
        showError('Enter a reason of 2 to 1000 characters for '+boxes[invalid].box_number+'.');
        form.querySelectorAll('[data-box-reason]')[invalid].focus();
        return;
      }
      if(!pending && !form.elements.inCustody.checked){
        showError('Confirm that all selected boxes are physically at Greenloop.');
        form.elements.inCustody.focus();
        return;
      }
      closeRecheckDialog();
      lock(true);
      let failure='';
      try{
        const moved=await rpc(action,{...boxArgs(boxes),p_reasons:reasons});
        if(moved!==boxes.length) throw Error('The bulk transfer could not be verified. Check the refreshed box list.');
      }catch(error){
        failure=error.message||'The selected boxes could not be sent to Box Entry.';
      }finally{
        lock(false);
      }
      if(!detailCurrent(token)) return;
      offset=0;
      await load();
      if(detailCurrent(token+1)) notice(failure||`${boxes.length} ${boxes.length===1?'box':'boxes'} sent to Box Entry for ${pending?'Recheck':'correction'}.`,Boolean(failure));
    });
    recheckDialog=dialog;
    app.append(dialog);
    dialog.showModal();
  }

  function renderDetail(data,keepCustomer=false){
    const customerChoice=keepCustomer?detail.querySelector("#box-customer")?.value:null;
    selected=data;printed=null;const b=data.box;
    const rows=page==='accounts'
      ?data.lines.map(row=>({...row,sim_type:row.esim_only===true?'e-Sim':'-'}))
      :data.lines;
    const columns=[['S.No','serial_no'],['IMEI','imei'],['Model','model'],['GB','storage_gb'],['Grade','final_grade'],...(page==='accounts'?[['Final BH','final_battery_health'],['e-Sim','sim_type']]:[]),['Color','color'],['Stock Channel','stock_channel'],['Supplier','supplier_name'],['Supplier code','supplier_code'],['Stock received · UAE','received_at'],['Invoice','invoice_number'],['Stock/Batch No','batch_number']];
    const channelSummary=window.GREENLOOP_STOCK?.channelSummary?.(data.lines);
    detail.innerHTML=`<div class="box-detail-heading"><div><span class="gl-wordmark gl-wordmark-small"><img src="assets/greenloop-fzc-logo.jpg" alt="Greenloop FZC"></span><h2>${cell(b.box_number)}</h2><p>${cell(state(b.state))} · ${data.lines.length} phones</p>${channelSummary?`<p>${esc(channelSummary)}</p>`:""}${b.customer_code?`<p>Customer: ${cell(b.customer_name||b.customer_code)}</p>`:""}</div><div class="box-actions">${downloads.buttons('data-export-box-report',page,'print')}<button class="secondary-button" type="button" data-print-box data-search-read-only ${page==='stock_exported'?'data-capability="print" data-capability-page="stock_exported"':''}>Print Box</button>${b.state==='accounts'&&page==='accounts'&&canEdit?'<button class="secondary-button" type="button" data-confirm-print data-entry-only hidden>Printing completed</button><button class="primary-button" type="button" data-verify-box data-entry-only>Verify Box</button>':''}<button class="secondary-button" type="button" data-close-box data-search-read-only>Close</button></div></div><p class="box-review-note">${b.state==='accounts'?'Review every phone and its source details. Choose Verify Box, or send it back for Recheck with a reason.':b.state==='legacy'?'Historical box from before Accounts verification was introduced.':'Verified by '+cell(b.verified_by_name)+' · '+cell(dt(b.verified_at))}</p>${b.recheck_count&&b.recheck_reason?`<div class="br-reason"><strong>Resubmitted after Recheck · ${cell(dt(b.last_sent_at))}</strong><p>${cell(b.recheck_reason)}</p></div>`:''}${recheckControls(b)}${page==='accounts'?window.GREENLOOP_ACCOUNTS?.picker(b)||'':''}<div class="box-table-wrap"><table class="box-table"><thead><tr>${columns.map(([label])=>'<th>'+esc(label)+'</th>').join('')}</tr></thead><tbody>${rows.map(row=>'<tr>'+columns.map(([,key])=>'<td>'+cell(key==='received_at'?dt(row[key]):key==='final_battery_health'?finalBh(row):key==='stock_channel'?row[key]||'Not recorded':row[key])+'</td>').join('')+'</tr>').join('')}</tbody></table></div>`;
    window.GREENLOOP_SORTING.table('box-detail-lines',detail.querySelector('table'),rows,columns.map(([label,key])=>[key,label,['serial_no','final_battery_health'].includes(key)?'number':undefined]));
    if(customerChoice && detail.querySelector("#box-customer"))detail.querySelector("#box-customer").value=customerChoice;
    detail.hidden=false;
  }
  async function open(id){
    if(busy)return;
    const token=generation;
    lock(true);notice();detail.hidden=true;selected=null;
    try{
      if(page==='accounts'&&canEdit)await window.GREENLOOP_ACCOUNTS.reloadCustomers();
      if(!detailCurrent(token))return;
      const data=await readDetail(id);
      if(!detailCurrent(token))return;
      renderDetail(data);
      detail.scrollIntoView({behavior:'smooth',block:'start'});
    }catch(e){if(detailCurrent(token))notice(e.message,true);}finally{lock(false);}
  }

  const downloads=window.GREENLOOP_REPORT_DOWNLOADS;
  function withBoxStockLabels(data){
    const lines=data.lines.map(row=>{
      const source=window.GREENLOOP_STOCK?.resolve?.(row);
      const receipt_quantity=source?.received_quantity??row.receipt_quantity;
      const batch_number=source?.batch_number||row.batch_number;
      return {
        ...row,receipt_quantity,
        supplier_code:window.GREENLOOP_SUPPLIER_RECEIPT_LABEL?.(source?.supplier_code||row.supplier_code,receipt_quantity,null)||row.supplier_code,
        supplier_name:row.supplier_name??source?.supplier_name,
        invoice_number:row.invoice_number||source?.invoice_number,
        received_at:row.received_at||source?.received_at,
        batch_number:window.GREENLOOP_BATCH_LABEL?.(batch_number,{...row,batch_number,receipt_quantity})||batch_number
      };
    });
    return {...data,lines};
  }

  async function exportSelectedBoxes(kind){
    const boxes=selectedBoxes();
    if(busy || !queueReveal || !exportedPrintAllowed() || !boxes.length || !['excel','pdf'].includes(kind)) return;
    const token=generation;
    const allowed=()=>token===generation && queueReveal && exportedPrintAllowed();
    lock(true);
    notice();
    try{
      const details=await rpc('get_selected_export_boxes_v1',boxArgs(boxes));
      if(!allowed()) return;
      if(!Array.isArray(details) || details.length!==boxes.length || details.some((data,index)=>{
        const box=boxes[index];
        return data?.box?.box_id!==box.id || data.box.box_number!==box.box_number
          || data.box.revision!==box.revision || data.box.state!==box.state
          || !Array.isArray(data.lines) || data.lines.length!==box.quantity
          || data.lines.some(row=>typeof row?.imei!=='string' || !row.imei.trim());
      })) throw Error('Selected boxes changed during download. Refresh and select them again.');
      const allRows=[];
      let headers;
      const pdfRowGroups=details.map(data=>{
        const report=downloads.boxReport(withBoxStockLabels(data));
        headers=['S.No','Box Number',...report.headers.slice(1),'First Export · UAE'];
        const exported=dt(data.box.first_verified_at);
        const rows=report.rows.map(row=>{
          const entry=[allRows.length+1,data.box.box_number,...row.slice(1),exported];
          allRows.push(entry);
          return entry;
        });
        return {label:data.box.box_number+' · '+report.subtitle+' · First export '+exported,rows};
      });
      await downloads.output(kind,{
        title:'Selected Box IMEIs',subtitle:`${boxes.length} ${boxes.length===1?'box':'boxes'} · ${allRows.length} phones`,
        headers,rows:allRows,pdfRowGroups,wrapWords:true,numericColumns:[0]
      },allowed,page,'print');
    }catch(error){
      if(allowed()) notice(error.message||'The selected IMEIs could not be downloaded.',true);
    }finally{
      lock(false);
    }
  }

  async function exportData(kind,whole=false){
    if(busy||!window.GREENLOOP_CAN?.('print',page))return;
    const token=generation,id=selected?.box.box_id;
    const allowed=()=>token===generation&&window.GREENLOOP_CAN?.('view',page)===true&&window.GREENLOOP_CAN?.('print',page)===true&&(whole||selected?.box.box_id===id);
    lock(true);notice();
    try{
      let report;
      if(whole){
        const args={...queueFilters.sortArgs(),p_source:page,p_filters:queueFilters.query(),p_limit:50};
        const data=await downloads.collect(p_offset=>rpc('get_sorted_filter_records_v1',{...args,p_offset}),allowed);
        report=null;
        for(const box of data.rows){
          if(!allowed())throw Error('Report access changed.');
          const detail=await rpc('get_box_workflow_v1',{p_box_id:box.id});
          if(box.revision!=null&&detail.box.revision!==box.revision)throw Error('Box changed during download. Retry.');
          const part=downloads.boxReport(detail);
          if(!report)report={title:'Export Data',subtitle:'All phones in matching export boxes',headers:['S.No','Box',...part.headers.slice(1)],rows:[]};
          for(const row of part.rows)report.rows.push([report.rows.length+1,box.box_number,...row.slice(1)]);
        }
        if(!report)throw Error('No export data matches these filters.');
      }else report=downloads.boxReport(await rpc('get_box_workflow_v1',{p_box_id:id}));
      await downloads.output(kind,report,allowed,page,'print');
    }catch(e){notice(e.message,true);}finally{lock(false);}
  }
  if(page==='stock_exported'){
    const actions=document.createElement('div');actions.className='box-actions';list.before(actions);
    Promise.resolve(window.GREENLOOP_ACCESS_READY).then(()=>{actions.innerHTML=downloads.buttons('data-export-all',page,'print');});
    actions.addEventListener('click',e=>{const b=e.target.closest('[data-export-all]');if(b)exportData(b.dataset.exportAll,true);});
  }
  async function printBox(){if(busy||!selected)return;const token=generation;lock(true);notice();try{
    if(page==='stock_exported'&&!exportedPrintAllowed())throw Error('Stock Exported print permission is required.');
    const data=await readDetail(selected.box.box_id);
    if(!detailCurrent(token))return;
    renderDetail(data,true);
    if(page==='stock_exported'){
      if(!selected.lines.length)throw Error('Print a non-empty box.');
      if(!window.GREENLOOP_BOX_PRINT||!window.GREENLOOP_STOCK_EXPORTED_PDF)throw Error('Print tools are unavailable. Refresh and try again.');
      const snapshot={id:selected.box.box_id,revision:selected.box.revision};
      const printData=withBoxStockLabels(selected);
      await window.GREENLOOP_BOX_PRINT.open(printData,{createReport:data=>window.GREENLOOP_STOCK_EXPORTED_PDF.create(data),allowed:()=>exportedPrintAllowed()&&selected?.box.box_id===snapshot.id&&selected?.box.revision===snapshot.revision,afterPrintMessage:'Print dialog opened. You can also download this full Stock Exported report as PDF.'});
      return;
    }
    printed={id:selected.box.box_id,revision:selected.box.revision};window.print();
    const confirm=detail.querySelector('[data-confirm-print]');if(confirm){confirm.hidden=false;notice('When the sheet has printed successfully, choose Printing completed.');}
  }catch(e){notice(e.message,true);}finally{lock(false);}}
  async function confirmPrint(){
    if(busy||!canEdit||!printed)return;
    const token=generation,{id,revision}=printed;
    lock(true);
    try{
      await rpc('mark_box_printed_v1',{p_box_id:id,p_revision:revision});
      if(!detailCurrent(token))return;
      const data=await readDetail(id);
      if(!detailCurrent(token))return;
      renderDetail(data,true);
      notice('Printing confirmed. Review the details, then Verify Box.');
    }catch(e){if(detailCurrent(token))notice(e.message,true);}finally{lock(false);}
  }
  async function verify(){
    if(busy||!canEdit||!selected||page!=='accounts')return;
    const customer=detail.querySelector('#box-customer');
    if(!customer||!customer.value){notice('Select a customer before verifying this box.',true);customer?.reportValidity();return;}
    const customerId=customer.value;
    if(!window.confirm(`Verify ${selected.box.box_number} (${selected.lines.length} phones) for ${customer.selectedOptions[0].textContent} and move it to Stock Exported?`))return;
    lock(true);let done=false;try{await rpc('verify_box_v2',{p_box_id:selected.box.box_id,p_revision:selected.box.revision,p_customer_id:customerId});done=true;}catch(e){notice(e.message,true);}finally{lock(false);}
    if(done){offset=0;await load();notice('Box verified and moved to Stock Exported.');}
  }
  async function requestRecheck(){
    if (busy || !selected || window.GREENLOOP_CAN?.('view',page) !== true) return;
    const box = selected.box;
    const capability = recheckCapability(box);
    if (!capability || window.GREENLOOP_CAN?.(capability,page) !== true) return;
    const reasonField = detail.querySelector('#box-recheck-reason');
    const reason = reasonField?.value.trim() || '';
    if (reason.length < 2 || reason.length > 1000) {
      notice('Enter a reason for Recheck (2 to 1000 characters).',true);
      reasonField?.focus();
      return;
    }
    if (!pending && !window.confirm('Confirm '+box.box_number+' is physically at Greenloop and send it back to Box Entry for Recheck? Accounts will verify it again after correction.')) return;
    const token = generation;
    const action = pending ? 'request_box_recheck_v1' : 'request_exported_box_recheck_v1';
    lock(true);
    try {
      await rpc(action,{p_box_id:box.box_id,p_revision:box.revision,p_reason:reason});
    } catch(e) {
      if (detailCurrent(token)) notice(e.message,true);
      return;
    } finally {
      lock(false);
    }
    if (detailCurrent(token)) {
      offset=0;
      await load();
      if (detailCurrent(token+1)) notice('Box returned to Box Entry for Recheck. Print the corrected box and send it to Accounts for verification.');
    }
  }
  filter.addEventListener('submit',e=>{e.preventDefault();if(!busy){offset=0;load();}});
  $('#clear-box-dates').addEventListener('click',()=>{if(busy)return;filter.reset();offset=0;queueCard=false;queueReveal=false;queueFilters.clear();});
  $('#box-queue-prev').addEventListener('click',()=>{if(!busy&&offset>0){offset-=50;load();}});
  $('#box-queue-next').addEventListener('click',()=>{if(!busy&&offset+50<total){offset+=50;load();}});
  app.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||busy||b.disabled)return;if(b.hasAttribute('data-bulk-box-recheck'))reviewBulkRecheck();else if(b.hasAttribute('data-export-selected-boxes'))exportSelectedBoxes(b.dataset.exportSelectedBoxes);else if(b.hasAttribute('data-export-box-report'))exportData(b.dataset.exportBoxReport);else if(b.dataset.openBox)open(b.dataset.openBox);else if(b.hasAttribute('data-print-box'))printBox();else if(b.hasAttribute('data-confirm-print'))confirmPrint();else if(b.hasAttribute('data-verify-box'))verify();else if(b.hasAttribute('data-request-box-recheck'))requestRecheck();else if(b.hasAttribute('data-close-box')){if(page==='stock_exported')window.GREENLOOP_BOX_PRINT?.clear();detail.hidden=true;selected=null;printed=null;}});
  for(const event of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])window.addEventListener(event,()=>{generation++;closeRecheckDialog();selected=null;printed=null;detail.hidden=true;detail.replaceChildren();queueReveal=false;queueCard=false;selectableBoxes.clear();bulkForm?.reset();revealQueue();});
  async function init(){client=window.GREENLOOP_GET_CLIENT();const {data,error}=await client.auth.getSession();if(error)throw error;if(!data.session){location.replace('index.html');return;}await window.GREENLOOP_ACCESS_READY;await window.GREENLOOP_STOCK?.ready();if(window.GREENLOOP_PAGE_ACCESS?.pageKey!==page)throw Error('You do not have permission to view this page.');canEdit=window.GREENLOOP_PAGE_ACCESS.canEdit===true;if(page==='accounts')await window.GREENLOOP_ACCOUNTS.init({client,canEdit,lock,notice,isBusy:()=>busy});app.hidden=false;await load();}
  init().catch(e=>{const n=$('#permission-message');n.textContent=e.message;n.hidden=false;});
})();
