(() => {
  "use strict";

  const dialog = document.querySelector("#rma-ready-report");
  if (!dialog) return;
  const find = selector => dialog.querySelector(selector);
  const dates = find("[data-rma-filter]");
  const period = find("[data-rma-period]");
  const status = find("[data-rma-status]");
  const exportStatus = find("[data-rma-export-status]");
  const head = find("thead");
  const body = find("[data-rma-rows]");
  const previous = find("[data-rma-prev]");
  const next = find("[data-rma-next]");
  const page = find("[data-rma-page]");
  const colorButton = find("[data-rma-color]");
  const modelsButton = find("[data-rma-models]");
  const back = find("[data-rma-back]");
  const refresh = find("[data-rma-refresh]");
  const downloads = [...dialog.querySelectorAll("[data-rma-ready-download]")];
  const dateLabel = new Intl.DateTimeFormat("en-GB", {dateStyle:"medium",timeZone:"Asia/Dubai"});
  const quantity = value => Number.isSafeInteger(value) && value>=0;
  const token = value => typeof value==="string" && /^[a-f0-9]{32}$/.test(value);
  const text = value => typeof value==="string" && value.length>0;
  const readableDate = value => dateLabel.format(new Date(value+"T12:00:00Z"));
  const storage = value => value==null ? "Not recorded" : (window.GREENLOOP_STORAGE?.label(value)||value+" GB");
  const allowed = () => dialog.open && window.GREENLOOP_CAN?.("view","ready_stock")===true;
  const fromInput = dates.elements.namedItem("from");
  const toInput = dates.elements.namedItem("to");
  const top = (view="groups") => ({view,offset:0,filter:null,expected:null,description:""});
  let filters = {p_from:null,p_to:null};
  let path = [top()], report, request, exportRequest, trigger, showColor=false;
  const current = () => path[path.length-1];
  const isSummary = entry => entry.view==="groups" || entry.view==="models";
  const dateText = () => [
    filters.p_from && "From "+readableDate(filters.p_from),
    filters.p_to && "To "+readableDate(filters.p_to)
  ].filter(Boolean).join(" · ") || "All current RMA Stock";
  const customer = row => window.GREENLOOP_PARTNER_LABEL?.(row.customer_code,
    window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true?row.customer_name:null,"Not recorded")
    || row.customer_code || "Not recorded";

  function controls() {
    const summary = isSummary(current());
    const busy = Boolean(request);
    dates.hidden = !summary;
    colorButton.hidden = !summary;
    colorButton.disabled = busy || current().view==="models";
    colorButton.textContent = showColor ? "Hide Color" : "Show Color";
    colorButton.setAttribute("aria-pressed",String(showColor));
    modelsButton.hidden = !summary;
    modelsButton.disabled = busy;
    modelsButton.textContent = current().view==="models" ? "Detailed View" : "Model Summary";
    modelsButton.setAttribute("aria-pressed",String(current().view==="models"));
    back.hidden = summary;
    back.textContent = current().view==="phones" && path.length===3 ? "← GB / Grade" : "← Back to summary";
    refresh.disabled = busy;
    previous.disabled = busy || !report || current().offset===0;
    next.disabled = busy || !report || current().offset+50>=report.total;
    for(const button of downloads) {
      button.hidden = !summary;
      button.disabled = busy || Boolean(exportRequest) || !report?.phone_total;
    }
  }

  function resetRequests() {
    request?.abort();
    exportRequest?.abort();
    request = exportRequest = report = null;
    status.textContent = exportStatus.textContent = page.textContent = "";
    head.replaceChildren();
    body.replaceChildren();
  }

  async function read(entry,snapshot,signal) {
    const args = {...filters,p_offset:entry.offset,p_view:entry.view,p_show_color:showColor,
      p_filter:entry.filter,p_snapshot:snapshot};
    const {data,error} = await window.GREENLOOP_GET_CLIENT().rpc("get_rma_ready_report_v1",args,{signal});
    if(error)throw error;
    const size = entry.view==="download" ? 250 : 50;
    if(data?.from!==args.p_from || data?.to!==args.p_to || data?.view!==entry.view ||
      data?.show_color!==showColor || data?.offset!==entry.offset || data?.limit!==size ||
      typeof data.names_allowed!=="boolean" || data.names_allowed && window.GREENLOOP_CAN_VIEW_PARTNER_NAMES!==true ||
      !token(data.snapshot) || snapshot && data.snapshot!==snapshot || !quantity(data.total) ||
      !quantity(data.phone_total) || !quantity(data.selected_total) || data.selected_total>data.phone_total ||
      entry.expected!=null && data.selected_total!==entry.expected ||
      !Array.isArray(data.rows) || data.rows.length!==Math.min(size,Math.max(0,data.total-entry.offset)) ||
      !sameFilter(data.filter,entry.filter) || !validRows(data)){
      throw Error("RMA Stock could not be verified. Refresh the list and try again.");
    }
    return data;
  }

  function sameFilter(actual,expected) {
    if(!expected)return actual===null;
    return actual && Object.keys(actual).length===Object.keys(expected).length &&
      Object.entries(expected).every(([key,value])=>actual[key]===value);
  }

  const validBatch = row => (row.batch_number===null||text(row.batch_number)) &&
    (row.receipt_quantity===null||quantity(row.receipt_quantity));
  function batchLabel(row) {
    if(!row.batch_number)return "Not recorded";
    const number=row.batch_number.replace(/-\(\d+\)$/,"");
    return row.receipt_quantity===null ? number : number+"-("+row.receipt_quantity+")";
  }

  function validRows(data) {
    const {view,rows,grades} = data;
    if(view==="matrix")return Array.isArray(grades) && grades.every(text) &&
      new Set(grades).size===grades.length && rows.every(row=>row && quantity(row.quantity) &&
        row.grades && Object.entries(row.grades).every(([grade,n])=>grades.includes(grade)&&quantity(n)) &&
        Object.values(row.grades).reduce((sum,n)=>sum+n,0)===row.quantity);
    if(view==="models")return rows.every(row=>row && text(row.model) && text(row.model_key) &&
      quantity(row.quantity) && row.quantity>0);
    if(view==="groups")return rows.every(row=>row && text(row.model) && text(row.final_grade) &&
      validBatch(row) && token(row.group_key) && quantity(row.quantity) && row.quantity>0);
    return data.total===data.selected_total && rows.every(row=>row && text(row.model) && text(row.final_grade) && validBatch(row));
  }

  function action(value,name,handler) {
    const button=document.createElement("button");
    button.type="button";
    button.className="rsg-model";
    button.textContent=value;
    button.setAttribute("aria-label",name);
    button.dataset.capability="view";
    button.dataset.capabilityPage="ready_stock";
    button.dataset.searchReadOnly="";
    button.addEventListener("click",handler);
    return button;
  }

  function drill(entry) {
    if(!report || !allowed() || request)return;
    path.push({...entry,offset:0});
    void load(report.snapshot);
    back.focus();
  }

  function baseRow(row) {
    return [row.model,storage(row.storage_gb),row.color||"Not recorded",row.final_grade,batchLabel(row),
      customer(row),row.original_box_number||"Not recorded",readableDate(row.ready_date)];
  }

  function render(data,entry) {
    const phoneView = entry.view==="phones";
    const baseHead = ["Model","GB","Color","Final Grade","Stock / Batch","Customer","Original Export Box","Ready Date · UAE"];
    const groupHead = showColor ? baseHead : baseHead.filter(name=>name!=="Color");
    const labels = ["S.No",...(phoneView ? ["IMEI / Serial",...baseHead] : entry.view==="groups" ? [...groupHead,"Qty"]
      : entry.view==="models" ? ["Model","Total Phones"] : ["GB",...data.grades,"Total Phones"])];
    const heading = document.createElement("tr");
    for(const label of labels) {
      const th=document.createElement("th");
      th.scope="col";
      th.textContent=label;
      heading.append(th);
    }
    head.replaceChildren(heading);
    body.replaceChildren();
    data.rows.forEach((row,index)=>{
      const tr=body.insertRow();
      const values=[entry.offset+index+1];
      if(phoneView){
        const identifier=document.createElement("span");
        identifier.textContent=row.imei||row.serial_number||"Not recorded";
        if(row.imei)identifier.dataset.glCopyIdentifier="";
        values.push(identifier,...baseRow(row));
      }else if(entry.view==="groups"){
        const fields=baseRow(row);
        if(!showColor)fields.splice(2,1);
        const open=()=>drill({view:"phones",filter:{group:row.group_key},expected:row.quantity,
          description:[row.model,storage(row.storage_gb),row.final_grade,row.batch_number&&batchLabel(row)].filter(Boolean).join(" · ")});
        fields[0]=action(row.model,"View phones for "+row.model+" · "+storage(row.storage_gb)+" · "+row.final_grade,open);
        values.push(...fields,action(row.quantity,"View "+row.quantity+" phones for "+row.model,open));
      }else if(entry.view==="models"){
        const open=()=>drill({view:"matrix",filter:{model:row.model_key},expected:row.quantity,
          description:row.model});
        values.push(action(row.model,"View GB / Grade for "+row.model,open),row.quantity);
      }else{
        values.push(storage(row.storage_gb),...data.grades.map(grade=>{
          const amount=row.grades[grade]||0;
          return amount ? action(amount,"View "+amount+" phones · "+storage(row.storage_gb)+" · "+grade,
            ()=>drill({view:"phones",filter:{...entry.filter,gb:row.storage_gb,grade},expected:amount,
              description:entry.description+" · "+storage(row.storage_gb)+" · "+grade})) : 0;
        }),row.quantity);
      }
      values.forEach((value,i)=>{
        const cell=tr.insertCell();
        if(value instanceof HTMLElement)cell.append(value);
        else if(labels[i]==="Stock / Batch"&&row.batch_number){
          const batch=document.createElement("span");
          batch.dataset.glCopyIdentifier="";
          batch.dataset.batchRaw="";
          batch.textContent=value;
          cell.append(batch);
        }else cell.textContent=String(value);
      });
    });
    if(!data.rows.length){
      const empty=body.insertRow().insertCell();
      empty.colSpan=labels.length;
      empty.className="rsd-empty";
      empty.textContent="No RMA phones match these dates.";
    }
    const total=data.selected_total;
    page.textContent=data.total ? (entry.offset+1)+"–"+(entry.offset+data.rows.length)+" of "+data.total : "";
    status.textContent=total+" phone"+(total===1?"":"s")+(isSummary(entry) ? " ready for re-export" : "")+
      (entry.view==="groups" && total ? " · Select a model or quantity to view phones" :
       entry.view==="matrix" ? " · Select a quantity to view phones" : "");
  }

  async function load(snapshot=null) {
    if(!allowed())return;
    resetRequests();
    const entry=current();
    const pending=new AbortController();
    request=pending;
    const keep=()=>request===pending&&entry===current()&&allowed();
    period.textContent=[dateText(),entry.description].filter(Boolean).join(" · ");
    status.textContent="Loading RMA Stock…";
    controls();
    try{
      const data=await read(entry,snapshot,pending.signal);
      if(!keep())return;
      report=data;
      entry.snapshot=data.snapshot;
      render(data,entry);
    }catch(error){
      if(keep())status.textContent=error.message||"RMA Stock could not load. Refresh the list to retry.";
    }finally{
      if(keep()){request=null;controls();}
    }
  }

  async function download(kind) {
    if(!allowed() || !report?.phone_total || !isSummary(current()) || exportRequest)return;
    const selected=report;
    const pending=new AbortController();
    exportRequest=pending;
    const keep=()=>exportRequest===pending&&report===selected&&allowed();
    exportStatus.textContent="Preparing "+(kind==="pdf"?"PDF":"Excel")+"…";
    controls();
    try{
      const rows=[];
      for(let offset=0;offset<selected.phone_total;offset+=250){
        const data=await read({view:"download",offset,filter:null,expected:selected.phone_total},selected.snapshot,pending.signal);
        if(!keep())return;
        rows.push(...data.rows);
      }
      if(rows.length!==selected.phone_total)throw Error("RMA Stock download is incomplete. Refresh and try again.");
      await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,{
        title:"RMA Stock",
        subtitle:dateText()+" · "+rows.length+" phones",
        headers:["S.No","IMEI / Serial","Model","GB","Color","Final Grade","Stock / Batch","Customer","Original Export Box","Ready Date · UAE"],
        rows:rows.map((row,i)=>[i+1,row.imei||row.serial_number||"Not recorded",...baseRow(row)]),
        numericColumns:[0],columnWeights:[.55,1.5,1.2,.75,1,.75,1.55,1.45,1.4,1.1],wrapWords:true
      },keep,"ready_stock","view");
      if(keep())exportStatus.textContent=rows.length+" phones downloaded.";
    }catch(error){
      if(keep())exportStatus.textContent=error.message||"RMA Stock download could not be prepared.";
    }finally{
      if(keep()){exportRequest=null;controls();}
    }
  }

  function restart(view=path[0].view) {
    path=[top(view)];
    void load();
  }
  function movePage(delta) {
    if(!report || request)return;
    const entry=current();
    const offset=entry.offset+delta;
    if(offset<0 || offset>=report.total)return;
    entry.offset=offset;
    void load(report.snapshot);
  }

  dates.addEventListener("submit",event=>{
    event.preventDefault();
    const from=fromInput.value||null,to=toInput.value||null;
    if(from&&to&&from>to){
      status.textContent="The To date must be on or after the From date.";
      return;
    }
    filters={p_from:from,p_to:to};
    restart();
  });
  find("[data-rma-clear]").addEventListener("click",()=>{
    dates.reset();
    filters={p_from:null,p_to:null};
    restart();
  });
  colorButton.addEventListener("click",()=>{showColor=!showColor;restart();});
  modelsButton.addEventListener("click",()=>restart(current().view==="models"?"groups":"models"));
  refresh.addEventListener("click",()=>restart());
  back.addEventListener("click",()=>{
    if(path.length<2)return;
    path.pop();
    void load(current().snapshot);
    dialog.querySelector("h2").focus();
  });
  previous.addEventListener("click",()=>movePage(-50));
  next.addEventListener("click",()=>movePage(50));
  for(const button of downloads)button.addEventListener("click",()=>void download(button.dataset.rmaReadyDownload));

  function close(restoreFocus=false) {
    if(dialog.open)dialog.close();
    resetRequests();
    if(trigger?.isConnected){
      trigger.setAttribute("aria-expanded","false");
      if(restoreFocus)trigger.focus();
    }
    trigger=null;
  }
  find("[data-rma-close]").addEventListener("click",()=>close(true));
  dialog.addEventListener("close",()=>{if(!dialog.open&&trigger)close(true);});
  document.addEventListener("click",event=>{
    const button=event.target.closest("button[data-rma-ready]");
    if(!button || button.disabled || dialog.open || window.GREENLOOP_CAN?.("view","ready_stock")!==true)return;
    trigger=button;
    button.setAttribute("aria-expanded","true");
    showColor=false;
    dates.reset();
    filters={p_from:null,p_to:null};
    dialog.showModal();
    restart("groups");
  });
  document.addEventListener("greenloop:ready-stock-refreshed",()=>{if(allowed())restart();});
  for(const event of ["greenloop:office-locked","greenloop:permissions-changed","greenloop:signed-out","hashchange","pagehide"]){
    window.addEventListener(event,()=>close());
  }
})();
