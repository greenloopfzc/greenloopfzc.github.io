(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#final-qc-app");
  const permissionMessage = document.querySelector("#permission-message");
  const queueCount = document.querySelector("#queue-count");
  const autoPickButton = document.querySelector("#auto-pick-pending");
  const trayCount = document.querySelector("#tray-count");
  const tableBody = document.querySelector("#final-bulk-body");
  const form = document.querySelector("#final-qc-form");
  const message = document.querySelector("#final-qc-message");
  const tableScroll = document.querySelector("#final-table-scroll");
  const topScroll = document.querySelector("#final-top-scroll");
  const topScrollTrack = document.querySelector("#final-top-scroll-track");
  const pendingModal = document.querySelector("#final-pending-modal");
  const pendingSearch = document.querySelector("#final-pending-search");
  const pendingListBody = document.querySelector("#final-pending-list-body");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  const toast = document.querySelector("#toast");
  const rowSteps = new Map();
  let client;
  let queueSteps = [];
  let gradeItems = [];
  let failureReasons = [], failureTechnicians = [];
  let reworkPartOptions = null;
  let reworkPartRequest;
  let reworkPartError = "";
  let rowSequence = 0;
  let toastTimer;
  let excelPaste;
  let stockScope;

  const failurePanelResize = window.ResizeObserver ? new ResizeObserver(entries=>{
    for(const {target} of entries){if(target.hidden||!target.isConnected)continue;const row=target.closest('tr');const space=Math.ceil(target.getBoundingClientRect().height)+16+'px';if(row.style.getPropertyValue('--failure-panel-space')!==space)row.style.setProperty('--failure-panel-space',space);}
  }) : null;

  const editable = () => window.GREENLOOP_PAGE_ACCESS?.pageKey === "final_qc" && window.GREENLOOP_PAGE_ACCESS.canEdit === true;

  function getClient() {
    return (client ||= window.GREENLOOP_GET_CLIENT());
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
    })[character]);
  }

  function setMenu(isOpen) {
    sidebar.classList.toggle("is-open", isOpen);
    backdrop.hidden = !isOpen;
    document.body.classList.toggle("menu-open", isOpen);
  }

  function setMessage(text = "", success = false) {
    message.textContent = text;
    message.classList.toggle("is-visible", Boolean(text));
    message.classList.toggle("is-success", success);
  }

  function showToast(text) {
    window.clearTimeout(toastTimer);
    toast.textContent = text;
    toast.hidden = false;
    toast.classList.add("is-visible");
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
      toast.classList.remove("is-visible");
    }, 3800);
  }

  function setSubmitting(button, isSubmitting, label) {
    if (isSubmitting) button.dataset.originalLabel = button.textContent.trim();
    button.disabled = isSubmitting;
    button.textContent = isSubmitting ? label : button.dataset.originalLabel || button.textContent.trim();
  }

  function getWorkOrder(step) {
    return Array.isArray(step?.work_order) ? step.work_order[0] : step?.work_order;
  }

  function getJob(step) {
    const workOrder = getWorkOrder(step) || {};
    return Array.isArray(workOrder.job) ? workOrder.job[0] : workOrder.job;
  }

  function getDevice(step) {
    const job = getJob(step) || {};
    return Array.isArray(job.device) ? job.device[0] : job.device;
  }

  function getSupplier(job) {
    return Array.isArray(job?.supplier) ? job.supplier[0] : job?.supplier;
  }

  function supplierLabel(supplier, batch) {
    if (typeof window.GREENLOOP_SUPPLIER_RECEIPT_LABEL === "function") {
      return window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(supplier?.supplier_code, batch?.planned_quantity, supplier?.company_name, "-");
    }
    return String(supplier?.supplier_code || "").trim() || "-";
  }

  function gradeOptions(selectedValue = "") {
    return `<option value="">Select final grade</option>${gradeItems.map((item) => `<option value="${escapeHtml(item.option_value)}" data-option-id="${escapeHtml(item.id)}"${String(item.option_value) === String(selectedValue) ? " selected" : ""}>${escapeHtml(item.option_value)}</option>`).join("")}`;
  }

  function failureReasonOptions(value="") {return `<option value="">Select failure reason</option>${failureReasons.map(r=>`<option value="${escapeHtml(r.id)}"${r.id===value?' selected':''}>${escapeHtml(r.label)}</option>`).join('')}`;}
  function failureTechnicianOptions(value="") {return `<option value="">Select technician</option>${failureTechnicians.map(t=>`<option value="${escapeHtml(t.id)}"${t.id===value?' selected':''}>${escapeHtml(t.full_name)}</option>`).join('')}`;}

  function syncReworkPartControls(row, enabled) {
    const select = row.querySelector("[data-rework-part]");
    const list = row.querySelector("[data-rework-parts]");
    const picked = new Set([...list.children].map(item => item.dataset.part));
    const add = row.querySelector("[data-add-rework-part]");
    const status = row.querySelector("[data-rework-parts-status]");
    select.disabled = !enabled || !reworkPartOptions?.length || picked.size >= 100;
    if (enabled) {
      const previous = select.value;
      const placeholder = reworkPartError ? "Parts list unavailable" : reworkPartRequest ? "Loading parts…" : "Select a part";
      select.replaceChildren(new Option(placeholder, ""),
        ...(reworkPartOptions || []).map(part => {
          const option = new Option(part.name, part.name);
          option.disabled = picked.has(part.name);
          return option;
        }));
      if ([...select.options].some(option => option.value === previous && !option.disabled)) select.value = previous;
    }
    add.disabled = select.disabled || !select.value;
    status.textContent = reworkPartError;
    list.querySelectorAll("input,button").forEach(control => { control.disabled = !enabled; });
  }

  function loadReworkPartOptions(refresh = false) {
    if (reworkPartRequest) return reworkPartRequest;
    if (!refresh && (reworkPartOptions || reworkPartError)) return;
    reworkPartError = "";
    reworkPartRequest = (async () => {
      try {
        const {data, error} = await getClient().rpc("get_final_qc_rework_part_options_v1", {});
        if (error) throw error;
        if (!Array.isArray(data) || data.some(part => typeof part?.name !== "string" || !part.name)) {
          throw new Error("Invalid parts catalog.");
        }
        reworkPartOptions = data;
      } catch {
        reworkPartError = "Parts list could not be loaded. Use Refresh to try again.";
      } finally {
        reworkPartRequest = null;
        [...tableBody.rows].filter(row => row.classList.contains("is-qc-failed")).forEach(syncFailureFields);
      }
    })();
    [...tableBody.rows].filter(row => row.classList.contains("is-qc-failed")).forEach(syncFailureFields);
    return reworkPartRequest;
  }

  function addReworkPart(row) {
    const select = row.querySelector("[data-rework-part]");
    const name = select.value;
    if (!name || select.disabled || select.selectedOptions[0]?.disabled) return;
    const list = row.querySelector("[data-rework-parts]");
    list.insertAdjacentHTML("beforeend", `<li data-part="${escapeHtml(name)}">
      <span>${escapeHtml(name)}</span>
      <input type="number" min="1" max="10000" step="1" inputmode="numeric" value="1" aria-label="Quantity for ${escapeHtml(name)}" data-capability="entry" data-capability-page="final_qc">
      <button type="button" data-remove-rework-part data-capability="entry" data-capability-page="final_qc" aria-label="Remove ${escapeHtml(name)}">−</button>
    </li>`);
    select.value = "";
    syncFailureFields(row);
    select.focus();
  }

  function syncFailureFields(row) {
    const step=rowSteps.get(row.dataset.rowId);
    const fromBDept=step?.qcVisit?.source==="b_dept";
    const recheck=step?.qcVisit?.source==="ready_stock";
    const result=resultValue(row);
    const passingToLab=result==="frame"&&fromBDept;
    const transferring=result==="transfer_lab"&&fromBDept;
    const fail=result==="fail"&&Boolean(step);
    const fields=row.querySelector("[data-failure-fields]");
    if (!fields) return;
    const showDetails=fail||passingToLab||transferring;
    fields.hidden=!showDetails;
    fields.setAttribute("aria-label",transferring?"Laboratory transfer details":"Phone failure and return details");
    row.classList.toggle("is-qc-failed",showDetails);
    window.requestAnimationFrame(syncHorizontalScrollWidth);
    const completed=row.dataset.completed==='yes'||row.dataset.saving==='yes';
    const edit=!completed&&window.GREENLOOP_CAN?.("entry","final_qc");
    const showTechnician=transferring||passingToLab||(fail&&!fromBDept&&!recheck);
    const showParts=transferring||(fail&&!fromBDept&&!recheck);
    const transferReason=row.querySelector("[data-transfer-reason]");
    transferReason.closest(".final-failure-field").hidden=!transferring;
    transferReason.disabled=!transferring||!edit;
    const reason=row.querySelector("[data-failure-reason]");
    const technician=row.querySelector("[data-failure-technician]");
    reason.closest(".final-failure-field").hidden=!fail;
    technician.closest(".final-failure-field").hidden=!showTechnician;
    const technicianLabel=transferring||passingToLab?"Laboratory Technician":"Return Technician";
    technician.closest(".final-failure-field").querySelector("label").textContent=technicianLabel;
    technician.setAttribute("aria-label",technicianLabel);
    reason.disabled=!fail||!edit;
    technician.disabled=!showTechnician||!edit;
    row.querySelector("[data-rework-part]").closest(".final-failure-field").hidden=!showParts;
    row.querySelectorAll('[data-add-failure-reason],[data-remove-failure-reason]').forEach(c=>c.disabled=!fail||completed||!window.GREENLOOP_CAN?.('manage_options','final_qc'));
    syncReworkPartControls(row,showParts&&edit);
    const context=rowSteps.get(row.dataset.rowId)?.failureReturnContext;
    row.querySelector('[data-failure-hint]').textContent=transferring?"":passingToLab?"Pass · assign this phone to Laboratory":fromBDept?"Fail · return this phone to B-DEPT":recheck?"Fail · send this phone to Initial QC":context?`IMEI ${getDevice(rowSteps.get(row.dataset.rowId))?.imei_1||''} · Return to ${context.department==='glass'?'Glass':'Laboratory'} · Previous: ${context.technician_name||'Unassigned'}`:'Scan a phone with completed Lab / Glass work before returning it.';
  }
  async function loadFailureOptions(preferredRow,preferredReason) {
    const {data,error}=await getClient().rpc('get_final_qc_failure_options_v1',{});if(error)throw error;
    if(!Array.isArray(data?.reasons)||!Array.isArray(data?.technicians))throw new Error('Failure reasons and technicians could not be verified. Refresh Final QC.');
    failureReasons=data.reasons;failureTechnicians=data.technicians;
    for(const row of tableBody.rows){const reason=row.querySelector('[data-failure-reason]'),tech=row.querySelector('[data-failure-technician]');const a=row===preferredRow?preferredReason:reason.value,b=tech.value;reason.innerHTML=failureReasonOptions(a);tech.innerHTML=failureTechnicianOptions(b);syncFailureFields(row);}
  }
  async function addFailureReason(row) {
    if(!window.GREENLOOP_CAN?.('manage_options','final_qc'))return;
    const label=window.prompt('Enter a new Final QC failure reason.');if(!label?.trim())return;
    const {data,error}=await getClient().rpc('save_final_qc_failure_reason_v1',{p_label:label.trim()});if(error)throw error;
    await loadFailureOptions(row,data?.id);showToast('Failure reason is ready to use.');
  }
  async function removeFailureReason(row) {
    if(!window.GREENLOOP_CAN?.('manage_options','final_qc'))return;
    const select=row.querySelector('[data-failure-reason]');if(!select.value)throw new Error('Select a failure reason before removing it.');
    const code=window.prompt(`Enter deletion code to remove ${select.selectedOptions[0].textContent} from future choices.`);if(code===null)return;
    const {error}=await getClient().rpc('archive_final_qc_failure_reason_v1',{p_reason_id:select.value,p_deletion_code:code});if(error)throw error;
    await loadFailureOptions();showToast('Reason removed from future choices. Saved history is preserved.');
  }

  function resultValue(row) {
    return row.querySelector("[data-result]:checked")?.dataset.result || "";
  }

  function setResultSelection(row, value) {
    row.querySelectorAll("[data-result]").forEach(input=>{ input.checked=input.dataset.result===value; });
    syncFinalGradeRule(row);
  }

  function syncFinalGradeRule(row) {
    const step=rowSteps.get(row.dataset.rowId);
    const source=step?.qcVisit?.source;
    const transfer=row.querySelector('[data-result="transfer_lab"]');
    const canTransfer=source==="b_dept";
    transfer.closest("label").hidden=!canTransfer;
    transfer.disabled=!canTransfer||row.dataset.completed==="yes"||row.dataset.saving==="yes";
    if (!canTransfer) transfer.checked=false;
    syncFailureFields(row);
    const result=resultValue(row);
    row.querySelector("[data-qc-next-department]").textContent=source==="b_dept"?"Lab & Glass":"B-DEPT";
    row.querySelector("[data-qc-source]").textContent=step?(source==="b_dept"?"From B-DEPT":source==="lab_glass"?"From Lab & Glass":source==="ready_stock"?"From Ready Stock":"Other intake"):"";
    syncBatteryAvailability(row);
    const noRelease=result==="frame"||result==="fail"||result==="transfer_lab";
    row.querySelectorAll("[data-final-grade], [data-add-grade], [data-remove-grade]").forEach(control=>{
      control.disabled=noRelease||row.dataset.completed==="yes"||row.dataset.saving==="yes";
    });
  }

  function applyResultRules(row, changedInput) {
    setResultSelection(row,changedInput.checked?changedInput.dataset.result:"");
  }

  function syncBatteryAvailability(row) {
    const android = getDevice(rowSteps.get(row.dataset.rowId))?.device_platform === "android";
    const label = row.querySelector("[data-battery-unavailable-label]");
    const checkbox = row.querySelector("[data-battery-unavailable]");
    const input = row.querySelector("[data-final-battery]");
    const issued = rowSteps.get(row.dataset.rowId)?.batteryDefault?.diagnostic_battery_installed === true;
    const transferring = resultValue(row)==="transfer_lab";
    input.readOnly = transferring;
    checkbox.disabled = issued || transferring;
    if (issued) checkbox.checked = false;
    label.hidden = !android;
    if (!android) checkbox.checked = false;
    const unavailable = android && checkbox.checked;
    input.disabled = transferring || unavailable;
    if (unavailable) input.value = "";
  }

  function rowMarkup() {
    rowSequence += 1;
    const rowId = `final-qc-row-${rowSequence}`;
    return `<tr data-row-id="${rowId}">
      <td class="final-imei-cell"><input class="final-row-imei" data-rapid-imei inputmode="numeric" autocomplete="off" maxlength="15" placeholder="Scan IMEI"><small data-qc-source></small><small data-row-state aria-live="polite" hidden></small></td>
      <td class="final-auto-cell" data-auto="model">-</td>
      <td class="final-auto-cell" data-auto="storage">-</td>
      <td class="final-auto-cell" data-auto="color">-</td>
      <td class="final-auto-cell" data-auto="battery">-</td>
      <td class="final-battery-cell"><input type="text" inputmode="numeric" enterkeyhint="done" autocomplete="off" data-final-battery placeholder="BH %" aria-label="Final Battery Health"><label class="final-battery-unavailable" data-battery-unavailable-label hidden><input type="checkbox" data-battery-unavailable><span>Not available</span></label></td>
      <td class="final-supplier-cell" data-auto="supplier">-</td>
      <td class="final-auto-cell" data-auto="supplier-grade">-</td>
      <td class="final-auto-cell" data-auto="initial-grade">-</td>
      <td class="final-grade-cell"><div class="final-grade-control"><select data-final-grade>${gradeOptions()}</select><button type="button" data-add-grade title="Add final grade">+</button><button type="button" class="remove" data-remove-grade title="Remove final grade">−</button></div></td>
      <td class="final-result-cell pass"><label><input type="checkbox" data-result="pass"><span>Ready Stock</span></label></td>
      <td class="final-result-cell frame"><label><input type="checkbox" data-result="frame"><span data-qc-next-department>B-DEPT</span></label></td>
      <td class="final-result-cell fail"><label><input type="checkbox" data-result="fail"><span>Fail</span></label></td>
      <td class="final-save-cell">
        <label class="final-lab-transfer" hidden><input type="checkbox" data-result="transfer_lab" data-capability="entry" data-capability-page="final_qc" disabled><span>Transfer to Laboratory</span></label>
        <button type="button" class="final-row-save" data-save-row>Save</button>
        <div class="final-failure-panel" data-failure-fields hidden role="group" aria-label="Phone failure and return details">
          <div class="final-failure-field" hidden>
            <label for="${rowId}-transfer-reason">Transfer Reason</label>
            <input type="text" id="${rowId}-transfer-reason" data-transfer-reason maxlength="500" aria-required="true" data-capability="entry" data-capability-page="final_qc" disabled>
          </div>
          <div class="final-failure-field"><label>Failure Reason</label><div class="final-failure-reason-control"><select data-failure-reason aria-label="Failure Reason" aria-required="true" data-capability="entry" data-capability-page="final_qc">${failureReasonOptions()}</select><button type="button" data-add-failure-reason data-capability="manage_options" data-capability-page="final_qc" title="Add failure reason">+</button><button type="button" class="remove" data-remove-failure-reason data-capability="manage_options" data-capability-page="final_qc" title="Remove failure reason">−</button></div></div>
          <div class="final-failure-field">
            <label for="${rowId}-part">Parts Required <span>(optional)</span></label>
            <div class="final-rework-part-control">
              <select id="${rowId}-part" data-rework-part data-capability="entry" data-capability-page="final_qc" disabled><option value="">Select a part</option></select>
              <button type="button" data-add-rework-part data-capability="entry" data-capability-page="final_qc" aria-label="Add required part" disabled>+</button>
            </div>
            <ul class="final-rework-parts" data-rework-parts aria-label="Selected required parts"></ul>
            <small data-rework-parts-status aria-live="polite"></small>
          </div>
          <div class="final-failure-field"><label>Return Technician</label><select data-failure-technician aria-label="Return Technician" aria-required="true" data-capability="entry" data-capability-page="final_qc">${failureTechnicianOptions()}</select></div>
          <small data-failure-hint></small>
        </div>
      </td>
    </tr>`;
  }

  function createRows(quantity) {
    const templateRow = tableBody.firstElementChild;
    const inheritedGrade = templateRow?.querySelector("[data-final-grade]")?.value || "";
    const templateResult = templateRow ? resultValue(templateRow) : "";
    const inheritedResult = ["pass", "frame"].includes(templateResult) ? templateResult : "";
    tableBody.insertAdjacentHTML("beforeend", Array.from({ length: quantity }, rowMarkup).join(""));
    [...tableBody.rows].slice(-quantity).forEach((row) => {
      failurePanelResize?.observe(row.querySelector("[data-failure-fields]"));
      row.querySelector("[data-final-grade]").value = inheritedGrade;
      setResultSelection(row, inheritedResult);
    });
    trayCount.textContent = `${tableBody.rows.length} lines`;
    window.requestAnimationFrame(syncHorizontalScrollWidth);
  }

  function setRowState(row, text, state = "") {
    const element = row.querySelector("[data-row-state]");
    element.textContent = text;
    element.className = state;
    row.classList.toggle("is-error",state==="is-error");
    element.hidden = !text;
  }

  function clearRowData(row) {
    row.dataset.loadVersion = String(Number(row.dataset.loadVersion || 0) + 1);
    row.dataset.loading = "";
    ["serial", "region", "model", "storage", "color", "battery", "supplier", "supplier-grade", "initial-grade"].forEach((field) => {
      const cell = row.querySelector(`[data-auto="${field}"]`);
      if (cell) cell.textContent = "-";
    });
    row.querySelector("[data-final-battery]").value = "";
    row.querySelector("[data-final-battery]").title = "Final Battery Health";
    row.querySelector("[data-final-battery]").setCustomValidity("");
    row.classList.remove("is-loaded", "is-error");
    rowSteps.delete(row.dataset.rowId);
    row.querySelector("[data-rework-part]").value = "";
    row.querySelector("[data-rework-parts]").replaceChildren();
    row.querySelector("[data-transfer-reason]").value="";
    row.querySelector("[data-failure-reason]").value="";row.querySelector("[data-failure-technician]").value="";syncFinalGradeRule(row);
    row.querySelector("[data-battery-unavailable]").checked = false;
    syncBatteryAvailability(row);
    setRowState(row, "");
  }

  function focusNextInspection(row) {
    let next = row.nextElementSibling;
    while (next) {
      if (rowSteps.has(next.dataset.rowId) && next.dataset.completed !== "yes") {
        next.querySelector("[data-final-grade]")?.focus();
        return;
      }
      next = next.nextElementSibling;
    }
    const nextScan = [...tableBody.querySelectorAll(".final-row-imei:not(:disabled)")].find((input) => !input.value);
    nextScan?.focus();
  }

  function carryGrade(row) {
    // Only line 1 supplies defaults. Later-row grade changes are individual.
    if (row !== tableBody.firstElementChild) return;
    const value = row.querySelector("[data-final-grade]").value;
    let next = row.nextElementSibling;
    while (next) {
      if (next.dataset.manualGrade !== "yes" && next.dataset.completed !== "yes") next.querySelector("[data-final-grade]").value = value;
      next = next.nextElementSibling;
    }
  }

  function carryResult(row) {
    // Pass destinations can be defaults. Failure and transfer are individual decisions.
    if (row !== tableBody.firstElementChild) return;
    const value = resultValue(row);
    if (value==="fail"||value==="transfer_lab") return;
    let next = row.nextElementSibling;
    while (next) {
      if (next.dataset.manualResult !== "yes" && next.dataset.completed !== "yes") {
        setResultSelection(next, value);
      }
      next = next.nextElementSibling;
    }
  }

  async function loadFinalGrades(preferredRow, preferredValue = "") {
    const preserved = [...tableBody.querySelectorAll("[data-final-grade]")].map((select) => select.value);
    const { data, error } = await getClient().rpc("get_entry_options", { p_option_group: "grade" });
    if (error) throw error;
    gradeItems = data || [];
    tableBody.querySelectorAll("[data-final-grade]").forEach((select, index) => {
      const chosen = select.closest("tr") === preferredRow ? preferredValue : preserved[index];
      select.innerHTML = gradeOptions(chosen);
      if ([...select.options].some((option) => option.value === chosen)) select.value = chosen;
    });
  }

  async function addFinalGrade(row) {
    if (!editable()) return;
    const value = window.prompt("Enter a new Final QC grade.");
    if (!value?.trim()) return;
    const { data, error } = await getClient().rpc("add_entry_option", { p_option_group: "grade", p_option_value: value.trim() });
    if (error) throw error;
    const result = Array.isArray(data) ? data[0] : data;
    await loadFinalGrades(row, result?.saved_value || value.trim());
    row.dataset.manualGrade = "yes";
    carryGrade(row);
    showToast("Final QC grade is ready to use.");
  }

  async function removeFinalGrade(row) {
    if (!editable()) return;
    const select = row.querySelector("[data-final-grade]");
    const option = select.options[select.selectedIndex];
    const optionId = option?.dataset.optionId;
    if (!optionId) {
      setMessage("Select a Final Grade before removing it.");
      return;
    }
    const code = window.prompt(`Enter deletion code to remove ${option.text}.`);
    if (code === null) return;
    const { error } = await getClient().rpc("delete_entry_option", { p_option_id: optionId, p_deletion_code: code });
    if (error) throw error;
    await loadFinalGrades();
    showToast("Final QC grade was removed.");
  }

  async function loadPastedRow(row, options) {
    const input = row.querySelector(".final-row-imei"), imei = input.value.trim();
    const current = () => options.isCurrent() && row.isConnected && input.value.trim() === imei;
    const prepared = options.prepared?.get(imei);
    await loadScannedRow(row,{...options,prepared});
    if (!current()) return {loaded:false,message:"Loading stopped."};
    if (rowSteps.has(row.dataset.rowId) && row.classList.contains("is-loaded")) return {loaded:true};
    return {loaded:false,message:row.querySelector("[data-row-state]").textContent || "Could not load this phone. Press Enter on this row to retry.",record:prepared?.record};
  }

  async function loadScannedRow(row, options = {}) {
    // Scanning receives the phone into QC, so it requires entry permission.
    if (!editable()) return;
    const input = row.querySelector(".final-row-imei");
    const imei = input.value.trim();
    if (!/^\d{15}$/.test(imei) || row.dataset.loading === "yes" || row.dataset.completed === "yes") return;
    const duplicate = [...tableBody.querySelectorAll(".final-row-imei")].find((other) => other !== input && other.closest("tr").dataset.pasteDuplicate !== "yes" && other.value.trim() === imei);
    if (duplicate && !options.rapid) {
      row.classList.add("is-error");
      setRowState(row, "Duplicate IMEI in this tray", "is-error");
      return;
    }

    const loadVersion = row.dataset.loadVersion = String(Number(row.dataset.loadVersion || 0) + 1);
    const isCurrent = () => tableBody.contains(row) && row.dataset.loadVersion === loadVersion && input.value.trim() === imei && (!options.isCurrent || options.isCurrent());
    row.dataset.loading = "yes";
    setRowState(row, "Loading...", "is-loading");
    try {
    const snapshot=options.prepared || (await window.GREENLOOP_QC_FAST.load("final_qc",[imei],isCurrent)).get(imei);
    if(!isCurrent())return;
    if(!snapshot?.ok){
      const stage=snapshot?.record?.current_stage||(options.rapid?(await window.GREENLOOP_IMEI_STAGE_NOTICE.lookup(imei))?.current_stage:null);
      if(!isCurrent())return;
      const message=[snapshot?.message||"This phone could not be loaded. Press Enter to retry.",stage&&"Current stage: "+(window.GREENLOOP_DEPT_NAME?.(stage)||stage)].filter(Boolean).join(" · ");
      row.classList.add("is-error");setRowState(row,message,"is-error");
      return;
    }
    const step=snapshot.item;
    if(!step.qcVisit?.token) throw new Error("Final QC visit could not be verified. Refresh and scan again.");
    verifiedBatteryDefaults([step.id],[step.batteryDefault]);
    const job = getJob(step) || {};
    const device = getDevice(step) || {};
    const supplier = getSupplier(job) || {};
    rowSteps.set(row.dataset.rowId, step);
    row.querySelector("[data-failure-technician]").value=step.failureReturnContext?.technician_id||"";syncFinalGradeRule(row);
    if (resultValue(row) === "fail" && step.qcVisit.source==="lab_glass") void loadReworkPartOptions();
    row.querySelector('[data-auto="model"]').textContent = device.model || "-";
    row.querySelector('[data-auto="storage"]').textContent = device.storage_gb ? `${device.storage_gb} GB` : "-";
    row.querySelector('[data-auto="color"]').textContent = device.color || "-";
    row.querySelector('[data-auto="battery"]').textContent = device.battery_health !== null && device.battery_health !== undefined ? `${device.battery_health}%` : device.battery_health_unavailable ? "Not available" : "-";
    const batteryDefault = step.batteryDefault;
    if (!batteryDefault) throw new Error("Refresh the Final QC queue to verify Battery Health.");
    row.querySelector("[data-final-battery]").value = batteryDefault.final_battery_health === null ? "" : String(batteryDefault.final_battery_health);
    row.querySelector("[data-final-battery]").title = (batteryDefault.battery_replacement_issued||batteryDefault.diagnostic_battery_installed) ? `${(batteryDefault.battery_issue_parts||["Diagnostic Battery"]).join(" + ")} issued — defaults to 100%. Enter the measured Final BH if different.` : "Final Battery Health";
    row.querySelector("[data-battery-unavailable]").checked = device.device_platform === "android" && batteryDefault.battery_health_unavailable;
    syncBatteryAvailability(row);
    row.querySelector('[data-auto="supplier"]').textContent = supplierLabel(supplier, job.receiving_batch);
    row.querySelector('[data-auto="supplier-grade"]').textContent = job.supplier_grade || "-";
    row.querySelector('[data-auto="initial-grade"]').textContent = device.gc_grade || "-";
    row.classList.remove("is-error");
    row.classList.add("is-loaded");
    setRowState(row, "");
    } catch (error) {
      if (isCurrent()) { rowSteps.delete(row.dataset.rowId); setRowState(row, error.message || "Could not load IMEI", "is-error"); }
    } finally { if (isCurrent()) row.dataset.loading = ""; }
  }

  function verifiedBatteryDefaults(ids,values) {
    if (!Array.isArray(values)) throw new Error('Final Battery Health defaults could not be verified. Refresh and try again.');
    const defaults=new Map();
      for (const value of values) {
        if (!ids.includes(value.step_id) || defaults.has(value.step_id) || typeof value.diagnostic_battery_installed !== "boolean" || typeof value.battery_health_unavailable !== "boolean" || !(value.final_battery_health === null || Number.isInteger(value.final_battery_health) && value.final_battery_health >= 0 && value.final_battery_health <= 100) || value.diagnostic_battery_installed && (value.final_battery_health !== 100 || value.battery_health_unavailable)) throw new Error("Final Battery Health defaults could not be verified. Refresh and try again.");
        if(value.battery_replacement_issued!==undefined&&(typeof value.battery_replacement_issued!=='boolean'||value.battery_replacement_issued!==value.diagnostic_battery_installed||!Array.isArray(value.battery_issue_parts)||value.battery_issue_parts.some(name=>!['Diagnostic Battery','Battery Cell','Cell Change'].includes(name))||new Set(value.battery_issue_parts).size!==value.battery_issue_parts.length||Boolean(value.battery_issue_parts.length)!==value.battery_replacement_issued))throw new Error('Battery replacement evidence could not be verified. Refresh and try again.');
        defaults.set(value.step_id, value);
      }
      if (!ids.every(id => defaults.has(id))) throw new Error("The Final QC queue changed. Refresh and try again.");
    return defaults;
  }

  let queueEpoch = 0;
  let queueStopped = false;
  let queueRead = null;
  let queueAgain = false;
  let queueRefreshTimer;
  let queueDetailsLoaded = false;
  let queueDetailsError = "";

  function scheduleQueueRefresh() {
    if (queueStopped || document.hidden) return;
    if (queueRead) {
      queueAgain = true;
      return;
    }
    clearTimeout(queueRefreshTimer);
    queueRefreshTimer = setTimeout(() => {
      void loadQueue().catch(error => setMessage(error.message || "Final QC queue could not refresh. Use Refresh to retry."));
    }, 250);
  }

  function waitingSteps(selection, options) {
    return getClient().from("job_work_order_steps").select(selection, options)
      .in("work_order.job.current_status", ["final_qc_pending", "qc_failed"])
      .eq("department", "final_qc")
      .eq("step_status", "in_progress");
  }

  function updateQueueCount(count) {
    queueCount.textContent = `${count} waiting`;
    queueCount.setAttribute("aria-label", `View ${count} phones waiting for Final QC`);
  }

  async function loadQueue(details = !pendingModal.hidden) {
    if (queueStopped) return;
    if (queueRead) {
      if (details && !queueRead.details) {
        await queueRead.promise.catch(() => {});
        return loadQueue(true);
      }
      return queueRead.promise;
    }

    clearTimeout(queueRefreshTimer);
    const ticket = ++queueEpoch;
    const canApply = () => !queueStopped && ticket === queueEpoch && window.GREENLOOP_CAN?.("view", "final_qc") === true;
    const request = (async () => {
      if (details) {
        const { data, error } = await window.GREENLOOP_FILTERS.all(() =>
          waitingSteps("id, work_order:job_work_orders!inner(work_order_number, job:jobs!inner(id, job_number, supplier_grade, supplier:greenloop_suppliers(supplier_code, company_name), receiving_batch:receiving_batches(planned_quantity, invoice_number, batch_number), device:devices(device_number, imei_1, imei_2, serial_number, brand, model, storage_gb, color, battery_health, device_platform, battery_health_unavailable, gc_grade)))")
            .order("created_at", { ascending: true }).order("id"));
        if (error) throw error;
        if (!Array.isArray(data)) throw new Error("Final QC queue could not be verified. Use Refresh to retry.");
        if (!canApply()) return;
        queueSteps = data;
        queueDetailsLoaded = true;
        queueDetailsError = "";
        updateQueueCount(data.length);
        if (!pendingModal.hidden) renderPendingJobs(pendingSearch.value);
      } else {
        const { count, error } = await waitingSteps(
          "id, work_order:job_work_orders!inner(job:jobs!inner(id))",
          { count: "exact", head: true }
        );
        if (error) throw error;
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new Error("Final QC count could not be verified. Use Refresh to retry.");
        }
        if (canApply()) updateQueueCount(count);
      }
    })().catch(error => {
      if (details && canApply()) {
        queueDetailsError = "Waiting phones could not be loaded. Use Refresh to retry.";
        if (!pendingModal.hidden) renderPendingJobs(pendingSearch.value);
      }
      throw error;
    }).finally(() => {
      if (ticket !== queueEpoch) return;
      queueRead = null;
      if (queueAgain && !queueStopped) {
        queueAgain = false;
        scheduleQueueRefresh();
      }
    });
    queueRead = { details, promise: request };
    return request;
  }

  function pendingImeis(steps) {
    return [...new Set(steps.map(step => String(getDevice(step)?.imei_1 || "").trim()).filter(imei => /^\d{15}$/.test(imei)))];
  }

  async function findPendingStockImeis(filters, active) {
    await window.GREENLOOP_STOCK.ready();
    if (!active()) return [];
    const receiptIds = window.GREENLOOP_STOCK.matchingReceiptIds(filters);
    const steps = [];
    const receiptsPerQuery = 75;
    for (let offset = 0; offset < receiptIds.length; offset += receiptsPerQuery) {
      const batchIds = receiptIds.slice(offset, offset + receiptsPerQuery);
      const { data, error } = await window.GREENLOOP_FILTERS.all(() =>
        waitingSteps("id, work_order:job_work_orders!inner(job:jobs!inner(device:devices!inner(imei_1)))")
          .in("work_order.job.receiving_batch_id", batchIds)
          .is("work_order.job.deleted_at", null)
          .is("work_order.job.device.deleted_at", null)
          .order("created_at", { ascending: true }).order("id"));
      if (!active()) return [];
      if (error) throw error;
      steps.push(...data);
    }
    return pendingImeis(steps);
  }

  function trayLoadBlocked() {
    return autoPickButton.disabled || excelPaste?.busy || document.querySelector("#complete-final-qc").disabled ||
      Boolean(tableBody.querySelector('tr[data-saving="yes"], tr[data-loading="yes"]'));
  }

  async function autoPickAllPending(selectedImeis = null, current = () => true) {
    if (!editable() || queueStopped || trayLoadBlocked()) return false;
    setMessage();
    setSubmitting(autoPickButton, true, "Loading...");
    try {
      if (!selectedImeis) await loadQueue(true);
      if (!current() || queueStopped || !editable()) return false;
      const pending = selectedImeis || pendingImeis(queueSteps);

      if (!pending.length) {
        setMessage("No valid IMEIs are waiting in Final QC.");
        return;
      }

      const trayHasData = rowSteps.size > 0 || [...tableBody.querySelectorAll(".final-row-imei")].some((input) => input.value.trim());
      if (trayHasData && !window.confirm(`Replace the current tray with ${pending.length} pending Final QC IMEIs? Unsaved tray entries will be cleared.`)) return false;

      failurePanelResize?.disconnect();
      excelPaste?.clear();
      tableBody.innerHTML = "";
      rowSteps.clear();
      rowSequence = 0;
      createRows(pending.length);
      const rows = [...tableBody.rows];
      const active = () => current() && !queueStopped && editable() && tableBody.firstElementChild === rows[0];
      const batchSize = 100;

      for (let start = 0; start < pending.length; start += batchSize) {
        const end = Math.min(start + batchSize, pending.length);
        const batch = pending.slice(start, end);
        const prepared = await window.GREENLOOP_QC_FAST.load("final_qc", batch, active);
        if (!active()) return false;
        if (prepared.size !== batch.length) throw new Error("Final QC loading stopped. Review the tray before retrying.");
        await Promise.all(batch.map((imei, offset) => {
          const row = rows[start + offset];
          row.querySelector(".final-row-imei").value = imei;
          return loadScannedRow(row, { bulk:true, prepared:prepared.get(imei), isCurrent:active });
        }));
        if (!active()) return false;
        autoPickButton.textContent = `Loading ${end}/${pending.length}`;
      }

      const loadedCount = rows.filter((row) => rowSteps.has(row.dataset.rowId)).length;
      if (loadedCount === pending.length) {
        setMessage(`${loadedCount} pending Final QC IMEIs loaded. Review Final Grade, Battery Health, and result before saving.`, true);
      } else {
        setMessage(`${loadedCount} of ${pending.length} pending Final QC IMEIs loaded. Check the highlighted rows.`);
      }
      rows.find((row) => rowSteps.has(row.dataset.rowId))?.querySelector("[data-final-grade]")?.focus();
      window.requestAnimationFrame(syncHorizontalScrollWidth);
      return true;
    } catch (error) {
      if (selectedImeis) throw error;
      setMessage(error.message || "Pending Final QC IMEIs could not be loaded.");
    } finally {
      setSubmitting(autoPickButton, false);
    }
  }

  function pendingData(step) {
    const job = getJob(step) || {};
    const device = getDevice(step) || {};
    return {
      imei: device.imei_1 || "-",
      device_number: device?.device_number, serial_number: device?.serial_number, imei_2: device?.imei_2, brand: device?.brand,
      invoice_number: (Array.isArray(job.receiving_batch)?job.receiving_batch[0]:job.receiving_batch)?.invoice_number,
      batch_number: (Array.isArray(job.receiving_batch)?job.receiving_batch[0]:job.receiving_batch)?.batch_number, job_number:job.job_number,
      supplier: supplierLabel(getSupplier(job) || {}, job.receiving_batch),
      model: device.model || "-",
      storage: device.storage_gb ? `${device.storage_gb} GB` : "-",
      color: device.color || "-",
      battery: device.battery_health !== null && device.battery_health !== undefined ? `${device.battery_health}%` : device.battery_health_unavailable ? "Not available" : "-",
      supplierGrade: job.supplier_grade || "-",
      initialGrade: device.gc_grade || "-"
    };
  }

  function pendingSearchItems(){return queueSteps.map(pendingData).map(row=>({...row,kind:"device",id:row.imei,identifier:row.imei,imei_1:row.imei,storage_gb:parseInt(row.storage,10) || null,supplier_code:row.supplier}));}
  const pendingWidget=window.GREENLOOP_RECORD_SEARCH.attach(pendingSearch,{
    lookup:term=>window.GREENLOOP_RECORD_SEARCH.localLookup(pendingSearchItems(),term),
    onSelect:item=>{pendingSearch.value=item.imei_1;renderPendingJobs(item.imei_1);}
  });
  function renderPendingJobs(filter = "") {
    if (!queueDetailsLoaded || queueDetailsError) {
      pendingListBody.innerHTML = '<tr><td colspan="9" class="final-pending-empty">' +
        escapeHtml(queueDetailsError || "Loading waiting phones…") + '</td></tr>';
      return;
    }
    const search = String(filter || "").trim().toLocaleLowerCase();
    const sourceRows = search ? window.GREENLOOP_RECORD_SEARCH.localLookup(pendingSearchItems(),search).items : pendingSearchItems();
    const rows = window.GREENLOOP_FILTERS.use('qc-pending-filters', sourceRows, {before:pendingListBody.closest('div'),fields:[['supplier','Supplier code'],['model','Model'],['storage','GB'],['color','Color']],onChange:()=>renderPendingJobs(pendingSearch.value),search:false,highlightQuery:()=>pendingSearch.value});
    pendingListBody.innerHTML = rows.length
      ? rows.map((row, index) => `<tr><td>${index + 1}</td><td>${escapeHtml(row.imei)}</td><td>${escapeHtml(row.supplier)}</td><td>${escapeHtml(row.model)}</td><td>${escapeHtml(row.storage)}</td><td>${escapeHtml(row.color)}</td><td>${escapeHtml(row.battery)}</td><td>${escapeHtml(row.supplierGrade)}</td><td>${escapeHtml(row.initialGrade)}</td></tr>`).join("")
      : '<tr><td colspan="9" class="final-pending-empty">No pending phones match this search.</td></tr>';
  }

  function openPendingModal() {
    pendingSearch.value = "";
    renderPendingJobs();
    pendingModal.hidden = false;
    document.body.classList.add("final-modal-open");
    window.setTimeout(() => pendingSearch.focus(), 0);
  }

  function closePendingModal() {
    pendingWidget?.close();
    pendingModal.hidden = true;
    document.body.classList.remove("final-modal-open");
    queueCount.focus();
  }

  function readFinalBattery(input) {
    const value = input.value.trim();
    if (!value) return null;
    return /^[0-9]{1,3}$/.test(value) ? Number(value) : NaN;
  }

  async function saveOneRow(row, progressText = "Saving...") {
    if (!editable()) return { ok: false, error: "View Only Access" };
    if (!row || !tableBody.contains(row) || row.dataset.loading === "yes" || row.dataset.saving === "yes" || row.dataset.completed === "yes") return { ok: false, error: "This row is already complete." };
    const step = rowSteps.get(row.dataset.rowId);
    if (!step) {
      const errorText = "Scan and load this IMEI before saving.";
      setRowState(row, errorText, "is-error");
      row.querySelector(".final-row-imei")?.focus();
      return { ok: false, error: errorText };
    }
    const result = resultValue(row);
    const fromBDept=step.qcVisit.source==="b_dept";
    const transferring=result==="transfer_lab";
    const route=result==="pass"?"ready_stock":result==="frame"?(fromBDept?"lab_glass":"b_dept"):result;
    const finalGrade = row.querySelector("[data-final-grade]").value;
    const finalBatteryInput = row.querySelector("[data-final-battery]");
    const batteryUnavailable = getDevice(step)?.device_platform === "android" && row.querySelector("[data-battery-unavailable]").checked;
    const finalBattery = batteryUnavailable ? null : readFinalBattery(finalBatteryInput);
    if (!result) {
      const errorText = "Choose an action before saving.";
      row.classList.add("is-error");
      setRowState(row, errorText, "is-error");
      return { ok: false, error: errorText };
    }
    if (result === "pass" && !finalGrade) {
      const errorText = "Select the Final Grade before passing this phone.";
      row.classList.add("is-error");
      setRowState(row, errorText, "is-error");
      row.querySelector("[data-final-grade]").focus();
      return { ok: false, error: errorText };
    }
    if ((result === "pass" || result === "frame") && !batteryUnavailable && (!Number.isInteger(finalBattery) || finalBattery < 0 || finalBattery > 100)) {
      const errorText = "Enter Final Battery Health from 0 to 100 before passing this phone.";
      row.classList.add("is-error");
      setRowState(row, errorText, "is-error");
      finalBatteryInput.focus();
      return { ok: false, error: errorText };
    }
    if (!transferring && finalBattery !== null && (!Number.isInteger(finalBattery) || finalBattery < 0 || finalBattery > 100)) {
      const errorText = "Final Battery Health must be from 0 to 100.";
      row.classList.add("is-error");
      setRowState(row, errorText, "is-error");
      finalBatteryInput.focus();
      return { ok: false, error: errorText };
    }

    const failureReason=row.querySelector('[data-failure-reason]').value;
    const returnTechnician=row.querySelector('[data-failure-technician]').value;
    const parts = [];
    const failedRecheck=route==="fail"&&step.qcVisit.source==="ready_stock";
    const returnToLab=route==="fail"&&!fromBDept&&!failedRecheck;
    const transferReason=row.querySelector("[data-transfer-reason]").value.trim();
    const assignmentNeeded=transferring||route==="lab_glass"||returnToLab;
    const validation=transferring&&!fromBDept?"Transfer to Laboratory is available for phones from B-DEPT.":
      transferring&&(!transferReason||transferReason.length>500)?"Enter a transfer reason of up to 500 characters.":
      route==="fail"&&!failureReasons.some(r=>r.id===failureReason)?"Select a failure reason before returning this phone.":
      returnToLab&&(!step.failureReturnContext||step.qcVisit.source!=="lab_glass")?"The previous workshop could not be verified. Refresh and scan again.":
      assignmentNeeded&&!failureTechnicians.some(t=>t.id===returnTechnician)?"Select an active Laboratory technician.":"";
    if(validation){setRowState(row,validation,"is-error");return {ok:false,error:validation};}
    if(returnToLab||transferring){
      for (const item of row.querySelector("[data-rework-parts]").children) {
        const input = item.querySelector("input");
        const quantity = input.valueAsNumber;
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
          const error = "Enter a whole quantity from 1 to 10000 for each required part.";
          setRowState(row,error,"is-error");
          input.focus();
          return {ok:false,error};
        }
        parts.push({name:item.dataset.part,quantity});
      }
      const selected = row.querySelector("[data-rework-part]");
      if (selected.value && !selected.disabled) parts.push({name:selected.value,quantity:1});
    }

    const rowButton = row.querySelector("[data-save-row]");
    row.dataset.saving = "yes";
    const controls = [...row.querySelectorAll("input, select, button")].map((control) => [control, control.disabled]);
    controls.forEach(([control]) => { control.disabled = true; });
    try {
    setSubmitting(rowButton, true, "Saving...");
    setRowState(row, progressText, "is-loading");
    const {data,error}=transferring?await getClient().rpc("transfer_last_qc_to_laboratory_v1",{
      p_step_id:step.id,p_token:step.qcVisit.token,p_transfer_reason:transferReason,
      p_technician_id:returnTechnician,p_parts:parts
    }):failedRecheck?await getClient().rpc("fail_ready_stock_final_qc_recheck_v1",{
      p_step_id:step.id,p_token:step.qcVisit.token,p_bh:finalBattery,p_bh_unavailable:batteryUnavailable,p_reason_id:failureReason
    }):await getClient().rpc("save_final_qc_route_v1",{
      p_step_id:step.id,p_token:step.qcVisit.token,p_route:route,p_grade:route==="ready_stock"?finalGrade:null,
      p_bh:finalBattery,p_bh_unavailable:batteryUnavailable,p_reason_id:route==="fail"?failureReason:null,
      p_technician_id:assignmentNeeded?returnTechnician:null,p_parts:parts,
      p_lab_context:step.failureReturnContext?.context_token||null
    });
    row.dataset.saving = "";
    if (error) {
      setSubmitting(rowButton, false);
      row.classList.add("is-error");
      setRowState(row, error.message || "Could not save", "is-error");
      return { ok: false, error: error.message || "Could not save" };
    }

    const response = Array.isArray(data)?data[0]:data;
    if(transferring&&(response?.transferred!==true||response.destination!=="laboratory")){
      throw Error("The Laboratory transfer could not be verified. Retry this row before clearing it.");
    }
    if(failedRecheck&&response?.destination!=="initial_qc")throw Error("The QC recheck result could not be verified. Refresh before trying again.");
    row.dataset.completed = "yes";
    row.classList.remove("is-error");
    row.classList.add("is-completed");
    row.querySelectorAll("input, select, button").forEach((control) => { control.disabled = true; });
    rowButton.textContent = "Saved";
    const destination=route==="ready_stock"?"Ready Stock":route==="b_dept"?"B-DEPT":route==="lab_glass"?"Lab & Glass":failedRecheck?"Initial QC":fromBDept?"B-DEPT":(response?.technician_name||"Lab & Glass");
    const description=transferring
      ? `Transferred to Laboratory · ${response.technician_name}${parts.length?" · Parts requested":""}`
      : (route==="fail"?"Failed · returned to ":"Passed · sent to ")+destination+
      (response?.attempt_number?" · Attempt "+response.attempt_number:"")+
      (response?.failure_reason?" · "+response.failure_reason:"")+(parts.length?" · Parts requested":"");
    setRowState(row,description,"is-completed");
    queueSteps = queueSteps.filter((candidate) => candidate.id !== step.id);
    scheduleQueueRefresh();
    return { ok: true, route, description };
    } catch (error) {
      setRowState(row, error.message || "Could not save", "is-error");
      return { ok: false, error: error.message || "Could not save" };
    } finally {
      row.dataset.saving = "";
      if (row.dataset.completed !== "yes") {
        controls.forEach(([control, disabled]) => { control.disabled = disabled; });
        setSubmitting(rowButton, false);
      }
    }
  }

  async function saveRowFromButton(row) {
    if(rapidTray.busy){setMessage("Wait for the scanned IMEI rows to finish loading.");return;}
    setMessage();
    const result = await saveOneRow(row);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    if(!pendingModal.hidden)renderPendingJobs(pendingSearch.value);
    showToast(result.description);
    focusNextInspection(row);
  }

  async function submitAll(event) {
    event.preventDefault();
    if (!editable() || document.querySelector("#complete-final-qc").disabled) return;
    if(rapidTray.busy){setMessage("Wait for the scanned IMEI rows to finish loading.");return;}
    setMessage();
    const rows = [...tableBody.rows].filter((row) => rowSteps.has(row.dataset.rowId) && row.dataset.completed !== "yes");
    if (!rows.length) {
      setMessage("Scan at least one IMEI that is waiting in Final QC.");
      tableBody.querySelector(".final-row-imei:not(:disabled)")?.focus();
      return;
    }

    const button = document.querySelector("#complete-final-qc");
    setSubmitting(button, true, "Saving Final QC...");
    let passed = 0;
    let framed = 0;
    let lab = 0;
    let failed = 0;
    const errors = [];
    const results=await window.GREENLOOP_QC_FAST.saveRows(app,rows,(row,index)=>saveOneRow(row,`Saving ${index+1}/${rows.length}...`));
    results.forEach((result,index)=>{
      if(!result.ok)errors.push(`Line ${[...tableBody.rows].indexOf(rows[index])+1}: ${result.error}`);
      else if(result.route==='ready_stock')passed++;
      else if(result.route==='b_dept')framed++;
      else if(result.route==="lab_glass"||result.route==="transfer_lab")lab++;
      else if(result.route==="fail")failed++;
    });
    setSubmitting(button, false);
    if(!pendingModal.hidden)renderPendingJobs(pendingSearch.value);
    if (passed + framed + lab + failed) showToast(`${passed} ready, ${framed} sent to B-DEPT, ${lab} sent to Laboratory, and ${failed} failed.`);
    if (errors.length) setMessage(`${passed + framed + lab + failed} completed. ${errors.length} row(s) need correction. ${errors[0]}`);
    else setMessage(`${passed + framed + lab + failed} scanned Final QC row(s) completed successfully.`, true);
  }

  function resetTray() {
    if (excelPaste?.busy) return;
    excelPaste?.clear();
    if (tableBody.querySelector('tr[data-saving="yes"]')) { setMessage("Wait for the current save to finish before clearing the tray."); return; }
    const unfinished = [...tableBody.rows].some((row) => rowSteps.has(row.dataset.rowId) && row.dataset.completed !== "yes");
    if (unfinished && !window.confirm("Clear the unfinished Final QC tray? No database records will be deleted.")) return;
    failurePanelResize?.disconnect();
    tableBody.innerHTML = "";
    rowSteps.clear();
    rowSequence = 0;
    createRows(10);
    setMessage();
    tableBody.querySelector(".final-row-imei")?.focus();
  }

  function syncHorizontalScrollWidth() {
    topScrollTrack.style.width = `${tableScroll.scrollWidth}px`;
    topScroll.hidden = tableScroll.scrollWidth <= tableScroll.clientWidth + 2;
  }

  function setupHorizontalScroll() {
    let syncing = false;
    topScroll.addEventListener("scroll", () => {
      if (syncing) return;
      syncing = true;
      tableScroll.scrollLeft = topScroll.scrollLeft;
      window.requestAnimationFrame(() => { syncing = false; });
    });
    tableScroll.addEventListener("scroll", () => {
      if (syncing) return;
      syncing = true;
      topScroll.scrollLeft = tableScroll.scrollLeft;
      window.requestAnimationFrame(() => { syncing = false; });
    });
    if (window.ResizeObserver) new ResizeObserver(syncHorizontalScrollWidth).observe(tableScroll);
    window.addEventListener("resize", syncHorizontalScrollWidth);
    syncHorizontalScrollWidth();
  }

  const rapidTray=window.GREENLOOP_SCAN_READY.attachTray({body:tableBody,selector:".final-row-imei",createRows,
    allowed:()=>!app.hidden&&editable()&&!excelPaste?.busy,
    clearRow:clearRowData,setState:setRowState,loadRow:loadScannedRow});
  window.addEventListener("greenloop:imei-scan",event=>{if(rapidTray.scan(String(event.detail?.imei||"")))event.preventDefault();});

  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) throw new Error("Supabase authentication is not configured.");
    const { data: sessionData } = await getClient().auth.getSession();
    if (!sessionData.session) {
      window.location.replace("index.html");
      return;
    }
    const { data: canInspect, error } = await getClient().rpc("has_role", { required_roles: ["super_admin", "owner", "manager", "final_qc"] });
    if (error) throw error;
    if (!canInspect) throw new Error("Your account does not have Final QC permission.");
    await window.GREENLOOP_ACCESS_READY;
    if (window.GREENLOOP_PAGE_ACCESS?.pageKey !== "final_qc") return;
    await Promise.all([loadFinalGrades(), loadFailureOptions()]);
    createRows(10);
    app.hidden = false;
    stockScope = window.GREENLOOP_QC_STOCK_SCOPE.attach({
      host:app.querySelector(".final-bulk-toolbar"), stage:"final_qc", client:getClient(),
      findImeis:findPendingStockImeis, load:autoPickAllPending, blocked:trayLoadBlocked
    });
    setupHorizontalScroll();
    tableBody.querySelector(".final-row-imei")?.focus();
    void loadQueue().catch(error => setMessage(error.message || "Final QC count could not refresh. Use Refresh to retry."));
  }

  tableBody.addEventListener("focusin", (event) => {
    const input = event.target;
    if (editable() && input.matches("[data-final-battery]") && !input.readOnly && !input.disabled) input.select();
  });
  tableBody.addEventListener("input", (event) => {
    if (event.target.matches("[data-final-battery]")) event.target.setCustomValidity("");
  });
  tableBody.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    const input = event.target;
    if (input.matches("[data-rework-parts] input")) event.preventDefault();
    if (!input.matches("[data-final-battery]")) return;

    // Done accepts the field. The explicit QC save still commits the row and route.
    event.preventDefault();
    if (!editable() || input.readOnly || input.disabled) return;
    const value = readFinalBattery(input);
    const invalid = value !== null && (!Number.isInteger(value) || value > 100);
    input.setCustomValidity(invalid ? "Enter a whole Final Battery Health from 0 to 100." : "");
    if (invalid) input.reportValidity();
    else input.blur();
  });

  tableBody.addEventListener("change", (event) => {
    if (!editable()) return;
    const row = event.target.closest("tr");
    if (!row || row.dataset.completed === "yes" || row.dataset.saving === "yes") return;
    if (event.target.matches("[data-rework-part]")) {
      row.querySelector("[data-add-rework-part]").disabled = !event.target.value;
      return;
    }
    if (event.target.matches("[data-battery-unavailable]")) {
      syncBatteryAvailability(row);
      return;
    }
    if (event.target.matches("[data-final-grade]")) {
      row.dataset.manualGrade = "yes";
      carryGrade(row);
      return;
    }
    if (event.target.matches("[data-result]")) {
      applyResultRules(row, event.target);
      row.dataset.manualResult = "yes";
      const result=resultValue(row);
      if (result==="transfer_lab"||(result==="fail"&&rowSteps.get(row.dataset.rowId)?.qcVisit?.source==="lab_glass")) {
        void loadReworkPartOptions();
      }
      if (!["fail","transfer_lab"].includes(event.target.dataset.result)) carryResult(row);
    }
  });

  tableBody.addEventListener("click", (event) => {
    if (!editable()) return;
    const row = event.target.closest("tr");
    if (!row || row.dataset.completed === "yes" || row.dataset.saving === "yes") return;
    if (event.target.closest("[data-save-row]")) {
      saveRowFromButton(row).catch((error) => setMessage(error.message || "Final QC row could not be saved."));
      return;
    }
    if(event.target.closest('[data-add-failure-reason]')){addFailureReason(row).catch(e=>setMessage(e.message));return;}
    if(event.target.closest('[data-remove-failure-reason]')){removeFailureReason(row).catch(e=>setMessage(e.message));return;}
    if (event.target.closest("[data-add-rework-part]")) { addReworkPart(row); return; }
    const removePart = event.target.closest("[data-remove-rework-part]");
    if (removePart) {
      removePart.closest("li").remove();
      syncFailureFields(row);
      row.querySelector("[data-rework-part]").focus();
      return;
    }
    if (event.target.closest("[data-add-grade]")) {
      addFinalGrade(row).catch((error) => setMessage(error.message || "Final Grade could not be added."));
      return;
    }
    if (event.target.closest("[data-remove-grade]")) {
      removeFinalGrade(row).catch((error) => setMessage(error.message || "Final Grade could not be removed."));
    }
  });

  document.querySelector("#add-ten-rows").addEventListener("click", () => createRows(10));
  document.querySelector("#clear-tray").addEventListener("click", resetTray);
  autoPickButton.addEventListener("click", () => { if (!stockScope?.busy) void autoPickAllPending(); });
  document.querySelector("#refresh-queue").addEventListener("click", () => Promise.all([
    loadQueue(),loadFailureOptions(),
    reworkPartError || reworkPartOptions || tableBody.querySelector("tr:not([data-completed='yes']) :is([data-result='fail'],[data-result='transfer_lab']):checked")
      ? loadReworkPartOptions(true) : null
  ]).then(() => showToast("Final QC queue refreshed.")).catch((error) => setMessage(error.message || "Queue could not be refreshed.")));
  queueCount.addEventListener("click", () => {
    queueDetailsLoaded = false;
    queueDetailsError = "";
    queueSteps = [];
    openPendingModal();
    void loadQueue(true).catch(() => {});
  });
  for (const name of ["greenloop:office-locked", "greenloop:signed-out", "pagehide"]) {
    window.addEventListener(name, () => {
      queueStopped = true;
      queueEpoch++;
      queueRead = null;
      queueAgain = false;
      clearTimeout(queueRefreshTimer);
      queueSteps = [];
      queueDetailsLoaded = false;
      queueDetailsError = "";
      queueCount.textContent = "— waiting";
      queueCount.removeAttribute("aria-label");
      pendingListBody.replaceChildren();
      pendingModal.hidden = true;
      document.body.classList.remove("final-modal-open");
    });
  }
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    queueStopped = false;
    scheduleQueueRefresh();
  });
  pendingSearch.addEventListener("input", () => renderPendingJobs(pendingSearch.value));
  pendingModal.addEventListener("click", (event) => { if (event.target.closest("[data-close-pending]")) closePendingModal(); });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !pendingModal.hidden) closePendingModal(); });
  form.addEventListener("submit", submitAll);
  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  excelPaste = window.GREENLOOP_QC_EXCEL_PASTE.attach({
    app,tableBody,page:"final_qc",selector:".final-row-imei",client:getClient(),
    createRows,clearRow:clearRowData,loadRow:loadPastedRow,prepare:(imeis,active) => window.GREENLOOP_QC_FAST.load("final_qc",imeis,active),onUnlock:() => [...tableBody.rows].forEach(row => { syncBatteryAvailability(row); syncFailureFields(row); })
  });
  initialize().catch((error) => {
    permissionMessage.textContent = error.message || "Final QC could not be loaded.";
    permissionMessage.hidden = false;
  });
})();
