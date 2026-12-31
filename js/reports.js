(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#reports-app");
  const permissionMessage = document.querySelector("#permission-message");
  const filterForm = document.querySelector("#report-filter");
  const dateFrom = document.querySelector("#date-from");
  const dateTo = document.querySelector("#date-to");
  const message = document.querySelector("#report-message");
  const tabs = document.querySelector("#report-tabs");
  const panelKicker = document.querySelector("#report-panel-kicker");
  const panelTitle = document.querySelector("#report-panel-title");
  const panelDescription = document.querySelector("#report-panel-description");
  const rowCount = document.querySelector("#report-row-count");
  const reportContent = document.querySelector("#report-content");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  let client;
  let reportData = {};
  let activeReport = "";
  let loadedReport = "";
  let tabSelection = 0;
  const reportSections = window.GREENLOOP_PERMISSION_CATALOG?.reportSections || {};
  const removedReportKeys = new Set(["overview", "stock_received", "work_in_progress", "parts_requests", "parts_inventory", "technicians", "final_qc", "costs"]);
  const allowedReport = key => !removedReportKeys.has(key) && (key==="complete_stock_balance" ? Boolean(window.GREENLOOP_CAN?.("view","reports")&&window.GREENLOOP_CAN?.("report_lab_qc_handover","reports")) : key==="stock_progress" ? Boolean(window.GREENLOOP_CAN?.("view","reports")&&window.GREENLOOP_CAN?.("report_supplier_progress","reports")) : key==="chaman_correction" ? Boolean(canResetData&&window.GREENLOOP_CAN?.("report_chaman_correction","reports")) : key==="bulk_imei_correction" ? Boolean(window.GREENLOOP_CAN?.("report_imei_correction","reports")&&window.GREENLOOP_CAN?.("workflow_correction","reports")&&window.GREENLOOP_CAN?.("bulk_imei_correction","reports")) : Boolean(reportSections[key] && window.GREENLOOP_CAN?.(reportSections[key].view,"reports")));
  const selfLoadedReports = new Set(["issuance_work","chaman_correction","stock_receipt_correction","rma_correction","bulk_imei_correction","supplier_progress","stock_progress","esim_stock","stock_grade_analysis","parts_usage","technician_work","activity_log","lab_qc_handover","complete_stock_balance","stock_parts_cost","manual_damage","production_correction","complete_device_details","data_correction","restricted_data"]);
  let selectedExportBox = "";
  let exportBoxImeiFilter = "";
  let correctionRecord = null;
  let canManageCorrections = false;
  let canResetData = false;
  let deletionPreview = null;
  let deletionImei = "";
  let deletionGeneration = 0;
  let deletionBusy = false;
  let deletionResult = "";
  let deletionAuditDates = null;
  let auditView = "deleted";
  let selectedSupplier = "all";
  let selectedSupplierBatch = "all";
  let supplierProgressAll = null, supplierProgressData = null;
  let supplierProgressBusy = false, supplierProgressError = "", supplierProgressGeneration = 0;
  let supplierRange = {from:"",to:""}, supplierDateDraft = {from:"",to:""}, supplierRangeOpen = false;
  const supplierAllDates = {p_date_from:"0001-01-01",p_date_to:"9999-12-30"};
  let supplierReturnsOpen = false, supplierReturnsOffset=0;
  const supplierStockPageSize = 50;
  let supplierStockPage = null;

  function closeSupplierStockDetails() {
    supplierStockPage = null;
    supplierReturnsOpen = false;
  }
  let reportGeneration = 0;
  let correctionSearchGeneration = 0;
  let reportMutationPending = false;
  function invalidatePendingReportRead() {
    reportGeneration += 1;
    const submit = document.querySelector("#apply-report-filter");
    submit.disabled = false;
    submit.textContent = "Apply date range";
  }
  function invalidateStockReturnData() {
    invalidatePendingReportRead();
    reportData.stock_returns = null;
    reportData.stock_return_receipt_totals = null;
    if (!app.hidden && activeReport === "stock_returns") renderStockReturns();
  }
  const summaryKeys = ["stock_received", "initial_qc_pending", "parts_pending", "laboratory_pending", "final_qc_pending"];

  function hasReportSummary(data) {
    const values = data?.summary;
    return values && typeof values === "object" && !Array.isArray(values)
      && summaryKeys.every((key) => {
        const value = values[key];
        return ["number", "string"].includes(typeof value) && String(value).trim() !== ""
          && Number.isFinite(Number(value)) && Number(value) >= 0;
      });
  }

  async function runReportMutation(control, action) {
    if (reportMutationPending || deletionBusy || !window.GREENLOOP_PAGE_ACCESS?.canEdit) return;
    const required = window.GREENLOOP_CONTROL_CAPABILITY?.(control);
    if (required && !window.GREENLOOP_CAPABILITY_ALLOWED(required)) return;
    invalidatePendingReportRead();
    reportMutationPending = true;
    const label = control?.textContent;
    try { await action(); }
    catch (error) { setMessage(error.message || "The action could not be completed. Refresh to check its status before retrying."); }
    finally {
      reportMutationPending = false;
      if (control?.isConnected) { control.disabled = false; control.textContent = label; }
    }
  }

  const reports = {
    chaman_correction:{title:"Chaman Transfer Correction",description:"Correct dates, notes and receiving, or remove mistaken phones and transfers with permanent history.",columns:[]},
    rma_correction:{title:"RMA Correction",description:"",columns:[]},
    stock_receipt_correction:{title:"Stock Receipt Correction",description:"Correct a mistaken received quantity with permanent history. IMEIs, returns and replacements stay preserved.",columns:[]},
    technician_work:{title:"Technician Work Report",description:"",columns:[]},
    esim_stock:{title:"eSIM Stock",description:"",columns:[]},
    complete_stock_balance:{title:"Complete Stock Balance",description:"",columns:[]},
    lab_qc_handover:{title:"Handover Reports",description:"",columns:[]},
    activity_log:{title:"Activity Log",description:"",columns:[]},
    issuance_work:{title:"Issuance Parts & Services",description:"Saved requirements and recorded issues across the selected stock.",columns:[]},
    stock_grade_analysis:{title:"Stock Grade & Work Analysis",description:"Initial QC GL grades and required Glass / Polish by supplier, stock / batch or invoice.",columns:[]},
    parts_usage: {title:"Parts Usage Report",description:"Supplier and batch-wise parts issued and installed on each model, with exact IMEI details.",columns:[]},
    stock_parts_cost: {title:"Stock Parts Cost",description:"Supplier, invoice and batch parts cost with phone and part breakdown. Missing prices remain explicit.",columns:[]},
    manual_damage: {
      title: "Live Damage Report",
      description: "Correct a damage entry or delete manual damage history. Every change is permanently audited.",
      columns: []
    },
    production_correction: {
      title: "Available Stock Correction",
      description: "Review saved box entries, correct Model, GB, Grade or quantity, and delete an incorrect entry with an audit trail.",
      columns: []
    },
    stock_returns: {
      title: "Stock Return",
      description: "Returned stock by supplier receipt. The selected date range uses the return date in UAE time.",
      columns: []
    },
    complete_device_details: {
      title: "Complete Device Details",
      description: "Read the connected iPhone. No historical phone or stock data is changed.",
      columns: []
    },
    stock_received: {
      title: "Stock received",
      description: "Every incoming IMEI received during the selected date range.",
      columns: [["Received", "received_at", "date"], ["IMEI", "imei"], ["Serial number", "serial_number"], ["Region", "specification_region"], ["Model", "model"], ["Memory", "memory"], ["Color", "color"], ["Battery", "battery", "percent"], ["Source", "source"], ["Job", "job_number"]]
    },
    stock_progress: {
      title: "Stock Progress Report",
      description: "Current company stock by model, storage and workflow stage.",
      columns: []
    },
    supplier_progress: {
      title: "Supplier stock progress",
      description: "Supplier and model-wise stock received, pending department, Ready Stock, and exported quantity.",
      columns: []
    },
    work_in_progress: {
      title: "Work in progress",
      description: "All active devices currently moving through the Greenloop workflow.",
      columns: [["IMEI", "imei"], ["Serial number", "serial_number"], ["Region", "specification_region"], ["Model", "model"], ["Job", "job_number"], ["Current status", "status", "status"], ["Location", "location"], ["Received", "received_at", "date"], ["Days open", "days_open"]]
    },
    parts_requests: {
      title: "Parts required and usage",
      description: "Requested, issued, installed, and returned parts during the selected date range.",
      columns: [["Requested", "requested_at", "date"], ["IMEI", "imei"], ["Serial number", "serial_number"], ["Region", "specification_region"], ["Job", "job_number"], ["Part", "part_name"], ["Required", "requested"], ["Issued", "issued"], ["Installed", "installed"], ["Returned", "returned"], ["Status", "status", "status"], ["Request source", "source"]]
    },
    parts_inventory: {
      title: "Parts inventory",
      description: "Current parts quantity, unit cost, stock value, and low-stock warning.",
      columns: [["SKU", "sku"], ["Part", "part_name"], ["In stock", "in_stock"], ["Unit cost", "unit_cost", "money"], ["Stock value", "stock_value", "money"], ["Stock level", "low_stock", "stock"]]
    },
    technicians: {
      title: "Technician performance",
      description: "Laboratory assignment, completed jobs, active hours, and rework for the selected date range.",
      columns: [["Technician", "technician"], ["Jobs assigned", "jobs_assigned"], ["Jobs completed", "jobs_completed"], ["Active hours", "active_hours", "hours"], ["Rework", "rework_count"]]
    },
    final_qc: {
      title: "Final QC results",
      description: "Pass and fail results, QC attempts, and failure reasons for the selected date range.",
      columns: [["Inspected", "inspected_at", "date"], ["IMEI", "imei"], ["Serial number", "serial_number"], ["Region", "specification_region"], ["Model", "model"], ["Job", "job_number"], ["Attempt", "attempt"], ["Result", "result", "status"], ["Return department", "failure_department"], ["Failure reason", "failure_reason"]]
    },
    costs: {
      title: "Device cost",
      description: "Purchase, installed parts, laboratory, glass, and total recorded cost by IMEI.",
      columns: [["IMEI", "imei"], ["Serial number", "serial_number"], ["Region", "specification_region"], ["Model", "model"], ["Job", "job_number"], ["Purchase", "purchase_cost", "money"], ["Parts", "parts_cost", "money"], ["Laboratory", "laboratory_cost", "money"], ["Glass", "glass_cost", "money"], ["Total cost", "total_cost", "money"]]
    },
    export_boxes: {
      title: "Export boxes",
      description: "Select a box number to see the phones scanned inside it.",
      columns: []
    },
    restricted_data: {
      title: "Restricted Data",
      description: "Delete selected IMEIs, a supplier, invoice, Stock/Batch or all operational IMEIs. Every deletion is saved in Deleted History.",
      columns: []
    },
    bulk_imei_correction: {title:"Bulk IMEI Correction",description:"Edit one IMEI, a pasted list or selected stock in the table. Review all changed cells before saving.",columns:[]},
    data_correction: {
      title: "IMEI data correction",
      description: "Search one device and correct its master, receiving, and grade information. Every old and new value is permanently audited.",
      columns: []
    },
    deleted_history: {
      title: "Deleted history",
      description: "Every deleted record, including the user, time, deletion method, and its saved snapshot.",
      columns: [["Deleted at", "deleted_at", "date"], ["Deleted by", "deleted_by"], ["Item type", "record_type"], ["Item", "record_label"], ["Deletion", "deletion_method", "status"], ["Reason", "deletion_reason"], ["Saved details", "record_data", "details"]]
    }
  };

  function getClient() { if (!client) client = window.GREENLOOP_GET_CLIENT(); return client; }
  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function setMenu(isOpen) { sidebar.classList.toggle("is-open", isOpen); backdrop.hidden = !isOpen; document.body.classList.toggle("menu-open", isOpen); }
  function setMessage(text = "", type = "error") { message.textContent = text; message.classList.toggle("is-visible", Boolean(text)); message.classList.toggle("is-success", type === "success"); }
  function localDate(value) { const date = new Date(value); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
  function dateLabel(value) { return value ? new Date(`${value}T00:00:00`).toLocaleDateString([], { day: "2-digit", month: "short", year: "numeric" }) : "—"; }
  function dateTime(value) { return value ? new Date(value).toLocaleDateString("en-GB", { timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric" }) : "—"; }
  function money(value) { return `AED ${Number(value || 0).toFixed(2)}`; }
  function title(value) { return window.GREENLOOP_DEPT_NAME(String(value || "—").replaceAll("_", " ")); }
  function partnerLabel(code, name, fallback = "—") {
    if (typeof window.GREENLOOP_PARTNER_LABEL === "function") return window.GREENLOOP_PARTNER_LABEL(code, name, fallback);
    return String(code || "").trim() || fallback;
  }
  function supplierReceiptLabel(code, quantity, name, fallback = "—") {
    if (typeof window.GREENLOOP_SUPPLIER_RECEIPT_LABEL === "function") return window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(code, quantity, name, fallback);
    const safeCode = String(code || "").trim();
    return safeCode && Number(quantity) > 0 ? `${safeCode}-(${quantity})` : (safeCode || fallback);
  }
  function confidentialPartnerText(value, fallback = "Confidential supplier") {
    if (window.GREENLOOP_CAN_VIEW_PARTNER_NAMES) return String(value || "—");
    const match = String(value || "").match(/\bSUP-\d+(?:-[A-Z0-9()]+)?/i);
    return match?.[0] || fallback;
  }
  function formatReportValue(row, key, type) {
    if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES && key === "customer") return "Confidential customer";
    if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES && key === "supplier_name") return escapeHtml(row.supplier_code || "Confidential supplier");
    if (["location","failure_department","department","current_stage"].includes(key)) return escapeHtml(title(row[key]));
    return formatCell(row[key], type);
  }

  function formatCell(value, type) {
    if (type === "date") return escapeHtml(dateTime(value));
    if (type === "money") return escapeHtml(money(value));
    if (type === "percent") return value === null || value === undefined ? "—" : `${escapeHtml(value)}%`;
    if (type === "hours") return `${escapeHtml(value ?? 0)} h`;
    if (type === "status") {
      const raw = String(value || "pending").toLowerCase();
      return `<span class="report-status ${escapeHtml(raw)}">${escapeHtml(title(value))}</span>`;
    }
    if (type === "details") {
      if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES) return "Saved details restricted by partner-name permission";
      return window.GREENLOOP_AUDIT_DETAILS?.render(value) || "Saved details could not be displayed. Refresh this page to try again.";
    }
    if (type === "stock") return value ? '<span class="report-status low">Low</span>' : '<span class="report-status">OK</span>';
    return escapeHtml(value === null || value === undefined || value === "" ? "—" : value);
  }

  function renderOverview() {
    if (!hasReportSummary(reportData)) {
      panelKicker.textContent = "Overview";
      panelTitle.textContent = "Live workflow overview";
      panelDescription.textContent = "Operational totals have not been loaded.";
      rowCount.textContent = "Unavailable";
      reportContent.innerHTML = '<p class="report-empty">Reports are unavailable. Apply the date range to retry.</p>';
      return;
    }
    const data = reportData.summary || {};
    const items = [
      ["Stock received", data.stock_received], ["Initial QC pending", data.initial_qc_pending],
      ["Parts pending", data.parts_pending], ["Laboratory pending", data.laboratory_pending],
      ["Final QC pending", data.final_qc_pending]
    ];
    panelKicker.textContent = "Overview";
    panelTitle.textContent = "Live workflow overview";
    panelDescription.textContent = `Operational totals. Date-based figures use ${dateLabel(reportData.date_from)} to ${dateLabel(reportData.date_to)}.`;
    rowCount.textContent = "Live totals";
    reportContent.innerHTML = `<div class="report-overview-grid">${items.map(([label, value]) => `<article class="report-overview-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value ?? 0)}</strong></article>`).join("")}</div>`;
  }

  function renderTable(reportKey) {
    const report = reports[reportKey];
    const rows = window.GREENLOOP_FILTERS.use('report-'+reportKey, reportData[reportKey] || [], {before:reportContent,sortFields:report.columns.filter(([,key,type])=>type!=='details').map(([label,key,type])=>[key,label,type==='date'?'date':undefined]),fields:report.columns.filter(([,key,type])=>['model','color','memory','source','status','location','part_name','technician','result','failure_department','record_type','deleted_by','low_stock'].includes(key)).map(([label,key])=>[key,label]),onChange:()=>renderTable(reportKey),project:r=>({...r,low_stock:r.low_stock?'Low stock':'OK'}),searchFields:report.columns.filter(([,key,type])=>type!=='details').map(([,key])=>key)});
    panelKicker.textContent = report.title;
    panelTitle.textContent = report.title;
    panelDescription.textContent = report.description;
    rowCount.textContent = `${rows.length} record${rows.length === 1 ? "" : "s"}`;
    const headers = report.columns.map(([label]) => `<th>${escapeHtml(label)}</th>`).join("");
    const body = rows.length
      ? rows.map((row) => `<tr>${report.columns.map(([, key, type]) => `<td>${formatReportValue(row, key, type)}</td>`).join("")}</tr>`).join("")
      : `<tr><td class="report-empty" colspan="${report.columns.length}">No records were found for this report.</td></tr>`;
    reportContent.innerHTML = `<div class="report-table-wrap"><table class="report-table"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
    window.GREENLOOP_STOCK?.mount(reportContent,rows || []);
  }

  function supplierTotal(rows, key) {
    return rows.reduce((total, row) => total + Number(row[key] || 0), 0);
  }

  function renderStockReturns() {
    panelKicker.textContent = "Stock Return";
    panelTitle.textContent = "Stock Return";
    panelDescription.textContent = reports.stock_returns.description;
    let rows = reportData.stock_returns;
    if (!Array.isArray(rows)) {
      rowCount.textContent = rows === null ? "Unavailable" : "Loading";
      reportContent.innerHTML = `<p class="report-empty">${rows === null ? "Stock Return could not be loaded. Apply the date range to retry." : "Loading Stock Return report…"}</p>`;
      return;
    }
    rows = window.GREENLOOP_FILTERS.use('report-stock-returns', rows, {before:reportContent,fields:[['supplier_code','Supplier code'],['model','Model'],['reason','Reason']],onChange:()=>renderStockReturns(),searchFields:['invoice_number','batch_number','supplier_code','model','reason','return_reference','imeis','returned_by_name']});
    const returnDate = value => {
      const parsed = new Date(value);
      return value && Number.isFinite(parsed.getTime()) ? new Intl.DateTimeFormat([], {day:"2-digit",month:"short",year:"numeric",timeZone:"Asia/Dubai"}).format(parsed) : "—";
    };
    rowCount.textContent = `${supplierTotal(rows, "returned_quantity")} returned · ${rows.length} record${rows.length === 1 ? "" : "s"}`;
    const body = rows.length ? rows.map(row => `<tr>
      <td><strong>${escapeHtml(row.invoice_number || row.batch_number || "Legacy receipt")}</strong><small>${escapeHtml(returnDate(row.received_at))}</small></td>
      <td>${escapeHtml(partnerLabel(row.supplier_code, row.supplier_name))}</td>
      <td>${escapeHtml(row.received_quantity ?? "—")}</td>
      <td class="stock-return-quantity">${escapeHtml(row.returned_quantity ?? "—")}</td>
      <td><strong>${escapeHtml(returnDate(row.returned_at))}</strong><small>${escapeHtml(row.return_reference || "")}${row.archived ? " · Archived audit" : ""}</small></td>
      <td class="stock-return-notes">${escapeHtml(title(row.reason))}${row.notes ? `<small>${escapeHtml(row.notes)}</small>` : ""}</td>
      <td>${escapeHtml(row.model || "Not recorded")}${row.storage_gb ? `<small>${escapeHtml(row.storage_gb)} GB</small>` : ""}</td>
      <td class="stock-return-imeis">${Array.isArray(row.imeis) && row.imeis.length ? row.imeis.map(value => `<span>${escapeHtml(value)}</span>`).join("") : "Not recorded"}</td>
      <td>${escapeHtml(row.returned_by_name || "Recorded user")}</td>
    </tr>`).join("") : '<tr><td class="report-empty" colspan="9">No stock returns were recorded in this return-date range.</td></tr>';
    reportContent.innerHTML = `<div class="report-table-wrap"><table class="report-table stock-return-report"><thead><tr><th>Receipt / received date</th><th>Supplier</th><th>Quantity received</th><th>Return Stock</th><th>Return date / reference</th><th>Reason</th><th>Model / GB</th><th>IMEIs</th><th>Returned by</th></tr></thead><tbody>${body}</tbody></table></div>`;
    window.GREENLOOP_STOCK?.mount(reportContent,rows || []);
  }

  function validSupplierProgress(data) {
    return data && Array.isArray(data.receipts) && Array.isArray(data.rows) && Array.isArray(data.returns);
  }
  function supplierScope() {
    let scope=document.getElementById('supplier-progress-controls');
    if(!scope){scope=document.createElement('section');scope.id='supplier-progress-controls';scope.className='supplier-scope';scope.setAttribute('aria-label','Choose supplier stock');reportContent.before(scope);}
    scope.hidden=false;
    const catalogue=supplierProgressAll?.receipts||[];
    const suppliers=[...new Map(catalogue.map(row=>[String(row.supplier_id),{id:String(row.supplier_id),label:partnerLabel(String(row.supplier_code||'').replace(/-\(\d+\)$/,''),row.supplier_name)}])).values()].sort((a,b)=>a.label.localeCompare(b.label));
    const receipts=catalogue.filter(row=>selectedSupplier==='all'||String(row.supplier_id)===selectedSupplier).slice().sort((a,b)=>String(a.batch_number).localeCompare(String(b.batch_number),undefined,{numeric:true}));
    const options=(items,label)=>items.map(row=>`<option value="${escapeHtml(row.batch_id)}"${String(row.batch_id)===selectedSupplierBatch?' selected':''}>${escapeHtml(label(row))}</option>`).join('');
    const suffix=row=>selectedSupplier==='all'?' · '+row.supplier_code:'';
    const grant='data-capability="search" data-capability-page="reports"';
    scope.innerHTML=`<div class="supplier-scope-heading"><div><span class="panel-kicker">Select stock</span><p>Choose a supplier, then select a stock/batch or invoice.</p></div><button type="button" class="secondary-button" data-supplier-refresh data-capability="view" data-capability-page="reports"${supplierProgressBusy?' disabled':''}>Refresh</button></div><div class="supplier-scope-fields"><div class="form-field"><label for="supplier-progress-filter">Supplier</label><select id="supplier-progress-filter" ${grant}><option value="all">All suppliers</option>${suppliers.map(row=>`<option value="${escapeHtml(row.id)}"${row.id===selectedSupplier?' selected':''}>${escapeHtml(row.label)}</option>`).join('')}</select></div><div class="form-field"><label for="supplier-progress-batch">Stock / Batch</label><select id="supplier-progress-batch" ${grant}><option value="all">All stock / batches</option>${options(receipts,row=>row.batch_number+suffix(row))}</select></div><div class="form-field"><label for="supplier-progress-invoice">Invoice</label><select id="supplier-progress-invoice" ${grant}><option value="all">All invoices</option>${options(receipts,row=>(row.invoice_number||'No invoice recorded')+' · '+row.batch_number+suffix(row))}</select></div></div>`;
    scope.setAttribute('aria-busy',String(supplierProgressBusy));
  }
  function resetSupplierRange() {
    supplierProgressGeneration++;supplierProgressBusy=false;supplierProgressError='';
    supplierRange={from:"",to:""};supplierDateDraft={from:"",to:""};supplierRangeOpen=false;closeSupplierStockDetails();
    supplierProgressData=supplierProgressAll;
  }
  async function loadSupplierProgress({refresh=false}={}) {
    const generation=++supplierProgressGeneration, range={...supplierRange};
    supplierProgressBusy=true;supplierProgressError='';supplierProgressData=null;
    closeSupplierStockDetails();
    if(activeReport==='supplier_progress')renderSupplierProgress();
    try {
      // The existing RPC requires explicit dates. These bounds include all ordinary
      // receipt dates; the upper bound leaves room for its exclusive next-day end.
      const allRequest=!supplierProgressAll||refresh?getClient().rpc('get_supplier_progress_v2',supplierAllDates):Promise.resolve({data:supplierProgressAll});
      const rangeRequest=range.from?getClient().rpc('get_supplier_progress_v2',{p_date_from:range.from,p_date_to:range.to}):allRequest;
      const [all,result]=await Promise.all([allRequest,rangeRequest]);
      if(generation!==supplierProgressGeneration)return;
      if(all.error||result.error)throw all.error||result.error;
      if(!validSupplierProgress(all.data)||!validSupplierProgress(result.data))throw new Error('Supplier Progress could not be verified.');
      supplierProgressAll=all.data;supplierProgressData=result.data;
    } catch(error) {if(generation===supplierProgressGeneration)supplierProgressError=error.message||'Supplier Progress could not be loaded.';}
    finally {if(generation===supplierProgressGeneration){supplierProgressBusy=false;if(activeReport==='supplier_progress')renderSupplierProgress();}}
  }
  function renderSupplierProgress() {
    panelKicker.textContent = "Supplier progress";
    panelTitle.textContent = "Supplier stock progress";
    panelDescription.textContent = "Select supplier stock first. Date Range optionally filters receipts by their received date in UAE time. Returned phones remain separate from active workflow.";
    supplierScope();
    const data = supplierProgressData;
    if (!validSupplierProgress(data)) {
      const bar=window.GREENLOOP_FILTERS.find?.('report-supplier-progress')?.bar;if(bar)bar.hidden=true;
      rowCount.textContent = supplierProgressBusy?"Loading…":"Unavailable";
      reportContent.innerHTML = `<p class="report-empty" role="status">${supplierProgressBusy?'Loading supplier stock…':escapeHtml(supplierProgressError||'Supplier Progress could not be loaded.')+' Use Refresh to retry. Do not treat unavailable counts as zero.'}</p>${supplierRange.from?'<div class="supplier-range-section"><button type="button" class="secondary-button" data-supplier-all-dates data-capability="search" data-capability-page="reports">All dates</button></div>':''}`;
      return;
    }
    const receipts=data.receipts.filter(row=>selectedSupplier==='all'||String(row.supplier_id)===selectedSupplier);
    const selected = data.rows.filter(row=>(selectedSupplier==="all" || String(row.supplier_id)===selectedSupplier) && (selectedSupplierBatch==="all" || String(row.batch_id)===selectedSupplierBatch));
    const rows=window.GREENLOOP_FILTERS.use('report-supplier-progress',selected,{before:reportContent,fields:[['model','Model']],onChange:()=>{closeSupplierStockDetails();renderSupplierProgress();},searchFields:['supplier_code','supplier_name','model','invoice_number','batch_number','storage_gb']});
    const sum = key => supplierTotal(rows,key);
    const received=sum('received_quantity'),ready=sum('ready_quantity'),exported=sum('exported_quantity'),returned=sum('returned_quantity');
    const pending=sum('initial_qc_pending')+sum('lab_glass_pending')+sum('parts_pending')+sum('final_qc_pending')+sum('other_quantity');
    const processed=received+sum('replacement_quantity');const percent=processed?Math.round((ready+exported)/processed*100):0;
    rowCount.textContent=`${rows.length} stock line${rows.length===1?'':'s'}`;
    const storage = row => row.storage_gb ? (Number(row.storage_gb)>=1024 && Number(row.storage_gb)%1024===0?`${Number(row.storage_gb)/1024} TB`:`${row.storage_gb} GB`) : '—';
    const fields=['stock_quantity','received_quantity','imei_entry_pending','initial_qc_pending','lab_glass_pending','parts_pending','final_qc_pending','ready_quantity','exported_quantity','returned_quantity','replacement_quantity','return_pending','other_quantity','chaman_quantity','chaman_sent','chaman_return_received','chaman_out_pending','chaman_return_pending'];
    const totals=`<tr><th colspan="6" scope="row">Filtered total</th>${fields.map(key=>`<td><strong>${sum(key)}</strong></td>`).join('')}</tr>`;
    const stockDetailsOpen = supplierStockPage !== null;
    const selectedReceipts=receipts.filter(row=>selectedSupplierBatch==='all'||String(row.batch_id)===selectedSupplierBatch);
    const over=selectedReceipts.reduce((n,row)=>n+Number(row.over_entered||0),0);
    const rangeLabel=supplierRange.from?`${dateLabel(supplierRange.from)} – ${dateLabel(supplierRange.to)}`:'All receipt dates';
    reportContent.innerHTML=`<div class="supplier-report-tools supplier-progress-status"><div class="supplier-progress-track"><span style="width:${Math.min(percent,100)}%"></span></div><strong>${percent}% Ready / Exported</strong></div>
      <div class="supplier-report-summary">
        <article><span>Original stock quantity</span><strong>${sum('stock_quantity')}</strong></article><article><span>Original IMEIs entered</span><strong>${received}</strong></article><article><span>IMEI entry pending</span><strong>${sum('imei_entry_pending')}</strong></article><article><span>Workflow pending</span><strong>${pending}</strong></article><article class="ready"><span>Ready Stock</span><strong>${ready}</strong></article><article class="exported"><span>Exported</span><strong>${exported}</strong></article>
        <button type="button" class="supplier-return-summary" data-supplier-returns aria-expanded="${supplierReturnsOpen}"><span>Returned phones</span><strong>${returned}</strong><small>${supplierReturnsOpen?'Hide details':'View details'}</small></button><article><span>Return pending</span><strong>${sum('return_pending')}</strong></article><article class="supplier-chaman-summary" aria-label="Chaman Shop transfers"><h3>Chaman Shop</h3><div class="supplier-chaman-pair"><div><span>Sent to Chaman</span><strong data-supplier-chaman-sent>${sum('chaman_sent')}</strong></div><b class="supplier-chaman-slash" aria-hidden="true">/</b><div><span>Received Back from Chaman</span><strong data-supplier-chaman-received>${sum('chaman_return_received')}</strong></div></div></article>
      </div><section class="supplier-range-section"><div class="supplier-range-toolbar"><button type="button" class="secondary-button" data-supplier-date-toggle data-capability="search" data-capability-page="reports" aria-controls="supplier-progress-date-form" aria-expanded="${supplierRangeOpen}">Date Range${supplierRange.from?' · Active':''}</button><span>${escapeHtml(rangeLabel)}</span></div><form id="supplier-progress-date-form" class="supplier-date-form" novalidate${supplierRangeOpen?'':' hidden'}><div class="form-field"><label for="supplier-progress-from">From</label><input type="date" id="supplier-progress-from" value="${escapeHtml(supplierDateDraft.from)}" data-capability="search" data-capability-page="reports"></div><div class="form-field"><label for="supplier-progress-to">To</label><input type="date" id="supplier-progress-to" value="${escapeHtml(supplierDateDraft.to)}" data-capability="search" data-capability-page="reports"></div><button type="submit" class="primary-button" data-capability="search" data-capability-page="reports">Apply date range</button><button type="button" class="secondary-button" data-supplier-all-dates data-capability="search" data-capability-page="reports">All dates</button><small>Uses the stock received date · UAE</small></form></section>${over?`<p class="supplier-return-note" role="status">${over} units exceed the receipt quantity. Review this receipt's entries and returns.</p>`:''}${supplierReturnsOpen?renderSupplierReturnDetails(data,rows,returned,storage):''}
      <div class="report-table-wrap"><table class="report-table supplier-progress-table" aria-label="Supplier progress totals" data-no-serial data-preserve-table-layout>${supplierStockHead}<tbody>${rows.length?totals:'<tr><td colspan="24" class="report-empty">No stock matches the selected filters.</td></tr>'}</tbody></table></div>
      <div class="supplier-range-toolbar supplier-range-section">
        <button type="button" class="secondary-button" data-supplier-stock-details aria-expanded="${stockDetailsOpen}" aria-controls="supplier-stock-details"${rows.length?'':' disabled'}>${stockDetailsOpen?'Hide Details':'View Details'}</button>
      </div>
      <section id="supplier-stock-details" aria-label="Supplier stock details"${stockDetailsOpen?'':' hidden'}>${stockDetailsOpen?renderSupplierStockDetails(data,rows,fields,storage):''}</section>`;
    reportContent.insertAdjacentHTML('afterbegin','<p class="supplier-return-note">Original IMEI count covers the phones in this delivery. Replacement phones are counted separately and included in workflow totals. Click an IMEI to view its return and replacement details.</p>');
    window.GREENLOOP_STOCK?.mount(reportContent,rows || []);
  }

  const supplierStockHead = `<thead><tr><th>S.No</th><th>Supplier</th><th>Model</th><th>GB</th><th>Stock / Batch</th><th>Channel</th><th>Original stock quantity</th><th>Original IMEIs entered</th><th>IMEI entry pending</th><th>Initial QC</th><th>Lab &amp; Glass</th><th>Parts</th><th>Final QC</th><th>Ready Stock</th><th>Exported</th><th>Returned</th><th>Replacement IMEIs entered</th><th>Return pending</th><th>Other</th><th>Chaman / transit</th><th>Sent to Chaman</th><th>Received back</th><th>To Chaman pending</th><th>To Greenloop pending</th></tr></thead>`;

  function getSupplierReceiptLabels(data) {
    const receiptQuantities = new Map(data.receipts.map(row=>[String(row.batch_id),row.receipt_quantity]));
    return row=>GREENLOOP_SUPPLIER_RECEIPT_LABEL(row.supplier_code,receiptQuantities.get(String(row.batch_id)),row.supplier_name);
  }

  function renderSupplierStockDetails(data, rows, fields, storage) {
    supplierStockPage = Math.min(supplierStockPage, Math.max(0, Math.ceil(rows.length / supplierStockPageSize) - 1));
    const pageStart = supplierStockPage * supplierStockPageSize;
    const pageRows = rows.slice(pageStart, pageStart + supplierStockPageSize);
    const receiptLabel = getSupplierReceiptLabels(data);
    const body=pageRows.map((row,i)=>`<tr><td>${pageStart+i+1}</td><td>${escapeHtml(receiptLabel(row))}</td><td>${escapeHtml(row.model)}</td><td>${escapeHtml(storage(row))}</td><td><strong>${escapeHtml(row.batch_number)}</strong>${row.invoice_number?`<small>${escapeHtml(row.invoice_number)}</small>`:''}</td><td>${escapeHtml(row.stock_channel)}</td>${fields.map(key=>`<td class="supplier-count${key==='returned_quantity'?' supplier-returned':''}">${escapeHtml(row[key]??0)}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="24" class="report-empty">No stock matches the selected supplier, batch and filters.</td></tr>';
    return `<div class="report-table-wrap"><table class="report-table supplier-progress-table" data-preserve-table-layout>${supplierStockHead}<tbody>${body}</tbody></table></div>
      <div class="supplier-range-toolbar supplier-range-section">
        <button type="button" class="secondary-button" data-supplier-stock-page="prev"${supplierStockPage===0?' disabled':''}>Previous</button>
        <span role="status">${pageStart+1}–${pageStart+pageRows.length} of ${rows.length} stock lines</span>
        <button type="button" class="secondary-button" data-supplier-stock-page="next"${pageStart+supplierStockPageSize>=rows.length?' disabled':''}>Next</button>
      </div>`;
  }

  function renderSupplierReturnDetails(data, rows, returned, storage) {
    const receiptLabel = getSupplierReceiptLabels(data);
    const matchKey = row => `${row.batch_id}|${String(row.group_model ?? row.model).trim().toLowerCase()}|${row.group_storage_gb ?? row.storage_gb ?? ''}`;
    const visibleModels=new Set(rows.filter(row=>!row.receipt_balance).map(matchKey));
    const balanceBatches=new Set(rows.filter(row=>row.receipt_balance).map(row=>String(row.batch_id)));
    const returns=data.returns.filter(row=>row.receipt_balance?balanceBatches.has(String(row.batch_id)):visibleModels.has(matchKey(row)));
    const phoneButton=(row,key=row.record_key,imei=row.imei||row.serial_number||row.device_number)=>`<button type="button" class="stock-phone-link" data-stock-phone-key="${escapeHtml(key)}" data-stock-phone-batch="${escapeHtml(row.batch_id)}" data-stock-phone-page="reports" data-capability="report_supplier_progress" data-capability-page="reports">${escapeHtml(imei||'Not recorded')}</button>`;
    const detailRows=returns.flatMap(row=>[{...row,kind:'Returned',detail_date:row.returned_at},...(row.linked_replacements||[]).filter(x=>x.entered).map(link=>({...row,record_key:'imei:'+link.new_imei,imei:link.new_imei,model:link.model,storage_gb:link.storage_gb,color:link.color,kind:'Replacement',detail_date:link.received_at||link.matched_at,linked_imei:row.imei||row.serial_number}))]);
    supplierReturnsOffset=Math.min(supplierReturnsOffset,Math.max(0,Math.floor((detailRows.length-1)/50)*50));
    return `<section class="supplier-return-detail" aria-label="Returned phone details"><h3>Returned phones · ${returned} returns · ${detailRows.length-returns.length} linked replacements</h3><div class="report-table-wrap"><table class="report-table" data-preserve-table-layout><thead><tr><th>S.No</th><th>Type</th><th>Supplier</th><th>Stock / Invoice</th><th>IMEI / Serial number</th><th>Model</th><th>GB</th><th>Color</th><th>Date</th><th>Reference / Reason</th></tr></thead><tbody>${detailRows.slice(supplierReturnsOffset,supplierReturnsOffset+50).map((row,i)=>`<tr class="${row.kind==='Returned'?'srd-returned':'srd-replacement'}"><td>${supplierReturnsOffset+i+1}</td><td>${row.kind}</td><td>${escapeHtml(receiptLabel(row))}</td><td>${escapeHtml(row.batch_number)}<small>${escapeHtml(row.invoice_number||'')}</small></td><td>${phoneButton(row)}</td><td>${escapeHtml(row.model)}</td><td>${escapeHtml(storage(row))}</td><td>${escapeHtml(row.color||'Not recorded')}</td><td>${row.detail_date?escapeHtml(formatCell(row.detail_date,'date')):'Not recorded'}</td><td>${escapeHtml(row.return_number||row.slip_reference||'Not recorded')}<small>${escapeHtml(row.kind==='Replacement'?'Replacement for '+(row.linked_imei||'unentered return'):[row.reason,row.notes].filter(Boolean).join(' · '))}</small></td></tr>`).join('')||'<tr><td colspan="10" class="report-empty">No completed returns match these filters.</td></tr>'}</tbody></table></div><div class="supplier-range-toolbar"><button type="button" class="secondary-button" data-supplier-return-page="prev" data-capability="report_supplier_progress" data-capability-page="reports"${supplierReturnsOffset===0?' disabled':''}>Previous</button><span>${detailRows.length?supplierReturnsOffset+1:0}–${Math.min(supplierReturnsOffset+50,detailRows.length)} of ${detailRows.length} phone rows</span><button type="button" class="secondary-button" data-supplier-return-page="next" data-capability="report_supplier_progress" data-capability-page="reports"${supplierReturnsOffset+50>=detailRows.length?' disabled':''}>Next</button></div></section>`;

  }

  function getExportBoxGroups() {
    const groups = new Map();
    (reportData.export_boxes || []).forEach((row) => {
      const boxNumber = String(row.box_number || "Unknown box");
      if (!groups.has(boxNumber)) groups.set(boxNumber, []);
      groups.get(boxNumber).push(row);
    });
    return [...groups.entries()]
      .map(([boxNumber, rows]) => ({ boxNumber, rows, opened_at:rows[0]?.opened_at, quantity:rows.length }))
      .sort((left, right) => new Date(right.rows[0]?.opened_at || 0) - new Date(left.rows[0]?.opened_at || 0));
  }

  let correctionBoxNumber="";
  let exportFilterWidget;
  function exportSearchItems(rows){return rows.map(row=>({...row,kind:"device",id:row.imei,identifier:row.imei,imei_1:row.imei,storage_gb:row.memory}));}
  function renderExportBoxes() {
    exportFilterWidget?.destroy();exportFilterWidget=null;
    renderExportBoxesMarkup();
    const input=reportContent.querySelector("#export-box-imei-filter");
    if(input)exportFilterWidget=window.GREENLOOP_RECORD_SEARCH.attach(input,{
      lookup:term=>window.GREENLOOP_RECORD_SEARCH.localLookup(exportSearchItems(getExportBoxGroups().find(box=>box.boxNumber===selectedExportBox)?.rows || []),term),
      onSelect:item=>{input.value=item.imei_1;exportBoxImeiFilter=item.imei_1;updateExportSearchRows();}
    });
    updateExportSearchRows();
  }
  function updateExportSearchRows(){
    const group=getExportBoxGroups().find(box=>box.boxNumber===selectedExportBox);
    if(!group)return;
    const matches=exportBoxImeiFilter.trim()?window.GREENLOOP_RECORD_SEARCH.localLookup(exportSearchItems(group.rows),exportBoxImeiFilter).items:exportSearchItems(group.rows);
    const visible=new Set(matches.map(item=>String(item.imei_1)));
    reportContent.querySelectorAll(".export-box-lines tbody tr").forEach(row=>{row.hidden=!visible.has(row.cells[1]?.querySelector('[data-box-correct-imei]')?.dataset.boxCorrectImei || row.cells[1]?.textContent.trim());});
    const tableBody=reportContent.querySelector(".export-box-lines tbody");
    let empty=tableBody?.querySelector("[data-export-search-empty]");
    if(tableBody && !empty){empty=document.createElement("tr");empty.dataset.exportSearchEmpty="true";const cell=document.createElement("td");cell.colSpan=10;cell.textContent="No phones in this box match your search.";empty.append(cell);tableBody.append(empty);}
    if(empty)empty.hidden=matches.length>0;
  }
  function renderExportBoxesMarkup() {
    const boxes = window.GREENLOOP_FILTERS.use('report-box-filters',getExportBoxGroups(),{before:reportContent,fields:[],searchFields:['boxNumber'],placeholder:'Search box number…',onChange:()=>renderExportBoxes()});
    const selected = boxes.find((box) => box.boxNumber === selectedExportBox);
    panelKicker.textContent = "Export boxes";
    panelTitle.textContent = "Export box history";
    panelDescription.textContent = "Only box numbers are shown first. Select a box number to view its phones and search IMEI inside that box.";
    rowCount.textContent = `${boxes.length} box${boxes.length === 1 ? "" : "es"}`;

    const boxList = boxes.length
      ? boxes.map((box) => `<button class="export-box-select${box.boxNumber === selectedExportBox ? " active" : ""}" type="button" data-export-box="${escapeHtml(box.boxNumber)}">${escapeHtml(box.boxNumber)}</button>`).join("")
      : '<p class="report-empty export-box-empty">No export boxes were found for this date range.</p>';

    let detail = '<div class="export-box-detail-empty">Select a box number to view its phones.</div>';
    if (selected) {
      const filter = exportBoxImeiFilter.trim().toLowerCase();
      const rows = selected.rows;
      const channelSummary = window.GREENLOOP_STOCK?.channelSummary?.(rows);
      const body = rows.length
        ? rows.map((row) => `<tr><td>${escapeHtml(row.serial_no)}</td><td>${escapeHtml(row.imei)}<br><button type="button" data-box-correct-imei="${escapeHtml(row.imei)}" class="quiet-link">Correct phone</button></td><td>${formatCell(row.serial_number)}</td><td>${formatCell(row.specification_region)}</td><td>${formatCell(row.model)}</td><td>${formatCell(row.memory)}</td><td>${formatCell(row.final_grade)}</td><td>${formatCell(row.color)}</td><td>${escapeHtml(row.stock_channel || "Not recorded")}</td><td>${formatCell(row.scanned_at, "date")}</td></tr>`).join("")
        : '<tr><td class="report-empty" colspan="10">No IMEI in this box matches your search.</td></tr>';
      detail = `
        <section class="export-box-detail">
          <div class="export-box-detail-heading"><div><p class="panel-kicker">Selected export box</p><h3>${escapeHtml(selected.boxNumber)}</h3>${channelSummary?`<p>${escapeHtml(channelSummary)}</p>`:""}</div><div class="export-box-detail-actions"><span>${selected.rows.length} phone${selected.rows.length === 1 ? "" : "s"}</span><button class="secondary-button" type="button" data-box-correction>Box Correction</button><button class="report-delete-box" type="button" data-delete-export-box="${escapeHtml(selected.boxNumber)}">Delete box</button></div></div>
          <label class="export-box-imei-search" for="export-box-imei-filter">Search phones in this box<input id="export-box-imei-filter" type="search" autocomplete="off" value="${escapeHtml(exportBoxImeiFilter)}" placeholder="IMEI, serial number, model, GB, or color"></label>
          <div class="report-table-wrap"><table class="report-table export-box-lines"><thead><tr><th>S.No</th><th>IMEI</th><th>Serial number</th><th>Region</th><th>Model</th><th>GB</th><th>Grade</th><th>Color</th><th>Stock Channel</th><th>Scanned</th></tr></thead><tbody>${body}</tbody></table></div>
        </section>`;
    }

    reportContent.innerHTML = `<div class="export-box-report"><div class="export-box-list" aria-label="Export box numbers">${boxList}</div>${detail}</div>`;
    if(selected) window.GREENLOOP_SORTING.table('report-box-lines',reportContent.querySelector('.export-box-lines'),selected.rows,[['serial_no','S.No','number'],['imei','IMEI'],['serial_number','Serial number'],['specification_region','Region'],['model','Model'],['memory','GB','number'],['final_grade','Grade'],['color','Color'],['stock_channel','Stock Channel'],['scanned_at','Scanned','date']]);
  }

  function optionMarkup(options, selectedValue, emptyLabel = "Not set") {
    const selected = String(selectedValue ?? "");
    const values = Array.isArray(options) ? [...options] : [];
    if (selected && !values.some((value) => String(value) === selected)) values.unshift(selected);
    return `<option value="">${escapeHtml(emptyLabel)}</option>${values.map((value) => `<option value="${escapeHtml(value)}"${String(value) === selected ? " selected" : ""}>${escapeHtml(value)}</option>`).join("")}`;
  }

  function supplierOptionMarkup(options, selectedId, selectedLabel) {
    const selected = String(selectedId ?? "");
    const values = Array.isArray(options) ? [...options] : [];
    if (selected && !values.some((option) => String(option.id) === selected)) values.unshift({ id: selected, label: selectedLabel || "Current supplier" });
    return `<option value="">No supplier</option>${values.map((option) => `<option value="${escapeHtml(option.id)}"${String(option.id) === selected ? " selected" : ""}>${escapeHtml(confidentialPartnerText(option.label))}</option>`).join("")}`;
  }

  function renderCorrectionHistory(record) {
    const history = Array.isArray(record?.workflow_history) ? record.workflow_history : [];
    if (!history.length) return '<p class="correction-empty">No workflow events have been recorded for this device.</p>';
    return `<div class="correction-timeline">${history.map((event) => `
      <details>
        <summary><span>${escapeHtml(event.title || title(event.event_type))}</span><time>${escapeHtml(dateTime(event.occurred_at))}</time></summary>
        <p>Recorded by ${escapeHtml(event.actor || "System")}</p>
        ${window.GREENLOOP_CAN_VIEW_PARTNER_NAMES && event.details && Object.keys(event.details).length ? `<pre>${escapeHtml(JSON.stringify(event.details, null, 2))}</pre>` : ""}
      </details>`).join("")}</div>`;
  }

  function canDeleteScope(scope) {
    return canManageCorrections && window.GREENLOOP_CAN?.(scope === "all" ? "reset" : "delete","reports")
      && (scope === "single" || (scope === "all" && canResetData));
  }

  function resetDeletionPreview() {
    deletionGeneration += 1;
    deletionPreview = null;
  }

  function deletionConfirmation(scope, imei) {
    return scope === "all" ? "DELETE ALL IMEIS" : `DELETE ${imei}`;
  }

  function validDeletionCount(value) {
    return ["number", "string"].includes(typeof value) && String(value).trim() !== ""
      && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
  }

  function deletionHistoryDate(date) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    return ["year", "month", "day"].map((key) => parts.find((part) => part.type === key).value).join("-");
  }

  function deletionScopeCard(scope) {
    const single = scope === "single";
    const allowed = canDeleteScope(scope);
    const preview = deletionPreview?.scope === scope ? deletionPreview : null;
    const description = single
      ? "Remove one phone and its receiving, repair, QC, technician work, issued parts, costs and linked process history."
      : "Clear all phones and their operational processes, including receiving entries and IMEI-linked parts transactions, ready for a fresh start.";
    const permissionNote = !window.GREENLOOP_PAGE_ACCESS?.canEdit
      ? "View only: Reports edit permission is required to delete data."
      : "Only an Owner or Super Admin can reset all IMEIs.";
    return `<section class="restricted-card${preview ? " is-reviewed" : ""}" data-deletion-card="${scope}">
      <div class="restricted-card-heading"><span class="restricted-step" aria-hidden="true">${single ? "01" : "02"}</span><div><h3>${single ? "Delete a single IMEI" : "Reset all IMEIs"}</h3><p>${description}</p></div></div>
      <p class="restricted-scope-label">${single ? "One phone · all linked processes" : "Operational stock · all IMEIs and linked processes"}</p>
      ${allowed ? `<form class="restricted-review-form" data-deletion-review="${scope}" novalidate>
        ${single ? `<label for="restricted-imei">Exact 15-digit IMEI<input id="restricted-imei" name="imei" type="text" inputmode="numeric" maxlength="15" autocomplete="off" placeholder="Enter or scan IMEI" value="${escapeHtml(deletionImei)}" required></label>` : `<p class="restricted-all-note">This reset covers all dates and all departments.</p>`}
        <button class="secondary-button restricted-review-button" type="submit">${preview ? "Review again" : "Review selection"}</button>
      </form>` : `<p class="restricted-permission" role="note">${permissionNote}</p>`}
      ${preview ? `<div class="restricted-preview" data-deletion-preview="${scope}">
        <div class="restricted-preview-heading"><strong>Selection reviewed</strong><span>${single ? escapeHtml(preview.imei) : "All IMEIs · no date filter"}</span></div>
        <dl class="restricted-counts"><div><dt>Phones</dt><dd>${Number(preview.device_count).toLocaleString()}</dd></div><div><dt>Jobs</dt><dd>${Number(preview.job_count).toLocaleString()}</dd></div>${validDeletionCount(preview.record_count) ? `<div><dt>Total records</dt><dd>${Number(preview.record_count).toLocaleString()}</dd></div>` : ""}</dl>
        <p class="restricted-audit-note">A snapshot is saved in Deleted History with your account, time and reason before data is removed.</p>
        <form class="restricted-confirm-form" data-deletion-confirm="${scope}" novalidate>
          <label>Reason for deletion<textarea name="reason" rows="2" maxlength="1000" placeholder="Explain why these records must be deleted" required></textarea></label>
          <label>Deletion code<input name="deletion_code" type="password" inputmode="numeric" autocomplete="off" placeholder="Enter authorised code" required></label>
          <label>Type <strong>${escapeHtml(deletionConfirmation(scope, preview.imei))}</strong><input name="confirmation" type="text" autocomplete="off" spellcheck="false" required></label>
          <button class="danger-button" type="submit">${single ? "Delete this IMEI and its processes" : "Delete all IMEIs and their processes"}</button>
        </form>
      </div>` : ""}
    </section>`;
  }

  function renderRestrictedData() {
    panelKicker.textContent = "Management control";
    panelTitle.textContent = "Restricted Data";
    panelDescription.textContent = reports.restricted_data.description;
    rowCount.textContent = "6 deletion options";
    reportContent.innerHTML = `<div class="restricted-workspace">
      ${deletionResult ? `<div class="restricted-result" role="status"><strong>Deletion completed</strong><p>${escapeHtml(deletionResult)}</p><button type="button" class="secondary-button" data-open-deleted-history>View Deleted History</button></div>` : ""}
      <div class="restricted-preserved"><strong>Your setup, inventory stock, Live Damage Report and audit history stay</strong><p>Employees, parts and service/grade dropdowns, inventory stock, users, permissions and settings are preserved. Supplier removal from new receipts applies only when selected in Delete by Supplier. Deleted History keeps who deleted what and when.</p><p>Live Damage Report entries, prices and history, and the independent Available Stock manual counts, are preserved and managed separately.</p><p>Unused issued parts follow the existing stock-return rules.</p></div>
      <div class="restricted-options">${deletionScopeCard("single")}${deletionScopeCard("all")}</div>
    </div>`;
    setDeletionBusy(deletionBusy);
    window.GREENLOOP_RESTRICTED_SCOPES?.mount(reportContent.querySelector('.restricted-options'),{
      canManage:canManageCorrections,canReset:canResetData,setBusy:setDeletionBusy,
      success:async(text,startedAt)=>{
        deletionPreview=null;correctionRecord=null;correctionSearchGeneration++;
        deletionResult=text;deletionAuditDates={from:deletionHistoryDate(startedAt||new Date()),to:deletionHistoryDate(new Date())};
        invalidateStockReturnData();renderRestrictedData();
        try{await loadReports();}catch(error){setMessage('Deletion completed. The reports could not refresh; check Deleted History.');}
      }
    });
  }

  function setDeletionBusy(busy) {
    if (busy && !deletionBusy) invalidatePendingReportRead();
    deletionBusy = busy;
    reportContent.querySelectorAll(".restricted-workspace input, .restricted-workspace textarea, .restricted-workspace button").forEach((control) => { control.disabled = busy; });
    tabs.querySelectorAll("button").forEach((control) => { control.disabled = busy || reportMutationPending; });
    reportContent.querySelector(".restricted-workspace")?.setAttribute("aria-busy", String(busy));
  }

  async function reviewDeletion(form) {
    const scope = form.dataset.deletionReview;
    if (deletionBusy || reportMutationPending || !canDeleteScope(scope)) return;
    const imei = scope === "single" ? String(new FormData(form).get("imei") || "").trim() : null;
    if (scope === "single" && !/^\d{15}$/.test(imei)) { setMessage("Enter the exact 15-digit IMEI to review."); return; }
    if (scope === "single") deletionImei = imei;
    resetDeletionPreview();
    deletionResult = "";
    const generation = deletionGeneration;
    setDeletionBusy(true);
    renderRestrictedData();
    const submit = reportContent.querySelector(`[data-deletion-review="${scope}"] button`);
    if (submit) submit.textContent = "Reviewing...";
    setMessage();
    try {
      const { data, error } = await getClient().rpc("get_greenloop_deletion_preview", { p_scope: scope, p_imei: imei });
      if (generation !== deletionGeneration || activeReport !== "restricted_data") return;
      if (error) throw error;
      const preview = Array.isArray(data) ? data[0] : data;
      if (!preview || preview.scope !== scope || (scope === "single" && preview.imei !== imei)
        || !validDeletionCount(preview.device_count) || !validDeletionCount(preview.job_count)
        || (preview.record_count != null && !validDeletionCount(preview.record_count))
        || typeof preview.selection_token !== "string" || !preview.selection_token) {
        throw new Error("The deletion preview could not be verified. Review the selection again.");
      }
      if (scope === "single" && Number(preview.device_count) !== 1) throw new Error("No single matching phone was found. Check the IMEI and review again.");
      if (scope === "all" && Number(preview.device_count) === 0 && !(Number(preview.record_count) > 0)) {
        throw new Error("There are no IMEIs or operational records to delete.");
      }
      deletionPreview = { ...preview, scope, imei };
      renderRestrictedData();
      setMessage("Review the scope and counts below, then enter your reason and confirmation.", "success");
    } catch (error) {
      if (generation === deletionGeneration) setMessage(error.message || "The selection could not be reviewed. Try again.");
    } finally {
      setDeletionBusy(false);
      const reviewButton = reportContent.querySelector(`[data-deletion-review="${scope}"] button`);
      if (reviewButton) reviewButton.textContent = deletionPreview?.scope === scope ? "Review again" : "Review selection";
    }
  }

  async function executeDeletion(form) {
    const scope = form.dataset.deletionConfirm;
    if (deletionBusy || reportMutationPending || !canDeleteScope(scope)) return;
    const preview = deletionPreview;
    if (!preview || preview.scope !== scope || (scope === "single" && deletionImei.trim() !== preview.imei)) {
      setMessage("Review the selection again before deleting."); return;
    }
    const values = new FormData(form);
    const reason = String(values.get("reason") || "").trim();
    const code = String(values.get("deletion_code") || "").trim();
    const confirmation = String(values.get("confirmation") || "").trim();
    if (reason.length < 5 || reason.length > 1000) { setMessage("Enter a deletion reason between 5 and 1000 characters."); return; }
    if (!code) { setMessage("Enter the authorised deletion code."); return; }
    if (confirmation !== deletionConfirmation(scope, preview.imei)) { setMessage(`Type ${deletionConfirmation(scope, preview.imei)} exactly to confirm.`); return; }
    const generation = ++deletionGeneration;
    const startedDate = deletionHistoryDate(new Date());
    setDeletionBusy(true);
    form.querySelector('button[type="submit"]').textContent = "Deleting...";
    setMessage();
    try {
      const { data, error } = await getClient().rpc("execute_greenloop_deletion", {
        p_scope: scope, p_imei: preview.imei, p_deletion_code: code,
        p_confirmation: confirmation, p_reason: reason, p_selection_token: preview.selection_token
      });
      if (generation !== deletionGeneration) return;
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      if (!result || result.scope !== scope || typeof result.audit_id !== "string" || !result.audit_id.trim()
        || !validDeletionCount(result.deleted_devices) || !validDeletionCount(result.deleted_jobs)) {
        throw new Error("The deletion response was incomplete. Check Deleted History before reviewing again.");
      }
      deletionPreview = null;
      correctionRecord = null;
      correctionSearchGeneration += 1;
      deletionImei = "";
      deletionAuditDates = { from: startedDate, to: deletionHistoryDate(new Date()) };
      invalidateStockReturnData();
      // Notify other open pages only after a verified successful deletion.
      // Storage may be blocked; foreground refresh remains available there.
      try { window.localStorage.setItem("greenloop-operational-data-change", JSON.stringify({ auditId: result.audit_id, at: Date.now() })); } catch (_) { }
      deletionResult = `${Number(result.deleted_devices).toLocaleString()} phone(s) and ${Number(result.deleted_jobs).toLocaleString()} job(s) deleted with their linked processes.${validDeletionCount(result.deleted_records) ? ` ${Number(result.deleted_records).toLocaleString()} total record(s) removed.` : ""} The deleted records and your reason are saved in Deleted History. Setup lists were preserved.`;
      renderRestrictedData();
      // Keep the successful deletion visible even if a later report refresh fails.
      await loadReports();
    } catch (error) {
      if (generation === deletionGeneration) {
        deletionPreview = null;
        renderRestrictedData();
        setMessage(error.message || "Deletion could not be confirmed. Check Deleted History before reviewing again.");
      }
    } finally {
      setDeletionBusy(false);
    }
  }


  let correctionWidget;
  function renderDataCorrection() {
    if (!correctionBoxNumber && window.GREENLOOP_CAN?.('workflow_correction','reports') && window.GREENLOOP_FULL_IMEI_CORRECTION) {
      correctionWidget?.destroy();correctionWidget=null;
      panelKicker.textContent='Reports';panelTitle.textContent='Full IMEI Workflow Correction';panelDescription.textContent='Search one IMEI and correct its recorded entries by department.';rowCount.textContent='Reports only';
      window.GREENLOOP_FULL_IMEI_CORRECTION.mount(reportContent,{onSaved:()=>loadReports()});return;
    }
    window.GREENLOOP_FULL_IMEI_CORRECTION?.unmount();
    correctionWidget?.destroy();correctionWidget=null;
    renderDataCorrectionMarkup();
    const input=reportContent.querySelector("#correction-identifier");
    if(input && window.GREENLOOP_CAN_SEARCH){
      input.placeholder="IMEI, invoice, device number, serial, or model";input.maxLength=120;
      correctionWidget=window.GREENLOOP_RECORD_SEARCH.attach(input,{onSelect:item=>{
        if(item.kind==="receipt"){window.GREENLOOP_RECORD_SEARCH.openRecord(item);return;}
        input.value=item.identifier;searchCorrectionRecord(item.identifier).catch(error=>setMessage(error.message));
      }});
      input.addEventListener("input",()=>{++correctionSearchGeneration;});
    }
  }
  function renderDataCorrectionMarkup() {
    panelKicker.textContent = "Management control";
    panelTitle.textContent = correctionBoxNumber ? "Box Correction · "+correctionBoxNumber : "IMEI data correction";
    panelDescription.textContent = window.GREENLOOP_PAGE_ACCESS?.canEdit
      ? "Correct authorised device data without erasing the original workflow. An authorised correction code and a reason are required."
      : "View only: Reports edit permission is required to save corrections. Search and workflow history are available below.";
    rowCount.textContent = correctionRecord ? "1 device loaded" : "Search required";

    const search = `
      ${correctionBoxNumber ? '<button class="secondary-button" type="button" data-back-box data-search-read-only>Back to box</button>' : ""}
      <form id="correction-search-form" class="correction-search" novalidate>
        <label for="correction-identifier">IMEI or device number</label>
        <div><input id="correction-identifier" name="identifier" type="search" autocomplete="off" placeholder="Scan IMEI or enter DEV-000001" required><button class="primary-button" type="submit">Search record</button></div>
      </form>`;

    if (!correctionRecord) {
      reportContent.innerHTML = `<div class="correction-workspace">${search}<div class="correction-welcome"><strong>Search one device to begin.</strong><span>IMEI, device details, supplier, receiving data, grades, notes, and the complete workflow timeline will load here.</span></div></div>`;
      return;
    }

    const record = correctionRecord;
    const fields = record.fields || {};
    const grades = record.grade_options || [];
    const finalGradeHelp = record.has_final_pass ? "Required because this device passed Final QC." : "Available only after Final QC pass.";
    reportContent.innerHTML = `
      <div class="correction-workspace">
        ${search}
        <section class="correction-record-head">

          <div><span>Job</span><strong>${escapeHtml(record.job_number || "-")}</strong></div>
          <div><span>Status</span><strong>${escapeHtml(title(record.current_status))}</strong></div>
          <div><span>Supplier</span><strong>${escapeHtml(confidentialPartnerText(record.supplier_label))}</strong></div>
          <div><span>Batch</span><strong>${escapeHtml(record.batch_number || "-")}</strong></div>
        </section>
        <form id="correction-save-form" class="correction-form" novalidate>
          <input type="hidden" name="device_id" value="${escapeHtml(record.device_id)}">
          <section class="correction-section">
            <div class="correction-section-title"><span>01</span><div><h3>Device information</h3><p>Correct identification and physical device data.</p></div></div>
            <div class="correction-grid">
              <label>IMEI <em>Required</em><input name="imei" inputmode="numeric" maxlength="15" value="${escapeHtml(fields.imei || "")}" required></label>
              <label>Serial number<input name="serial_number" value="${escapeHtml(fields.serial_number || "")}"></label>
              <label>Brand<input name="brand" value="${escapeHtml(fields.brand || "")}"></label>
              <label>Model<input name="model" value="${escapeHtml(fields.model || "")}"></label>
              <label>GB<input name="storage_gb" type="number" min="1" step="1" value="${escapeHtml(fields.storage_gb ?? "")}"></label>
              <label>Color<input name="color" value="${escapeHtml(fields.color || "")}"></label>
              <label>Battery Health %<input name="battery_health" type="number" min="0" max="100" step="1" value="${escapeHtml(fields.battery_health ?? "")}"></label>
              <label>Device notes<textarea name="device_notes" rows="2">${escapeHtml(fields.device_notes || "")}</textarea></label>
            </div>
          </section>
          <section class="correction-section">
            <div class="correction-section-title"><span>02</span><div><h3>Receiving and grades</h3><p>Correct the supplier, receiving record, and QC grades.</p></div></div>
            <div class="correction-grid">
              <label>Supplier<select name="supplier_id">${supplierOptionMarkup(record.supplier_options, fields.supplier_id, record.supplier_label)}</select></label>
              <label>Receiving source <em>Required</em><input name="receiving_source" value="${escapeHtml(fields.receiving_source || "")}" required></label>
              <label>Purchase cost (AED)<input name="purchase_cost" type="number" min="0" step="0.01" value="${escapeHtml(fields.purchase_cost ?? 0)}"></label>
              <label>Supplier grade<select name="supplier_grade">${optionMarkup(grades, fields.supplier_grade, "Not graded")}</select></label>
              <label>Initial QC grade<select name="initial_grade">${optionMarkup(grades, fields.initial_grade, "Not graded")}</select></label>
              <label>Final QC grade<select name="final_grade"${record.has_final_pass ? " required" : " disabled"}>${optionMarkup(grades, fields.final_grade, "Not graded")}</select><small>${escapeHtml(finalGradeHelp)}</small></label>
              <label class="correction-wide">Job / receiving notes<textarea name="job_notes" rows="2">${escapeHtml(fields.job_notes || "")}</textarea></label>
            </div>
          </section>
          <section class="correction-approval">
            <label class="correction-reason">Correction reason <em>Required</em><textarea name="change_reason" rows="3" placeholder="Explain exactly why this record is being corrected" required></textarea></label>
            <label>Correction code <em>Required</em><input name="correction_code" type="password" inputmode="numeric" autocomplete="off" placeholder="Enter code" required></label>
            <button class="primary-button" type="submit">Save audited correction</button>
          </section>
        </form>
        <section class="correction-history">
          <div class="correction-section-title"><span>03</span><div><h3>Permanent workflow history</h3><p>Past events are never erased. Every correction is added as a new audited event.</p></div></div>
          ${renderCorrectionHistory(record)}
        </section>

      </div>`;
    if (!window.GREENLOOP_PAGE_ACCESS?.canEdit) {
      reportContent.querySelectorAll('#correction-save-form input, #correction-save-form select, #correction-save-form textarea, #correction-save-form button').forEach((control) => { control.disabled = true; });
      const approval = reportContent.querySelector('.correction-approval');
      if (approval) approval.hidden = true;
    }
  }

  function renderChangedFields(value) {
    if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES) return "Saved values restricted by partner-name permission";
    const changes = value && typeof value === "object" ? value : {};
    const entries = Object.entries(changes);
    if (!entries.length) return "No field details saved.";
    return entries.map(([field, detail]) => `<div class="change-field"><strong>${escapeHtml(title(field))}</strong><span class="change-old">${escapeHtml(detail?.old ?? "-")}</span><b aria-hidden="true">→</b><span class="change-new">${escapeHtml(detail?.new ?? "-")}</span></div>`).join("");
  }

  function renderDeletedHistory() {
    const deletionRows = auditView==='deleted'?window.GREENLOOP_FILTERS.use('audit-deletion-filters',reportData.deleted_history||[],{before:reportContent,fields:[['record_type','Record type'],['deleted_by','Deleted by']],searchFields:['record_label','record_type','deleted_by','deletion_reason'],onChange:()=>renderDeletedHistory()}):reportData.deleted_history||[];
    const changeRows = auditView==='changes'?window.GREENLOOP_FILTERS.use('audit-change-filters',reportData.data_changes||[],{before:reportContent,fields:[['changed_by','Changed by']],searchFields:['device_number','imei_before','imei_after','job_number','change_reason','changed_by'],onChange:()=>renderDeletedHistory()}):reportData.data_changes||[];
    const inactiveFilter=document.querySelector(auditView==='changes'?'#audit-deletion-filters':'#audit-change-filters');if(inactiveFilter)inactiveFilter.hidden=true;
    const rows = auditView === "changes" ? changeRows : deletionRows;
    panelKicker.textContent = "Permanent audit";
    panelTitle.textContent = "Deleted history and data changes";
    panelDescription.textContent = "Review who deleted or corrected a record, when it happened and the saved details. One phone can have several audit entries.";
    rowCount.textContent = `${rows.length} audit entr${rows.length === 1 ? "y" : "ies"}`;

    let table;
    if (auditView === "changes") {
      const body = changeRows.length ? changeRows.map((row) => `<tr>
        <td>${formatCell(row.changed_at, "date")}</td><td>${escapeHtml(row.changed_by || "System")}</td>
        <td>${escapeHtml(row.imei_before || "-")}<br><span class="audit-arrow">→ ${escapeHtml(row.imei_after || "-")}</span></td>
        <td>${escapeHtml(row.job_number || "-")}</td><td class="audit-reason">${escapeHtml(row.change_reason || "-")}</td>
        <td><details class="report-deletion-details"><summary>View old / new values</summary><div class="change-fields">${renderChangedFields(row.changed_fields)}</div>${window.GREENLOOP_CAN_VIEW_PARTNER_NAMES ? `<details><summary>Full snapshots</summary><pre>${escapeHtml(JSON.stringify({ before: row.before_data, after: row.after_data }, (key,value)=>key==="device_number"?undefined:value, 2))}</pre></details>` : ""}</details></td>
      </tr>`).join("") : '<tr><td class="report-empty" colspan="6">No data corrections were found for this date range.</td></tr>';
      table = `<div class="report-table-wrap"><table class="report-table audit-table"><thead><tr><th>Changed at</th><th>Changed by</th><th>IMEI old → new</th><th>Job</th><th>Reason</th><th>Changes</th></tr></thead><tbody>${body}</tbody></table></div>`;
    } else {
      const report = reports.deleted_history;
      const headers = report.columns.map(([label]) => `<th>${escapeHtml(label)}</th>`).join("");
      const body = deletionRows.length ? deletionRows.map((row) => {
        const index=(reportData.deleted_history||[]).indexOf(row);
        const detailsId = `deleted-record-details-${index}`;
        const cells = report.columns.map(([, key, type]) => {
          if (type !== "details") return `<td>${formatCell(row[key], type)}</td>`;
          if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES) return '<td class="audit-details-restricted">Saved details restricted by partner-name permission</td>';
          return `<td><button type="button" class="audit-details-toggle" data-audit-details-index="${index}" aria-expanded="false" aria-controls="${detailsId}" aria-label="View saved data for ${escapeHtml(row.record_label || row.record_type || "this record")}">View saved data</button></td>`;
        }).join("");
        return `<tr>${cells}</tr><tr id="${detailsId}" class="audit-details-row" hidden><td colspan="${report.columns.length}"><div class="audit-detail-content"></div></td></tr>`;
      }).join("") : `<tr><td class="report-empty" colspan="${report.columns.length}">No deleted records were found for this date range.</td></tr>`;
      table = `<div class="report-table-wrap"><table class="report-table audit-table--deleted"><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
    }

    reportContent.innerHTML = `<div class="audit-switch">${allowedReport("chaman_correction")?'<button type="button" data-open-chaman-deleted data-capability="report_chaman_correction" data-capability-page="reports">Chaman deleted transfers</button>':""}<button type="button" data-audit-view="deleted" class="${auditView === "deleted" ? "active" : ""}">Deleted records <span>${deletionRows.length}</span></button><button type="button" data-audit-view="changes" class="${auditView === "changes" ? "active" : ""}">Data changes <span>${changeRows.length}</span></button></div>${table}`;
  }

  function toggleSavedAuditDetails(button) {
    if (activeReport !== "deleted_history" || auditView !== "deleted") return;
    if (!window.GREENLOOP_CAN_VIEW_PARTNER_NAMES) {
      reportContent.querySelectorAll('.audit-details-row').forEach((element) => { element.hidden = true; });
      reportContent.querySelectorAll('.audit-detail-content').forEach((element) => { element.textContent = ""; });
      reportContent.querySelectorAll('[data-audit-details-index]').forEach((element) => {
        element.setAttribute("aria-expanded", "false");
        element.textContent = "View saved data";
        element.setAttribute("aria-label", (element.getAttribute("aria-label") || "View saved data").replace(/^Hide saved data/, "View saved data"));
      });
      setMessage("Saved details restricted by partner-name permission");
      return;
    }
    const index = Number(button.dataset.auditDetailsIndex);
    if (!Number.isSafeInteger(index) || index < 0) return;
    const row = reportData.deleted_history?.[index];
    const detailRow = document.getElementById(button.getAttribute("aria-controls"));
    if (!row || !detailRow || !reportContent.contains(detailRow)) return;
    const opening = button.getAttribute("aria-expanded") !== "true";
    reportContent.querySelectorAll('.audit-details-row').forEach((element) => { element.hidden = true; });
    reportContent.querySelectorAll('[data-audit-details-index]').forEach((element) => {
      element.setAttribute("aria-expanded", "false");
      element.textContent = "View saved data";
      element.setAttribute("aria-label", (element.getAttribute("aria-label") || "View saved data").replace(/^Hide saved data/, "View saved data"));
    });
    if (!opening) return;
    const content = detailRow.querySelector('.audit-detail-content');
    if (!content.hasChildNodes()) {
      try {
        content.innerHTML = window.GREENLOOP_AUDIT_DETAILS?.render(row.record_data, row)
          || '<p class="audit-snapshot-empty">Saved details could not be displayed. Refresh this page to try again.</p>';
      } catch (_) {
        content.textContent = "Saved details could not be displayed. Refresh this page to try again.";
      }
    }
    detailRow.hidden = false;
    button.setAttribute("aria-expanded", "true");
    button.textContent = "Hide saved data";
    button.setAttribute("aria-label", `Hide saved data for ${row.record_label || row.record_type || "this record"}`);
  }

  async function deleteSelectedExportBox(boxNumber) {
    const code = window.prompt(`Enter deletion code to delete ${boxNumber}. This returns all phones to Ready Stock.`);
    if (code === null) return;
    if (!code.trim()) { setMessage("Enter the deletion code to delete this export box."); return; }

    setMessage();
    const { data, error } = await getClient().rpc("delete_export_box_by_number_with_restore", {
      p_box_number: boxNumber,
      p_delete_code: code
    });
    if (error) { setMessage(error.message || "The export box could not be deleted."); return; }
    const deleted = Array.isArray(data) ? data[0] : data;
    const restored = Number(deleted?.restored_items || 0);
    await loadReports();
    setMessage(`${deleted?.deleted_box_number || boxNumber} was deleted. ${restored} phone(s) returned to Ready Stock.`, "success");
  }

  async function searchCorrectionRecord(identifier) {
    const cleaned = String(identifier || "").trim();
    if (!cleaned) { setMessage("Enter an IMEI or device number first."); return; }
    const generation = ++correctionSearchGeneration;
    setMessage();
    const { data, error } = await getClient().rpc("get_imei_correction_record", { p_identifier: cleaned });
    if (generation !== correctionSearchGeneration || activeReport !== "data_correction") return;
    if (error) { correctionRecord = null; renderDataCorrection(); setMessage(error.message || "The device record could not be loaded."); return; }
    correctionRecord = data || null;
    renderDataCorrection();
    setMessage(`${correctionRecord?.device_number || "Device"} loaded. Review every value before saving.`, "success");
  }

  function optionalNumber(formData, name) {
    const value = String(formData.get(name) ?? "").trim();
    return value === "" ? null : Number(value);
  }

  async function saveCorrection(form) {
    const formData = new FormData(form);
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    submit.textContent = "Saving...";
    setMessage();
    const fields = correctionRecord?.fields || {};
    const payload = {
      p_device_id: formData.get("device_id"),
      p_imei: formData.get("imei"),
      p_serial_number: formData.get("serial_number"),
      p_brand: formData.get("brand"),
      p_model: formData.get("model"),
      p_storage_gb: optionalNumber(formData, "storage_gb"),
      p_color: formData.get("color"),
      p_battery_health: optionalNumber(formData, "battery_health"),
      p_supplier_id: formData.get("supplier_id") || null,
      p_supplier_grade: formData.get("supplier_grade"),
      p_initial_grade: formData.get("initial_grade"),
      p_final_grade: correctionRecord?.has_final_pass ? formData.get("final_grade") : (fields.final_grade || null),
      p_receiving_source: formData.get("receiving_source"),
      p_purchase_cost: optionalNumber(formData, "purchase_cost"),
      p_device_notes: formData.get("device_notes"),
      p_job_notes: formData.get("job_notes"),
      p_change_reason: formData.get("change_reason"),
      p_correction_code: formData.get("correction_code")
    };
    const { data, error } = await getClient().rpc("correct_imei_complete_record", payload);
    submit.disabled = false;
    submit.textContent = "Save audited correction";
    if (error) { setMessage(error.message || "The correction could not be saved."); return; }

    const changedCount = Object.keys(data?.changed_fields || {}).length;
    await searchCorrectionRecord(data?.imei || payload.p_imei);
    const { data: changes } = await getClient().rpc("get_data_change_history", { p_date_from: dateFrom.value, p_date_to: dateTo.value });
    reportData.data_changes = changes || [];
    setMessage(`${data?.device_number || "Device"} was corrected. ${changedCount} field${changedCount === 1 ? "" : "s"} saved in permanent Data Changes history.`, "success");
  }

  function renderActiveReport() {
    if(!allowedReport(activeReport))activeReport='';
    window.GREENLOOP_ACTIVE_REPORT=activeReport;
    if(activeReport!=="technician_work")window.GREENLOOP_TECHNICIAN_WORK_REPORT?.unmount();
    if(activeReport!=="esim_stock")window.GREENLOOP_ESIM_STOCK?.unmount();
    if(activeReport!=="lab_qc_handover")window.GREENLOOP_DEPARTMENT_HANDOVERS?.unmount();
    if(activeReport!=="complete_stock_balance")window.GREENLOOP_COMPLETE_STOCK_BALANCE?.unmount();
    if(activeReport!=="activity_log")window.GREENLOOP_ACTIVITY_LOG?.unmount();
    if(activeReport!=="stock_progress")window.GREENLOOP_COMPANY_STOCK_PROGRESS?.unmount();
    if(activeReport!=='chaman_correction')window.GREENLOOP_CHAMAN_CORRECTION?.unmount();
    filterForm.querySelectorAll('input,button').forEach(control=>{const allowed=Boolean(activeReport&&window.GREENLOOP_CAN?.('search','reports'));control.disabled=!allowed;if(allowed){control.removeAttribute('aria-disabled');control.removeAttribute('data-view-only-locked');if(control.title==='Access not granted')control.removeAttribute('title');}});
    if(!activeReport){
      window.GREENLOOP_ISSUANCE_WORK?.unmount();
      for(const name of ['GREENLOOP_PARTS_USAGE','GREENLOOP_STOCK_RECEIPT_CORRECTION','GREENLOOP_RMA_CORRECTION','GREENLOOP_STOCK_GRADE_ANALYSIS','GREENLOOP_STOCK_PARTS_COST','GREENLOOP_RESTRICTED_SCOPES','GREENLOOP_FULL_IMEI_CORRECTION','GREENLOOP_BULK_IMEI_CORRECTION','GREENLOOP_PRODUCTION_CORRECTION','GREENLOOP_DAMAGE_MANAGEMENT','GREENLOOP_COMPLETE_DEVICE_DETAILS'])window[name]?.unmount();
      filterForm.hidden=true;document.querySelectorAll('.table-filters').forEach(el=>el.hidden=true);document.getElementById('supplier-progress-controls')?.setAttribute('hidden','');
      panelKicker.textContent='Reports';panelTitle.textContent='Reports';panelDescription.textContent='';rowCount.textContent='';
      reportContent.innerHTML='<p class="report-empty">No reports assigned.</p>';return;
    }

    if(activeReport!=="stock_receipt_correction")window.GREENLOOP_STOCK_RECEIPT_CORRECTION?.unmount();
    if(activeReport!=="rma_correction")window.GREENLOOP_RMA_CORRECTION?.unmount();
    if(activeReport!=="stock_grade_analysis")window.GREENLOOP_STOCK_GRADE_ANALYSIS?.unmount();
    if(activeReport!=="issuance_work")window.GREENLOOP_ISSUANCE_WORK?.unmount();
    if(activeReport!=="parts_usage")window.GREENLOOP_PARTS_USAGE?.unmount();
    if(activeReport!=="stock_parts_cost")window.GREENLOOP_STOCK_PARTS_COST?.unmount();
    if(activeReport!=="restricted_data")window.GREENLOOP_RESTRICTED_SCOPES?.unmount();
    if(activeReport!=='bulk_imei_correction')window.GREENLOOP_BULK_IMEI_CORRECTION?.unmount();
    if (activeReport !== 'data_correction') window.GREENLOOP_FULL_IMEI_CORRECTION?.unmount();
    document.querySelectorAll('.table-filters').forEach(el=>el.hidden=true);
    document.querySelectorAll(".report-tab[data-report]").forEach((tab) => {
      const selected = tab.dataset.report === activeReport;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-pressed", String(selected));
    });
    const liveDetails = activeReport === "complete_device_details";
    const supplierControls=document.getElementById("supplier-progress-controls");if(supplierControls)supplierControls.hidden=activeReport!=="supplier_progress";
    filterForm.hidden = activeReport === "issuance_work" || activeReport === "parts_usage" || activeReport === "supplier_progress" || activeReport === "stock_parts_cost" || activeReport === "stock_grade_analysis" || liveDetails || activeReport === "restricted_data" || activeReport === "data_correction" || activeReport === "manual_damage" || activeReport === "production_correction";
    window.GREENLOOP_PRODUCTION_CORRECTION?.unmount();
    if(activeReport==="stock_progress"){
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.stock_progress.title;
      panelDescription.textContent=reports.stock_progress.description;
      if(window.GREENLOOP_COMPANY_STOCK_PROGRESS)window.GREENLOOP_COMPANY_STOCK_PROGRESS.mount(reportContent,rowCount);
      else reportContent.textContent="Stock Progress could not be loaded. Reload this page to try again.";
      return;
    }
    if(activeReport==='bulk_imei_correction'){
      filterForm.hidden=true;window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent='Reports';panelTitle.textContent=reports.bulk_imei_correction.title;panelDescription.textContent=reports.bulk_imei_correction.description;rowCount.textContent='Reports only';
      window.GREENLOOP_BULK_IMEI_CORRECTION?.mount(reportContent);return;
    }
    if(activeReport==="rma_correction"){
      filterForm.hidden=true;window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";panelTitle.textContent=reports.rma_correction.title;panelDescription.textContent="";
      rowCount.textContent="";window.GREENLOOP_RMA_CORRECTION?.mount(reportContent);return;
    }
    if(activeReport === "stock_receipt_correction") {
      filterForm.hidden=true;window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports · Audited correction";panelTitle.textContent=reports.stock_receipt_correction.title;panelDescription.textContent=reports.stock_receipt_correction.description;rowCount.textContent="Received stock quantity";
      window.GREENLOOP_STOCK_RECEIPT_CORRECTION?.mount(reportContent);return;
    }
    if(activeReport==='chaman_correction'){
      filterForm.hidden=true;panelKicker.textContent='Admin · Audited correction';panelTitle.textContent=reports.chaman_correction.title;panelDescription.textContent=reports.chaman_correction.description;rowCount.textContent='Chaman transfers';
      window.GREENLOOP_CHAMAN_CORRECTION?.mount(reportContent);return;
    }
    if (activeReport === "issuance_work") {
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.issuance_work.title;
      panelDescription.textContent=reports.issuance_work.description;
      rowCount.textContent="";
      window.GREENLOOP_ISSUANCE_WORK?.mount(reportContent);
      return;
    }
    if(activeReport === "stock_grade_analysis") {
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Initial QC analysis";panelTitle.textContent=reports.stock_grade_analysis.title;panelDescription.textContent=reports.stock_grade_analysis.description;rowCount.textContent="Supplier / stock / invoice";
      window.GREENLOOP_STOCK_GRADE_ANALYSIS?.mount(reportContent);return;
    }
    if(activeReport==="esim_stock"){
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.esim_stock.title;
      panelDescription.textContent="";
      window.GREENLOOP_ESIM_STOCK?.mount(reportContent,rowCount);
      return;
    }
    if(activeReport==="complete_stock_balance"){
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.complete_stock_balance.title;
      panelDescription.textContent="";
      rowCount.textContent="";
      window.GREENLOOP_COMPLETE_STOCK_BALANCE?.mount(reportContent,rowCount);
      return;
    }
    if(activeReport==="lab_qc_handover"){
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.lab_qc_handover.title;
      panelDescription.textContent="";
      window.GREENLOOP_DEPARTMENT_HANDOVERS?.mount(reportContent,rowCount);
      return;
    }
    if(activeReport==="activity_log"){
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.activity_log.title;
      panelDescription.textContent="";
      window.GREENLOOP_ACTIVITY_LOG?.mount(reportContent,rowCount);
      return;
    }
    if(activeReport === "technician_work") {
      filterForm.hidden=true;
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Reports";
      panelTitle.textContent=reports.technician_work.title;
      panelDescription.textContent="";
      rowCount.textContent="UAE dates";
      window.GREENLOOP_TECHNICIAN_WORK_REPORT?.mount(reportContent);
      return;
    }
    if(activeReport === "parts_usage") {
      panelKicker.textContent="Parts usage";panelTitle.textContent=reports.parts_usage.title;panelDescription.textContent=reports.parts_usage.description;rowCount.textContent="Supplier / Batch / Model / Part";
      window.GREENLOOP_PARTS_USAGE?.mount(reportContent);return;
    }
    if(activeReport === "stock_parts_cost") {
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent="Confidential cost report";panelTitle.textContent="Stock Parts Cost";panelDescription.textContent=reports.stock_parts_cost.description;rowCount.textContent="All recorded history";
      if(window.GREENLOOP_CAN?.('stock_parts_cost','reports'))window.GREENLOOP_STOCK_PARTS_COST?.mount(reportContent);else reportContent.textContent="Stock Parts Cost report permission is required.";
      return;
    }
    if (activeReport === "production_correction") {
      window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent = "Manual stock";
      panelTitle.textContent = reports.production_correction.title;
      panelDescription.textContent = reports.production_correction.description;
      rowCount.textContent = "Audited box entries";
      window.GREENLOOP_PRODUCTION_CORRECTION?.mount(reportContent);
      return;
    }
    if (activeReport === "manual_damage") {
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
      panelKicker.textContent = "Manual damage";
      panelTitle.textContent = reports.manual_damage.title;
      panelDescription.textContent = reports.manual_damage.description;
      rowCount.textContent = "Separate report history";
      if (window.GREENLOOP_DAMAGE_MANAGEMENT) window.GREENLOOP_DAMAGE_MANAGEMENT.mount(reportContent);
      else reportContent.textContent = "Live Damage Report could not be loaded. Reload this page to try again.";
      return;
    }
    window.GREENLOOP_DAMAGE_MANAGEMENT?.unmount();
    if (liveDetails) {
      panelKicker.textContent = "Connected phone";
      panelTitle.textContent = "Complete Device Details";
      panelDescription.textContent = reports.complete_device_details.description;
      rowCount.textContent = "Live / read-only USB";
      window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.mount(reportContent);
      return;
    }
    window.GREENLOOP_COMPLETE_DEVICE_DETAILS?.unmount();
    if (activeReport === "overview") renderOverview();
    else if (activeReport === "stock_returns") renderStockReturns();
    else if (activeReport === "supplier_progress") renderSupplierProgress();
    else if (activeReport === "export_boxes") renderExportBoxes();
    else if (activeReport === "restricted_data") renderRestrictedData();
    else if (activeReport === "data_correction") renderDataCorrection();
    else if (activeReport === "deleted_history") renderDeletedHistory();
    else renderTable(activeReport);
  }

  async function loadReports(event) {
    event?.preventDefault();
    if(!allowedReport(activeReport))return;
    if(activeReport==='chaman_correction'){await window.GREENLOOP_CHAMAN_CORRECTION?.refresh();return;}
    if(activeReport==='stock_receipt_correction'){await window.GREENLOOP_STOCK_RECEIPT_CORRECTION?.refresh();return;}
    if(activeReport==='rma_correction'){await window.GREENLOOP_RMA_CORRECTION?.refresh();return;}
    if(activeReport==='supplier_progress'){await loadSupplierProgress({refresh:true});return;}
    if(activeReport==='stock_progress'){await window.GREENLOOP_COMPANY_STOCK_PROGRESS?.refresh();return;}
    if(activeReport==='stock_grade_analysis'){await window.GREENLOOP_STOCK_GRADE_ANALYSIS?.refresh();return;}
    if(activeReport==='technician_work'){await window.GREENLOOP_TECHNICIAN_WORK_REPORT?.refresh();return;}
    if(activeReport==='activity_log'||activeReport==='lab_qc_handover'||activeReport==='esim_stock')return;
    if(activeReport==='issuance_work'){await window.GREENLOOP_ISSUANCE_WORK?.refresh();return;}
    if(activeReport==='parts_usage'){await window.GREENLOOP_PARTS_USAGE?.refresh();return;}
    if(activeReport==='stock_parts_cost'){await window.GREENLOOP_STOCK_PARTS_COST?.refresh();return;}
    if(activeReport==='manual_damage'){await window.GREENLOOP_DAMAGE_MANAGEMENT?.refresh();return;}
    if(selfLoadedReports.has(activeReport))return;
    setMessage();const selected=activeReport,search=window.GREENLOOP_CAN?.('search','reports'),from=dateFrom.value,to=dateTo.value;
    if(search&&(!from||!to||from>to)){setMessage('Select a valid From date and To date.');return;}
    const generation=++reportGeneration,submit=document.querySelector('#apply-report-filter');submit.disabled=true;submit.textContent='Loading...';
    try{
      const response=await getClient().rpc('get_authorized_report_v1',{p_report:selected,p_date_from:search?from:null,p_date_to:search?to:null});
      if(generation!==reportGeneration||selected!==activeReport||!allowedReport(selected))return;
      if(response.error)throw response.error;
      const next=response.data;if(!next||typeof next!=='object'||Array.isArray(next))throw Error('The report response could not be verified.');
      if(selected==='overview'&&!hasReportSummary(next))throw Error('Operational totals are unavailable. Refresh to retry.');
      reportData=next;loadedReport=selected;selectedExportBox='';exportBoxImeiFilter='';supplierReturnsOpen=false;
      if(next.date_from)dateFrom.value=next.date_from;if(next.date_to)dateTo.value=next.date_to;
      renderActiveReport();
    }catch(error){if(generation===reportGeneration)setMessage(error.message||'This report could not be loaded.');}
    finally{if(generation===reportGeneration){submit.disabled=!window.GREENLOOP_CAN?.('search','reports');submit.textContent='Apply date range';}}
  }

  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) { permissionMessage.textContent = "Supabase authentication is not configured."; permissionMessage.hidden = false; return; }
    const { data: sessionData } = await getClient().auth.getSession();
    if (!sessionData.session) { window.location.replace("index.html"); return; }
    const { data: canView, error } = await getClient().rpc("has_role", { required_roles: ["super_admin", "owner", "manager", "receiving", "initial_qc", "parts", "technician", "final_qc", "production", "rma", "shop_staff"] });
    if (error) throw error;
    if (!canView) { permissionMessage.textContent = "Your account does not have Reports permission."; permissionMessage.hidden = false; return; }
    // Wait for the shared page permission check before any local USB requests.
    await window.GREENLOOP_ACCESS_READY;
    if (window.GREENLOOP_PAGE_ACCESS?.pageKey !== "reports") return;
    const { data: correctionPermission } = await getClient().rpc("has_role", { required_roles: ["super_admin", "owner", "manager"] });
    canManageCorrections = Boolean(correctionPermission);
    const { data: resetPermission } = await getClient().rpc("has_role", { required_roles: ["super_admin", "owner"] });
    canResetData = Boolean(resetPermission);
    document.querySelectorAll('.report-tab[data-report]').forEach(tab=>{tab.hidden=!allowedReport(tab.dataset.report);});
    const query=new URLSearchParams(window.location.search).get('report'),requested=query==='supplier_returns'?'stock_returns':query;
    const first=[...document.querySelectorAll('.report-tab[data-report]')].find(tab=>!tab.hidden)?.dataset.report||'';
    activeReport=requested?(removedReportKeys.has(requested)?first:allowedReport(requested)?requested:''):first;
    if(requested&&!removedReportKeys.has(requested)&&!allowedReport(requested))setMessage('You do not have permission to view this report.');
    if(activeReport&&activeReport!=='issuance_work'&&activeReport!=='complete_stock_balance')await window.GREENLOOP_STOCK?.ready();
    const now = new Date();
    dateFrom.value = localDate(new Date(now.getFullYear(), now.getMonth(), 1));
    dateTo.value = localDate(now);
    app.hidden = false;
    renderActiveReport();
    if(activeReport==='supplier_progress')await loadSupplierProgress();else if(activeReport&&!selfLoadedReports.has(activeReport))await loadReports();
  }

  window.addEventListener('greenloop:permissions-changed',()=>{
    document.querySelectorAll('.report-tab[data-report]').forEach(tab=>tab.hidden=!allowedReport(tab.dataset.report));
    if(!allowedReport(activeReport)){invalidatePendingReportRead();reportData={};loadedReport='';activeReport='';renderActiveReport();}
    else if(activeReport==='complete_stock_balance')renderActiveReport();
  });
  window.addEventListener('greenloop:signed-out',()=>{invalidatePendingReportRead();reportData={};activeReport='';renderActiveReport();});
  window.addEventListener("storage", event => {
    if (event.key === "greenloop-operational-data-change" && event.newValue) {
      invalidateStockReturnData();
    }
  });
  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  filterForm.addEventListener("submit", loadReports);
  tabs.addEventListener("click", async (event) => {
    const tab = event.target.closest(".report-tab[data-report]");
    if (window.GREENLOOP_RMA_CORRECTION?.isSaving()||window.GREENLOOP_CHAMAN_CORRECTION?.isSaving()||window.GREENLOOP_STOCK_RECEIPT_CORRECTION?.isSaving()||window.GREENLOOP_FULL_IMEI_CORRECTION?.isSaving()||window.GREENLOOP_BULK_IMEI_CORRECTION?.isSaving()) return;
    if(window.GREENLOOP_BULK_IMEI_CORRECTION?.isBusy()&&!window.confirm("Discard unsaved Bulk IMEI corrections and leave this report?"))return;
    if (!tab || tab.hidden || deletionBusy || reportMutationPending || window.GREENLOOP_DAMAGE_MANAGEMENT?.isBusy() || (tab.dataset.report !== "overview" && !reports[tab.dataset.report])) return;
    if(!allowedReport(tab.dataset.report))return;
    if(tab.dataset.report === "stock_parts_cost" && !window.GREENLOOP_CAN?.("stock_parts_cost","reports"))return;
    if(tab.dataset.report === "stock_grade_analysis" && !window.GREENLOOP_CAN?.("stock_grade_analysis","reports"))return;
    const choice=++tabSelection;
    if(activeReport==='issuance_work'&&tab.dataset.report!=='issuance_work'){
      try { await window.GREENLOOP_STOCK?.ready(); }
      catch(error) { if(choice===tabSelection)setMessage(error.message||"Stock filters could not load.");return; }
      if(choice!==tabSelection||!allowedReport(tab.dataset.report)||!allowedReport(activeReport))return;
    }
    resetDeletionPreview();
    correctionSearchGeneration += 1;
    setMessage();
    invalidatePendingReportRead();reportData={};loadedReport="";
    closeSupplierStockDetails();
    activeReport = tab.dataset.report;
    if (activeReport === "manual_damage") invalidatePendingReportRead();
    renderActiveReport();
    if(activeReport==="supplier_progress"){if(!supplierProgressData&&!supplierProgressBusy)void loadSupplierProgress();}
    else if(activeReport&&!selfLoadedReports.has(activeReport)&&loadedReport!==activeReport)loadReports();
  });
  reportContent.addEventListener("click", (event) => {
    if(event.target.closest('[data-open-chaman-deleted]')&&allowedReport('chaman_correction')){activeReport='chaman_correction';renderActiveReport();window.GREENLOOP_CHAMAN_CORRECTION?.unmount();window.GREENLOOP_CHAMAN_CORRECTION?.mount(reportContent,{deleted:true});return;}

    const savedDataButton = event.target.closest('[data-audit-details-index]');
    if (savedDataButton) { toggleSavedAuditDetails(savedDataButton); return; }
    if (event.target.closest('[data-open-deleted-history], [data-open-data-correction]')) {
      if (deletionBusy || reportMutationPending) return;
      resetDeletionPreview();
      const showRecentDeletion = Boolean(event.target.closest('[data-open-deleted-history]'));
      if(!allowedReport(showRecentDeletion?"deleted_history":"data_correction"))return;
      activeReport = showRecentDeletion ? "deleted_history" : "data_correction";
      if (showRecentDeletion) {
        auditView = "deleted";
        if (deletionAuditDates && (!dateFrom.value || !dateTo.value || dateFrom.value > deletionAuditDates.from || dateTo.value < deletionAuditDates.to)) {
          dateFrom.value = deletionAuditDates.from;
          dateTo.value = deletionAuditDates.to;
        }
      }
      setMessage();
      renderActiveReport();
      if (showRecentDeletion) loadReports();
      return;
    }
    const auditButton = event.target.closest("[data-audit-view]");
    if (auditButton) {
      auditView = auditButton.dataset.auditView || "deleted";
      renderDeletedHistory();
      return;
    }
    if(event.target.closest("[data-back-box]")){
      if(!allowedReport("export_boxes"))return;const returnBox=correctionBoxNumber;activeReport="export_boxes";selectedExportBox=returnBox;correctionBoxNumber="";exportBoxImeiFilter="";renderActiveReport();loadReports().then(()=>{if(activeReport==="export_boxes"){selectedExportBox=returnBox;renderActiveReport();}});return;
    }
    const correctionButton=event.target.closest("[data-box-correct-imei],[data-box-correction]");
    if(correctionButton) {
      if(!window.GREENLOOP_CAN?.("box_correction","reports")){setMessage("Box Correction permission is required.");return;}
      correctionBoxNumber=selectedExportBox;
      const identifier=correctionButton.dataset.boxCorrectImei || exportBoxImeiFilter;
      if(!allowedReport("data_correction"))return;activeReport="data_correction";correctionRecord=null;renderActiveReport();
      if(identifier)searchCorrectionRecord(identifier).catch(error=>setMessage(error.message));
      else setMessage("Box Correction: search an IMEI from the selected box. Corrections require reprinting and Accounts verification.","success");
      return;
    }
    const deleteBoxButton = event.target.closest("[data-delete-export-box]");
    if (deleteBoxButton) {
      runReportMutation(deleteBoxButton, () => deleteSelectedExportBox(deleteBoxButton.dataset.deleteExportBox || ""));
      return;
    }
    const boxButton = event.target.closest("[data-export-box]");
    if (!boxButton) return;
    selectedExportBox = boxButton.dataset.exportBox || "";
    exportBoxImeiFilter = "";
    renderExportBoxes();
  });
  reportContent.addEventListener("submit", (event) => {
    if (event.target.id === "correction-search-form") {
      event.preventDefault();
      if(correctionWidget){correctionWidget.search({selectExact:true});return;}
      const formData = new FormData(event.target);
      searchCorrectionRecord(formData.get("identifier")).catch((error) => setMessage(error.message || "The device record could not be loaded."));
      return;
    }
    if (event.target.id === "correction-save-form") {
      event.preventDefault();
      runReportMutation(event.target.querySelector('button[type="submit"]'), () => saveCorrection(event.target));
      return;
    }
    if (event.target.dataset.deletionReview) {
      event.preventDefault();
      reviewDeletion(event.target);
      return;
    }
    if (event.target.dataset.deletionConfirm) {
      event.preventDefault();
      executeDeletion(event.target);
      return;
    }
  });
  reportContent.addEventListener("input", (event) => {
    if (event.target.id === "restricted-imei") {
      if (deletionBusy) return;
      deletionImei = event.target.value;
      resetDeletionPreview();
      reportContent.querySelectorAll('[data-deletion-preview]').forEach((element) => { element.remove(); });
      reportContent.querySelectorAll('.restricted-card').forEach((element) => { element.classList.remove('is-reviewed'); });
      reportContent.querySelectorAll('.restricted-review-button').forEach((element) => { element.textContent = "Review selection"; });
      setMessage();
      return;
    }
    if (event.target.id !== "export-box-imei-filter") return;
    exportBoxImeiFilter = event.target.value;
    updateExportSearchRows();
    const filter = document.querySelector("#export-box-imei-filter");
    if (filter) {
      filter.focus();
      filter.setSelectionRange(filter.value.length, filter.value.length);
    }
  });
  app.addEventListener("change", event => {
    if(!window.GREENLOOP_CAN?.('search','reports'))return;
    if(event.target.id==='supplier-progress-filter'){selectedSupplier=event.target.value||'all';selectedSupplierBatch='all';resetSupplierRange();setMessage();const filters=window.GREENLOOP_FILTERS.find?.('report-supplier-progress');if(filters)void filters.clear();else renderSupplierProgress();}
    if(['supplier-progress-batch','supplier-progress-invoice'].includes(event.target.id)){selectedSupplierBatch=event.target.value||'all';resetSupplierRange();setMessage();const filters=window.GREENLOOP_FILTERS.find?.('report-supplier-progress');if(filters)void filters.clear();else renderSupplierProgress();}
  });
  app.addEventListener('input',event=>{
    if(event.target.id==='supplier-progress-from')supplierDateDraft.from=event.target.value;
    if(event.target.id==='supplier-progress-to')supplierDateDraft.to=event.target.value;
  });
  app.addEventListener('submit',event=>{
    if(event.target.id!=='supplier-progress-date-form')return;event.preventDefault();
    if(!window.GREENLOOP_CAN?.('search','reports'))return;
    const {from,to}=supplierDateDraft;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to){setMessage('Select a valid From date and To date.');return;}
    setMessage();supplierRange={from,to};supplierRangeOpen=false;closeSupplierStockDetails();void loadSupplierProgress();
  });
  app.addEventListener("click", event => {
    const stockToggle = event.target.closest('[data-supplier-stock-details]');
    const stockPage = event.target.closest('[data-supplier-stock-page]');
    if (stockToggle || stockPage) {
      if (activeReport !== 'supplier_progress' || !allowedReport('supplier_progress')) return;
      if (stockToggle && !stockToggle.disabled) {
        supplierStockPage = supplierStockPage === null ? 0 : null;
        renderSupplierProgress();
        reportContent.querySelector('[data-supplier-stock-details]')?.focus();
      } else if (stockPage && !stockPage.disabled && supplierStockPage !== null) {
        supplierStockPage += stockPage.dataset.supplierStockPage === 'next' ? 1 : -1;
        renderSupplierProgress();
        reportContent.querySelector('[data-supplier-stock-page]:not([disabled])')?.focus();
      }
      return;
    }
    if(event.target.closest('[data-supplier-return-page]')){const b=event.target.closest('[data-supplier-return-page]');if(!b.disabled){supplierReturnsOffset=Math.max(0,supplierReturnsOffset+(b.dataset.supplierReturnPage==='next'?50:-50));renderSupplierProgress();}return;}
    if(event.target.closest('[data-supplier-returns]')){supplierReturnsOffset=0;supplierReturnsOpen=!supplierReturnsOpen;renderSupplierProgress();return;}
    if(event.target.closest('[data-supplier-refresh]')&&window.GREENLOOP_CAN?.('view','reports')){void loadSupplierProgress({refresh:true});return;}
    if(!window.GREENLOOP_CAN?.('search','reports'))return;
    if(event.target.closest('[data-supplier-date-toggle]')){supplierRangeOpen=!supplierRangeOpen;renderSupplierProgress();}
    if(event.target.closest('[data-supplier-all-dates]')){resetSupplierRange();setMessage();renderSupplierProgress();}
  });
  initialize().catch((error) => { permissionMessage.textContent = error.message || "Reports could not be loaded."; permissionMessage.hidden = false; });
})();
