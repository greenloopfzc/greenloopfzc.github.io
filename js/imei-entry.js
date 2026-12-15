(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const storageValues=window.GREENLOOP_STORAGE;
  const form = document.querySelector("#imei-entry-form");
  const batchSelect = document.querySelector("#stock-batch");
  const batchSummary = document.querySelector("#batch-summary");
  const detailPanel = document.querySelector("#imei-detail-panel");
  const actions = document.querySelector("#imei-actions");
  const imei = document.querySelector("#imei-1");
  const model = document.querySelector("#model");
  const storage = document.querySelector("#storage-gb");
  const color = document.querySelector("#color");
  const battery = document.querySelector("#battery-health");
  const platform = document.querySelector("#device-platform");
  const brand = document.querySelector("#device-brand");
  const batteryUnavailable = document.querySelector("#battery-health-unavailable");
  const batteryUnavailableLabel = document.querySelector("#battery-unavailable-label");
  const serialNumber = document.querySelector("#serial-number");
  const phoneRegion = document.querySelector("#phone-region");
  const message = document.querySelector("#form-message");
  const submit = document.querySelector("#save-imei");
  const permissionMessage = document.querySelector("#permission-message");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  const toast = document.querySelector("#toast");
  const autoSaveToggle = document.querySelector("#auto-save-toggle");
  const autoSaveState = document.querySelector("#auto-save-state");
  const readerStatus = document.querySelector("#device-reader-status");
  const duplicateDialog = document.querySelector("#duplicate-imei-dialog");
  const duplicateClose = document.querySelector("#duplicate-imei-close");
  const requestedBatchId = new URLSearchParams(window.location.search).get("batch");
  let client;
  let toastTimer;
  let batches = [];
  let autoSaveTimer;
  let saving = false;
  let duplicateTimer;
  let manualScanRevision=0,manualScanPending=false,manualScanVerified=-1;
  let lastDuplicateNotice = "";
  let entryReady = false;
  let cableMirror = false;
  let boundConnection = "";
  let ignoredConnection = "";
  let boundImei = "";
  let boundIdentity = null;
  const savedImeis = window.GREENLOOP_SAVED_ENTRY_IMEIS ||= new Set();
  const savingImeis = window.GREENLOOP_SAVING_ENTRY_IMEIS ||= new Set();
  const duplicateChecks = new Map();

  const ipadName = document.querySelector("#ipad-model");
  const ipadColor = document.querySelector("#ipad-color");
  const ipadMode = () => platform.value === "ipad_wifi";
  const serialKey = value => String(value ?? "").trim().toUpperCase();
  const validSerial = value => /^[A-Z0-9]{5,32}$/.test(value) && /[A-Z]/.test(value);
  let ipadRequest = null;
  let previousIpadMode = ipadMode();

  function withTimeout(promise, label, milliseconds = 15000) {
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = window.setTimeout(() => reject(new Error(`${label} timed out. Please refresh the page.`)), milliseconds);
    });
    return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timeoutId));
  }

  function api() { return (client ||= window.GREENLOOP_GET_CLIENT()); }
  function setMenu(open) { sidebar.classList.toggle("is-open", open); backdrop.hidden = !open; document.body.classList.toggle("menu-open", open); }
  function showToast(value) { window.clearTimeout(toastTimer); toast.textContent = value; toast.hidden = false; toast.classList.add("is-visible"); toastTimer = window.setTimeout(() => { toast.hidden = true; toast.classList.remove("is-visible"); }, 3400); }
  function setMessage(value = "", type = "error") { message.textContent = value; message.classList.toggle("is-visible", Boolean(value)); message.classList.toggle("is-success", type === "success"); }
  function setBusy(button, busy, label) { if (busy) button.dataset.label = button.textContent; button.disabled = busy; button.textContent = busy ? label : (button.dataset.label || button.textContent); }
  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function supplierLabel(batch) {
    const code = String(batch?.supplier_code || "").trim();
    const name = String(batch?.supplier_name || "").trim();
    if (typeof window.GREENLOOP_SUPPLIER_RECEIPT_LABEL === "function") return window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(code, batch?.planned_quantity, name, "No supplier");
    return code && Number(batch?.planned_quantity) > 0 ? `${code}-(${batch.planned_quantity})` : (code || "No supplier");
  }

  function autoSaveEnabled() { return localStorage.getItem("greenloop-imei-auto-save") === "on"; }
  function syncAutoSaveControl() {
    const enabled = autoSaveEnabled();
    if (autoSaveToggle) autoSaveToggle.checked = enabled;
    if (autoSaveState) autoSaveState.textContent = enabled ? "ON" : "OFF";
  }
  function syncDeviceKind() {
    const ipad = ipadMode();
    previousIpadMode = ipad;
    form.dataset.deviceKind = platform.value;
    const android = platform.value === "android";
    brand.readOnly = !android;
    if (!android) { brand.value = "Apple"; batteryUnavailable.checked = false; }
    else if (brand.value === "Apple") brand.value = "";
    batteryUnavailableLabel.hidden = !android;
    const unavailable = android && batteryUnavailable.checked;
    battery.disabled = unavailable;
    battery.required = !unavailable && !ipad;
    const batteryMark = document.querySelector("#entry-battery-requirement");
    batteryMark.textContent = battery.required ? "Required" : "Optional";
    batteryMark.className = battery.required ? "required-mark" : "optional-mark";
    imei.required = !ipad;
    imei.disabled = ipad;
    imei.closest(".imei-field").hidden = ipad;
    for (const [phoneField,ipadField] of [[model,ipadName],[color,ipadColor]]) {
      phoneField.required = !ipad;
      phoneField.disabled = ipad;
      phoneField.closest(".form-field").hidden = ipad;
      ipadField.required = ipad;
      ipadField.disabled = !ipad;
      ipadField.closest(".form-field").hidden = !ipad;
    }
    serialNumber.required = ipad;
    serialNumber.maxLength = ipad ? 32 : 128;
    const serialMark = document.querySelector("#serial-requirement");
    serialMark.textContent = ipad ? "Required" : "Optional";
    serialMark.className = ipad ? "required-mark" : "optional-mark";
    document.querySelector("#entry-kind-heading").textContent = ipad ? "Enter Wi-Fi iPad by serial number" : "Scan IMEI and enter device details";
    document.querySelector("#entry-kind-description").textContent = ipad
      ? "Connect the iPad or enter its serial manually. Review the details before saving." : "Connected phone details fill the active line automatically.";
    autoSaveToggle.closest(".auto-save-control").hidden = ipad;
    phoneRegion.closest(".form-field").hidden = ipad;
    document.querySelector("#imei-phone-workflow").hidden = ipad;
    submit.textContent = ipad ? "Save iPad to stock batch" : "Save IMEI to Initial QC →";
    if (unavailable) { battery.value = ""; battery.dataset.estimated = ""; }
  }
  function hasBatteryHealth() {
    return platform.value === "android" && batteryUnavailable.checked || battery.value !== "" && Number.isInteger(Number(battery.value)) && Number(battery.value) >= 0 && Number(battery.value) <= 100;
  }
  function clearPhoneFields(preserveManual = false) {
    [model, storage, color, battery, serialNumber, phoneRegion].forEach((field) => { if (field && (!preserveManual || field.dataset.cableEdited !== "yes")) { field.value = ""; delete field.dataset.cableEdited; } });
    battery.dataset.estimated = "";
    if (!preserveManual) batteryUnavailable.checked = false;
    syncDeviceKind();
  }
  function ensureSelectValue(select, value) {
    const parsed=select===storage?storageValues.parse(value):null;
    const text = select===storage?(parsed===null?"":String(parsed)):String(value ?? "").trim();
    if (!text) return;
    if (![...select.options].some((option) => option.value.toLocaleLowerCase() === text.toLocaleLowerCase())) select.add(new Option(select===storage?storageValues.label(text):text, text));
    const match = [...select.options].find((option) => option.value.toLocaleLowerCase() === text.toLocaleLowerCase());
    if (match) select.value = match.value;
  }
  function setOptionalInput(input, value) {
    const text = String(value ?? "").trim();
    if (input && text) input.value = text;
  }
  function displayStage(value) { return String(value || "Unknown stage").replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()); }
  function displayDate(value) { return value ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", hour12: true }).format(new Date(value)) : "Not recorded"; }
  function closeDuplicateDialog() { if (duplicateDialog?.open) duplicateDialog.close(); }
  function duplicateNoticeGuard(value) {
    // Keep manual, bulk and cable checks tied to the fields that requested them.
    const fields = [...document.querySelectorAll("#imei-1, .batch-row-imei")].filter((field) => field.value.trim() === value);
    const connection = window.GREENLOOP_CABLE_CONNECTION_ID || 0;
    return () => connection === (window.GREENLOOP_CABLE_CONNECTION_ID || 0) && (!fields.length || fields.some((field) => field.isConnected && field.value.trim() === value));
  }
  function imeiErrorText(error) {
    const reason=String(error?.message||"The service did not return a reason.").replace(/[\r\n\t]+/g," ").trim().slice(0,420);
    const code=/^[A-Z0-9]{3,12}$/.test(String(error?.code||""))?` (${error.code})`:"";
    return reason+code;
  }
  function showDuplicateDialog(record, { kind = "duplicate", text = "", title = "", force = false, isCurrent = () => true, scanInput = null, scanReset = null } = {}) {
    if (!duplicateDialog || !isCurrent()) return;
    const notice = `${record.imei}:${window.GREENLOOP_CABLE_CONNECTION_ID || 0}:${kind}`;
    if (!force && lastDuplicateNotice === notice) return;
    lastDuplicateNotice = notice;
    if(scanInput&&window.GREENLOOP_SCAN_READY){
      void window.GREENLOOP_SCAN_READY.notice({input:scanInput,imei:record.imei,reset:scanReset||(()=>{scanInput.value='';}),isCurrent,allowed:()=>canEnter(),title:title||(kind==='error'?'IMEI check unavailable':'Duplicate phone'),message:kind==='error'?text:'This phone already exists in the system.'});
      return;
    }
    if (kind === "duplicate" && window.GREENLOOP_IMEI_STAGE_NOTICE) {
      void window.GREENLOOP_IMEI_STAGE_NOTICE.show({ imei: record.imei, isCurrent });
      return;
    }
    window.GREENLOOP_IMEI_STAGE_NOTICE?.clear();
    document.querySelector("#duplicate-imei-title").textContent = title || (kind === "error" ? "IMEI check unavailable" : "Duplicate phone");
    duplicateDialog.querySelector(":scope > p").textContent = kind === "error" ? text : "This phone is a duplicate. It already exists in the system.";
    duplicateDialog.dataset.imei = record.imei || "";
    if (!duplicateDialog.open) duplicateDialog.showModal();
  }
  async function checkDuplicateImei(value, { show = true, force = false, scanInput = null, scanReset = null, scanCurrent = () => true } = {}) {
    const scannedImei = String(value || "").replace(/\D/g, "").slice(0, 15);
    if (!/^\d{15}$/.test(scannedImei)) return false;
    const guard=duplicateNoticeGuard(scannedImei);
    const isCurrent=()=>guard()&&scanCurrent()&&(!scanInput||scanInput.isConnected&&scanInput.value.trim()===scannedImei);
    if (!duplicateChecks.has(scannedImei)) {
      duplicateChecks.set(scannedImei, withTimeout(api().rpc("get_imei_entry_duplicate_status", { p_imei: scannedImei }), "Duplicate check")
        .finally(() => duplicateChecks.delete(scannedImei)));
    }
    let data;
    try {
      const response = await duplicateChecks.get(scannedImei);
      if (response.error) throw response.error;
      data = response.data;
      if (!Array.isArray(data) || data.length > 1 || (data.length === 1 && typeof data[0]?.found !== "boolean")) throw new Error("Invalid duplicate-check response.");
    } catch (error) {
      if (show) showDuplicateDialog({ imei: scannedImei }, { kind: "error", force, isCurrent, scanInput, scanReset, text: `The duplicate check could not be completed. ${imeiErrorText(error)} Saving is blocked; nothing was saved.` });
      if (show && isCurrent()) setMessage("IMEI check failed - saving is blocked. See popup.");
      throw new Error("IMEI check failed - saving is blocked. See popup.");
    }
    const record = data[0];
    if (!record?.found) return false;
    if (show) showDuplicateDialog({ ...record, imei: scannedImei }, { force, isCurrent, scanInput, scanReset });
    if (show && isCurrent()) setMessage("Duplicate IMEI - see popup.");
    return true;
  }
  window.GREENLOOP_CHECK_IMEI_DUPLICATE = checkDuplicateImei;
  window.GREENLOOP_SHOW_IMEI_SAVE_ERROR = (error, scannedImei) => {
    const text=String(error?.message||"The IMEI could not be saved.");
    let identity;try{identity=JSON.parse(error?.details||"{}");}catch{identity=null;}
    if(identity?.reason==='secondary_imei'&&/^\d{15}$/.test(identity.primary_imei||'')&&window.GREENLOOP_IMEI_STAGE_NOTICE){
      void window.GREENLOOP_IMEI_STAGE_NOTICE.show({imei:scannedImei,knownRecord:{found:true,matched_type:'secondary',primary_imei:identity.primary_imei,current_stage:null}});
      return 'Duplicate phone — use IMEI 1; see popup';
    }
    const duplicate=/duplicate\s+imei|imei.*already|already.*imei/i.test(text);
    const uncertain=/failed to fetch|network|timed?\s*out|timeout|connection (?:lost|interrupted)/i.test(text);
    showDuplicateDialog({imei:scannedImei},{kind:duplicate?'duplicate':'error',title:duplicate?'Duplicate phone':uncertain?'Save not confirmed':'IMEI not saved',text:uncertain?`The save could not be confirmed. ${imeiErrorText(error)} Check this IMEI in IMEI Search before saving it again.`:imeiErrorText(error),force:true});
    return duplicate?'Duplicate IMEI - see popup':uncertain?'Save not confirmed — check IMEI Search':'Could not save - see popup';
  };

  const masterFields = [
    ["model", model, "Select model"],
    ["storage_gb", storage, "Select GB"],
    ["color", color, "Select color"]
  ];

  async function loadMaster(group, select, placeholder, selected = select.value) {
    const { data, error } = await api().rpc("get_imei_entry_choices_v1", { p_option_group: group });
    if (error) throw error;
    select.replaceChildren(new Option(placeholder, ""));
    const items=[...(data||[])];if(group==='storage_gb')items.sort((a,b)=>storageValues.compare(a.option_value,b.option_value));
    const seen=new Set();for(const item of items){const parsed=group==='storage_gb'?storageValues.parse(item.option_value):null;if(group==='storage_gb'&&parsed===null)continue;const value=group==='storage_gb'?String(parsed):item.option_value;if(seen.has(value))continue;seen.add(value);const option=new Option(group==='storage_gb'?storageValues.label(value):item.option_value,value);option.dataset.optionId=item.id;select.add(option);}
    const selectedValue=group==='storage_gb'&&storageValues.parse(selected)!==null?String(storageValues.parse(selected)):String(selected);
    if ([...select.options].some((option) => option.value === selectedValue)) select.value = selectedValue;
  }

  async function loadAllMaster() { await Promise.all(masterFields.map(([group, select, placeholder]) => loadMaster(group, select, placeholder))); }

  async function addOption(button) {
    const group = button.dataset.optionGroup;
    const target = document.querySelector(`#${button.dataset.optionTarget}`);
    const value = window.prompt(`Enter the new ${group.replaceAll("_", " ")}:`);
    if (!value?.trim()) return;
    const storageGb=group==='storage_gb'?storageValues.parse(value):null;if(group==='storage_gb'&&storageGb===null){setMessage('Enter valid storage, for example 128 GB, 1 TB or 2 TB.');return;}
    const { data, error } = await api().rpc("add_entry_option", { p_option_group: group, p_option_value: group==='storage_gb'?String(storageGb):value.trim() });
    if (error) { setMessage(error.message || "The option could not be added."); return; }
    const field = masterFields.find(([itemGroup, select]) => itemGroup === group && select === target);
    await loadMaster(group, target, field[2], data?.[0]?.saved_value || value.trim());
    showToast("Option saved.");
  }

  async function removeOption(button) {
    const group = button.dataset.optionGroup;
    const target = document.querySelector(`#${button.dataset.optionTarget}`);
    const optionId = target.selectedOptions[0]?.dataset.optionId;
    if (!optionId) { setMessage("Select an option before removing it."); return; }
    const code = window.prompt("Enter deletion code to remove this option:");
    if (code === null) return;
    const { error } = await api().rpc("delete_entry_option", { p_option_id: optionId, p_deletion_code: code });
    if (error) { setMessage(error.message || "The option could not be removed."); return; }
    const field = masterFields.find(([itemGroup, select]) => itemGroup === group && select === target);
    await loadMaster(group, target, field[2]);
    showToast("Option removed.");
  }

  async function loadBatches(selected = batchSelect.value || requestedBatchId) {
    batchSelect.disabled = true;
    batchSelect.replaceChildren(new Option("Loading stock batches...", ""));

    let response;
    try {
      response = await withTimeout(
        api().rpc("get_open_stock_entry_batches_with_lines"),
        "Stock batch loading"
      );
    } catch (error) {
      batchSelect.replaceChildren(new Option("Stock batches could not be loaded", ""));
      throw error;
    }

    if (response.error) {
      const fallback = await withTimeout(
        api().rpc("get_open_stock_entry_batches"),
        "Stock batch fallback loading"
      );
      if (fallback.error) {
        batchSelect.replaceChildren(new Option("Stock batches could not be loaded", ""));
        throw response.error;
      }
      batches = (fallback.data || []).map((batch) => ({
        ...batch,
        planned_label: batch.planned_model || "Stock batch",
        planned_lines: []
      }));
    } else {
      batches = response.data || [];
    }

    if (batches.length) {
      // Receipt balances are readable with IMEI Entry permission; opening the
      // separate Stock Return form is not required to see returned quantities.
      let returnTotals;
      try {
        returnTotals = await withTimeout(api().rpc("get_simple_stock_return_receipt_totals", {
          p_batch_ids: batches.map((batch) => batch.batch_id)
        }), "Return Stock totals");
      } catch (_) { returnTotals = { error: true }; }
      const returnByBatch = new Map(!returnTotals.error && Array.isArray(returnTotals.data)
        ? returnTotals.data.map((row) => [String(row.batch_id), row.returned_quantity]) : []);
      batches = batches.map((batch) => {
        const value = returnByBatch.has(String(batch.batch_id)) ? returnByBatch.get(String(batch.batch_id)) : batch.returned_quantity;
        const valid = ["number", "string"].includes(typeof value) && String(value).trim() !== "" && Number.isInteger(Number(value)) && Number(value) >= 0;
        return { ...batch, returned_quantity: valid ? Number(value) : null };
      });
      const { data: invoiceRows, error: invoiceError } = await api().rpc("get_stock_receipt_invoice_numbers", {
        p_batch_ids: batches.map((batch) => batch.batch_id)
      });
      if (!invoiceError) {
        const invoiceByBatch = new Map((invoiceRows || []).map((row) => [String(row.batch_id), row.invoice_number]));
        batches = batches.map((batch) => ({ ...batch, invoice_number: invoiceByBatch.get(String(batch.batch_id)) || null }));
      }
    }

    batchSelect.replaceChildren(new Option(batches.length ? "Select supplier code / batch" : "No incomplete stock batches", ""));
    batches.forEach((batch) => batchSelect.add(new Option(`${supplierLabel(batch)} · ${batch.batch_number || "No batch recorded"} · ${batch.invoice_number || "No invoice recorded"} - ${batch.planned_quantity} received - ${batch.remaining_quantity} remaining`, batch.batch_id)));
    if (batches.some((batch) => batch.batch_id === selected)) batchSelect.value = selected;
    else batchSelect.value = "";
    batchSelect.disabled = false;
    filterReceipts();
    updateBatchView();
  }

  function filterReceipts(){
    const options=[...batchSelect.options].filter(o=>o.value);
    const records=options.map(o=>batches.find(b=>String(b.batch_id)===o.value)||{});
    const f=window.GREENLOOP_FILTERS.get('imei-receipt-filters',{
      before:batchSelect.closest('.form-field'),sorting:false,fields:[['supplier_code','Supplier code'],['stock_channel','Channel']],
      searchFields:['supplier_code','invoice_number','batch_number','stock_channel'],onChange:filterReceipts
    });
    const matches=new Set(f.apply(records));
    options.forEach((o,i)=>{o.hidden=!matches.has(records[i])&&o.value!==batchSelect.value;});
  }
  function updateBatchView() {
    const batch = batches.find((item) => item.batch_id === batchSelect.value);
    const available = Boolean(batch);
    detailPanel.hidden = !available;
    actions.hidden = !available;
    batchSummary.hidden = !available;
    if (!batch) return;
    const plannedLines = Array.isArray(batch.planned_lines) ? batch.planned_lines : [];
    const nextLine = plannedLines.find((line) => Number(line.remaining_quantity) > 0) || plannedLines[0];
    const planText = plannedLines.map((line) => `${line.model || "Any model"} - ${line.storage_gb ? storageValues.label(line.storage_gb) : "Any GB"} - ${line.color || "Any color"} (${line.remaining_quantity}/${line.planned_quantity} remaining)`).join(" | ");
    const summary = [
      ["Stock/Batch No", batch.batch_number || "Not recorded"], ["Invoice number", batch.invoice_number || "Not generated for legacy receipt"], ["Supplier code", supplierLabel(batch)], ["Stock channel", batch.stock_channel],
      ["Quantity received", `${batch.planned_quantity} devices`], ["Return Stock", batch.returned_quantity ?? "Unavailable"], ["Progress", `${batch.entered_quantity} / ${batch.planned_quantity}`],
      ["Remaining", batch.remaining_quantity]
    ].map(([label, value]) => `<div><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
    batchSummary.innerHTML = summary + (planText ? `<div class="batch-plan-lines" title="${escapeHtml(planText)}"><span>Model / GB / Color plan</span><strong>${escapeHtml(planText)}</strong></div>` : "");
    if (nextLine) {
      const setValue = (select, value) => {
        if(select===storage){ensureSelectValue(select,value);return;}
        if (![...select.options].some((option) => option.value === String(value))) select.add(new Option(value, value));
        select.value = String(value);
      };
      if (nextLine.model) setValue(model, nextLine.model);
      if (nextLine.storage_gb) setValue(storage, nextLine.storage_gb);
      if (nextLine.color) setValue(color, nextLine.color);
    }
    if (ipadMode()) {
      serialNumber.focus();
      applyConnectedIpad(window.GREENLOOP_GET_CONNECTED_IPAD?.());
      return;
    }
    imei.focus();
    const connected = window.GREENLOOP_GET_CONNECTED_DEVICE?.();
    if (connected) applyConnectedDevice(connected);
  }

  function applyConnectedDevice(device = {}) {
    if (ipadMode()) return;
    const connectedImei = String(device.imei || "").replace(/\D/g, "");
    const connection = device.connectionId || (/^\d{15}$/.test(connectedImei) ? `ios:${connectedImei}` : "");
    if (!connection || saving || ignoredConnection === connection) return;
    if (savedImeis.has(connectedImei)) { checkDuplicateImei(connectedImei).catch(() => {}); return; }
    if (!batchSelect.value) {
      if (readerStatus) readerStatus.textContent = "Phone detected — select a stock batch";
      return;
    }
    if (boundConnection !== connection) {
      const matchingManualImei = !boundConnection && connectedImei && imei.value === connectedImei;
      const manualAndroidBrand = matchingManualImei && platform.value === "android" ? brand.value : "";
      clearPhoneFields(matchingManualImei);
      imei.value = matchingManualImei ? connectedImei : "";
      brand.value = "";
      platform.value = device.platform === "android" ? "android" : "ios";
      brand.value = device.brand || (platform.value === "ios" ? "Apple" : manualAndroidBrand);
      boundConnection = connection;
      ignoredConnection = "";
      boundImei = connectedImei;
      boundIdentity = null;
      imei.setCustomValidity("");
      syncDeviceKind();
    }
    cableMirror = true;
    boundIdentity = {...device,imei2:device.imei2 || boundIdentity?.imei2 || ""};
    if (connectedImei && imei.value && imei.value !== connectedImei) {
      boundImei = connectedImei;
      boundIdentity = null;
      imei.setCustomValidity("The connected phone has a different IMEI. Check the entered IMEI before saving.");
      setMessage("The connected phone has a different IMEI. Check the entered IMEI before saving.");
      return;
    }
    if (connectedImei && !imei.dataset.cableEdited) imei.value = connectedImei;
    for (const [select, value] of [[model, device.model], [storage, device.storageGb], [color, device.color]]) if (select.dataset.cableEdited !== "yes") ensureSelectValue(select, value);
    if (!brand.value && device.brand) brand.value = device.brand;
    if (battery.dataset.cableEdited !== "yes" && device.batteryHealth !== "" && device.batteryHealth != null && Number.isInteger(Number(device.batteryHealth)) && Number(device.batteryHealth) >= 0 && Number(device.batteryHealth) <= 100) {
      batteryUnavailable.checked = false;
      syncDeviceKind();
      battery.value = Number(device.batteryHealth);
    }
    if (battery.dataset.cableEdited !== "yes") {
      battery.title = device.batteryHealthSource === "capacity-estimate" ? "Estimated from phone battery capacity; Auto Save includes this reading." : "Read from connected phone";
      battery.dataset.estimated = device.batteryHealthSource === "capacity-estimate" ? "yes" : "";
    }
    // Duplicate detection should also run when an optional color/BH read is late.
    if (connectedImei) checkDuplicateImei(connectedImei).catch((error) => setMessage(error.message));
    if (serialNumber.dataset.cableEdited !== "yes") setOptionalInput(serialNumber, device.serialNumber);
    if (phoneRegion.dataset.cableEdited !== "yes") setOptionalInput(phoneRegion, device.phoneRegion);
    const missing = [
      [/^\d{15}$/.test(imei.value.trim()), "IMEI"],
      [Boolean(brand.value.trim()), "Brand"],
      [Boolean(model.value), "Model"],
      [Boolean(storage.value), "GB"],
      [Boolean(color.value), "Color"],
      [hasBatteryHealth(), platform.value === "android" ? "Battery Health (or select Not available)" : "Battery Health"]
    ].filter(([available]) => !available).map(([, label]) => label);
    if (missing.length) {
      if (readerStatus) readerStatus.textContent = `Cable read incomplete: ${missing.join(", ")}`;
      setMessage(`Connected phone detected. Enter ${missing.join(", ")} to complete this phone.`, "error");
      return;
    }
    const extraDetails = [serialNumber?.value ? "serial number" : "", phoneRegion?.value ? "phone region" : ""].filter(Boolean);
    if (readerStatus) readerStatus.textContent = (extraDetails.length ? `Connected phone loaded with ${extraDetails.join(" and ")}` : "Connected phone loaded") + (battery.dataset.estimated === "yes" ? " - BH is estimated" : "");
    setMessage("Connected phone data loaded. Review it, then save.", "success");
    checkDuplicateImei(imei.value).then((duplicate) => {
      if (!duplicate && autoSaveEnabled() && !window.GREENLOOP_BULK_CABLE_OWNER?.()) scheduleAutoSave();
    }).catch(() => {});
  }

  function applyConnectedIpad(device) {
    if (!ipadMode() || !batchSelect.value || saving || !device) return;
    const serial = serialKey(device.serialNumber);
    if (!validSerial(serial) || serialNumber.value && serialKey(serialNumber.value)!==serial) {
      if (readerStatus) readerStatus.textContent = "A different iPad is connected. Clear the serial to load it.";
      return;
    }
    if (ipadRequest?.saved && ipadRequest.serial===serial) return;
    serialNumber.value = serial;
    if (!ipadName.value && device.model) ipadName.value = device.model;
    if (!storage.dataset.cableEdited && device.storageGb) ensureSelectValue(storage,device.storageGb);
    if (!ipadColor.value && device.color) ipadColor.value = device.color;
    if (!battery.dataset.cableEdited && device.batteryHealth!=="" && device.batteryHealth!=null) battery.value = device.batteryHealth;
    if (readerStatus) readerStatus.textContent = ipadColor.value
      ? "iPad serial read. Review the details before saving."
      : "iPad serial read. Select the color before saving.";
  }

  async function saveIpad(batch) {
    const serial = serialKey(serialNumber.value);
    if (!validSerial(serial)) { setMessage("Enter the serial number shown on the Wi-Fi iPad."); return; }
    const storageGb = storageValues.parse(storage.value);
    const modelName = ipadName.value.trim();
    const colorName = ipadColor.value.trim();
    if (!/^iPad\s/i.test(modelName) || storageGb==null || !colorName) {
      setMessage("Enter the iPad model, storage and color before saving."); return;
    }
    const payload = {
      p_batch_id:batch.batch_id,p_serial:serial,p_model:modelName,p_storage_gb:storageGb,
      p_color:colorName,p_battery_health:battery.value==="" ? null : Number(battery.value)
    };
    const key = JSON.stringify(payload);
    if (ipadRequest?.key!==key) ipadRequest = {key,serial,id:crypto.randomUUID(),saved:false};
    if (ipadRequest.saved) return;
    const request = ipadRequest;
    const controls = [...form.elements].map(control=>[control,control.disabled]);
    saving=true;
    controls.forEach(([control])=>{control.disabled=true;});
    setBusy(submit,true,"Saving iPad…");
    try {
      const {data,error} = await api().rpc("receive_wifi_ipad_v1",{...payload,p_request_id:request.id});
      if (error) throw error;
      if (data?.saved!==true || data.serial_number!==serial || typeof data.job_id!=="string") {
        throw new Error("The iPad save could not be confirmed. Retry with the same details.");
      }
      request.saved=true;
      serialNumber.value="";
      ipadName.value="";
      ipadColor.value="";
      battery.value="";
      if (canEnter()) await loadBatches(data.remaining_quantity===0 ? "" : batch.batch_id);
      window.dispatchEvent(new CustomEvent("greenloop:ipad-entry-saved",{detail:{batchId:batch.batch_id,remaining:data.remaining_quantity}}));
      if (!canEnter()) return;
      const counts=Number.isInteger(data.entered_quantity) && Number.isInteger(data.planned_quantity)
        ? ` ${data.entered_quantity} of ${data.planned_quantity} devices entered.` : "";
      setMessage("Wi-Fi iPad saved to this stock batch."+counts,"success");
    } catch (error) {
      if (canEnter()) setMessage(request.saved
        ? "iPad saved. Refresh to update receipt progress."
        : error?.message || "The iPad could not be saved. Try again.",request.saved?"success":"error");
    } finally {
      saving=false;
      controls.forEach(([control,disabled])=>{control.disabled=disabled;});
      setBusy(submit,false,"Saving iPad…");
      syncDeviceKind();
      if (!detailPanel.hidden && canEnter()) serialNumber.focus();
    }
  }

  let autoSaveEpoch = 0;
  const canEnter = () => window.GREENLOOP_PAGE_ACCESS?.canEdit === true && (!window.GREENLOOP_CAN || window.GREENLOOP_CAN("entry", "imei_entry"));
  window.addEventListener("greenloop:imei-auto-save-changed", () => { autoSaveEpoch += 1; window.clearTimeout(autoSaveTimer); syncAutoSaveControl(); scheduleAutoSave(); });
  batchSelect.addEventListener("change", () => { autoSaveEpoch += 1;manualScanRevision++;manualScanPending=false;window.clearTimeout(duplicateTimer);window.clearTimeout(autoSaveTimer); });
  function canAutoSave() {
    return Boolean(
      !ipadMode() && entryReady && canEnter() && !manualScanPending && !savedImeis.has(imei.value.trim()) &&
      !(cableMirror && window.GREENLOOP_BULK_CABLE_OWNER?.()) &&
      batches.some((item) => item.batch_id === batchSelect.value) &&
      /^\d{15}$/.test(imei.value.trim()) && imei.checkValidity() &&
      brand.value.trim() && model.value && storage.value && color.value && hasBatteryHealth()
    );
  }

  function scheduleAutoSave() {
    window.clearTimeout(autoSaveTimer);
    if (!autoSaveEnabled()) return;
    if (!canAutoSave()) return;
    const epoch = autoSaveEpoch;
    autoSaveTimer = window.setTimeout(() => { if (epoch === autoSaveEpoch) saveImei(null, true); }, 650);
  }

  async function saveImei(event, automatic = false) {
    event?.preventDefault();
    window.clearTimeout(autoSaveTimer);
    if (saving) return;
    if(manualScanPending){setMessage('Wait for this IMEI check to finish before saving.');return;}
    if (!entryReady || !canEnter()) { setMessage("Entry permission is required to save an IMEI."); return; }
    if (automatic && (!autoSaveEnabled() || !canAutoSave())) return;
    const epoch = autoSaveEpoch;
    setMessage();
    const batch = batches.find((item) => item.batch_id === batchSelect.value);
    if (!batch) { setMessage("Select a supplier-code stock batch first."); return; }
    if (ipadMode()) {
      if (!automatic && [serialNumber,ipadName,storage,ipadColor,battery].every(field=>field.reportValidity())) await saveIpad(batch);
      return;
    }
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const scannedImei = imei.value.trim();
    if (!/^\d{15}$/.test(scannedImei)) { setMessage("IMEI must contain exactly 15 digits."); return; }
    if (savingImeis.has(scannedImei)) return;
    if (savedImeis.has(scannedImei)) { checkDuplicateImei(scannedImei, { force: true }).catch(() => {}); return; }
    if (!hasBatteryHealth()) { setMessage("Enter battery health 0–100, or select Not available for an Android phone."); return; }
    const unavailable = platform.value === "android" && batteryUnavailable.checked;
    const estimatedBattery = !unavailable && battery.dataset.estimated === "yes";
    const enteredBatteryHealth = unavailable ? null : Number(battery.value);
    const storageGb=storageValues.parse(storage.value);if(storageGb===null){setMessage('Select valid storage before saving.');return;}
    const receiptDetails = { p_batch_id: batch.batch_id, p_imei_1: scannedImei, p_model: model.value, p_storage_gb: storageGb, p_color: color.value, p_battery_health: unavailable ? null : Number(battery.value), p_brand: brand.value.trim(), p_platform: platform.value, p_battery_health_unavailable: unavailable };
    const cableDetails = { serial: serialNumber?.value.trim() || null, region: phoneRegion?.value.trim() || null };
    const liveDevice = boundIdentity;
    if (cableMirror && platform.value === "ios" && liveDevice?.identitySchemaVersion !== 2) {setMessage("Update the Greenloop cable reader for dual IMEI support, reconnect the iPhone, then save.");return;}
    receiptDetails.p_imei_2 = cableMirror && liveDevice?.imei === scannedImei && boundConnection === liveDevice.connectionId ? liveDevice.imei2 || null : null;
    receiptDetails.p_serial_number = cableDetails.serial;receiptDetails.p_specification_region = cableDetails.region;
    const controls = [...form.querySelectorAll("input, select, textarea, button")].map((control) => [control, control.disabled]);
    controls.forEach(([control]) => { control.disabled = true; });
    saving = true;
    savingImeis.add(scannedImei);
    setBusy(submit, true, automatic ? "Saving automatically..." : "Saving IMEI...");
    try {
    if (await checkDuplicateImei(scannedImei, { force: !automatic })) return;
    if (!canEnter() || batchSelect.value !== batch.batch_id || (automatic && (!autoSaveEnabled() || epoch !== autoSaveEpoch))) { setMessage("Not saved — Auto Save stopped or receipt/access changed."); return; }
    const { data, error } = await api().rpc("receive_stock_batch_imei_with_identity_v1", receiptDetails);
    if (error) { setMessage(window.GREENLOOP_SHOW_IMEI_SAVE_ERROR(error, scannedImei)); return; }
    savedImeis.add(scannedImei);
    window.dispatchEvent(new CustomEvent("greenloop:imei-entry-saved", { detail: { imei: scannedImei, batteryHealthEstimated: estimatedBattery, batteryHealth: enteredBatteryHealth } }));
    const result = data?.[0];

    setMessage(`IMEI saved. ${result?.entered_quantity || 0} of ${result?.planned_quantity || batch.planned_quantity} devices entered and sent to Initial QC.${estimatedBattery ? ` BH ${enteredBatteryHealth}% (Estimated).` : ""}`, "success");

    sessionStorage.setItem("greenloop-next-initial-qc-imei", scannedImei);
    imei.value = "";
    if (boundConnection) ignoredConnection = boundConnection;
    battery.value = "";
    batteryUnavailable.checked = false;
    if (serialNumber) serialNumber.value = "";
    if (phoneRegion) phoneRegion.value = "";
    imei.focus();
    if (Number(result?.remaining_quantity) === 0) showToast("This stock batch is complete. All IMEIs are in Initial QC.");
    await loadBatches(Number(result?.remaining_quantity) === 0 ? "" : batch.batch_id);
    } catch (error) { const saved=savedImeis.has(scannedImei);setMessage(saved ? "IMEI saved, but the remaining details or receipt could not refresh. Check IMEI Search before continuing." : /^IMEI check failed/.test(error?.message||"") ? error.message : window.GREENLOOP_SHOW_IMEI_SAVE_ERROR(error,scannedImei), saved ? "success" : "error"); }
    finally {
      saving = false;
      savingImeis.delete(scannedImei);
      setBusy(submit, false, "Saving IMEI...");
      controls.forEach(([control, disabled]) => { control.disabled = disabled; });
      syncDeviceKind();
      if (!detailPanel.hidden && !duplicateDialog?.open) imei.focus();
    }
  }

  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) throw new Error("Supabase authentication is not configured.");
    const { data: session } = await withTimeout(api().auth.getSession(), "Login check");
    if (!session.session) { window.location.replace("index.html"); return; }
    const { data: allowed, error } = await withTimeout(
      api().rpc("has_role", { required_roles: ["super_admin", "owner", "manager", "receiving", "rma"] }),
      "Permission check"
    );
    if (error) throw error;
    if (!allowed) throw new Error("Your account does not have IMEI Entry permission.");
    await window.GREENLOOP_ACCESS_READY;await window.GREENLOOP_STOCK?.ready();
    if (!window.GREENLOOP_PAGE_ACCESS) throw new Error("Your account does not have IMEI Entry permission.");
    const [masterResult, batchResult] = await Promise.allSettled([
      loadAllMaster(),
      loadBatches(requestedBatchId)
    ]);
    if (batchResult.status === "rejected") throw batchResult.reason;
    if (masterResult.status === "rejected") {
      setMessage(`Stock batches loaded, but dropdown options could not load: ${masterResult.reason?.message || "Unknown error"}`);
    }
    syncAutoSaveControl();
    entryReady = true;
    const connected = window.GREENLOOP_GET_CONNECTED_DEVICE?.();
    if (connected) applyConnectedDevice(connected);
    window.dispatchEvent(new Event("greenloop:entry-ready"));
  }

  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  batchSelect.addEventListener("change", updateBatchView);
  async function checkManualScan(){
    const value=imei.value.trim(),revision=manualScanRevision,batchId=batchSelect.value;
    if(!/^\d{15}$/.test(value)||manualScanPending||saving||!canEnter())return;
    manualScanPending=true;
    const current=()=>revision===manualScanRevision&&batchSelect.value===batchId&&imei.isConnected&&imei.value.trim()===value&&canEnter();
    try{
      const duplicate=await checkDuplicateImei(value,{force:true,scanInput:imei,scanCurrent:current,scanReset:()=>{imei.value='';imei.setCustomValidity('');window.clearTimeout(autoSaveTimer);}});
      if(!duplicate&&current()){manualScanVerified=revision;manualScanPending=false;scheduleAutoSave();}
    }catch{}finally{if(revision===manualScanRevision)manualScanPending=false;}
  }
  imei.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key==='Tab'&&/^\d{15}$/.test(imei.value.trim())&&manualScanVerified!==manualScanRevision){event.preventDefault();window.clearTimeout(duplicateTimer);void checkManualScan();}});
  imei.addEventListener("input", () => {
    manualScanRevision++;manualScanPending=false;
    cableMirror = false;
    imei.value = imei.value.replace(/\D/g, "");
    imei.setCustomValidity("");
    if (boundConnection && boundImei && imei.value !== boundImei) {
      ignoredConnection = boundConnection;
      boundConnection = "";
      boundImei = "";
      boundIdentity = null;
      clearPhoneFields();
      setMessage("IMEI changed. Enter the details for this phone before saving.");
    }
    window.clearTimeout(duplicateTimer);
    window.clearTimeout(autoSaveTimer);
    if (/^\d{15}$/.test(imei.value)) duplicateTimer = window.setTimeout(()=>void checkManualScan(),180);
  });
  for (const field of [model, storage, color, battery, serialNumber, phoneRegion]) field.addEventListener("input", () => { field.dataset.cableEdited = "yes"; });
  for (const field of [brand, model, storage, color]) field.addEventListener("change", scheduleAutoSave);
  platform.addEventListener("change", () => {
    window.clearTimeout(autoSaveTimer);
    autoSaveEpoch++;
    manualScanRevision++;
    manualScanPending=false;
    if (boundConnection) ignoredConnection = boundConnection;
    boundConnection = "";
    boundImei = "";
    boundIdentity = null;
    if (ipadMode() !== previousIpadMode) {
      imei.value = "";
      imei.setCustomValidity("");
      ipadName.value = "";
      ipadColor.value = "";
    }
    clearPhoneFields();
    if (ipadMode()) {
      applyConnectedIpad(window.GREENLOOP_GET_CONNECTED_IPAD?.());
      serialNumber.focus();
    }
  });
  serialNumber.addEventListener("keydown",event=>{
    if (ipadMode() && event.key==="Enter") {event.preventDefault();ipadName.focus();}
  });
  window.addEventListener("greenloop:ipad-serial",event=>applyConnectedIpad(event.detail));
  batteryUnavailable.addEventListener("change", () => { battery.dataset.cableEdited = "yes"; syncDeviceKind(); scheduleAutoSave(); });
  battery.addEventListener("input", () => { battery.dataset.estimated = ""; scheduleAutoSave(); });
  battery.addEventListener("change", scheduleAutoSave);
  battery.addEventListener("blur", scheduleAutoSave);
  battery.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !ipadMode()) {
      event.preventDefault();
      saveImei(null, false);
    }
  });
  document.querySelectorAll(".master-add").forEach((button) => button.addEventListener("click", () => addOption(button)));
  document.querySelectorAll(".master-remove").forEach((button) => button.addEventListener("click", () => removeOption(button)));
  form.addEventListener("submit", saveImei);
  autoSaveToggle?.addEventListener("change", () => {
    localStorage.setItem("greenloop-imei-auto-save", autoSaveToggle.checked ? "on" : "off");
    window.dispatchEvent(new Event("greenloop:imei-auto-save-changed"));
  });
  window.addEventListener("greenloop:device", (event) => {
    applyConnectedDevice(event.detail || {});
  });
  window.addEventListener("greenloop:device-reader-status", (event) => {
    const state = event.detail?.state;
    if (readerStatus && ["offline", "waiting", "reading", "serial_ready"].includes(state)) readerStatus.textContent = event.detail?.message || "Waiting for an unlocked phone";
    if (readerStatus && state === "ready" && !window.GREENLOOP_LAST_DEVICE?.imei) readerStatus.textContent = event.detail.message || "Cable reader ready — connect a phone";
  });
  document.querySelector("#retry-device-reader")?.addEventListener("click", () => window.dispatchEvent(new Event("greenloop:retry-device")));
  duplicateClose?.addEventListener("click", closeDuplicateDialog);
  initialize().catch((error) => {
    batchSelect.disabled = false;
    if (batchSelect.options[0]?.textContent === "Loading stock batches...") {
      batchSelect.replaceChildren(new Option("Stock batches could not be loaded", ""));
    }
    permissionMessage.textContent = error.message || "IMEI Entry could not be loaded.";
    permissionMessage.hidden = false;
  });
})();
