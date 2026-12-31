(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const root = $('#accounts-imei-panel');
  if (!root) return;
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const num = n => Number(n || 0).toLocaleString('en-GB');
  const when = v => v ? new Date(v).toLocaleString('en-GB', {timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric'}) : 'Not recorded';
  const receivedDate = v => v ? new Date(v).toLocaleDateString('en-GB',{timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric'}) : 'Not recorded';
  const storage = n => n == null ? '—' : Number(n) >= 1024 && Number(n) % 1024 === 0 ? Number(n)/1024+' TB' : n+' GB';
  const can = c => window.GREENLOOP_CAN?.(c,'accounts') === true;
  const allowed = () => can('view') && can('imei_data');
  const columns = [[null,'S.No'],['imei','IMEI / Serial number'],['model','Model'],['storage_gb','GB'],['color','Color'],[null,'Stock Channel'],['supplier_code','Supplier'],['batch_number','Stock / Batch No.'],['invoice_number','Invoice No.'],['received_at','Date Received'],[null,'Stage / Location'],[null,'Return / Replacement']];
  let client, catalogue = null, report = null, visible = false, stopped = false, loading = false, exporting = false;
  const cards=window.GREENLOOP_ACCOUNTS_CARDS;
  let detailOpen=false,metric='all';
  let offset = 0, sortKey = 'imei', direction = 'asc', generation = 0, searchTimer, pdfUrl = '', pdfFilename = '', readController=null, exportController=null, catalogueGeneration=0;

  root.innerHTML = `<div class="aid-header"><div><p class="panel-kicker">STOCK RECORDS</p><h2>IMEI DATA</h2><p>Choose a supplier, stock/batch or invoice to view its complete phone list.</p></div><span id="aid-updated"></span></div>
    <div class="aid-primary">
      <label>Supplier<select id="aid-supplier" data-capability="search" data-capability-page="accounts"><option value="">All suppliers</option></select></label>
      <label>Stock / Batch<select id="aid-batch" data-capability="search" data-capability-page="accounts"><option value="">All stock / batches</option></select></label>
      <label>Invoice<select id="aid-invoice" data-capability="search" data-capability-page="accounts"><option value="">All invoices</option></select></label>
    </div>
    <div class="aid-toolbar"><input id="aid-search" type="search" placeholder="Search IMEI, serial number, model or receipt" aria-label="Search IMEI DATA" maxlength="160" data-capability="search" data-capability-page="accounts">
      <button id="aid-filter-toggle" class="secondary-button" type="button" aria-expanded="false" aria-controls="aid-filters" data-capability="search" data-capability-page="accounts">Filters</button>
      <button id="aid-clear" class="secondary-button" type="button" data-capability="search" data-capability-page="accounts">Clear filters</button>
      <button id="aid-refresh" class="secondary-button" type="button" data-capability="imei_data" data-capability-page="accounts">Refresh</button>
      <div class="aid-export-actions"><button type="button" class="secondary-button" data-aid-export="view" data-capability="imei_download" data-capability-page="accounts">PDF View</button><button type="button" class="secondary-button" data-aid-export="pdf" data-capability="imei_download" data-capability-page="accounts">Download PDF</button><button type="button" class="primary-button" data-aid-export="excel" data-capability="imei_download" data-capability-page="accounts">Download Excel</button></div>
    </div>
    <div id="aid-filters" class="aid-filters" hidden>
      ${[['model','Model'],['storage_gb','GB'],['color','Color'],['grade','Final grade'],['stage','Status / stage']].map(([k,label])=>`<label>${label}<select data-aid-filter="${k}" data-capability="search" data-capability-page="accounts"><option value="">All</option></select></label>`).join('')}
      <label>From date<input type="date" data-aid-filter="from_date" data-capability="search" data-capability-page="accounts"></label><label>To date<input type="date" data-aid-filter="to_date" data-capability="search" data-capability-page="accounts"></label>
      <small>Dates apply to the original stock received date (UAE).</small>
    </div>
    <p id="aid-message" role="status" hidden></p><p id="aid-scope" class="aid-scope"></p>
    <div id="aid-chaman"></div><h3 class="greenloop-stock-heading" id="aid-greenloop-heading" hidden>Greenloop Stock Data</h3><div id="aid-summary" class="aid-summary"></div>
    <h3 id="aid-selection" hidden></h3><div id="aid-receipt-detail" hidden></div><div class="aid-table-wrap" hidden><table class="aid-table" data-no-serial data-preserve-table-layout><thead><tr>${columns.map(([key,label])=>`<th scope="col"${key?' data-aid-heading="'+key+'"':''}>${key?`<button class="aid-sort" type="button" data-aid-sort="${key}" data-capability="sort" data-capability-page="accounts">${label} <span aria-hidden="true">↕</span></button>`:label}</th>`).join('')}</tr></thead><tbody id="aid-rows"></tbody></table></div>
    <div class="aid-footer" hidden><span id="aid-count">Choose IMEI DATA to load records.</span><div><button id="aid-prev" type="button" class="secondary-button" data-capability="imei_data" data-capability-page="accounts">Previous</button><button id="aid-next" type="button" class="secondary-button" data-capability="imei_data" data-capability-page="accounts">Next</button></div></div>
    <p class="aid-note" hidden>Red rows are returned phones; green rows are entered replacements. Linked lines share one S.No.</p>
    <dialog id="aid-pdf-dialog" aria-labelledby="aid-pdf-title"><div class="aid-pdf-header"><h2 id="aid-pdf-title">IMEI DATA - PDF preview</h2><div><button id="aid-pdf-download" type="button" class="primary-button" data-capability="imei_download" data-capability-page="accounts">Download PDF</button><button id="aid-pdf-close" type="button" class="secondary-button" data-capability="imei_data" data-capability-page="accounts">Close</button></div></div><iframe id="aid-pdf-frame" title="IMEI DATA PDF preview"></iframe><a id="aid-pdf-open" target="_blank" rel="noopener" data-capability="imei_download" data-capability-page="accounts">Open PDF in a new tab</a></dialog>`;

  function message(text = '', error = false) {
    $('#aid-message').textContent = text; $('#aid-message').hidden = !text;
    $('#aid-message').classList.toggle('is-error',error);
  }
  function filters() {
    if (!can('search')) return {};
    const result = {};
    for (const [key,id] of [['supplier_id','aid-supplier'],['batch_id','aid-batch'],['invoice_number','aid-invoice'],['query','aid-search']]) {
      const v = $('#'+id).value.trim(); if (v) result[key] = v;
    }
    for (const input of root.querySelectorAll('[data-aid-filter]')) if (input.value) result[input.dataset.aidFilter] = input.value;
    return result;
  }
  const signature = () => JSON.stringify([filters(),metric,detailOpen,sortKey,direction,offset]);
  async function rpc(name,args = {},signal) { let request=client.rpc(name,args,signal?{signal}:undefined);if(signal&&typeof request.abortSignal==='function')request=request.abortSignal(signal);const r = await request; if (r.error) throw r.error; return r.data; }
  function closePdf() {
    if ($('#aid-pdf-dialog').open) $('#aid-pdf-dialog').close();
    $('#aid-pdf-frame').removeAttribute('src'); $('#aid-pdf-open').removeAttribute('href');
    if (pdfUrl) URL.revokeObjectURL(pdfUrl); pdfUrl = ''; pdfFilename = '';
  }
  function canExport() {
    return visible && !stopped && allowed() && can('imei_download') &&
      !exporting && !loading && report?.total > 0;
  }
  function controls() {
    const permitted = allowed();
    $('[data-accounts-view="imei"]').hidden = !permitted;
    for (const e of root.querySelectorAll('button,input,select,a')) {
      const cap = e.dataset.capability || 'imei_data';
      if ('disabled' in e) e.disabled = exporting || !permitted || !can(cap);
    }
    $('#aid-prev').disabled = exporting || loading || !permitted || offset === 0;
    $('#aid-next').disabled = exporting || loading || !permitted || !report || offset + 50 >= report.total;
    $('#aid-refresh').disabled = exporting || loading || !permitted;
    const exportEnabled = canExport();
    root.querySelectorAll('[data-aid-export]').forEach(e=>{e.hidden = !can('imei_download');e.disabled = !exportEnabled;});
    if (!permitted || !can('imei_download')) closePdf();
    if (!permitted) { root.hidden = true; report = null; generation++; $('#aid-rows').replaceChildren(); $('#aid-summary').replaceChildren();$('#aid-greenloop-heading').hidden=true; }
    window.GREENLOOP_LOCK_VIEW_ONLY_CONTROLS?.(root);
  }
  function fillSelect(el,items,first,value = el.value) {
    el.replaceChildren(new Option(first,''),...items.map(item=>new Option(item.label,String(item.value))));
    if (value && ![...el.options].some(o=>o.value === value)) el.add(new Option(value,value));
    el.value = value;
  }
  function supplierLabel(row) { return window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(row.supplier_code,row.receipt_quantity ?? row.planned_quantity,row.supplier_name,'Not recorded'); }
  function stockOptions() {
    if (!catalogue) return;
    const supplier = $('#aid-supplier').value, invoice = $('#aid-invoice').value, batch = $('#aid-batch').value;
    const base = catalogue.batches.filter(b=>!supplier || String(b.supplier_id) === supplier);
    fillSelect($('#aid-batch'),base.filter(b=>!invoice || b.invoice_number === invoice).map(b=>({value:b.batch_id,label:[b.batch_number,b.invoice_number,supplierLabel(b)].filter(Boolean).join(' · ')})),'All stock / batches',base.some(b=>String(b.batch_id) === batch && (!invoice || b.invoice_number === invoice)) ? batch : '');
    const invoices = [...new Set(base.filter(b=>!$('#aid-batch').value || String(b.batch_id) === $('#aid-batch').value).map(b=>b.invoice_number).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
    fillSelect($('#aid-invoice'),invoices.map(v=>({value:v,label:v})),'All invoices',invoices.includes(invoice) ? invoice : '');
  }
  async function loadCatalogue() {
    const catalogueTicket=++catalogueGeneration;const data = await rpc('get_accounts_imei_catalogue_v1');
    if (!data || !Array.isArray(data.suppliers) || !Array.isArray(data.batches)) throw Error('The stock selector could not be verified. Refresh and retry.');
    if (catalogueTicket!==catalogueGeneration || !visible || stopped || !allowed()) return;
    catalogue = data;
    fillSelect($('#aid-supplier'),data.suppliers.map(s=>({value:s.supplier_id,label:window.GREENLOOP_PARTNER_LABEL(s.supplier_code,s.supplier_name,'Not recorded')})),'All suppliers');
    stockOptions();
  }
  function valid(data,complete = false) {
    return data && Array.isArray(data.rows) && data.summary && data.facets && Number.isSafeInteger(data.total) && data.total >= 0 && /^[a-f0-9]{32}$/.test(data.snapshot) && Number.isFinite(Date.parse(data.generated_at)) && (data.receipt_mode || data.summary.total_records === data.total) && (!complete || data.rows.length === data.total) && (data.receipt_mode || (new Set(data.rows.map(r=>r.record_key)).size === data.rows.length && data.rows.every(r=>typeof r.record_key === 'string' && typeof r.returned === 'boolean' && typeof r.return_pending === 'boolean')));
  }
  function selectedStockReceipts(){const f=filters();return(window.GREENLOOP_STOCK?.rows||[]).filter(r=>(!f.batch_id||r.batch_id===f.batch_id)&&(!f.supplier_id||r.supplier_id===f.supplier_id)&&(!f.invoice_number||r.invoice_number===f.invoice_number));}
  function identifierCell(row) {
    const value = row.imei || row.serial_number || row.device_number;
    const label = row.imei ? '' : row.serial_number ? 'Serial number'
      : row.device_number ? 'Device number' : row.record_key?.startsWith('return:') ? 'Unentered stock return' : '';
    const identity = row.record_key
      ? '<button type="button" class="stock-phone-link" data-stock-phone-key="'+esc(row.record_key)+'" data-stock-phone-batch="'+esc(row.batch_id)+'" data-stock-phone-page="accounts" data-capability="imei_data" data-capability-page="accounts"'+(value?' data-gl-copy-identifier':'')+'>'+esc(value || 'Not recorded')+'</button>'
      : esc(value || 'Not recorded');
    return identity + (label ? '<small>'+esc(label)+'</small>' : '') +
      (row.return_pending ? '<small>Return pending</small>' : '');
  }
  function receiptFields(row) {
    const {batch_id,batch_number,supplier_code,supplier_name,receipt_quantity,invoice_number,received_at}=row;
    return {batch_id,batch_number,supplier_code,supplier_name,receipt_quantity,invoice_number,received_at};
  }
  function unitLines(row) {
    const history = new Map((Array.isArray(row.unit_history) ? row.unit_history : []).map(member => [member.record_key, member]));
    const lines = [row];
    const seen = new Set([row.record_key]);
    let key = row.replacement_of_record_key;
    while (key && !seen.has(key)) {
      const prior = history.get(key);
      if (!prior?.returned) break;
      lines.unshift(prior);
      seen.add(key);
      key = prior.replacement_of_record_key;
    }
    const link = row.replacement_details;
    // The exact return link may survive even when its historical phone row was archived.
    if (lines.length === 1 && row.is_replacement && link?.entered === true &&
        link.return_id && link.return_id === row.replacement_return_id && link.new_imei === row.imei) {
      lines.unshift({...receiptFields(row),imei:link.old_imei,model:link.old_model,stock_channel:link.old_stock_channel,
        storage_gb:link.old_storage_gb,color:link.old_color,stage:'Returned to supplier',
        returned:true,linked_replacements:[link]});
    }
    return lines;
  }
  function exchangeLines(pair) {
    const old = pair.returned;
    const replacement = pair.replacement;
    if (!replacement?.entered) return [old];
    return [old,{...receiptFields(old),record_key:replacement.imei ? 'imei:'+replacement.imei : null,
      imei:replacement.imei,model:replacement.phone_model,storage_gb:replacement.gb,stock_channel:replacement.stock_channel,
      color:replacement.color,stage:replacement.stage,is_replacement:true,
      replacement_details:{old_imei:old.imei}}];
  }
  function relationText(row) {
    if (row.linked_replacements?.length) {
      return 'Replacement: ' + row.linked_replacements.map(link=>link.new_imei+(link.entered?'':' (entry pending)')).join(', ');
    }
    if (row.replacement_details) return 'Returned: ' + (row.replacement_details.old_imei || 'Not recorded');
    return row.returned ? 'No linked replacement' : '—';
  }
  function renderLines(lines, serial) {
    return lines.map((row,index) => {
      const style = row.returned ? 'aid-returned' : row.is_replacement ? 'aid-replacement' :
        row.return_pending ? 'aid-return-pending' : '';
      const label = row.returned ? 'Returned phone' : row.is_replacement ? 'Replacement phone' : 'Phone';
      const serialCell = index === 0
        ? '<td class="aid-serial"'+(lines.length > 1 ? ' rowspan="'+lines.length+'"' : '')+'>'+num(serial)+'</td>' : '';
      const fields = [row.model || 'Not recorded',storage(row.storage_gb),row.color || 'Not recorded',
        row.stock_channel || 'Not recorded',supplierLabel(row),row.batch_number || 'Not recorded',row.invoice_number || 'Not recorded',
        receivedDate(row.received_at),row.stage || 'Not recorded',relationText(row)];
      return '<tr class="'+style+'" data-record-key="'+esc(row.record_key)+'" aria-label="'+label+'">'+serialCell+
        '<td class="aid-imei">'+identifierCell(row)+'</td>'+fields.map(value=>'<td>'+esc(value)+'</td>').join('')+'</tr>';
    }).join('');
  }
  function draw() {
    if (!report) return;
    $('#aid-greenloop-heading').hidden=false;$('#aid-summary').innerHTML=cards.stockCards(report.stock_summary,detailOpen?metric:null,'imei_data');$('#aid-chaman').innerHTML=window.GREENLOOP_STOCK?.chamanHtml(report.chaman_summary)||'';
    $('#aid-scope').textContent = [$('#aid-supplier').selectedOptions[0]?.textContent,$('#aid-batch').value ? $('#aid-batch').selectedOptions[0]?.textContent : 'All stock / batches',$('#aid-invoice').value ? 'Invoice '+$('#aid-invoice').value : '',report.filters.from_date ? 'From '+report.filters.from_date : '',report.filters.to_date ? 'To '+report.filters.to_date : '',report.summary.unentered_returns ? num(report.summary.unentered_returns)+' unentered returns have no recorded IMEI' : ''].filter(Boolean).join(' · ');
    $('#aid-selection').hidden=!detailOpen;$('#aid-selection').textContent=metric==='returned'&&report.matched_return_count!=null?'Returned — '+num(report.matched_return_count)+' returns · '+num(report.linked_replacement_count||0)+' linked replacements':cards.labels[metric]+' — '+num(report.total)+(report.receipt_mode?' receipts':' records');
    root.querySelector('.aid-table-wrap').hidden=!detailOpen||report.receipt_mode;root.querySelector('.aid-footer').hidden=!detailOpen;root.querySelector('.aid-note').hidden=!detailOpen||report.receipt_mode;
    $('#aid-receipt-detail').hidden=!detailOpen||!report.receipt_mode;$('#aid-receipt-detail').innerHTML=detailOpen&&report.receipt_mode?cards.receiptTable(report,offset):'';
    const groups = report.receipt_mode ? [] : metric === 'returned'
      ? report.exchange_rows.map(exchangeLines) : report.rows.map(unitLines);
    $('#aid-rows').innerHTML = detailOpen && !report.receipt_mode && groups.length
      ? groups.map((lines,i)=>renderLines(lines,offset+i+1)).join('')
      : `<tr><td colspan="${columns.length}" class="aid-empty">No IMEI or return records match this selection.</td></tr>`;
    for (const input of root.querySelectorAll('select[data-aid-filter]')) {
      const key = input.dataset.aidFilter, values = [...(report.facets[key] || [])].sort((a,b)=>key==='storage_gb'?Number(a)-Number(b):String(a).localeCompare(String(b),'en',{numeric:true}));
      fillSelect(input,values.map(v=>({value:v,label:key==='storage_gb'?storage(v):v})),'All');
    }
    root.querySelectorAll('[data-aid-heading]').forEach(e=>{const active=e.dataset.aidHeading===sortKey;e.setAttribute('aria-sort',active?direction==='asc'?'ascending':'descending':'none');if(e.querySelector('span'))e.querySelector('span').textContent=active?direction==='asc'?'↑':'↓':'↕';});
    $('#aid-count').textContent = report.total ? `${num(offset+1)}–${num(Math.min(offset+50,report.total))} of ${num(report.total)} records · ${num(report.summary.imeis)} recorded IMEIs${report.summary.serial_only ? ' · '+num(report.summary.serial_only)+' by serial number' : ''}` : '0 records';
    $('#aid-updated').textContent = 'Updated '+when(report.generated_at)+' · UAE';
    controls();
    if (detailOpen && metric === 'returned' && !report.receipt_mode) {
      $('#aid-selection').textContent = 'Returned — ' + num(report.total) + ' exchanges';
    }
  }
  async function load() {
    if (!visible || stopped || !allowed() || exporting) return;window.GREENLOOP_STOCK_RETURN_DETAILS?.close();
    if(!detailOpen){root.querySelector('.aid-table-wrap').hidden=true;root.querySelector('.aid-footer').hidden=true;root.querySelector('.aid-note').hidden=true;$('#aid-selection').hidden=true;$('#aid-receipt-detail').hidden=true;}
    readController?.abort();readController=new AbortController();const signal=readController.signal;
    const ticket = ++generation, sig = signature(); loading = true; report = null; controls(); message('Loading IMEI DATA…');
    $('#aid-rows').innerHTML=`<tr><td colspan="${columns.length}" class="aid-empty">Loading records…</td></tr>`;$('#aid-summary').replaceChildren();$('#aid-greenloop-heading').hidden=true;$('#aid-count').textContent='Loading…';
    try {
      const data = await rpc('get_accounts_card_report_v1',{p_kind:'imei',p_filters:filters(),p_metric:metric,p_summary_only:!detailOpen,p_offset:offset,p_limit:50,p_sort_key:sortKey,p_sort_direction:direction},signal);
      if (ticket !== generation || sig !== signature() || !visible || stopped || !allowed()) return;
      if (!valid(data)||metric==='returned'&&!window.GREENLOOP_EXCHANGE_PAIRS.valid(data)) throw Error('The complete report totals could not be verified. Refresh and retry.');
      if (offset && offset >= data.total) { offset=0;return load(); }
      report = data; draw(); message();
    } catch (e) { if (ticket===generation) { report=null;root.querySelector(':scope > [data-chaman-summary]')?.remove();root.querySelector(':scope > [data-stock-balance-summary]')?.remove();$('#aid-rows').replaceChildren();$('#aid-summary').replaceChildren();$('#aid-greenloop-heading').hidden=true;$('#aid-chaman').replaceChildren();$('#aid-count').textContent='Report unavailable';message(e.message || 'IMEI DATA could not load.',true); } }
    finally { if (ticket===generation) {loading=false;controls();} }
  }
  function changed() { if (!can('search') || exporting) return;detailOpen=metric!=='all'||Object.keys(filters()).length>0;offset=0;generation++;report=null;controls();window.GREENLOOP_STOCK_RETURN_DETAILS?.close();closePdf();clearTimeout(searchTimer);searchTimer=setTimeout(load,240); }
  function download(url,filename) { const a=document.createElement('a');a.href=url;a.download=filename;a.dataset.capability='imei_download';a.dataset.capabilityPage='accounts';document.body.append(a);a.click();a.remove(); }
  const statementTimedOut=error=>error?.code==='57014'&&/statement timeout/i.test(error.message||'');
  async function collectExport(selection,selected,signal) {
    const {snapshot,total}=selection;
    const args={p_kind:'imei',p_filters:filters(),p_metric:metric,p_download:true,
      p_sort_key:sortKey,p_sort_direction:direction,p_expected_snapshot:snapshot};
    const rows=[],pairs=[];
    let reportPage,limit=500;
    while(rows.length<total){
      if(!selected())return null;
      const start=rows.length;
      let data;
      try{
        data=await rpc('get_accounts_card_report_v1',{...args,p_offset:start,p_limit:limit},signal);
      }catch(error){
        if(!selected())return null;
        if(!statementTimedOut(error)||limit<=125)throw error;
        limit/=2;
        continue;
      }
      if(!selected())return null;
      const count=Math.min(limit,total-start);
      const expectedReceipt=args.p_metric.startsWith('receipt_');
      const paired=args.p_metric==='returned';
      if(!valid(data)||data.snapshot!==snapshot||data.total!==total||data.metric!==args.p_metric||
         data.download_offset!==start||data.download_limit!==limit||data.rows.length!==count||
         data.receipt_mode!==expectedReceipt||data.names_allowed!==selection.names_allowed||
         (paired&&(!Array.isArray(data.exchange_rows)||data.exchange_rows.length!==count))){
        throw Error('The full selected report could not be verified. No partial file was created.');
      }
      reportPage??=data;
      rows.push(...data.rows);
      if(paired)pairs.push(...data.exchange_rows);
      if(rows.length<total)message(num(rows.length)+' of '+num(total)+' records loaded…');
    }
    const data={...reportPage,rows,...(args.p_metric==='returned'?{exchange_rows:pairs}:{})};
    if(!valid(data,true)||
       (data.receipt_mode&&(rows.some(r=>typeof r.batch_id!=='string')||new Set(rows.map(r=>r.batch_id)).size!==total))||
       (args.p_metric==='returned'&&!window.GREENLOOP_EXCHANGE_PAIRS.valid(data,true))){
      throw Error('The full selected report could not be verified. No partial file was created.');
    }
    return data;
  }
  async function exportReport(kind) {
    if (!canExport()) return;
    const selection=report,sig=signature(),ticket=generation;
    const selected=()=>sig===signature()&&ticket===generation&&visible&&!stopped&&allowed()&&can('imei_download');
    exportController=new AbortController();
    exporting=true;controls();message('Preparing the complete selected stock…');
    try {
      const data=await collectExport(selection,selected,exportController.signal);
      if (!data||!selected()) return;
      if(data.receipt_mode){await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,cards.receiptReport(data,cards.labels[metric]),selected,'accounts','imei_download');return;}
      message('Building the file from '+num(data.total)+' records…');
      data.selection_label=cards.labels[metric]+' | '+$('#aid-scope').textContent;
      const file=await window.GREENLOOP_ACCOUNTS_IMEI_EXPORT[kind==='excel'?'excel':'pdf'](data);
      if (!selected()) return;
      const url=URL.createObjectURL(new Blob([file.bytes],{type:kind==='excel'?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'application/pdf'}));
      if (kind==='view') { closePdf();pdfUrl=url;pdfFilename=file.filename;$('#aid-pdf-frame').src=url;$('#aid-pdf-open').href=url;$('#aid-pdf-dialog').showModal(); }
      else { download(url,file.filename);setTimeout(()=>URL.revokeObjectURL(url),30000); }
      message(num(data.total)+' records included.');
    } catch (e) { if (selected()) message(statementTimedOut(e)?'The database timed out while preparing the full export. No file was created. Please retry.':e.message || 'The file could not be prepared.',true); }
    finally { exportController=null;exporting=false;controls(); }
  }
  async function activate(next) {
    catalogueGeneration++;
    readController?.abort();readController=null;detailOpen=false;metric='all';offset=0;for(const e of root.querySelectorAll('input,select'))e.value='';clearTimeout(searchTimer);
    root.querySelector('.aid-table-wrap').hidden=true;root.querySelector('.aid-footer').hidden=true;root.querySelector('.aid-note').hidden=true;$('#aid-selection').hidden=true;$('#aid-receipt-detail').hidden=true;
    visible=next==='imei';root.hidden=!visible;
    if (!visible) { generation++;loading=false;closePdf();return; }
    if (!allowed()) { controls();return; }
    message('Loading stock choices…');
    const stockRequest=load(),ticket=generation;
    await Promise.all([stockRequest,loadCatalogue().catch(e=>{if(ticket===generation&&visible&&!stopped&&allowed())message(e.message||'Stock choices could not load. Refresh and retry.',true);})]);
  }
  function clearSensitive() {
    catalogueGeneration++;
    exportController?.abort();
    readController?.abort();readController=null;stopped=true;visible=false;generation++;loading=false;clearTimeout(searchTimer);closePdf();report=null;catalogue=null;root.hidden=true;
    $('#aid-rows').replaceChildren();$('#aid-summary').replaceChildren();$('#aid-greenloop-heading').hidden=true;$('#aid-chaman').replaceChildren();$('#aid-scope').textContent='';$('#aid-updated').textContent='';
    for(const e of root.querySelectorAll('input,select')) { if(e.tagName==='SELECT')e.replaceChildren(new Option('',''));else e.value=''; }
  }
  async function init(settings) {
    client=settings.client;controls();
    root.addEventListener('click',e=>{const b=e.target.closest('[data-account-card]');if(!b||loading||exporting||!allowed())return;metric=b.dataset.accountCard;detailOpen=true;offset=0;closePdf();load();});
    $('#aid-supplier').addEventListener('change',()=>{$('#aid-batch').value='';$('#aid-invoice').value='';stockOptions();changed();});
    $('#aid-batch').addEventListener('change',()=>{stockOptions();changed();});$('#aid-invoice').addEventListener('change',()=>{stockOptions();changed();});
    root.querySelectorAll('[data-aid-filter]').forEach(e=>e.addEventListener('change',changed));$('#aid-search').addEventListener('input',changed);$('#aid-search').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();clearTimeout(searchTimer);detailOpen=metric!=='all'||Object.keys(filters()).length>0;offset=0;load();}});
    $('#aid-filter-toggle').addEventListener('click',()=>{if(!can('search')||exporting)return;const open=$('#aid-filters').hidden;$('#aid-filters').hidden=!open;$('#aid-filter-toggle').setAttribute('aria-expanded',String(open));});
    $('#aid-clear').addEventListener('click',()=>{if(!can('search')||exporting)return;for(const e of root.querySelectorAll('input,select'))e.value='';detailOpen=false;metric='all';offset=0;sortKey='imei';direction='asc';closePdf();stockOptions();load();});
    $('#aid-refresh').addEventListener('click',async()=>{if(exporting)return;try{await loadCatalogue();await load();}catch(e){message(e.message,true);}});
    $('#aid-prev').addEventListener('click',()=>{if(offset>=50&&!loading){offset-=50;load();}});$('#aid-next').addEventListener('click',()=>{if(report&&offset+50<report.total&&!loading){offset+=50;load();}});
    root.addEventListener('click',event=>{const e=event.target.closest('[data-aid-sort]');if(!e||!can('sort')||exporting)return;direction=sortKey===e.dataset.aidSort&&direction==='asc'?'desc':'asc';sortKey=e.dataset.aidSort;offset=0;closePdf();load();});
    root.querySelectorAll('[data-aid-export]').forEach(e=>e.addEventListener('click',()=>exportReport(e.dataset.aidExport)));
    $('#aid-pdf-close').addEventListener('click',closePdf);$('#aid-pdf-download').addEventListener('click',()=>{if(allowed()&&can('imei_download')&&pdfUrl)download(pdfUrl,pdfFilename);});$('#aid-pdf-dialog').addEventListener('cancel',e=>{e.preventDefault();closePdf();});
    document.addEventListener('greenloop:accounts-section',e=>activate(e.detail.view));
    window.addEventListener('greenloop:access-ready',controls);for(const event of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])window.addEventListener(event,clearSensitive);
    window.addEventListener('pagehide',()=>{stopped=true;generation++;exportController?.abort();closePdf();});client.auth.onAuthStateChange?.(event=>{if(event==='SIGNED_OUT')clearSensitive();});
  }
  window.GREENLOOP_ACCOUNTS_IMEI={init,isBusy:()=>exporting};
})();
