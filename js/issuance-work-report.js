(() => {
  "use strict";

  const title = "Issuance Parts & Services";
  const pageSize = 50;
  const downloadPageSize = 500;
  const viewCapability = "report_issuance_work";
  const searchCapability = "issuance_work_search";
  const downloadCapability = "issuance_work_download";
  const statuses = {awaiting_issuance: "Awaiting issuance", issued: "Transferred"};
  const headers = ["S.No", "IMEI / Serial", "Model", "GB", "Color", "Supplier", "Stock / Batch", "Invoice",
    "Parts requirements", "Service requirements", "Saved date · UAE", "Issuance status"];
  const can = capability => window.GREENLOOP_CAN?.(capability,"reports") === true;
  const allowed = () => can("view") && can(viewCapability);
  const esc = value => String(value ?? "").replace(/[&<>"']/g,ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const empty = "Not recorded";
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const text = value => typeof value === "string" && value.trim().length > 0;
  const historyStatus = {not_required:"No longer required",cancelled:"Cancelled"};
  const validParts = parts => Array.isArray(parts) && parts.every(part =>
    text(part?.name) && count(part.quantity) && part.quantity > 0);
  const validServices = services => Array.isArray(services) && services.every(text);
  const validHistory = entries => Array.isArray(entries) && entries.every(entry =>
    entry && typeof entry.same_inspection === "boolean" &&
    (entry.inspected_at === null || Number.isFinite(Date.parse(entry.inspected_at))) &&
    validParts(entry.parts) && entry.parts.every(part => part.status === null || text(part.status)) &&
    validServices(entry.services));
  const filterKeys = ["supplier_id","batch_id","invoice","model","state"];
  let root,host,filters,catalogue,catalogueRequest,catalogueNames,report,controller,exporting = false;

  const find = selector => root.querySelector(selector);
  function receiptLabel(code,quantity) {
    const base=code || empty;
    return code && quantity != null ? base.replace(/-\(\d+\)$/,"")+"-("+quantity+")" : base;
  }
  function supplierLabel(row,withNames) {
    return [receiptLabel(row.supplier_code,row.receipt_quantity),withNames ? row.supplier_name : null].filter(Boolean).join(" ");
  }
  const number = n => n.toLocaleString("en-GB");

  function validate(data,offset,expected,limit) {
    if (!data || !count(data.total) || !count(data.part_units) || !count(data.service_count) ||
        typeof data.names_allowed !== "boolean" || !Array.isArray(data.rows) ||
        !/^[0-9a-f]{32}$/.test(data.snapshot) || data.offset !== offset || expected && data.snapshot !== expected ||
        !data.filters || Object.keys(data.filters).length !== Object.keys(filters).length ||
        Object.entries(filters).some(([key,value]) => data.filters[key] !== value) ||
        data.rows.length !== Math.min(limit,Math.max(0,data.total-offset))) {
      throw Error("The Issuance report response could not be verified.");
    }
    if (data.rows.some(row => !row || row.imei != null && typeof row.imei !== "string" ||
        row.serial_number != null && typeof row.serial_number !== "string" || !Number.isFinite(Date.parse(row.saved_at)) ||
        !Object.hasOwn(statuses,row.state) || !validParts(row.parts) || !validServices(row.services) ||
        !validHistory(row.requirement_history))) {
      throw Error("Some saved Issuance requirements could not be verified.");
    }
    if (!validSummary(data.part_summary,data.total) || !validSummary(data.service_summary,data.total) ||
        data.part_summary.some(row=>!count(row.required_qty) || row.required_qty<row.phones) ||
        data.part_summary.reduce((sum,row)=>sum+row.required_qty,0)!==data.part_units ||
        (data.service_count>0)!==(data.service_summary.length>0) ||
        data.service_summary.reduce((sum,row)=>sum+row.phones,0)>data.service_count) {
      throw Error("The Issuance requirements summaries could not be verified.");
    }
    return data;
  }
  function validSummary(rows,total) {
    return Array.isArray(rows) && rows.every(row => text(row?.name) &&
      count(row.phones) && row.phones > 0 && row.phones <= total) &&
      new Set(rows.map(row=>row.name)).size === rows.length;
  }
  function summaryTables(data) {
    return [
      {title:"Required Parts Summary",sheetName:"Parts Summary",headers:["S.No","Part","Phones","Required Qty"],
        rows:data.part_summary.map((row,i)=>[i+1,row.name,row.phones,row.required_qty]),
        numericColumns:[0,2,3],columnWeights:[.5,3,1,1],columnWidths:[8,44,15,18]},
      {title:"Required Services Summary",sheetName:"Services Summary",headers:["S.No","Service","Phones"],
        rows:data.service_summary.map((row,i)=>[i+1,row.name,row.phones]),
        numericColumns:[0,2],columnWeights:[.5,3,1],columnWidths:[8,44,15]}
    ];
  }
  function drawRequirementSummaries() {
    find("[data-iwr-requirement-summaries]").innerHTML=summaryTables(report).map(table=>{
      const rows=table.rows.map(row=>"<tr>"+row.map((value,i)=>
        i===1 ? '<th scope="row">'+esc(value)+'</th>' : "<td>"+number(value)+"</td>").join("")+"</tr>").join("");
      return '<section class="iwr-requirement-summary"><h3>'+table.title+'</h3>'+
        '<table aria-label="'+table.title+'" data-no-serial data-no-table-filters data-preserve-table-layout>'+
        '<thead><tr>'+table.headers.map(label=>'<th scope="col">'+label+'</th>').join("")+'</tr></thead>'+
        '<tbody>'+(rows || '<tr><td colspan="'+table.headers.length+'">No current requirements for this selection.</td></tr>')+
        '</tbody></table></section>';
    }).join("");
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
    options("state",Object.entries(statuses),"All saved");
  }
  function selectedSummary() {
    return [["Phones",report.total],["Current plan part units",report.part_units],["Current plan services",report.service_count]];
  }
  function workText(row,key) {
    const part = key === "parts";
    const name = value => part ? value.name+" × "+value.quantity : value;
    const current = row[key].map(name);
    const past = row.requirement_history.filter(entry => entry[key].length).flatMap(entry => {
      const label=entry.same_inspection ? "Previously saved" : "Earlier 1st QC";
      const date=entry.inspected_at ? " · "+window.GREENLOOP_REPORT_DOWNLOADS.date(entry.inspected_at) : "";
      return [label+date,...entry[key].map(value=>{
        const status=part ? historyStatus[value.status] : null;
        return name(value)+(status ? " ("+status+")" : "");
      })];
    });
    return [...current,...past].join("\n") || "None saved";
  }
  function cells(row,index,names) {
    return [index,row.imei||row.serial_number||empty,row.model||empty,row.storage_gb??empty,row.color||empty,supplierLabel(row,names),
      receiptLabel(row.batch_number,row.receipt_quantity),row.invoice_number||empty,
      workText(row,"parts"),workText(row,"services"),window.GREENLOOP_REPORT_DOWNLOADS.date(row.saved_at),statuses[row.state]];
  }
  function withNames(data) {
    return data.names_allowed && window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;
  }
  function draw() {
    const names=withNames(report);

    find("[data-iwr-summary]").innerHTML=selectedSummary().map(([label,n]) =>
      "<div><span>"+label+"</span><strong>"+number(n)+"</strong></div>").join("");
    find("[data-iwr-phone-rows]").innerHTML=report.rows.length ? report.rows.map((row,i) =>
      "<tr>"+cells(row,report.offset+i+1,names).map((value,j) =>
        "<td"+(j===1?' class="iwr-imei"':j===8||j===9?' class="iwr-work"':"")+
          (j===1&&row.imei||j===6&&row.batch_number?" data-gl-copy-identifier":"")+">"+esc(value)+"</td>").join("")+"</tr>"
    ).join("") : '<tr><td colspan="12">No saved Issuance records match this selection.</td></tr>';
    drawRequirementSummaries();
    find("[data-iwr-range]").textContent=report.total ?
      (report.offset+1)+"–"+Math.min(report.offset+pageSize,report.total)+" of "+number(report.total) : "0 records";
  }
  function controls() {
    if(!root)return;
    for(const field of root.querySelectorAll("select"))field.disabled=exporting || !catalogue || !can(searchCapability);
    find("[data-iwr-reset]").disabled=exporting || !can(searchCapability) || !Object.keys(filters).length;
    find("[data-iwr-refresh]").disabled=exporting;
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
    find("[data-iwr-requirement-summaries]").replaceChildren();
    find("[data-iwr-range]").textContent="";
  }
  async function load(offset=0,expected=null) {
    if(!root || !allowed() || exporting)return;
    controller?.abort();
    const request=new AbortController();
    controller=request;
    report=null;
    clearRows();
    controls();
    note("Loading saved Issuance requirements…");
    try {
      const data=await rpc("get_issuance_work_page_v2",{p_filters:{...filters},p_offset:offset,p_expected:expected},request.signal);
      if(controller!==request || !root || !allowed())return;
      report=validate(data,offset,expected,pageSize);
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
      const data=await rpc("get_issuance_work_catalog_v1",{},request.signal);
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
        const response=await rpc("export_issuance_work_page_v2",
          {p_filters:{...filters},p_offset:offset,p_expected:selected.snapshot},request.signal);
        if(!keep())return;
        const data=validate(response,offset,selected.snapshot,downloadPageSize);
        if(data.total!==selected.total || withNames(data)!==names ||
            JSON.stringify(data.part_summary)!==JSON.stringify(selected.part_summary) ||
            JSON.stringify(data.service_summary)!==JSON.stringify(selected.service_summary))
          throw Error("Saved Issuance requirements changed. Refresh the report before continuing.");
        rows.push(...data.rows);
        note("Preparing download · "+number(rows.length)+" of "+number(selected.total));
      }
      const scope=filterKeys.map(key => filters[key] && find('[name="'+key+'"]').selectedOptions[0]?.textContent).filter(Boolean);
      const file={title,subtitle:scope.join(" · ")||"All saved Issuance requirements",
        headers,rows:rows.map((row,i)=>cells(row,i+1,names)),
        summaryRows:selectedSummary().map(([label,total])=>label+" · "+number(total)),
        appendixTables:summaryTables(selected),
        numericColumns:[0,3],columnWeights:[.45,1.28,1.15,.48,.74,1.32,1.4,1,2,1.76,.9,.88],wrapWords:true};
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
      ["model","Model"],["state","Issuance status"]].map(([key,label])=>
      '<label>'+label+'<select aria-label="'+label+'" name="'+key+'" data-capability="'+searchCapability+'" data-capability-page="reports" data-search-read-only><option value="">All</option></select></label>'
    ).join("");
    root.innerHTML='<div class="pug-filters">'+filtersMarkup+
      '<button type="button" class="secondary-button" data-iwr-reset data-capability="'+searchCapability+'" data-capability-page="reports" data-search-read-only>Clear filters</button>'+
      '<button type="button" class="secondary-button" data-iwr-refresh data-capability="'+viewCapability+'" data-capability-page="reports" data-search-read-only>Refresh</button></div>'+
      '<p role="status" data-iwr-catalogue-notice hidden></p>'+
      '<div class="pug-summary" data-iwr-summary></div><p role="status" data-iwr-notice hidden></p>'+
      '<div class="iwr-downloads">'+window.GREENLOOP_REPORT_DOWNLOADS.buttons("data-iwr-output","reports",downloadCapability)+'</div>'+
      '<div class="pug-scroll" role="region" aria-label="Saved Issuance requirements" tabindex="0"><table data-no-serial data-no-table-filters data-preserve-table-layout>'+
      '<thead><tr>'+headers.map(heading=>'<th scope="col">'+esc(heading)+'</th>').join("")+'</tr></thead><tbody data-iwr-phone-rows></tbody></table></div>'+
      '<div class="iwr-pager"><button type="button" class="secondary-button" data-iwr-prev data-search-read-only>Previous</button>'+
      '<span data-iwr-range aria-live="polite"></span><button type="button" class="secondary-button" data-iwr-next data-search-read-only>Next</button></div>'+
      '<div class="iwr-requirement-summaries" data-iwr-requirement-summaries></div>';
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
    find("[data-iwr-prev]").onclick=()=>{if(report?.offset)void load(report.offset-pageSize,report.snapshot);};
    find("[data-iwr-next]").onclick=()=>{if(report && report.offset+pageSize<report.total)void load(report.offset+pageSize,report.snapshot);};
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
