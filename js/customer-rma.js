(() => {
  "use strict";

  const get = selector => document.querySelector(selector);
  const api = async (name, args = {}, signal) => {
    const client = window.GREENLOOP_GET_CLIENT();
    const {data, error} = await (signal ? client.rpc(name,args,{signal}) : client.rpc(name,args));
    if (error) throw error;
    return data;
  };
  const uaeDateTime = Intl.DateTimeFormat("en-GB", {
    dateStyle:"medium", timeStyle:"short", timeZone:"Asia/Dubai"
  });
  function dateTime(value) {
    return value ? uaeDateTime.format(new Date(value)) : "Not recorded";
  }
  function dateOnly(value) {
    return value ? new Date(value + "T12:00:00Z").toLocaleDateString("en-GB", {
      day:"numeric",month:"short",year:"numeric",timeZone:"Asia/Dubai"
    }) : "Not recorded";
  }
  function customer(row) {
    return window.GREENLOOP_PARTNER_LABEL?.(row.customer_code,row.customer_name,"Not recorded")
      || row.customer_code || "Not recorded";
  }
  function originalBox(row) {
    return row.original_box_number || row.previous_reference || "Not recorded";
  }
  function storage(row) {
    return row.storage_gb == null ? "—" : row.storage_gb + " GB";
  }
  function showStatus(node, value, error = false) {
    node.textContent = value;
    node.classList.toggle("is-error", error);
  }

  function report(container, rpc, fields, summary) {
    const form = container.querySelector("[data-rma-filter]");
    const tbody = container.querySelector("[data-rma-rows]");
    const status = container.querySelector("[data-rma-status]");
    const previous = container.querySelector("[data-rma-prev]");
    const next = container.querySelector("[data-rma-next]");
    const pageLabel = container.querySelector("[data-rma-page]");
    const from = form.elements.namedItem("from");
    const to = form.elements.namedItem("to");
    let offset = 0, total = 0, generation = 0, pending = false;
    let filters = {p_from:null,p_to:null};

    async function load() {
      const ticket = ++generation;
      previous.disabled = next.disabled = pending = true;
      showStatus(status, "Loading report…");
      try {
        const data = await api(rpc, {...filters,p_offset:offset});
        if (ticket !== generation) return;
        if (!Number.isSafeInteger(data?.total) || data.total < 0 ||
          !Array.isArray(data.rows) || data.rows.length !== Math.min(50,Math.max(0,data.total-offset))) {
          throw new Error("The RMA report could not be verified.");
        }
        total = data.total;
        if (offset && offset >= total) {
          offset = Math.max(0,Math.floor((total-1)/50)*50);
          await load();
          return;
        }
        const rows = data.rows.map((row,index) => {
          const tr = document.createElement("tr");
          for (const value of [offset+index+1,...fields(row)]) {
            const td = tr.insertCell();
            if (value instanceof HTMLElement) td.append(value);
            else td.textContent = value == null ? "—" : String(value);
          }
          return tr;
        });
        if (!rows.length) {
          const tr = document.createElement("tr");
          const td = tr.insertCell();
          td.colSpan = container.querySelectorAll("thead th").length;
          td.textContent = "No phones match the selected dates.";
          rows.push(tr);
        }
        tbody.replaceChildren(...rows);
        pageLabel.textContent = total ? (offset+1) + "–" + Math.min(offset+50,total) + " of " + total : "";
        showStatus(status, summary(data));
        previous.disabled = offset===0;
        next.disabled = offset+50>=total;
      } catch (error) {
        if (ticket !== generation) return;
        tbody.replaceChildren();
        pageLabel.textContent = "";
        showStatus(status,error.message || "RMA report could not load. Apply dates to retry.",true);
      } finally {
        if (ticket === generation) pending = false;
      }
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (from.value && to.value && from.value > to.value) {
        showStatus(status,"The To date must be on or after the From date.",true);
        return;
      }
      filters = {p_from:from.value||null,p_to:to.value||null};
      offset = 0;
      void load();
    });
    container.querySelector("[data-rma-clear]").addEventListener("click", () => {
      form.reset();
      filters = {p_from:null,p_to:null};
      offset = 0;
      void load();
    });
    previous.addEventListener("click", () => {
      if (!pending && offset>=50) { offset-=50; void load(); }
    });
    next.addEventListener("click", () => {
      if (!pending && offset+50<total) { offset+=50; void load(); }
    });
    return {
      reload:load,
      clear:() => {
        ++generation;
        tbody.replaceChildren();
        pageLabel.textContent = "";
        showStatus(status,"");
      }
    };
  }

  const ready = get("#rma-ready-report");
  if (ready) {
    const readyReport = report(ready,"get_rma_ready_report_v1",
      row => [customer(row),row.model,storage(row),row.final_grade,originalBox(row),dateOnly(row.ready_date),row.quantity],
      data => data.phones + " phones ready for re-export");
    let trigger;
    document.addEventListener("click", event => {
      const button = event.target.closest("button[data-rma-ready]");
      if (!button || button.disabled || !window.GREENLOOP_CAN?.("view","ready_stock")) return;
      trigger = button;
      trigger.setAttribute("aria-expanded","true");
      if (!ready.open) ready.showModal();
      void readyReport.reload();
    });
    ready.querySelector("[data-rma-close]").addEventListener("click", () => ready.close());
    ready.addEventListener("close", () => {
      readyReport.clear();
      if (trigger?.isConnected) {
        trigger.setAttribute("aria-expanded","false");
        trigger.focus();
      }
    });
    document.addEventListener("greenloop:ready-stock-refreshed", () => {
      if (ready.open) void readyReport.reload();
    });
    for (const event of ["greenloop:office-locked","greenloop:signed-out"]) {
      window.addEventListener(event, () => { if (ready.open) ready.close(); readyReport.clear(); });
    }
  }

  if (!get("#customer-rma")) return;
  const sidebar = get("#sidebar");
  const backdrop = get("#menu-backdrop");
  function caseReport(container) {
    const query = selector => container.querySelector(selector);
    const form = query("[data-rma-filter]");
    const tbody = query("[data-rma-rows]");
    const notice = query("[data-rma-status]");
    const previous = query("[data-rma-prev]");
    const next = query("[data-rma-next]");
    const range = query("[data-rma-page]");
    const downloadButtons = [...container.querySelectorAll("[data-rma-download]")];
    const customerField = form.elements.namedItem("customer");
    const headers = [...container.querySelectorAll("thead th")].map(cell => cell.textContent.trim());
    const statuses = ["Received","In Repair","RMA Ready","Re-exported","Record unavailable"];
    const countKeys = ["received","in_repair","ready","reexported","unavailable"];
    const emptyFilters = () => ({p_from:null,p_to:null,p_customer:null,p_status:null});
    const readFilters = () => ({
      p_from:form.elements.namedItem("from").value||null,
      p_to:form.elements.namedItem("to").value||null,
      p_customer:customerField.value||null,
      p_status:form.elements.namedItem("status").value||null
    });
    const allowed = () => !container.hidden && window.GREENLOOP_CAN?.("view","rma")===true;
    const canSeeNames = () => window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;
    const count = value => Number.isSafeInteger(value) && value>=0;
    let filters=emptyFilters(), report=null, active=null, exporting=false;
    const matchesDraft = () => Object.entries(readFilters()).every(([key,value])=>filters[key]===value);

    function check(data,offset,size,snapshot) {
      if (!data || data.offset!==offset || typeof data.names_allowed!=="boolean" ||
          !count(data.total) || countKeys.some(key=>!count(data[key])) ||
          countKeys.reduce((sum,key)=>sum+data[key],0)!==data.total ||
          !/^[0-9a-f]{32}$/.test(data.snapshot) || snapshot && data.snapshot!==snapshot ||
          !data.filters || Object.entries(filters).some(([key,value])=>data.filters[key]!==value) ||
          !Array.isArray(data.rows) || data.rows.length!==Math.min(size,Math.max(0,data.total-offset)) ||
          data.rows.some(row=>typeof row?.id!=="string" || !statuses.includes(row.status) ||
            row.imei!=null&&typeof row.imei!=="string" || !Number.isFinite(Date.parse(row.recorded_at)) ||
            row.received_on!=null&&!/^\d{4}-\d{2}-\d{2}$/.test(row.received_on)) ||
          new Set(data.rows.map(row=>row.id)).size!==data.rows.length) {
        throw Error("The RMA report could not be verified. Apply filters to retry.");
      }
      return data;
    }
    function sync() {
      const locked=!allowed()||!!active||!report||!matchesDraft();
      previous.disabled=locked||!report?.offset;
      next.disabled=locked||report.offset+50>=report.total;
      for(const button of downloadButtons)button.disabled=locked||!report?.total;
    }
    function summary(data) {
      return [data.total+" records",data.received+" received",data.in_repair+" in repair",data.ready+" RMA ready",
        data.reexported+" re-exported",...(data.unavailable?[data.unavailable+" unavailable"]:[])];
    }
    function customerLabel(row,showNames) {
      return customer({...row,customer_name:showNames?row.customer_name:null});
    }
    function setCustomers(rows, showNames) {
      if(!Array.isArray(rows)||rows.some(row=>!row||row.customer_id!==null&&
        (typeof row.customer_id!=="string"||!row.customer_id)))throw Error("RMA customers could not be verified.");
      const draft=customerField.value;
      const options=[new Option("All customers","")];
      for(const row of rows){
        options.push(new Option(row.customer_id===null?"Not recorded":customerLabel(row,showNames),
          row.customer_id??"unrecorded"));
      }
      if(filters.p_customer&&!options.some(option=>option.value===filters.p_customer)){
        options.push(new Option("Selected customer",filters.p_customer));
      }
      customerField.replaceChildren(...options);
      customerField.value=options.some(option=>option.value===draft)?draft:filters.p_customer||"";
    }
    function values(row,index,showNames) {
      return [index,row.imei||"Not recorded",row.model||"Not recorded",row.storage_gb??"—",
        customerLabel(row,showNames),row.receipt_number||"Not recorded",
        dateOnly(row.received_on),originalBox({...row,previous_reference:showNames?row.previous_reference:null}),
        dateTime(row.recorded_at),row.received_by||"Not recorded",row.status,
        row.reexport_box||"—",row.reason||"Not recorded"];
    }
    function draw(data) {
      const showNames=data.names_allowed&&canSeeNames();
      if(data.offset===0)setCustomers(data.customers,showNames);
      const linkAllowed=window.GREENLOOP_CAN?.("view","imei_search")===true;
      const rows=data.rows.map((item,i)=>{
        const tr=document.createElement("tr");
        for(const [column,value] of values(item,data.offset+i+1,showNames).entries()){
          const cell=tr.insertCell();
          if(column===1 && item.imei){
            cell.setAttribute("data-gl-copy-identifier","");
            if(linkAllowed){
              const link=document.createElement("a");
              link.href="imei-search.html?q="+encodeURIComponent(item.imei);
              link.textContent=value;
              cell.append(link);
              continue;
            }
          }
          cell.textContent=String(value);
        }
        return tr;
      });
      if(!rows.length){
        const tr=document.createElement("tr"), cell=tr.insertCell();
        cell.colSpan=headers.length;
        cell.textContent="No RMA records match these filters.";
        rows.push(tr);
      }
      tbody.replaceChildren(...rows);
      range.textContent=data.total ? (data.offset+1)+"–"+Math.min(data.offset+50,data.total)+" of "+data.total : "0 records";
      showStatus(notice,summary(data).join(" · "));
    }
    function cancel() {
      active?.abort();
      active=null;
      exporting=false;
    }
    function clearRows() {
      report=null;
      tbody.replaceChildren();
      range.textContent="";
    }
    async function load(offset=0,snapshot=null) {
      if(!allowed())return;
      cancel();
      const request=new AbortController();
      active=request;
      const keep=()=>active===request&&allowed();
      clearRows();
      sync();
      showStatus(notice,"Loading RMA report…");
      try{
        const data=await api("get_rma_report_page_v1",{...filters,p_offset:offset,p_expected:snapshot},request.signal);
        if(!keep())return;
        const verified=check(data,offset,50,snapshot);
        draw(verified);
        report=verified;
      }catch(error){
        if(keep())showStatus(notice,error.message||"The RMA report could not load. Apply filters to retry.",true);
      }finally{
        if(active===request){active=null;sync();}
      }
    }
    async function download(kind) {
      if(!report?.total||active||!allowed()||!matchesDraft())return;
      const selected=report,names=selected.names_allowed&&canSeeNames(),request=new AbortController();
      active=request;
      exporting=true;
      const keep=()=>active===request&&report===selected&&allowed()&&matchesDraft()&&names===(selected.names_allowed&&canSeeNames());
      const selectedCustomer=customerField.selectedOptions[0]?.textContent||"All customers";
      sync();
      showStatus(notice,"Preparing complete RMA report…");
      try{
        const rows=[],ids=new Set();
        for(let offset=0;offset<selected.total;offset+=500){
          if(!keep())return;
          const response=await api("export_rma_report_page_v1",{...filters,p_offset:offset,p_expected:selected.snapshot},request.signal);
          if(!keep())return;
          const data=check(response,offset,500,selected.snapshot);
          if(data.total!==selected.total||data.names_allowed!==selected.names_allowed||data.rows.some(row=>ids.has(row.id))){
            throw Error("RMA records changed. Apply filters again before downloading.");
          }
          for(const row of data.rows){ids.add(row.id);rows.push(values(row,rows.length+1,names));}
        }
        const criteria=[selectedCustomer,filters.p_status||"All statuses",
          "UAE dates: "+(filters.p_from?dateOnly(filters.p_from):"Any start date")+" – "+(filters.p_to?dateOnly(filters.p_to):"Any end date")];
        await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,{
          title:"RMA Report",subtitle:criteria.join(" · "),headers,rows,
          summaryRows:[summary(selected).join(" · "),"Dates use receipt date when available, or recorded UAE date for legacy records."],
          numericColumns:[0,3],columnWeights:[.45,1.4,1.05,.44,1.22,1.22,.85,1.06,1.22,1,1.02,1.03,1.52],wrapWords:true
        },keep,"rma","view");
        if(keep())showStatus(notice,summary(selected).join(" · "));
      }catch(error){
        if(keep()){
          if(error.code==="40001")clearRows();
          showStatus(notice,error.message||"The RMA download could not be prepared.",true);
        }
      }finally{
        if(active===request){cancel();sync();}
      }
    }

    form.addEventListener("submit",event=>{
      event.preventDefault();
      const draft=readFilters();
      if(draft.p_from&&draft.p_to&&draft.p_from>draft.p_to){
        showStatus(notice,"The To date must be on or after the From date.",true);
        return;
      }
      filters=draft;
      void load();
    });
    form.addEventListener("change",()=>{
      if(exporting){cancel();if(report)showStatus(notice,summary(report).join(" · "));}
      sync();
    });
    query("[data-rma-clear]").addEventListener("click",()=>{
      form.reset();
      filters=emptyFilters();
      void load();
    });
    previous.addEventListener("click",()=>{if(report?.offset&&!previous.disabled)void load(report.offset-50,report.snapshot);});
    next.addEventListener("click",()=>{if(report&&!next.disabled)void load(report.offset+50,report.snapshot);});
    for(const button of downloadButtons)button.addEventListener("click",()=>void download(button.dataset.rmaDownload));
    return {reload:load,clear:()=>{
      cancel();
      clearRows();
      form.reset();
      filters=emptyFilters();
      customerField.replaceChildren(new Option("All customers",""));
      showStatus(notice,"");
      sync();
    }};
  }

  const history = caseReport(get("#rma-case-report"));

  function menu(open) {
    sidebar.classList.toggle("is-open",open);
    backdrop.hidden = !open;
    document.body.classList.toggle("menu-open",open);
  }
  get("#open-menu").addEventListener("click", () => menu(true));
  get("#close-menu").addEventListener("click", () => menu(false));
  backdrop.addEventListener("click", () => menu(false));

  document.addEventListener("greenloop:rma-history-refresh", () => {
    if (window.GREENLOOP_CAN?.("view","rma")) void history.reload();
  });
  for (const event of ["greenloop:office-locked","greenloop:signed-out","greenloop:permissions-changed","pagehide"]) {
    window.addEventListener(event, history.clear);
  }
})();
