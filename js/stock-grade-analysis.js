(() => {
 'use strict';
 const allLabels={supplier:'All suppliers',batch:'All stock / batches',invoice:'All invoices'};
 const title='Stock Grade & Work Analysis',cap=c=>window.GREENLOOP_CAN?.(c,'reports')===true,allowed=()=>cap('view')&&cap('stock_grade_analysis');
 const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),num=v=>Number(v||0).toLocaleString('en-GB'),pct=(v,q)=>q?(100*v/q).toFixed(1)+'%':'—';
 const keys=['qty','a','b','d','glass','polish','other','pending','returned','qc_waiting','grade_missing','qc_record_missing','returned_ungraded'];
 const columns=r=>[['model','Model'],['qty','Qty'],['a','A'],['b','B'],['d','D'],['glass','Glass'],['polish','Polish'],...(r.totals.other?[['other','Other grades']]:[]),...[['qc_waiting','Initial QC pending'],...(r.totals.grade_missing?[['grade_missing','Grade missing']]:[]),...(r.totals.qc_record_missing?[['qc_record_missing','QC record missing']]:[])],...(r.totals.returned?[['returned','Returned']]:[])];
 const eligibleKeys=keys.filter(key=>key!=='returned'&&key!=='returned_ungraded');
 const percentageColumns=r=>columns(r).filter(([key])=>key!=='returned')
  .map(([key,label])=>[key,key==='qty'?'Eligible Qty':label]);
 const percentageValue=(row,key)=>key==='qty'?num(row.eligible_counts.qty):pct(row.eligible_counts[key],row.eligible_counts.qty);
 const names=r=>r.names_allowed===true&&window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;
 const supplier=(s,r)=>window.GREENLOOP_STOCK?.labelRow(s)||window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(s.supplier_code,s.stock_quantity,names(r)?s.supplier_name:null,'Not recorded');
 function validate(r){
  const validEligible=x=>{
   const e=x.eligible_counts;
   return e&&eligibleKeys.every(k=>Number.isSafeInteger(e[k])&&e[k]>=0&&e[k]<=e.qty&&e[k]<=x[k]&&x[k]-e[k]<=x.returned)
    &&e.qty===x.qty-x.returned&&e.a+e.b+e.d+e.other+e.pending===e.qty
    &&e.pending===e.qc_waiting+e.grade_missing+e.qc_record_missing;
  };
  const counts=x=>x&&keys.every(k=>Number.isSafeInteger(x[k])&&x[k]>=0)&&x.a+x.b+x.d+x.other+x.pending+x.returned_ungraded===x.qty&&x.pending===x.qc_waiting+x.grade_missing+x.qc_record_missing&&x.glass<=x.qty&&x.polish<=x.qty&&x.returned<=x.qty&&x.returned_ungraded<=x.returned&&validEligible(x);
  if(!r||r.grading_version!=='20261116-returned-grade-report-1'||typeof r.selected!=='boolean'||!r.catalogue||!Array.isArray(r.catalogue.suppliers)||!Array.isArray(r.catalogue.batches)||!Array.isArray(r.stocks)||!Array.isArray(r.rows)||!Array.isArray(r.other_grades)||!counts(r.totals)||!Number.isSafeInteger(r.totals.stock_quantity)||!Number.isSafeInteger(r.totals.unentered)||!r.rows.every(x=>typeof x.model==='string'&&counts(x))||new Set(r.rows.map(x=>x.model)).size!==r.rows.length||!keys.every(k=>r.rows.reduce((s,x)=>s+x[k],0)===r.totals[k])||!eligibleKeys.every(k=>r.rows.reduce((s,x)=>s+x.eligible_counts[k],0)===r.totals.eligible_counts[k])||!Number.isFinite(Date.parse(r.generated_at))||typeof r.snapshot!=='string')throw Error('The Stock Grade Analysis percentage update could not be verified. Install its database update, then refresh.');
  if(!r.stocks.every(s=>Number.isSafeInteger(s.stock_quantity)&&s.stock_quantity>=0)||r.stocks.reduce((sum,s)=>sum+s.stock_quantity,0)!==r.totals.stock_quantity||r.totals.unentered!==Math.max(0,r.totals.stock_quantity-r.totals.qty)||!r.other_grades.every(g=>typeof g.grade==='string'&&Number.isSafeInteger(g.qty)&&g.qty>0)||r.other_grades.reduce((sum,g)=>sum+g.qty,0)!==r.totals.other)throw Error('The stock analysis totals are incomplete. Refresh to retry.');
  return r;
 }
 window.GREENLOOP_STOCK_GRADE_FORMAT={title,num,columns,percentageColumns,percentageValue,supplier,validate};
 let root=null,host=null,data=null,filters={},epoch=0,busy=false,exporting=false,sort='model',dir=1,pdfUrl='',pdfFile='',detail=null,detailEpoch=0,detailBusy=false,detailRequest=null;
 const modelPageSize=50;
 let modelPage=null;
 const $=s=>root?.querySelector(s),ordered=rows=>[...rows].sort((a,b)=>dir*(sort==='model'?a.model.localeCompare(b.model,'en',{numeric:true,sensitivity:'base'}):a[sort]-b[sort]));
 function message(text='',error=false){const el=$('#sga-message');if(el){el.textContent=text;el.hidden=!text;el.classList.toggle('is-error',error);}}
 function controls(){
  if(!root)return;
  root.querySelectorAll('button,select').forEach(el=>{el.disabled=busy||exporting||!allowed()||!cap(el.dataset.capability||'stock_grade_analysis');});
  root.querySelectorAll('[data-sga-export]').forEach(el=>{el.hidden=!cap('stock_grade_download');el.disabled=el.disabled||!data?.selected||!data?.rows.length;});
  $('#sga-clear').disabled=busy||exporting||!cap('search')||!Object.keys(filters).length;
  const toggle=$('#sga-model-toggle'),prev=$('#sga-model-prev'),next=$('#sga-model-next');
  toggle.disabled=toggle.disabled||!data?.selected||(!data.rows.length&&data.stocks.length<=1);
  prev.disabled=prev.disabled||modelPage===null||modelPage===0;
  next.disabled=next.disabled||modelPage===null||(modelPage+1)*modelPageSize>=(data?.rows.length||0);
  detailControls();
 }
 function selectOptions(){
  const sup=$('#sga-supplier'),batch=$('#sga-batch'),inv=$('#sga-invoice');
  sup.innerHTML='<option value="">'+allLabels.supplier+'</option>'+data.catalogue.suppliers.map(s=>`<option value="${esc(s.supplier_id)}">${esc(supplier(s,data))}</option>`).join('');sup.value=filters.supplier_id||'';
  const available=data.catalogue.batches.filter(b=>!filters.supplier_id||b.supplier_id===filters.supplier_id);
  batch.innerHTML='<option value="">'+allLabels.batch+'</option>'+available.map(b=>`<option value="${esc(b.batch_id)}">${esc(b.batch_number)}${b.invoice_number?' / '+esc(b.invoice_number):''}</option>`).join('');batch.value=filters.batch_id||'';
  inv.innerHTML='<option value="">'+allLabels.invoice+'</option>'+[...new Set(available.map(b=>b.invoice_number).filter(Boolean))].sort().map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');inv.value=filters.invoice_number||'';
 }
 function table(r,percentage=false,pageRows=null){
  const cols=percentage?percentageColumns(r):columns(r);
  const value=(row,key)=>percentage?percentageValue(row,key):num(row[key]);
  if(pageRows){
   const headers=cols.map(([key,label])=>`<th scope="col" aria-sort="${sort===key?(dir===1?'ascending':'descending'):'none'}"><button type="button" class="sga-sort" data-sga-sort="${key}" data-capability="sort" data-capability-page="reports">${esc(label)} <span aria-hidden="true">${sort===key?(dir===1?'↑':'↓'):'↕'}</span></button></th>`).join('');
   const body=pageRows.length?pageRows.map((row,index)=>`<tr><td>${modelPage*modelPageSize+index+1}</td><th scope="row">${esc(row.model)}</th>${cols.slice(1).map(([key])=>`<td>${value(row,key)}</td>`).join('')}</tr>`).join(''):
    `<tr><td colspan="${cols.length+1}" class="sga-empty">No IMEIs have been entered for this selection.</td></tr>`;
   return `<div class="sga-table-wrap"><table data-preserve-table-layout><thead><tr><th scope="col">S.No</th>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
  }
  const headers=cols.map(([key,label])=>`<th scope="col">${key==='model'?'Scope':esc(label)}</th>`).join('');
  const totals=cols.slice(1).map(([key,label])=>{
   const shown=value(r.totals,key);
   if(!cap('search')||shown==='—')return `<td>${shown}</td>`;
   const metric=percentage?'eligible_'+key:key;
   const count=percentage?r.totals.eligible_counts[key]:r.totals[key];
   return `<td><button type="button" class="sga-total-link" data-sga-metric="${metric}" data-capability="stock_grade_analysis" data-capability-page="reports" aria-label="View ${num(count)} ${esc(label)} phones">${shown}</button></td>`;
  }).join('');
  return `<div class="sga-table-wrap"><table data-no-serial data-preserve-table-layout><thead><tr>${headers}</tr></thead><tfoot><tr><th scope="row">TOTAL</th>${totals}</tr></tfoot></table></div>`;
 }
 function drawModelDetails(){
  const expanded=modelPage!==null;
  const toggle=$('#sga-model-toggle');
  toggle.textContent=expanded?'Hide Details':'View Details';
  toggle.setAttribute('aria-expanded',String(expanded));
  $('#sga-model-details').hidden=!expanded;
  if(!expanded){
   $('#sga-model-counts').replaceChildren();
   $('#sga-model-percent').replaceChildren();
   $('#sga-receipts').replaceChildren();
   controls();
   return;
  }
  const total=data.rows.length,start=modelPage*modelPageSize;
  const rows=ordered(data.rows).slice(start,start+modelPageSize);
  $('#sga-model-counts').innerHTML=table(data,false,rows);
  $('#sga-model-percent').innerHTML=table(data,true,rows);
  $('#sga-model-range').textContent=total?`${start+1}–${start+rows.length} of ${num(total)} models`:'0 models';
  const receipts=$('#sga-receipts');
  if(!receipts.firstElementChild&&data.stocks.length>1){
   receipts.innerHTML=`<details><summary>${num(data.stocks.length)} selected stock receipts</summary><div class="sga-receipts"></div></details>`;
   const disclosure=receipts.firstElementChild;
   disclosure.addEventListener('toggle',()=>{
    if(!disclosure.open||!disclosure.isConnected||!data||!allowed())return;
    const list=disclosure.querySelector('.sga-receipts');
    if(!list.firstElementChild)list.innerHTML=data.stocks.map(s=>`<p><strong>${esc(s.batch_number)}</strong> · ${esc(s.invoice_number||'Invoice not recorded')} · ${esc(supplier(s,data))} · ${num(s.stock_quantity)} pcs</p>`).join('');
   });
  }
  controls();
 }
 const rSummary=r=>r.receipt_summary;
 function stockScope(r){
  const suppliers=new Map(r.stocks.map(s=>[s.supplier_id,s]));
  const batches=new Set(r.stocks.map(s=>s.batch_id));
  const invoices=new Set(r.stocks.map(s=>s.invoice_number).filter(Boolean));
  const one=r.stocks.length===1?r.stocks[0]:null;
  const soleSupplier=suppliers.size===1?[...suppliers.values()][0]:null;
  return {
   supplier:one?supplier(one,r):soleSupplier?[soleSupplier.supplier_code,names(r)?soleSupplier.supplier_name:null].filter(Boolean).join(' '):suppliers.size+' suppliers',
   batch:one?one.batch_number:batches.size+' batches',
   invoice:invoices.size===1?[...invoices][0]:invoices.size+' invoices'
  };
 }
 function draw(){
  if(!root||!data)return;selectOptions();$('#sga-output').hidden=!data.selected;
  if(data.selected){const scope=stockScope(data);
   $('#sga-scope').innerHTML=`<div><span>Supplier</span><strong>${esc(scope.supplier)}</strong></div><div><span>Stock / Batch</span><strong>${esc(scope.batch)}</strong><small>${esc(scope.invoice)}</small></div><div><span>Received stock</span><strong>${num(data.totals.stock_quantity)} <small>pcs</small></strong></div>`;
   $('#sga-scope').insertAdjacentHTML('beforeend',window.GREENLOOP_STOCK?.summaryHtml(rSummary(data))||'');
   $('#sga-stats').textContent=`Entered IMEIs: ${num(data.totals.qty)} · Not entered: ${num(data.totals.unentered)} · Initial QC pending: ${num(data.totals.qc_waiting)} · Grade missing after QC: ${num(data.totals.grade_missing)} · QC record missing: ${num(data.totals.qc_record_missing)}${data.totals.returned_ungraded?" · Returned without recorded grade: "+num(data.totals.returned_ungraded):""}`;
   $('#sga-counts').innerHTML=table(data);$('#sga-percent').innerHTML=table(data,true);
   $('#sga-other').textContent=data.other_grades.length?'Other grades: '+data.other_grades.map(g=>g.grade+' — '+num(g.qty)).join(' · '):'';$('#sga-other').hidden=!data.other_grades.length;
  }
  controls();
 }

 const phoneColumns=[['imei','IMEI / Serial number'],['model','Model'],['storage_gb','GB'],['color','Color'],['grade','GL Grade'],['battery_health','Battery'],['work','Required Work'],['supplier','Supplier'],['batch','Stock / Batch'],['invoice_number','Invoice'],['current_stage','Current Stage'],['qc_status','QC Status'],['grade_source','Grade Source'],['grade_issue','Issue'],['returned','Return Status'],['received_at','Date Received']];
 const stageLabel=v=>({received:'IMEI Entry',initial_qc_pending:'Initial QC',initial_qc_completed:'Initial QC completed',parts_pending:'Parts',laboratory_pending:'Lab & Glass',glass_pending:'Lab & Glass',frame_pending:'B-DEPT',final_qc_pending:'Final QC',qc_failed:'Final QC failed',qc_passed:'Ready Stock',production_pending:'Ready Stock',production_completed:'Ready Stock',ready_for_packing:'Ready Stock',ready_for_shipment:'Ready Stock',returned_to_supplier:'Returned to Supplier'}[v]||window.GREENLOOP_DEPT_NAME?.(v)||String(v||'Not recorded').replace(/_/g,' '));
 function phoneValue(x,k,r){if(k==='imei')return x.imei||x.serial_number||'Not recorded';if(k==='storage_gb')return x[k]==null?'Not recorded':x[k]+' GB';if(k==='battery_health')return x[k]==null?'Not recorded':x[k]+'%';if(k==='grade')return x.grade||'Not recorded';if(k==='qc_status')return !x.imei&&x.serial_number&&x.current_stage==='received'?'Registered in stock':x.returned&&!x.grade?'Returned; grading not recorded':x.qc_waiting?'Initial QC pending':x.qc_record_missing?'QC record missing':'QC completed';if(k==='grade_source')return x.grade_source||'Not recorded';if(k==='grade_issue')return x.grade_issue||'—';if(k==='work')return [x.glass?'Glass':'',x.polish?'Polish':''].filter(Boolean).join(' / ')||'None';if(k==='supplier')return window.GREENLOOP_SUPPLIER_RECEIPT_LABEL?.(x.supplier_code,x.receipt_quantity,r.names_allowed&&window.GREENLOOP_CAN_VIEW_PARTNER_NAMES?x.supplier_name:null)||String(x.supplier_code||'Not recorded')+'-('+x.receipt_quantity+')';if(k==='batch')return window.GREENLOOP_BATCH_LABEL?.(x.batch_number,x)||String(x.batch_number||'Not recorded').replace(/-\(\d+\)$/,'')+'-('+x.receipt_quantity+')';if(k==='current_stage')return !x.imei&&x.serial_number&&x[k]==='received'?'Receiving':stageLabel(x[k]);if(k==='qc_pending')return x[k]?'Yes':'No';if(k==='returned')return x[k]?'Returned':'Not returned';if(k==='received_at')return x[k]?new Date(x[k]).toLocaleDateString('en-GB',{timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric'}):'Not recorded';return x[k]??'Not recorded';}
 function detailControls(){if(!root)return;const prev=$('#sga-phones-prev'),next=$('#sga-phones-next');if(prev)prev.disabled=detailBusy||!detail||detail.offset===0;if(next)next.disabled=detailBusy||!detail?.response||detail.offset+50>=detail.response.total;}
 function closeDetails(){detailEpoch++;detailRequest?.abort();detailRequest=null;detailBusy=false;detail=null;if(!root)return;const dialog=$('#sga-phones');if(dialog?.open)dialog.close();$('#sga-phone-list')?.replaceChildren();const m=$('#sga-phones-message');if(m){m.textContent='';m.hidden=true;}detailControls();}
 async function loadDetails(){if(!detail||!root||!allowed())return;const ticket=++detailEpoch,parent=epoch,selected=detail,metric=detail.metric,start=detail.offset;const request=new AbortController();detailRequest=request;detailBusy=true;detail.response=null;detailControls();$('#sga-phone-list').replaceChildren();$('#sga-phones-range').textContent='Loading…';$('#sga-phones-message').hidden=true;
  try{const result=await GREENLOOP_GET_CLIENT().rpc('get_stock_grade_phone_details_v1',{p_filters:{...filters},p_metric:metric,p_offset:start,p_expected_analysis:data.snapshot,p_expected_snapshot:detail.snapshot},{signal:request.signal});if(ticket!==detailEpoch||parent!==epoch||detail!==selected||!root||!allowed())return;if(result.error)throw result.error;const r=result.data;
   if(!r||r.grading_version!=='20261116-returned-grade-report-1'||r.metric!==metric||r.offset!==start||r.analysis_snapshot!==data.snapshot||r.total!==detail.total||typeof r.names_allowed!=='boolean'||typeof r.snapshot!=='string'||!/^[0-9a-f]{32}$/.test(r.snapshot)||!Array.isArray(r.rows)||r.rows.length!==Math.min(50,Math.max(0,r.total-start))||new Set(r.rows.map(x=>x.batch_id+':'+x.device_id)).size!==r.rows.length||r.rows.some(x=>!x.batch_id||!x.device_id||!(typeof x.imei==='string'&&x.imei||typeof x.serial_number==='string'&&x.serial_number)||typeof x.model!=='string'||!['qc_pending','glass','polish','returned','qc_waiting','grade_missing','qc_record_missing'].every(k=>typeof x[k]==='boolean')||!Number.isSafeInteger(x.receipt_quantity)||x.receipt_quantity<0||detail.eligible&&x.returned||!r.names_allowed&&x.supplier_name!=null))throw Error('The phone list could not be verified against this total. Refresh the analysis and retry.');
   detail.snapshot=r.snapshot;detail.response=r;$('#sga-phones-range').textContent=r.total?(start+1)+'–'+Math.min(start+50,r.total)+' of '+num(r.total)+' phones':'0 phones';
   $('#sga-phone-list').innerHTML=r.total?'<div class="sga-phone-scroll" tabindex="0" role="region" aria-label="Phone details; scroll horizontally for all columns"><table class="sga-phone-table" data-no-table-filters data-preserve-table-layout><thead><tr><th scope="col">S.No</th>'+phoneColumns.map(([,h])=>'<th scope="col">'+esc(h)+'</th>').join('')+'</tr></thead><tbody>'+r.rows.map((x,i)=>'<tr'+(x.returned?' class="sga-phone-returned"':'')+'><td>'+(start+i+1)+'</td>'+phoneColumns.map(([k])=>'<td>'+esc(phoneValue(x,k,r))+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>':'<p class="sga-empty">No phones in this category for the selected stock.</p>';
  }catch(e){if(ticket===detailEpoch&&root){$('#sga-phone-list').replaceChildren();$('#sga-phones-range').textContent='';$('#sga-phones-message').textContent=e.message||'Phone details unavailable. Close and reopen this total to retry.';$('#sga-phones-message').hidden=false;}}
  finally{if(ticket===detailEpoch){detailRequest=null;detailBusy=false;detailControls();}}
 }
 function openDetails(metric){
  if(busy||exporting||!data?.selected||!allowed()||!cap('search'))return;
  const eligible=metric.startsWith('eligible_'),key=eligible?metric.slice(9):metric;
  const col=(eligible?percentageColumns(data):columns(data)).find(([name])=>name===key);
  if(!col)return;
  const total=(eligible?data.totals.eligible_counts:data.totals)[key];
  closeDetails();detail={metric,eligible,total,offset:0,snapshot:null,response:null};
  $('#sga-phones-title').textContent=col[1]+' — '+num(total)+' phones';$('#sga-phones-scope').textContent=Object.values(stockScope(data)).join(' · ');$('#sga-phones').showModal();loadDetails();
 }

 async function load(){
  if(!root||!allowed())return;const token=++epoch;busy=true;modelPage=null;drawModelDetails();closeDetails();closePdf();$('#sga-output').hidden=true;message('Loading stock analysis...');
  try{const r=await GREENLOOP_GET_CLIENT().rpc('get_stock_grade_analysis_v1',{p_filters:{...filters}});if(token!==epoch||!root||!allowed())return;if(r.error)throw r.error;data=validate(r.data);if(!data.selected)throw Error('Install the Stock Grade Analysis All database update, then refresh.');draw();message();}
  catch(e){if(token===epoch&&root){data=null;$('#sga-counts').replaceChildren();$('#sga-percent').replaceChildren();$('#sga-output').hidden=true;message(e.message||'Stock analysis unavailable.',true);}}
  finally{if(token===epoch){busy=false;controls();}}
 }
 function closePdf(){if(!root)return;const dialog=$('#sga-pdf');if(dialog.open)dialog.close();$('#sga-pdf-frame').removeAttribute('src');$('#sga-pdf-open').removeAttribute('href');if(pdfUrl)URL.revokeObjectURL(pdfUrl);pdfUrl='';pdfFile='';}
 function savePdf(){if(!pdfUrl||!allowed()||!cap('stock_grade_download'))return;const a=document.createElement('a');a.href=pdfUrl;a.download=pdfFile;a.click();}
 async function exportPdf(mode){
  if(!data?.selected||busy||exporting||!allowed()||!cap('stock_grade_download'))return;const token=epoch,expected=data.snapshot;exporting=true;controls();message('Preparing the complete selected stock PDF...');
  try{const response=await GREENLOOP_GET_CLIENT().rpc('export_stock_grade_analysis_v1',{p_filters:{...filters},p_expected_snapshot:expected});if(response.error)throw response.error;const fresh=validate(response.data);if(token!==epoch||!root||!allowed()||!cap('stock_grade_download'))return;if(fresh.snapshot!==expected)throw Error('The stock analysis changed. Refresh before downloading.');fresh.rows=ordered(fresh.rows);const file=await window.GREENLOOP_STOCK_GRADE_PDF.create(fresh);if(token!==epoch||!root||!allowed()||!cap('stock_grade_download'))return;closePdf();pdfUrl=URL.createObjectURL(new Blob([file.bytes],{type:'application/pdf'}));pdfFile=file.filename;
   if(mode==='view'){$('#sga-pdf-frame').src=pdfUrl;$('#sga-pdf-open').href=pdfUrl;$('#sga-pdf').showModal();}else savePdf();message();
  }catch(e){if(token===epoch&&root)message(e.message||'The PDF could not be created. Refresh and retry.',true);}
  finally{exporting=false;controls();}
 }
 function mount(target){
  if(!allowed()){target.textContent='Stock Grade & Work Analysis permission is required.';return;}if(host===target&&root?.isConnected)return;unmount();host=target;root=document.createElement('section');root.className='sga-report';root.setAttribute('aria-label',title);
  root.innerHTML=`<div class="sga-toolbar"><div class="sga-selectors">${[['supplier','Supplier'],['batch','Stock / Batch'],['invoice','Invoice']].map(([k,l])=>`<label>${l}<select id="sga-${k}" data-capability="search" data-capability-page="reports"><option value="">${allLabels[k]}</option></select></label>`).join('')}</div><div class="sga-actions"><button type="button" id="sga-clear" class="secondary-button" data-capability="search" data-capability-page="reports">Clear</button><button type="button" id="sga-refresh" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Refresh</button><button type="button" class="secondary-button" data-sga-export="view" data-capability="stock_grade_download" data-capability-page="reports">PDF View</button><button type="button" class="primary-button" data-sga-export="download" data-capability="stock_grade_download" data-capability-page="reports">Download PDF</button></div></div><p id="sga-message" role="status" hidden></p><div id="sga-output" hidden><div id="sga-scope" class="sga-scope"></div><p id="sga-stats" class="sga-stats"></p><section class="sga-sheet"><h3>Grade & required work</h3><div id="sga-counts"></div></section><section class="sga-sheet"><h3>Percentage analysis</h3><div id="sga-percent"></div></section><p id="sga-other" class="sga-note" hidden></p><button type="button" id="sga-model-toggle" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports" aria-controls="sga-model-details" aria-expanded="false">View Details</button><section id="sga-model-details" aria-label="Model details" hidden><div class="sga-phones-pager" aria-label="Model detail pages"><button type="button" id="sga-model-prev" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Previous</button><span id="sga-model-range" role="status"></span><button type="button" id="sga-model-next" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Next</button></div><section class="sga-sheet"><h3>Grade & required work by model</h3><div id="sga-model-counts"></div></section><section class="sga-sheet"><h3>Percentages by model</h3><div id="sga-model-percent"></div></section><div id="sga-receipts"></div></section></div><dialog id="sga-phones" aria-labelledby="sga-phones-title"><header class="sga-phones-heading"><div><p class="sga-phones-kicker">STOCK GRADE DETAILS</p><h2 id="sga-phones-title"></h2><p id="sga-phones-scope"></p></div><button type="button" id="sga-phones-close" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Close</button></header><p class="sga-phones-note">One phone per row · Initial QC grade, source and missing-data reason · Scroll sideways for all columns</p><p id="sga-phones-message" role="status" hidden></p><div id="sga-phone-list"></div><footer class="sga-phones-pager"><button type="button" id="sga-phones-prev" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Previous</button><span id="sga-phones-range" role="status"></span><button type="button" id="sga-phones-next" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Next</button></footer></dialog><dialog id="sga-pdf" aria-labelledby="sga-pdf-title"><header><h2 id="sga-pdf-title">Stock Grade & Work Analysis</h2><div><button type="button" id="sga-pdf-download" class="primary-button" data-capability="stock_grade_download" data-capability-page="reports">Download PDF</button><button type="button" id="sga-pdf-close" class="secondary-button" data-capability="stock_grade_analysis" data-capability-page="reports">Close</button></div></header><iframe id="sga-pdf-frame" title="Stock Grade Analysis PDF preview"></iframe><a id="sga-pdf-open" target="_blank" rel="noopener" data-capability="stock_grade_download" data-capability-page="reports">Open PDF in a new tab</a></dialog>`;host.replaceChildren(root);
  root.addEventListener('change',e=>{if(busy||exporting||!cap('search'))return;const id=e.target.id,v=e.target.value;if(id==='sga-supplier')filters=v?{supplier_id:v}:{};else if(id==='sga-batch'){delete filters.invoice_number;if(v)filters.batch_id=v;else delete filters.batch_id;}else if(id==='sga-invoice'){delete filters.batch_id;if(v)filters.invoice_number=v;else delete filters.invoice_number;}else return;load();});
  root.addEventListener('click',e=>{
   const b=e.target.closest('button');
   if(!b||b.disabled)return;
   if(b.id==='sga-model-toggle'&&data?.selected&&allowed()){
    modelPage=modelPage===null?0:null;
    drawModelDetails();
    return;
   }
   if((b.id==='sga-model-prev'||b.id==='sga-model-next')&&modelPage!==null&&allowed()){
    modelPage+=b.id==='sga-model-next'?1:-1;
    drawModelDetails();
    if(b.disabled)$(b.id==='sga-model-next'?'#sga-model-prev':'#sga-model-next').focus();
    return;
   }
   if(b.id==='sga-phones-close')return closeDetails();
   if(b.dataset.sgaMetric)return openDetails(b.dataset.sgaMetric);
   if(b.id==='sga-phones-prev'&&detail&&detail.offset>=50){detail.offset-=50;return loadDetails();}
   if(b.id==='sga-phones-next'&&detail?.response&&detail.offset+50<detail.response.total){detail.offset+=50;return loadDetails();}
   if(b.id==='sga-pdf-close')return closePdf();
   if(b.id==='sga-pdf-download')return savePdf();
   if(b.id==='sga-clear'){filters={};return load();}
   if(b.id==='sga-refresh')return load();
   if(b.dataset.sgaExport)return exportPdf(b.dataset.sgaExport);
   if(b.dataset.sgaSort&&modelPage!==null&&allowed()&&cap('sort')){
    const key=b.dataset.sgaSort;
    dir=sort===key?-dir:1;
    sort=key;
    modelPage=0;
    const table=b.closest('#sga-model-counts, #sga-model-percent');
    drawModelDetails();
    table?.querySelector(`[data-sga-sort="${key}"]`)?.focus();
   }
  });
  $('#sga-phones').addEventListener('cancel',e=>{e.preventDefault();closeDetails();});$('#sga-pdf').addEventListener('cancel',e=>{e.preventDefault();closePdf();});load();
 }
 function unmount(){closeDetails();closePdf();epoch++;root?.remove();root=null;host=null;data=null;filters={};busy=false;exporting=false;sort='model';dir=1;modelPage=null;}
 window.addEventListener('greenloop:office-locked',unmount);window.addEventListener('greenloop:signed-out',unmount);window.addEventListener('greenloop:permissions-changed',unmount);
 window.GREENLOOP_STOCK_GRADE_ANALYSIS={mount,unmount,refresh:load};
})();
