/* Read-only Lab overdue count -> employees -> 50 phone rows. */
(() => {
 'use strict';
 const launch=document.querySelector('#open-lab-overdue'),app=document.querySelector('#lab-overdue-app');
 if(!launch&&!app)return;
 const $=id=>document.getElementById(id),esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const can=()=>window.GREENLOOP_PAGE_ACCESS?.pageKey==='lab_glass'&&window.GREENLOOP_CAN?.('view','lab_glass')===true;
 const downloadCap='report_technician_work_download';
 const canDownload=()=>can()&&window.GREENLOOP_CAN?.(downloadCap,'reports')===true;
 const number=v=>Number(v).toLocaleString('en-US');
 const age=v=>{const m=Math.floor(Math.max(0,Number(v))/60);return [Math.floor(m/1440)+'d',Math.floor(m%1440/60)+'h',m%60+'m'].join(' ');};
 const date=v=>new Date(v).toLocaleString('en-GB',{timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:true});
 const storage=gb=>gb==null?'Not recorded':gb>=1024?gb/1024+' TB':gb+' GB';
 let key=null,employeeName='',offset=0,total=0,busy=false,generation=0,stopped=false,started=false;
 let reportLoaded=false,exporting=false;
 function message(value,error=false){if(!app)return;const el=$('lo-message');el.textContent=value;el.classList.toggle('is-error',error);}
 function pager(){
  if(!app)return;
  $('lo-prev').disabled=busy||exporting||offset===0;$('lo-next').disabled=busy||exporting||offset+50>=total;
  $('lo-refresh').disabled=busy||exporting||!can();$('lo-back').disabled=busy||exporting;
  for(const id of ['lo-pdf','lo-excel']){
   const button=$(id);
   button.hidden=key===null||!canDownload();
   button.disabled=busy||exporting||!reportLoaded||total===0||button.hidden;
  }
 }
 function clear(){reportLoaded=false;if(!app)return;$('lo-employees').replaceChildren();$('lo-phone-rows').replaceChildren();$('lo-range').textContent='';}
 function count(value,error=false){if(!launch)return;$('lab-overdue-count').textContent=error?'—':number(value);launch.title=error?'Overdue count unavailable. Open the report to retry.':'Phones pending over 2 days, excluding Sunday';launch.setAttribute('aria-label',error?'Overdue Phones — count unavailable':`Overdue Phones — ${value} phones pending over 2 days`);}
 async function read(employee=app?key:null,page=app?offset:0,limit=app?50:1){let timeout;try{const result=await Promise.race([window.GREENLOOP_GET_CLIENT().rpc('get_lab_overdue_report_v1',{p_employee_key:employee,p_offset:page,p_limit:limit}),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Overdue phones took too long to load. Select Refresh to retry.')),12000);})]);if(result.error)throw result.error;const d=result.data;
  if(!d||d.threshold_days!==2||d.sunday_excluded!==true||!Number.isSafeInteger(d.total)||d.total<0||!Number.isSafeInteger(d.phone_count)||d.phone_count<0||!Number.isSafeInteger(d.employee_count)||d.employee_count<0||!Array.isArray(d.employees)||!Array.isArray(d.rows)||d.employees.length>50||d.rows.length>50||!Number.isFinite(Date.parse(d.server_now)))throw Error('Overdue phone details could not be verified. Refresh to retry.');return d;
 }finally{clearTimeout(timeout);}}
 async function load(){if(busy||stopped||!can()||document.hidden)return;busy=true;const request=++generation,selected=key;pager();if(app){clear();message('Loading overdue phones…');app.setAttribute('aria-busy','true');}
  try{const d=await read();if(request!==generation||stopped||!can()||selected!==key)return;count(d.phone_count);
   if(!app)return;total=d.total;if(offset&&offset>=total){offset=0;busy=false;void load();return;}
   $('lo-phone-total').textContent=number(d.phone_count);$('lo-employee-total').textContent=number(d.employee_count);$('lo-updated').textContent='Updated '+date(d.server_now)+' · UAE';
   $('lo-employees-view').hidden=key!==null;$('lo-phones-view').hidden=key===null;$('lo-back').hidden=key===null;
   $('lo-view-title').textContent=key===null?'Technicians with overdue phones':(d.employee_name||employeeName||'Technician')+' — Overdue phones';
   if(key===null){$('lo-employees').innerHTML=d.employees.length?d.employees.map(e=>`<button type="button" class="lo-employee" data-lo-employee="${esc(e.employee_key)}" data-lo-name="${esc(e.employee_name)}" data-capability="view" data-capability-page="lab_glass" data-search-read-only><strong class="lo-name">${esc(e.employee_name)}</strong><span class="lo-employee-count">${number(e.phone_count)}</span><span>overdue phone${e.phone_count===1?'':'s'}</span><small>Oldest pending: ${esc(age(e.oldest_seconds))}</small><span class="lo-view-link">View phones →</span></button>`).join(''):'<p class="lo-empty">No phones have been pending over 2 days. Sunday is excluded.</p>';}
   else{$('lo-phone-rows').innerHTML=d.rows.length?d.rows.map((p,i)=>`<tr><td>${offset+i+1}</td><td><strong>${esc(p.imei)}</strong></td><td>${esc(p.model||'Not recorded')}</td><td>${esc(p.storage_gb==null?'Not recorded':p.storage_gb>=1024?p.storage_gb/1024+' TB':p.storage_gb+' GB')}</td><td>${esc(p.color||'Not recorded')}</td><td>${esc(p.battery_health==null?'Not recorded':p.battery_health+'%')}</td><td>${esc(p.supplier_code||'Not recorded')}</td><td>${esc(p.batch_number||'Not recorded')}<small class="lo-invoice">${esc(p.invoice_number||'')}</small></td><td>${esc(p.department)}</td><td>${esc(date(p.entered_at))}</td><td><strong class="lo-age">${esc(age(p.elapsed_seconds))}</strong></td></tr>`).join(''):'<tr><td colspan="11" class="lo-empty">No overdue phones remain for this technician.</td></tr>';}
   $('lo-range').textContent=total?`${offset+1}–${Math.min(offset+50,total)} of ${number(total)} ${key===null?'technicians':'phones'}`:'0 '+(key===null?'technicians':'phones');reportLoaded=true;message('');
  }catch(error){if(request===generation&&!stopped){count(null,true);if(app){clear();message(error.message||'Overdue report unavailable. Select Refresh to retry.',true);}}}
  finally{if(request===generation){busy=false;if(app)app.removeAttribute('aria-busy');pager();}}
 }
 function batchLabel(phone){
  const batch=phone.batch_number;
  const receiptQuantity=phone.supplier_code?.match(/^\S+-\((\d+)\)(?:\s|$)/)?.[1];
  return window.GREENLOOP_BATCH_LABEL?.(batch,{batch_number:batch,receipt_quantity:receiptQuantity},'Not recorded')||batch||'Not recorded';
 }
 function downloadReport(kind,data,pendingTimes){
  const title='Overdue Phones - '+data.employee_name;
  const subtitle=number(data.total)+' phones pending over 2 days, excluding Sundays';
  const updated='Updated '+date(data.server_now)+' UAE';
  if(kind==='pdf'){
   return {title,subtitle,summaryRows:[updated],pdfPortrait:true,pdfSinglePage:true,pdfMinFontSize:7.5,wrapWords:true,
    columnWeights:[.45,1.52,1.35,1.56,1.12,1.7],
    headers:['S.No','IMEI','Model / GB','Original Arrival (UAE)','Pending Time','Reason / Next Step'],
    rows:data.rows.map((phone,index)=>[index+1,phone.imei||'—',(phone.model||'Not recorded')+' / '+storage(phone.storage_gb),
     date(phone.entered_at),age(pendingTimes.get(phone.device_id)),''])};
  }
  return {title,subtitle,summaryRows:[updated],numericColumns:[0],
   headers:['S.No','IMEI','Model','GB','Color','BH','Supplier Code','Stock / Batch','Invoice','Department','Original Arrival (UAE)','Pending Time','Reason / Next Step'],
   rows:data.rows.map((phone,index)=>[index+1,phone.imei||'—',phone.model||'Not recorded',storage(phone.storage_gb),
    phone.color||'Not recorded',phone.battery_health==null?'Not recorded':phone.battery_health+'%',
    phone.supplier_code||'Not recorded',batchLabel(phone),phone.invoice_number||'Not recorded',phone.department,
    date(phone.entered_at),age(pendingTimes.get(phone.device_id)),''])};
 }
 async function download(kind){
  if(key===null||!reportLoaded||!total||busy||exporting||stopped||!canDownload())return;
  const selected=key,request=generation,expectedTotal=total;
  const allowed=()=>request===generation&&key===selected&&!stopped&&canDownload();
  const pendingTimes=new Map();
  exporting=true;pager();message('Preparing '+(kind==='pdf'?'PDF':'Excel')+'…');
  try{
   const data=await window.GREENLOOP_REPORT_DOWNLOADS.collect(async page=>{
    const result=await read(selected,page,50);
    if(result.employee_key!==selected||typeof result.employee_name!=='string'||!result.employee_name||
       result.offset!==page||result.limit!==50||result.total!==expectedTotal||
       result.rows.length!==Math.min(50,expectedTotal-page))throw Error('Overdue phones changed. Select Refresh and download again.');
    return {...result,totals:{employee:result.employee_name},rows:result.rows.map(({elapsed_seconds,...phone})=>{
     if(phone.employee_key!==selected||!phone.device_id||!Number.isFinite(elapsed_seconds)||elapsed_seconds<0||
        !Number.isFinite(Date.parse(phone.entered_at)))throw Error('An overdue phone could not be verified. Select Refresh and retry.');
     // The pending clock advances between reads. Compare saved row data and use the latest elapsed times.
     pendingTimes.set(phone.device_id,elapsed_seconds);
     return phone;
    })};
   },allowed);
   if(pendingTimes.size!==expectedTotal)throw Error('The overdue list could not be verified. Select Refresh and retry.');
   await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,downloadReport(kind,data,pendingTimes),allowed,'reports',downloadCap);
   if(allowed())message('');
  }catch(error){
   if(allowed())message(error.message||'Overdue phones could not be downloaded.',true);
  }finally{
   if(request===generation){exporting=false;pager();}
  }
 }
 function stop(){stopped=true;++generation;busy=exporting=false;clear();count(null,true);if(app){app.hidden=true;app.removeAttribute('aria-busy');}if(launch){launch.setAttribute('aria-disabled','true');launch.removeAttribute('href');}pager();}
 async function initialize(){await window.GREENLOOP_ACCESS_READY;if(!can()||stopped)return;started=true;if(app){app.hidden=false;$('lo-refresh').onclick=load;$('lo-prev').onclick=()=>{if(!busy&&offset>=50){offset-=50;void load();}};$('lo-next').onclick=()=>{if(!busy&&offset+50<total){offset+=50;void load();}};
   $('lo-back').onclick=()=>{if(busy)return;key=null;employeeName='';offset=0;void load();};
   $('lo-pdf').onclick=()=>void download('pdf');$('lo-excel').onclick=()=>void download('excel');
   $('lo-employees').onclick=e=>{const b=e.target.closest('[data-lo-employee]');if(!b||busy||!can())return;key=b.dataset.loEmployee;employeeName=b.dataset.loName;offset=0;void load();};
   const menu=open=>{document.querySelector('#sidebar')?.classList.toggle('is-open',open);$('menu-backdrop').hidden=!open;document.body.classList.toggle('menu-open',open);};$('open-menu')?.addEventListener('click',()=>menu(true));$('close-menu')?.addEventListener('click',()=>menu(false));$('menu-backdrop')?.addEventListener('click',()=>menu(false));
  }void load();
 }
 window.addEventListener('greenloop:office-locked',stop);window.addEventListener('greenloop:signed-out',stop);window.addEventListener('pagehide',stop);window.addEventListener('greenloop:permissions-changed',()=>{if(!started)return;if(!can())stop();else{++generation;busy=exporting=false;clear();void load();}});
 initialize().catch(e=>{count(null,true);if(app){$('permission-message').textContent=e.message||'Lab & Glass access could not be verified.';$('permission-message').hidden=false;}});
})();
