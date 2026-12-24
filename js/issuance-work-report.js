(() => {
  "use strict";

  const title = "Issuance Parts & Services";
  const pageSize = 50;
  const downloadPageSize = 500;
  const viewCapability = "report_issuance_work";
  const searchCapability = "issuance_work_search";
  const downloadCapability = "issuance_work_download";
  const statusLabels = {
    received:"Stock Received",initial_qc_pending:"1st QC",initial_qc_completed:"1st QC completed",
    work_required:"Issuance To Lab",laboratory_pending:"Laboratory",laboratory_in_progress:"Laboratory",
    glass_pending:"Lab & Glass",glass_in_progress:"Lab & Glass",frame_pending:"B-DEPT",frame_in_progress:"B-DEPT",
    parts_pending:"Pending for Parts",final_qc_pending:"Last QC",qc_failed:"Last QC failed",
    production_pending:"Ready Stock",production_completed:"Ready Stock",ready_for_packing:"Ready Stock",
    ready_for_shipment:"Ready Stock",qc_passed:"QC passed",shipped:"Exported",returned_to_supplier:"Returned to supplier",
    return_pending:"Supplier return pending",supplier_return_requested:"Supplier return requested"
  };
  const headers = ["S.No","IMEI / Serial","Model","GB","Color","Supplier","Stock / Batch","Invoice",
    "Saved Parts / Issues","Saved Services","Current Stage","Work Status"];
  const can = capability => window.GREENLOOP_CAN?.(capability,"reports") === true;
  const allowed = () => can("view") && can(viewCapability);
  const esc = value => String(value ?? "").replace(/[&<>"']/g,ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const empty = "Not recorded";
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const text = value => typeof value === "string" && value.trim().length > 0;
  const counts = (row,keys) => keys.every(key=>count(row?.[key]));
  const flags = (row,keys) => keys.every(key=>typeof row?.[key]==="boolean");
  const partKeys=["saved","required","issued","returned","manual","pending"];
  const serviceKeys=["required","released","completed","pending"];
  const filterKeys = ["supplier_id","batch_id","invoice","model"];
  let root,host,filters,catalogue,catalogueRequest,catalogueNames,report,controller,pendingOnly=false,exporting=false;

  const find = selector => root.querySelector(selector);
  function receiptLabel(code,quantity) {
    const base=code || empty;
    return code && quantity != null ? base.replace(/-\(\d+\)$/,"")+"-("+quantity+")" : base;
  }
  function supplierLabel(row,withNames) {
    return [receiptLabel(row.supplier_code,row.receipt_quantity),withNames ? row.supplier_name : null].filter(Boolean).join(" ");
  }
  const number = n => n.toLocaleString("en-GB");

  function validate(data,offset,expected,limit,pending) {
    const totals=data?.totals;
    const fields=["phones","pending_issue","qc_pending","no_work","replacement_phones"];
    const receiptFields=["received","original_entered","imei_pending","returned_without_imei","return_pending_without_imei"];
    if (!data || !counts(totals,fields) || fields.slice(1).some(key=>totals[key]>totals.phones) ||
        receiptFields.some(key=>totals[key]!==null&&!count(totals[key])) ||
        data.total!==(pending?totals.pending_issue:totals.phones) ||
        data.pending_only!==pending || !flags(data,["names_allowed"]) || !Array.isArray(data.rows) ||
        !/^[0-9a-f]{32}$/.test(data.snapshot) || data.offset!==offset || expected && data.snapshot!==expected ||
        !data.filters || Object.keys(data.filters).length!==Object.keys(filters).length ||
        Object.entries(filters).some(([key,value])=>data.filters[key]!==value) ||
        data.rows.length!==Math.min(limit,Math.max(0,data.total-offset))) {
      throw Error("The Issuance Parts & Services report response could not be verified.");
    }
    if (data.rows.some(row=>!row || row.imei!=null&&typeof row.imei!=="string" ||
        row.serial_number!=null&&typeof row.serial_number!=="string" || !text(row.stage) ||
        !flags(row,["qc_saved","pending","replacement"]) || pending&&!row.pending ||
        !Array.isArray(row.parts) || row.parts.some(p=>!text(p?.name)||!counts(p,partKeys)||p.returned>p.issued) ||
        !Array.isArray(row.services) || row.services.some(s=>!text(s?.name)||!flags(s,serviceKeys)))) {
      throw Error("Some saved stock work could not be verified.");
    }
    if (!validSummary(data.part_summary,data.total,["required_qty","issued_qty","returned_qty","manual_qty","pending_qty"]) ||
        !validSummary(data.service_summary,data.total,["released_phones","completed_phones","pending_phones"])) {
      throw Error("The stock work summaries could not be verified.");
    }
    return data;
  }
  function validSummary(rows,total,keys) {
    return Array.isArray(rows) && rows.every(row=>text(row?.name) && counts(row,["phones",...keys]) &&
      row.phones>0 && row.phones<=total) && new Set(rows.map(row=>row.name)).size===rows.length;
  }
  function summaryTables(data) {
    return [
      {title:"Parts Summary",sheetName:"Parts Summary",
        headers:["S.No","Part","Phones","Required Qty","Issued Qty","Returned Qty","Manual Install Qty","Pending Qty"],
        rows:data.part_summary.map((row,i)=>[i+1,row.name,row.phones,row.required_qty,row.issued_qty,row.returned_qty,row.manual_qty,row.pending_qty]),
        numericColumns:[0,2,3,4,5,6,7],columnWeights:[.5,2.6,1,1.2,1.2,1.2,1.5,1.2],columnWidths:[8,42,12,15,15,16,20,16]},
      {title:"Services Summary",sheetName:"Services Summary",headers:["S.No","Service","Phones","Released","Completed","Pending Release"],
        rows:data.service_summary.map((row,i)=>[i+1,row.name,row.phones,row.released_phones,row.completed_phones,row.pending_phones]),
        numericColumns:[0,2,3,4,5],columnWeights:[.5,3,1,1,1,1.4],columnWidths:[8,42,12,14,14,20]}
    ];
  }
  function renderRequirementSummary(table) {
    const rows=table.rows.map(row=>"<tr>"+row.map((value,i)=>
      i===1 ? '<th scope="row">'+esc(value)+'</th>' : "<td>"+number(value)+"</td>").join("")+"</tr>").join("");
    return '<section class="iwr-requirement-summary"><h3>'+table.title+'</h3>'+
      '<div class="iwr-summary-scroll" role="region" aria-label="'+table.title+' table" tabindex="0">'+
      '<table aria-label="'+table.title+'" data-no-serial data-no-table-filters data-preserve-table-layout>'+
      '<thead><tr>'+table.headers.map(label=>'<th scope="col">'+label+'</th>').join("")+'</tr></thead>'+
      '<tbody>'+(rows || '<tr><td colspan="'+table.headers.length+'">No saved requirements for this selection.</td></tr>')+
      '</tbody></table></div></section>';
  }
  function drawRequirementSummaries() {
    const [parts,services]=summaryTables(report);
    find("[data-iwr-parts-summary]").innerHTML=renderRequirementSummary(parts);
    find("[data-iwr-services-summary]").innerHTML=renderRequirementSummary(services);
  }
  function verifyCatalogue(data) {
    const options=data?.catalogue;
    if (typeof data?.names_allowed!=="boolean" || !options ||
        !Array.isArray(options.suppliers) || options.suppliers.some(row => !text(row?.supplier_id) || !text(row.supplier_code)) ||
        !Array.isArray(options.batches) || options.batches.some(row => !text(row?.batch_id) || !text(row.batch_number)) ||
        !Array.isArray(options.invoices) || options.invoices.some(value => !text(value)) ||
        !Array.isArray(options.models) || options.models.some(value => !text(value))) {
      throw Error("The report filters could not be verified.");
    }
    return options;
  }
  function note(message="",error=false) {
    const node=find("[data-iwr-notice]");
    node.textContent=message;
    node.hidden=!message;
    node.classList.toggle("is-error",error);
  }
  function options(key,records,placeholder) {
    const field=find('[name="'+key+'"]');
    const choices=records.map(([value,label]) => new Option(label,value));
    const selected=filters[key] || "";
    if(selected && !choices.some(choice => choice.value===selected))choices.push(new Option(selected,selected));
    field.replaceChildren(new Option(placeholder,""),...choices);
    field.value=selected;
  }
  function renderFilters() {
    if(!catalogue)return;
    const showNames=catalogueNames&&window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;
    const {suppliers,batches,invoices,models}=catalogue;
    options("supplier_id",suppliers.map(row => [row.supplier_id,supplierLabel(row,showNames)]),"All suppliers");
    const batchesInScope=batches.filter(row => !filters.supplier_id || row.supplier_id===filters.supplier_id);
    options("batch_id",batchesInScope.map(row => [row.batch_id,receiptLabel(row.batch_number,row.receipt_quantity)]),"All stock / batches");
    const invoiceOptions=filters.supplier_id ? [...new Set(batchesInScope.map(row=>row.invoice_number).filter(Boolean))] : invoices;
    options("invoice",invoiceOptions.map(value => [value,value]),"All invoices");
    options("model",models.map(value => [value,value]),"All models");
  }
  function selectedSummary() {
    const t=report.totals;
    return [["Original stock received",t.received],["Original phones entered",t.original_entered],
      ["IMEI Entry pending",t.imei_pending],["Returned before IMEI Entry",t.returned_without_imei],
      ["Pending return before IMEI Entry",t.return_pending_without_imei],
      ["Replacement phones",t.replacement_phones],["1st QC pending",t.qc_pending],["No work required",t.no_work],
      ["Pending Issue",t.pending_issue]].filter(([,n])=>n!==null);
  }
  function stageLabel(row) {
    return statusLabels[row.stage]||row.stage.replaceAll("_"," ").replace(/^frame\b/i,"B-DEPT");
  }
  function workStatus(row) {
    if(row.pending)return "Pending Issue";
    if(row.parts.length||row.services.length)return "Work recorded";
    if(row.qc_saved)return "No work required";
    return ["received","initial_qc_pending"].includes(row.stage)?"1st QC pending":"No work recorded";
  }
  function partsText(row) {
    return row.parts.map(p=>{
      const details=[
        p.required>0?"Required × "+p.required:p.saved>0?"Previously saved × "+p.saved:"",
        p.issued>0?"Issued × "+p.issued:"",p.returned>0?"Returned × "+p.returned:"",
        p.manual>0?"Manual install × "+p.manual:"",row.pending&&p.pending>0?"Pending × "+p.pending:""
      ].filter(Boolean);
      return p.name+" — "+details.join(" · ")+(p.stages?" ("+p.stages+")":"");
    }).join("\n") || "None saved";
  }
  function servicesText(row) {
    return row.services.map(s=>{
      const status=s.completed?"Completed":s.released?"Released":!s.required?"Previously saved":
        row.pending&&s.pending?"Pending release":"Saved";
      return s.name+" — "+status+(s.stages?" ("+s.stages+")":"");
    }).join("\n") || "None saved";
  }
  function cells(row,index,names) {
    return [index,row.imei||row.serial_number||empty,row.model||empty,row.storage_gb??empty,row.color||empty,
      supplierLabel(row,names),receiptLabel(row.batch_number,row.receipt_quantity),row.invoice_number||empty,
      partsText(row),servicesText(row),stageLabel(row),workStatus(row)+(row.replacement?" · Replacement":"")];
  }
  function withNames(data) {
    return data.names_allowed && window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;
  }
  function draw() {
    const names=withNames(report);

    find("[data-iwr-summary]").innerHTML=selectedSummary().map(([label,n]) =>
      label==="Pending Issue"
        ? '<button class="iwr-pending-card" type="button" data-iwr-pending aria-pressed="'+pendingOnly+'"><span>'+label+'</span><strong>'+number(n)+'</strong></button>'
        : "<div><span>"+label+"</span><strong>"+number(n)+"</strong></div>").join("");
    find("[data-iwr-back]").hidden=!pendingOnly;
    find("[data-iwr-scope]").textContent=pendingOnly?"Phones with parts or services pending issue":"Phones in selected stock";
    find("[data-iwr-pending]").onclick=()=>{if(!pendingOnly&&!controller&&report?.totals.pending_issue)void load(0,report.snapshot,true);};
    find("[data-iwr-phone-rows]").innerHTML=report.rows.length ? report.rows.map((row,i) =>
      "<tr>"+cells(row,report.offset+i+1,names).map((value,j) =>
        "<td"+(j===1?' class="iwr-imei"':j===8||j===9?' class="iwr-work"':"")+
          (j===1&&row.imei||j===6&&row.batch_number?" data-gl-copy-identifier":"")+">"+esc(value)+"</td>").join("")+"</tr>"
    ).join("") : '<tr><td colspan="12">No phones match this selection.</td></tr>';
    drawRequirementSummaries();
    find("[data-iwr-range]").textContent=report.total ?
      (report.offset+1)+"–"+Math.min(report.offset+pageSize,report.total)+" of "+number(report.total) : "0 records";
  }
  function controls() {
    if(!root)return;
    for(const field of root.querySelectorAll("select"))field.disabled=exporting || !catalogue || !can(searchCapability);
    find("[data-iwr-reset]").disabled=exporting || !can(searchCapability) || !Object.keys(filters).length;
    find("[data-iwr-refresh]").disabled=exporting;
    find("[data-iwr-back]").disabled=!!controller;
    const card=find("[data-iwr-pending]");
    if(card)card.disabled=!!controller || !report?.totals.pending_issue;
    find("[data-iwr-prev]").disabled=!!controller || !report?.offset;
    find("[data-iwr-next]").disabled=!!controller || !report || report.offset+pageSize>=report.total;
    for(const button of root.querySelectorAll("[data-iwr-output]"))button.disabled=!!controller || !report?.total || !can(downloadCapability);
  }
  async function rpc(name,args,signal) {
    const response=await window.GREENLOOP_GET_CLIENT().rpc(name,args,{signal});
    if(response.error)throw response.error;
    return response.data;
  }
  function clearRows() {
    find("[data-iwr-phone-rows]").replaceChildren();
    find("[data-iwr-summary]").replaceChildren();
    find("[data-iwr-parts-summary]").replaceChildren();
    find("[data-iwr-services-summary]").replaceChildren();
    find("[data-iwr-range]").textContent="";
    find("[data-iwr-scope]").textContent="";
    find("[data-iwr-back]").hidden=true;
  }
  async function load(offset=0,expected=null,pending=false) {
    if(!root || !allowed() || exporting)return;
    controller?.abort();
    const request=new AbortController();
    controller=request;
    pendingOnly=pending;
    report=null;
    clearRows();
    controls();
    note("Loading stock parts and services…");
    try {
      const data=await rpc("get_stock_parts_services_page_v1",{p_filters:{...filters},p_offset:offset,p_expected:expected,p_pending:pending},request.signal);
      if(controller!==request || !root || !allowed())return;
      report=validate(data,offset,expected,pageSize,pending);
      draw();
      note();
    } catch(error) {
      if(controller===request && root && allowed()){
        const timeout=error.code==="57014" || /statement timeout/i.test(error.message||"");
        note(timeout?"The report took too long. Choose a supplier or batch, or use Refresh.":error.message||"Use Refresh to retry the report.",true);
      }
    } finally {
      if(controller===request){controller=null;controls();}
    }
  }
  async function loadCatalogue() {
    if(!root || !allowed() || !can(searchCapability))return;
    catalogueRequest?.abort();
    const request=new AbortController();
    catalogueRequest=request;
    const status=find("[data-iwr-catalogue-notice]");
    status.textContent="";
    status.hidden=true;
    try {
      const data=await rpc("get_stock_parts_services_catalog_v1",{},request.signal);
      if(catalogueRequest!==request || !root || !allowed() || !can(searchCapability))return;
      catalogue=verifyCatalogue(data);
      catalogueNames=data.names_allowed;
      renderFilters();
    } catch(error) {
      if(catalogueRequest===request && root && allowed()){
        status.textContent="Filters could not load. Use Refresh to retry.";
        status.hidden=false;
      }
    } finally {
      if(catalogueRequest===request){catalogueRequest=null;controls();}
    }
  }
  function refresh() {
    if(exporting)return;
    void loadCatalogue();
    return load();
  }
  async function download(kind) {
    if(!report?.total || controller || !allowed() || !can(downloadCapability))return;
    const request=new AbortController();
    const selectedRoot=root, selected=report, names=withNames(selected);
    const keep=()=>root===selectedRoot && controller===request && report===selected && allowed() &&
      can(downloadCapability) && names===withNames(selected);
    controller=request;
    exporting=true;
    controls();
    note("Preparing the complete report…");
    try {
      const rows=[];
      for(let offset=0;offset<selected.total;offset+=downloadPageSize){
        if(!keep())return;
        const response=await rpc("export_stock_parts_services_page_v1",
          {p_filters:{...filters},p_offset:offset,p_expected:selected.snapshot,p_pending:selected.pending_only},request.signal);
        if(!keep())return;
        const data=validate(response,offset,selected.snapshot,downloadPageSize,selected.pending_only);
        if(data.total!==selected.total || withNames(data)!==names ||
            JSON.stringify(data.part_summary)!==JSON.stringify(selected.part_summary) ||
            JSON.stringify(data.service_summary)!==JSON.stringify(selected.service_summary))
          throw Error("Stock work changed. Refresh the report before continuing.");
        rows.push(...data.rows);
        note("Preparing download · "+number(rows.length)+" of "+number(selected.total));
      }
      const scope=filterKeys.map(key => filters[key] && find('[name="'+key+'"]').selectedOptions[0]?.textContent).filter(Boolean);
      if(selected.pending_only)scope.push("Pending Issue");
      const file={title,subtitle:scope.join(" · ")||"All stock",
        headers,rows:rows.map((row,i)=>cells(row,i+1,names)),
        summaryRows:selectedSummary().map(([label,total])=>label+" · "+number(total)),
        appendixTables:summaryTables(selected),
        numericColumns:[0,3],columnWeights:[.45,1.28,1.15,.48,.74,1.32,1.4,1,2.5,2,.9,1.05],wrapWords:true};
      await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,file,keep,"reports",downloadCapability);
      if(keep())note();
    } catch(error) {
      if(keep()){
        note(error.message||"The report could not download.",true);
        if(error.code==="40001"){report=null;clearRows();}
      }
    } finally {
      if(controller===request){controller=null;exporting=false;controls();}
    }
  }
  function mount(target) {
    if(!allowed())return;
    if(host===target && root?.isConnected)return;
    unmount();
    host=target;
    root=document.createElement("section");
    root.className="pug-report issuance-work-report";
    root.setAttribute("aria-label",title);
    const filtersMarkup=[["supplier_id","Supplier"],["batch_id","Stock / Batch"],["invoice","Invoice"],
      ["model","Model"]].map(([key,label])=>
      '<label>'+label+'<select aria-label="'+label+'" name="'+key+'" data-capability="'+searchCapability+'" data-capability-page="reports" data-search-read-only><option value="">All</option></select></label>'
    ).join("");
    root.innerHTML='<div class="pug-filters">'+filtersMarkup+
      '<button type="button" class="secondary-button" data-iwr-reset data-capability="'+searchCapability+'" data-capability-page="reports" data-search-read-only>Clear filters</button>'+
      '<button type="button" class="secondary-button" data-iwr-refresh data-capability="'+viewCapability+'" data-capability-page="reports" data-search-read-only>Refresh</button></div>'+
      '<p role="status" data-iwr-catalogue-notice hidden></p>'+
      '<div class="pug-summary" data-iwr-summary></div>'+
      '<div class="iwr-requirement-summaries" data-iwr-parts-summary></div><p role="status" data-iwr-notice hidden></p>'+
      '<div class="iwr-downloads">'+window.GREENLOOP_REPORT_DOWNLOADS.buttons("data-iwr-output","reports",downloadCapability)+'</div>'+
      '<div class="iwr-scope"><h3 data-iwr-scope></h3><button type="button" class="secondary-button" data-iwr-back data-search-read-only hidden>Back to all phones</button></div>'+
      '<div class="pug-scroll" role="region" aria-label="Stock phone work" tabindex="0"><table data-no-serial data-no-table-filters data-preserve-table-layout>'+
      '<thead><tr>'+headers.map(heading=>'<th scope="col">'+esc(heading)+'</th>').join("")+'</tr></thead><tbody data-iwr-phone-rows></tbody></table></div>'+
      '<div class="iwr-pager"><button type="button" class="secondary-button" data-iwr-prev data-search-read-only>Previous</button>'+
      '<span data-iwr-range aria-live="polite"></span><button type="button" class="secondary-button" data-iwr-next data-search-read-only>Next</button></div>'+
      '<div class="iwr-requirement-summaries" data-iwr-services-summary></div>';
    host.replaceChildren(root);
    root.addEventListener("change",event=>{
      const field=event.target;
      if(!filterKeys.includes(field.name) || !can(searchCapability) || exporting)return;
      if(field.name==="supplier_id"){
        delete filters.batch_id;
        delete filters.invoice;
      }
      if(field.value)filters[field.name]=field.value;
      else delete filters[field.name];
      renderFilters();
      void load();
    });
    find("[data-iwr-reset]").onclick=()=>{filters={};renderFilters();void load();};
    find("[data-iwr-refresh]").onclick=()=>void refresh();
    find("[data-iwr-back]").onclick=()=>{if(report)void load(0,report.snapshot);};
    find("[data-iwr-prev]").onclick=()=>{if(report?.offset)void load(report.offset-pageSize,report.snapshot,pendingOnly);};
    find("[data-iwr-next]").onclick=()=>{if(report && report.offset+pageSize<report.total)void load(report.offset+pageSize,report.snapshot,pendingOnly);};
    for(const button of root.querySelectorAll("[data-iwr-output]"))button.onclick=()=>void download(button.dataset.iwrOutput);
    void refresh();
  }
  function unmount() {
    controller?.abort();
    catalogueRequest?.abort();
    controller=catalogueRequest=null;
    catalogueNames=false;
    if(root){root.remove();window.GREENLOOP_REPORT_DOWNLOADS?.close();}
    root=host=report=catalogue=null;
    filters={};
    pendingOnly=false;
    exporting=false;
  }
  for(const event of ["greenloop:office-locked","greenloop:signed-out","pagehide"])window.addEventListener(event,unmount);
  window.addEventListener("greenloop:permissions-changed",()=>{
    const target=host;
    unmount();
    if(target?.isConnected && allowed() && window.GREENLOOP_ACTIVE_REPORT==="issuance_work")mount(target);
  });
  window.GREENLOOP_ISSUANCE_WORK={mount,unmount,refresh};
})();
