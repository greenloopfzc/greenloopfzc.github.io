(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const storageValues=window.GREENLOOP_STORAGE;
  let client;

  function api() {
    if (!client) client = window.GREENLOOP_GET_CLIENT();
    return client;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;"
    })[character]);
  }

  function optionsHtml(select, selectedValue = "") {
    const values = [...select.options].filter((option) => option.value);
    const chosen = String(selectedValue ?? "");
    return `<option value="">Select</option>${values.map((option) => `<option value="${escapeHtml(option.value)}"${String(option.value) === chosen ? " selected" : ""}>${escapeHtml(option.text)}</option>`).join("")}`;
  }

  function autoSaveEnabled() { return localStorage.getItem("greenloop-imei-auto-save") === "on"; }

  const ENTRY_PAGE_SIZE = 50;
  function makeSlots(batch) {
    const total = Math.min(ENTRY_PAGE_SIZE, Math.max(0, Math.floor(Number(batch.remaining_quantity) || 0)));
    const slots = [];
    for (const line of Array.isArray(batch.planned_lines) ? batch.planned_lines : []) {
      const count = Math.min(total - slots.length, Math.max(0, Math.floor(Number(line.remaining_quantity) || 0)));
      for (let i = 0; i < count; i++) slots.push({ model: line.model || "", storage: line.storage_gb || "", color: line.color || "" });
      if (slots.length === total) break;
    }
    while (slots.length < total) slots.push({ model: "", storage: "", color: "" });
    return slots;
  }

  async function initialiseBatchEntry() {
    const batchSelect = document.querySelector("#stock-batch");
    const originalPanel = document.querySelector("#imei-detail-panel");
    const deviceKind = document.querySelector("#device-platform");
    const ipadMode = () => deviceKind?.value === "ipad_wifi";
    const modelMaster = document.querySelector("#model");
    const storageMaster = document.querySelector("#storage-gb");
    const colorMaster = document.querySelector("#color");
    if (!batchSelect || !originalPanel || !modelMaster || !storageMaster || !colorMaster) return;

    const panel = document.createElement("section");
    panel.id = "batch-entry-panel";
    panel.className = "form-panel batch-entry-panel";
    panel.hidden = true;
    originalPanel.insertAdjacentElement("afterend", panel);

    const label = document.createElement("div");
    label.className = "single-entry-heading";
    label.textContent = "Single IMEI entry and dropdown management";
    panel.insertAdjacentElement("beforebegin", label);
    label.hidden = true;

    let currentBatch;
    let slots = [];
    let loadVersion = 0;
    let pageLoading = false, pasteLoading = false;
    const pastedByBatch = new Map(), savedOnPage = new Set();
    const pendingPaste = () => {
      const id = String(currentBatch?.batch_id || "");
      if (!pastedByBatch.has(id)) pastedByBatch.set(id, []);
      return pastedByBatch.get(id);
    };
    const entryRows = () => [...panel.querySelectorAll("tbody tr")];
    const hasDraft = () => entryRows().some(row => row.dataset.saved !== "yes" &&
      (row.querySelector(".batch-row-imei").value.trim() || row.querySelector(".batch-row-battery").value !== "" || row.dataset.cableConnectionId));
    function syncEntryPage(message = "") {
      const next = panel.querySelector('[data-entry-next]'), status = panel.querySelector('[data-entry-page-status]');
      if (!next || !currentBatch) return;
      const remaining = Math.max(0, Number(currentBatch.remaining_quantity) - savedOnPage.size);
      const queued = pendingPaste().length;
      status.textContent = message || `${remaining} phones remaining in this receipt${queued ? ` · ${queued} pasted IMEIs queued` : ""}. Up to 50 lines at a time.`;
      next.disabled = !canEnter() || String(currentBatch.batch_id) !== batchSelect.value || pasteLoading || entryRows().some(row => row.dataset.busy === "yes") || hasDraft() || remaining === 0 || (!savedOnPage.size && !queued);
      next.hidden = Number(currentBatch.remaining_quantity) <= ENTRY_PAGE_SIZE && !queued && !savedOnPage.size;
    }
    async function nextEntryPage() {
      if (!canEnter() || String(currentBatch?.batch_id) !== batchSelect.value || pasteLoading || entryRows().some(row => row.dataset.busy === "yes") || hasDraft()) {
        syncEntryPage("Save or clear the unfinished IMEI lines before opening the next 50 lines."); return;
      }
      if (!savedOnPage.size && !pendingPaste().length) return;
      const id = String(currentBatch.batch_id);
      if (await loadSelectedBatch(true) && String(currentBatch?.batch_id) === id && pendingPaste().length) {
        try { await loadPastedImeis([], {isCurrent: () => batchSelect.value === id && canEnter()}); }
        catch (error) { syncEntryPage(error.message || "Queued IMEIs could not load. Retry Next 50 lines."); }
      }
    }
    const scanVersions=new WeakMap();
    function checkManualRow(input){
      const row=input.closest('tr'),value=input.value.trim(),version=scanVersions.get(input),batchId=currentBatch?.batch_id;
      if(!/^\d{15}$/.test(value)||row.dataset.scanChecking==='yes'||row.dataset.saved==='yes'||!canEnter())return;
      const current=()=>panel.contains(row)&&scanVersions.get(input)===version&&input.value.trim()===value&&currentBatch?.batch_id===batchId&&batchSelect.value===String(batchId)&&canEnter();
      const reset=()=>{input.value='';input.setCustomValidity('');setRowStatus(row,'Scan next IMEI');syncEntryPage();};
      const duplicate=entryRows().some(other=>other!==row&&other.querySelector('.batch-row-imei').value.trim()===value);
      if(duplicate){void window.GREENLOOP_SCAN_READY.notice({input,imei:value,reset,isCurrent:current,allowed:canEnter,message:'This IMEI is already in this entry tray.'});return;}
      row.dataset.scanChecking='yes';
      Promise.resolve(window.GREENLOOP_CHECK_IMEI_DUPLICATE(value,{force:true,scanInput:input,scanReset:reset,scanCurrent:current})).then(duplicate=>{
        if(!current()||duplicate)return;
        row.dataset.scanChecking='';scheduleRowSave(row);
        window.GREENLOOP_SCAN_READY.advance(input,()=>{const next=row.nextElementSibling?.querySelector('.batch-row-imei:not(:disabled)');(next||row.querySelector('.batch-row-battery:not(:disabled)'))?.focus();},canEnter);
      }).catch(()=>{if(current())setRowStatus(row,'IMEI check failed - see popup','is-error');})
      .finally(()=>{if(scanVersions.get(input)===version)row.dataset.scanChecking='';});
    }
    let autoSaveEpoch = 0;
    let autoSaveRunning = false;
    let cablePageAttempt;
    let cableCaptureStopped = false;
    const autoSaveQueue = [];
    const queuedRows = new Set();
    const canEnter = () => !ipadMode() && !pageLoading && window.GREENLOOP_PAGE_ACCESS?.canEdit === true && (!window.GREENLOOP_CAN || window.GREENLOOP_CAN("entry", "imei_entry"));
    const cableContext = () => !cableCaptureStopped && !document.hidden && canEnter() && !panel.hidden && !pasteLoading &&
      currentBatch && batchSelect.value === String(currentBatch.batch_id)
      ? [currentBatch.batch_id,loadVersion,autoSaveEpoch].join(":") : "";
    window.GREENLOOP_BATCH_CABLE_CONTEXT = cableContext;
    window.GREENLOOP_BATCH_CABLE_RECEIVE = (phone, context) => {
      if (!context || context !== cableContext()) return false;
      return applyCableDevice(phone, true);
    };
    window.GREENLOOP_BATCH_CABLE_STATUS = (count, issues, warning) => {
      const status = panel.querySelector("[data-cable-batch-status]");
      if (!status || !cableContext()) return;
      status.hidden = !count && !warning;
      const message = [count ? count + " USB connected" : "",
        count && !autoSaveEnabled() ? "Auto Save off — review and save each line" : "",
        warning, ...issues].filter(Boolean).join(" · ");
      if (status.textContent !== message) status.textContent = message;
      status.classList.toggle("is-error",Boolean(issues.length || warning));
    };
    function cancelAutoSaves() {
      autoSaveEpoch += 1;
      autoSaveQueue.length = 0; queuedRows.clear();
      panel.querySelectorAll("tbody tr").forEach(row => window.clearTimeout(row._autoSaveTimer));
    }
    async function drainAutoSaves() {
      if (autoSaveRunning) return;
      autoSaveRunning = true;
      try {
        while (autoSaveQueue.length) {
          const { row, epoch } = autoSaveQueue.shift(); queuedRows.delete(row);
          if (epoch !== autoSaveEpoch || !autoSaveEnabled() || !panel.contains(row)) continue;
          if (performance.now() < row._autoSaveDue) { scheduleRowSave(row); continue; }
          await saveRow(row, true, epoch);
        }
      } finally { autoSaveRunning = false; }
    }
    const savedImeis = window.GREENLOOP_SAVED_ENTRY_IMEIS ||= new Set();
    const savingImeis = window.GREENLOOP_SAVING_ENTRY_IMEIS ||= new Set();
    window.GREENLOOP_BULK_CABLE_OWNER = () => Boolean(currentBatch && !panel.hidden);
    // Shared on the page so a late cable-reader update can never claim another row.
    const cableRows = window.GREENLOOP_CABLE_BATCH_ROWS || (window.GREENLOOP_CABLE_BATCH_ROWS = new Map());
    const ignoredConnections = new Set();

    function setRowStatus(row, text, state = "") {
      const status = row.querySelector(".batch-row-status");
      status.textContent = text;
      status.className = `batch-row-status${state ? ` ${state}` : ""}`;
      syncEntryPage();
    }
    function syncRowKind(row) {
      const android = row.querySelector(".batch-row-platform").value === "android";
      const brand = row.querySelector(".batch-row-brand");
      const unavailable = row.querySelector(".batch-row-battery-unavailable");
      const battery = row.querySelector(".batch-row-battery");
      brand.readOnly = !android;
      if (!android) { brand.value = "Apple"; unavailable.checked = false; }
      else if (brand.value === "Apple") brand.value = "";
      unavailable.closest("label").hidden = !android;
      battery.disabled = android && unavailable.checked;
      if (battery.disabled) { battery.value = ""; battery.dataset.estimated = ""; }
    }
    function rowComplete(row) {
      const battery = row.querySelector(".batch-row-battery");
      const unavailable = row.querySelector(".batch-row-platform").value === "android" && row.querySelector(".batch-row-battery-unavailable").checked;
      return /^\d{15}$/.test(row.querySelector(".batch-row-imei").value.trim()) && row.querySelector(".batch-row-imei").checkValidity() && [".batch-row-brand", ".batch-row-model", ".batch-row-storage", ".batch-row-color"].every((selector) => row.querySelector(selector).value.trim()) && (unavailable || battery.value !== "" && Number.isInteger(Number(battery.value)) && Number(battery.value) >= 0 && Number(battery.value) <= 100);
    }
    function scheduleRowSave(row) {
      window.clearTimeout(row._autoSaveTimer);
      if (row.dataset.busy === "yes" || row.dataset.saved === "yes" || row.dataset.scanChecking === "yes" ||
          row.dataset.cableAutoBlocked === "yes" || (row.dataset.batchCable === "yes" && !cableContext()) || !canEnter()) return;
      if (!autoSaveEnabled()) {
        if (row.dataset.batchCable === "yes") setRowStatus(row, rowComplete(row)
          ? "Phone loaded — review and save"
          : "Phone loaded — complete missing fields");
        return;
      }
      const estimated = row.querySelector(".batch-row-battery").dataset.estimated === "yes";
      if (!rowComplete(row)) {
        const missing = [];
        if (!/^\d{15}$/.test(row.querySelector(".batch-row-imei").value.trim())) missing.push("15-digit IMEI");
        for (const [key, title] of [["brand","Brand"],["model","Model"],["storage","GB"],["color","Color"]]) if (!row.querySelector(".batch-row-" + key).value.trim()) missing.push(title);
        if (!missing.length && !rowComplete(row)) missing.push("valid Battery Health");
        setRowStatus(row, "Auto Save: " + (missing.length ? missing.join(", ") : "check IMEI"), row.dataset.batchCable === "yes" ? "is-error" : "");
        return;
      }
      setRowStatus(row, estimated ? "Ready for Auto Save — Estimated BH" : "Ready for Auto Save");
      row._autoSaveDue = performance.now() + 650;
      const epoch = autoSaveEpoch;
      row._autoSaveTimer = window.setTimeout(() => {
        if (epoch !== autoSaveEpoch || !autoSaveEnabled() || queuedRows.has(row)) return;
        queuedRows.add(row); autoSaveQueue.push({ row, epoch }); void drainAutoSaves();
      }, 650);
    }
    function syncBulkAutoSave() {
      cancelAutoSaves();
      const toggle = panel.querySelector(".batch-auto-save-toggle");
      if (toggle) { toggle.checked = autoSaveEnabled(); toggle.closest("label").querySelector("strong").textContent = toggle.checked ? "ON" : "OFF"; }
      panel.querySelectorAll("tbody tr").forEach(row => {
        if (autoSaveEnabled() || row.dataset.batchCable === "yes") scheduleRowSave(row);
        else if (row.dataset.saved !== "yes" && row.dataset.busy !== "yes" && !row.querySelector(".batch-row-status").classList.contains("is-error")) setRowStatus(row, "Waiting — Save manually");
      });
    }
    window.addEventListener("greenloop:imei-auto-save-changed", syncBulkAutoSave);

    async function reloadOptionGroup(group, preferredValue = "", preferredRow = null) {
      const masterByGroup = { model: modelMaster, storage_gb: storageMaster, color: colorMaster };
      const classByGroup = { model: ".batch-row-model", storage_gb: ".batch-row-storage", color: ".batch-row-color" };
      const master = masterByGroup[group];
      const rowSelects = [...panel.querySelectorAll(classByGroup[group])];
      const preserved = rowSelects.map((select) => select.value);
      const { data, error } = await api().rpc("get_imei_entry_choices_v1", { p_option_group: group });
      if (error) throw error;
      const items = [...(data || [])];if(group==="storage_gb")items.sort((a,b)=>storageValues.compare(a.option_value,b.option_value));
      const fill = (select, chosen) => {
        select.replaceChildren(new Option("Select", ""));
        items.forEach((item) => {
          const gb=group==="storage_gb"?storageValues.parse(item.option_value):null;if(group==="storage_gb"&&gb===null)return;
          const option = new Option(group==="storage_gb"?storageValues.label(gb):item.option_value,group==="storage_gb"?String(gb):item.option_value);
          option.dataset.optionId = item.id;
          select.add(option);
        });
        const value=group==="storage_gb"?String(storageValues.parse(chosen)||""):String(chosen||"");
        if ([...select.options].some((option) => option.value === value)) select.value = value;
      };
      fill(master, preferredValue || master.value);
      rowSelects.forEach((select, index) => fill(select, select.closest("tr") === preferredRow ? preferredValue : preserved[index]));
    }

    async function addRowOption(button) {
      const group = button.dataset.optionGroup;
      const value = window.prompt(`Enter the new ${group.replaceAll("_", " ")}:`);
      if (!value?.trim()) return;
      const gb=group==="storage_gb"?storageValues.parse(value):null;if(group==="storage_gb"&&gb===null){window.alert("Enter valid storage, for example 128 GB, 1 TB or 2 TB.");return;}
      const { data, error } = await api().rpc("add_entry_option", { p_option_group: group, p_option_value: group==="storage_gb"?String(gb):value.trim() });
      if (error) { window.alert(error.message || "The option could not be added."); return; }
      await reloadOptionGroup(group, data?.[0]?.saved_value || value.trim(), button.closest("tr"));
    }

    async function removeRowOption(button) {
      const group = button.dataset.optionGroup;
      const select = button.closest(".batch-option-control").querySelector("select");
      if (!select.value) { window.alert("Select an option first."); return; }
      const { data, error: loadError } = await api().rpc("get_imei_entry_choices_v1", { p_option_group: group });
      if (loadError) { window.alert(loadError.message); return; }
      const item = (data || []).find((entry) => String(entry.option_value).trim().toLocaleLowerCase() === String(select.value).trim().toLocaleLowerCase());
      if (!item) { window.alert("This option could not be found."); return; }
      const code = window.prompt("Enter deletion code to remove this option:");
      if (code === null) return;
      const { error } = await api().rpc("delete_entry_option", { p_option_id: item.id, p_deletion_code: code });
      if (error) { window.alert(error.message || "The option could not be removed."); return; }
      await reloadOptionGroup(group);
    }

    function fillBlankSelectionsFromPreviousRow() {
      [".batch-row-model", ".batch-row-storage", ".batch-row-color"].forEach((selector) => {
        const templateValue = panel.querySelector(`tbody tr:first-child ${selector}`)?.value || "";
        panel.querySelectorAll(selector).forEach((select) => {
          if (!select.value && templateValue) select.value = templateValue;
        });
      });
    }

    function continueSelectionToFollowingRows(sourceSelect) {
      const sourceRow = sourceSelect.closest("tr");
      const templateRow = panel.querySelector("tbody tr:first-child");
      // Only line 1 is the template. A correction on line 2 or later belongs
      // to that phone only and must never overwrite the phones below it.
      if (!sourceRow || sourceRow !== templateRow) return;
      const selector = sourceSelect.classList.contains("batch-row-model")
        ? ".batch-row-model"
        : sourceSelect.classList.contains("batch-row-storage")
          ? ".batch-row-storage"
          : ".batch-row-color";
      let nextRow = sourceRow.nextElementSibling;

      while (nextRow) {
        const nextSelect = nextRow.querySelector(selector);
        if (!nextSelect) break;
        if (!nextRow.dataset.cableConnectionId && nextSelect.dataset.manuallyChanged !== "yes" && nextRow.dataset.saved !== "yes") nextSelect.value = sourceSelect.value;
        nextRow = nextRow.nextElementSibling;
      }
    }

    function renderRows() {
      cancelAutoSaves();
      if (!currentBatch) {
        panel.hidden = true;
        label.hidden = true;
        return;
      }
      panel.hidden = false;
      label.hidden = false;
      panel.innerHTML = `
        <div class="form-panel-heading batch-entry-heading">
          <span class="section-number">02</span>
          <div><h2>Bulk IMEI entry</h2><p>Up to 50 editable lines are opened at a time. Save these phones, then open the next set.</p></div>
          <label class="auto-save-control"><input class="batch-auto-save-toggle" type="checkbox"${autoSaveEnabled() ? " checked" : ""}><span>Auto Save</span><strong>${autoSaveEnabled() ? "ON" : "OFF"}</strong></label>
          <span class="batch-entry-count">${slots.length} lines</span>
        </div>
        <p class="batch-cable-status" data-cable-batch-status role="status" hidden></p>
        <div class="batch-entry-pages"><small data-entry-page-status role="status"></small><button type="button" class="secondary-button" data-entry-next data-capability="entry" disabled>Next 50 lines</button></div>
        <div class="batch-table-scroll">
          <table class="batch-entry-table">
            <thead><tr><th>#</th><th>IMEI</th><th>Phone type / Brand</th><th>Model</th><th>GB</th><th>Color</th><th>Battery Health</th><th>Save</th><th>Status</th></tr></thead>
            <tbody>${slots.map((slot, index) => `
              <tr data-index="${index}">
                <td>${index + 1}</td>
                <td><input class="batch-row-imei" inputmode="numeric" autocomplete="off" maxlength="15" placeholder="Scan IMEI"></td>
                <td class="batch-row-kind"><select class="batch-row-platform" aria-label="Phone type, line ${index + 1}"><option value="ios">iPhone (iOS)</option><option value="android">Android</option></select><input class="batch-row-brand" aria-label="Brand, line ${index + 1}" value="Apple" list="device-brands" maxlength="80" readonly></td>
                <td><div class="batch-option-control"><select class="batch-row-model">${optionsHtml(modelMaster, slot.model)}</select><button type="button" class="batch-option-add" data-option-group="model">+</button><button type="button" class="batch-option-remove" data-option-group="model">−</button></div></td>
                <td><div class="batch-option-control"><select class="batch-row-storage">${optionsHtml(storageMaster, String(slot.storage || ""))}</select><button type="button" class="batch-option-add" data-option-group="storage_gb">+</button><button type="button" class="batch-option-remove" data-option-group="storage_gb">−</button></div></td>
                <td><div class="batch-option-control"><select class="batch-row-color">${optionsHtml(colorMaster, slot.color)}</select><button type="button" class="batch-option-add" data-option-group="color">+</button><button type="button" class="batch-option-remove" data-option-group="color">−</button></div></td>
                <td class="batch-row-battery-cell"><input class="batch-row-battery" type="number" min="0" max="100" inputmode="numeric" placeholder="BH %"><label class="entry-battery-unavailable" hidden><input class="batch-row-battery-unavailable" type="checkbox"> Not available</label></td>
                <td><button class="batch-save-button" type="button">Save</button></td>
                <td class="batch-row-status">Waiting</td>
              </tr>`).join("")}</tbody>
          </table>
        </div>
        <p class="batch-entry-help">Line 1 sets the default Model, GB and Color for the remaining lines. Any change on line 2 or later applies only to that phone. IMEI and Battery Health always remain blank for each phone.</p>`;

      panel.querySelector("[data-entry-next]").addEventListener("click", nextEntryPage);
      for (const [key,row] of cableRows) if (!panel.contains(row)) cableRows.delete(key);
      fillBlankSelectionsFromPreviousRow();

      panel.querySelectorAll(".batch-row-model, .batch-row-storage, .batch-row-color").forEach((select) => {
        select.addEventListener("change", () => {
          select.dataset.manuallyChanged = "yes";
          select.dataset.cableEdited = "yes";
          continueSelectionToFollowingRows(select);
          panel.querySelectorAll("tbody tr").forEach(scheduleRowSave);
        });
      });

      panel.querySelectorAll(".batch-row-imei").forEach((input) => input.addEventListener("input", () => {
        input.value = input.value.replace(/\D/g, "");
        input.setCustomValidity("");
        const row = input.closest("tr");
        if (row.dataset.cableImei && row.dataset.cableImei !== input.value) {
          ignoredConnections.add(row.dataset.cableConnectionId);
          cableRows.delete(`${currentBatch.batch_id}:${row.dataset.cableConnectionId}`);
          row.dataset.cableConnectionId = "";
          row.dataset.cableImei = "";
          delete row.dataset.batchCable;
          delete row.dataset.cableAutoBlocked;
          row.dataset.serialNumber = ""; row.dataset.imei2 = ""; row.dataset.identitySchemaVersion = "";
          row.dataset.phoneRegion = "";
          row.querySelectorAll(".batch-row-model, .batch-row-storage, .batch-row-color, .batch-row-battery").forEach((field) => { field.value = ""; });
          row.querySelector(".batch-row-battery-unavailable").checked = false;
          syncRowKind(row);
        }
        scanVersions.set(input,(scanVersions.get(input)||0)+1);row.dataset.scanChecking='';
        if(input.value.length===15)checkManualRow(input);

      }));
      panel.querySelectorAll('.batch-row-imei').forEach(input=>input.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key==='Tab'&&input.closest('tr').dataset.scanChecking==='yes'){event.preventDefault();checkManualRow(input);}}));
      panel.querySelectorAll(".batch-row-platform, .batch-row-brand, .batch-row-battery-unavailable").forEach((input) => input.addEventListener("change", () => {
        const row = input.closest("tr");
        if (input.classList.contains("batch-row-platform")) {
          if (row.dataset.cableConnectionId) ignoredConnections.add(row.dataset.cableConnectionId);
          row.dataset.cableConnectionId = ""; row.dataset.cableImei = ""; row.dataset.serialNumber = ""; row.dataset.imei2 = ""; row.dataset.identitySchemaVersion = ""; row.dataset.phoneRegion = "";
          delete row.dataset.batchCable;
          delete row.dataset.cableAutoBlocked;
          row.querySelectorAll(".batch-row-model, .batch-row-storage, .batch-row-color, .batch-row-battery").forEach((field) => { field.value = ""; });
        }
        syncRowKind(row); scheduleRowSave(row);
      }));
      panel.querySelectorAll(".batch-option-add").forEach((button) => button.addEventListener("click", () => addRowOption(button)));
      panel.querySelectorAll(".batch-option-remove").forEach((button) => button.addEventListener("click", () => removeRowOption(button)));
      panel.querySelectorAll(".batch-save-button").forEach((button) => button.addEventListener("click", () => saveRow(button.closest("tr"))));
      panel.querySelectorAll(".batch-row-battery").forEach((input) => {
        input.addEventListener("input", () => { input.dataset.estimated = ""; input.dataset.cableEdited = "yes"; scheduleRowSave(input.closest("tr")); });
        input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); saveRow(input.closest("tr")); } });
        input.addEventListener("change", () => {
          const row = input.closest("tr");
          scheduleRowSave(row);
        });
      });
      panel.querySelector(".batch-auto-save-toggle")?.addEventListener("change", (event) => {
        localStorage.setItem("greenloop-imei-auto-save", event.target.checked ? "on" : "off");
        window.dispatchEvent(new Event("greenloop:imei-auto-save-changed"));
      });
      syncBulkAutoSave();
      syncEntryPage();
      if (!ipadMode()) panel.querySelector(".batch-row-imei")?.focus();
    }

    async function saveRow(row, automatic = false, epoch = autoSaveEpoch) {
      if (pasteLoading) return;
      if (!row || row.dataset.busy === "yes" || row.dataset.saved === "yes" || row.dataset.scanChecking === "yes") return;
      if (!canEnter()) { setRowStatus(row, "Entry permission is required", "is-error"); return; }
      if (automatic && (epoch !== autoSaveEpoch || !autoSaveEnabled() || !rowComplete(row))) return;
      if (!currentBatch || String(currentBatch.batch_id) !== batchSelect.value || !panel.contains(row)) {
        setRowStatus(row, "Wait for the selected supplier batch to load", "is-error"); return;
      }
      const imei = row.querySelector(".batch-row-imei").value.trim();
      const model = row.querySelector(".batch-row-model").value;
      const storage = row.querySelector(".batch-row-storage").value;
      const color = row.querySelector(".batch-row-color").value;
      const battery = row.querySelector(".batch-row-battery").value;
      const platform = row.querySelector(".batch-row-platform").value;
      const silentCableSave = automatic && row.dataset.batchCable === "yes";
      if (silentCableSave && !cableContext()) return;
      const brand = row.querySelector(".batch-row-brand").value.trim();
      const unavailable = platform === "android" && row.querySelector(".batch-row-battery-unavailable").checked;
      const estimatedBattery = !unavailable && row.querySelector(".batch-row-battery").dataset.estimated === "yes";
      const button = row.querySelector(".batch-save-button");
      if (!/^\d{15}$/.test(imei)) { setRowStatus(row, "IMEI must be 15 digits", "is-error"); row.querySelector(".batch-row-imei").focus(); return; }
      if (!row.querySelector(".batch-row-imei").checkValidity()) { setRowStatus(row, "Phone IMEI differs from the entered IMEI — review this line", "is-error"); return; }
      if (!brand || !model || !storage || !color) { setRowStatus(row, "Enter Brand, Model, GB and Color", "is-error"); return; }
      if (!unavailable && (battery === "" || !Number.isInteger(Number(battery)) || Number(battery) < 0 || Number(battery) > 100)) { setRowStatus(row, "Enter BH 0–100, or select Not available for Android", "is-error"); return; }
      const storageGb=storageValues.parse(storage);if(storageGb===null){setRowStatus(row,"Select valid storage before saving","is-error");return;}
      row.dataset.busy = "yes";
      if (savedImeis.has(imei) || savingImeis.has(imei)) {
        row.dataset.busy = "";
        if (savedImeis.has(imei)) window.GREENLOOP_CHECK_IMEI_DUPLICATE?.(imei, { force: !automatic }).catch(() => {});
        return;
      }
      savingImeis.add(imei);
      const batchId = currentBatch.batch_id;
      const editableControls = [...row.querySelectorAll("input, select, button")].map((control) => [control, control.disabled]);
      editableControls.forEach(([control]) => { control.disabled = true; });
      button.disabled = true;
      setRowStatus(row, "Saving...", "is-saving");
      try {
      if (row.dataset.cableConnectionId && platform === "ios" && row.dataset.identitySchemaVersion !== "2") {setRowStatus(row,"Update the Greenloop cable reader for dual IMEI support, reconnect, then save.","is-error");return;}
      if (typeof window.GREENLOOP_CHECK_IMEI_DUPLICATE !== "function") throw new Error("IMEI check is not ready. Refresh the page before saving.");
      if (await window.GREENLOOP_CHECK_IMEI_DUPLICATE(imei, { force: !automatic, show: !silentCableSave })) {
        if (silentCableSave) row.dataset.cableAutoBlocked = "yes";
        setRowStatus(row, silentCableSave ? "Duplicate IMEI" : "Duplicate IMEI — see popup", "is-error");
        return;
      }
      // Duplicate checking can wait on the network; recheck the selected receipt and permission before writing.
      if (!canEnter() || !panel.contains(row) || batchSelect.value !== String(batchId) || String(currentBatch?.batch_id) !== String(batchId) || (automatic && (!autoSaveEnabled() || epoch !== autoSaveEpoch)) || (silentCableSave && !cableContext())) {
        setRowStatus(row, "Not saved — Auto Save stopped or receipt/access changed"); return;
      }
      const { error } = await api().rpc("receive_stock_batch_imei_with_identity_v1", {
        p_batch_id: batchId,
        p_imei_1: imei,
        p_imei_2: row.dataset.cableConnectionId && row.dataset.cableImei === imei ? row.dataset.imei2 || null : null,
        p_serial_number: row.dataset.cableConnectionId && row.dataset.cableImei === imei ? row.dataset.serialNumber || null : null,
        p_specification_region: row.dataset.cableConnectionId && row.dataset.cableImei === imei ? row.dataset.phoneRegion || null : null,
        p_model: model,
        p_storage_gb: storageGb,
        p_color: color,
        p_battery_health: unavailable ? null : Number(battery),
        p_brand: brand, p_platform: platform, p_battery_health_unavailable: unavailable
      });
      row.dataset.busy = "";
      if (error) {
        if (silentCableSave) row.dataset.cableAutoBlocked = "yes";
        button.disabled = false;
        setRowStatus(row, silentCableSave ? cableSaveError(error) : window.GREENLOOP_SHOW_IMEI_SAVE_ERROR?.(error, imei) || "Could not save - please retry", "is-error");
        return;
      }
      row.dataset.saved = "yes";
      savedOnPage.add(imei);
      savedImeis.add(imei);
      row.classList.add("batch-saved-row");
      row.querySelectorAll("input, select").forEach((control) => { control.disabled = true; });
      button.textContent = "Saved";
      setRowStatus(row, estimatedBattery ? `Sent to Initial QC — BH ${battery}% (Estimated)` : "Sent to Initial QC", "is-saved");

      const nextRow = row.nextElementSibling;
      const nextControl = nextRow?.querySelector(".batch-row-imei:not(:disabled)") || panel.querySelector("tr:not(.batch-saved-row) .batch-row-battery:not(:disabled)");
      if (!silentCableSave) nextControl?.focus();
      } catch (error) {
        if (silentCableSave) row.dataset.cableAutoBlocked = "yes";
        setRowStatus(row, silentCableSave ? cableSaveError(error) : row.dataset.saved === "yes" ? `IMEI saved; details need checking: ${error.message}` : /^IMEI check failed/.test(error?.message||"") ? error.message : window.GREENLOOP_SHOW_IMEI_SAVE_ERROR?.(error,imei) || error.message || "Could not save", "is-error");
      }
      finally {
        row.dataset.busy = "";
        savingImeis.delete(imei);
        if (row.dataset.saved !== "yes") editableControls.forEach(([control, disabled]) => { control.disabled = disabled; });
        button.disabled = row.dataset.saved === "yes";
        syncEntryPage();
      }
    }

    function cableSaveError(error) {
      const message = error?.message || "Could not save";
      if (/^IMEI check failed/i.test(message)) return "IMEI check failed — not saved";
      if (/network|failed to fetch|timed?\s*out|timeout|connection (?:lost|interrupted)/i.test(message)) {
        return "Save not confirmed — check IMEI Search";
      }
      return message;
    }

    function applyCachedSinglePhone() {
      if (!cableContext()) applyCableDevice(window.GREENLOOP_GET_CONNECTED_DEVICE?.());
    }

    async function loadSelectedBatch(force = false) {
      const version = ++loadVersion, selectedId = batchSelect.value;
      if (!selectedId) { currentBatch = undefined; slots = []; savedOnPage.clear(); renderRows(); return false; }
      if (String(currentBatch?.batch_id) === selectedId && force !== true) { applyCachedSinglePhone(); return true; }
      const controls = force === true ? [...panel.querySelectorAll("input,select,button"), batchSelect].map(e => [e,e.disabled]) : [];
      if (force === true) { pageLoading = true; cancelAutoSaves(); controls.forEach(([e]) => e.disabled = true); }
      let refreshed = false, pageLoadError = "";
      try {
        let { data, error } = await api().rpc("get_open_stock_entry_batches_with_lines");
        if (error) ({ data, error } = await api().rpc("get_open_stock_entry_batches"));
        if (version !== loadVersion || batchSelect.value !== selectedId) return false;
        if (error) throw error;
        currentBatch = (data || []).find(batch => String(batch.batch_id) === selectedId);
        savedOnPage.clear(); slots = currentBatch ? makeSlots(currentBatch) : [];
        renderRows(); refreshed = true;
        return true;
      } catch (error) {
        if (version === loadVersion) {
          if (force === true) pageLoadError = `Could not load the next lines: ${error.message}. Saved entries are preserved; retry Next 50 lines.`;
          else { panel.hidden = false; panel.textContent = `Could not load phone lines: ${error.message}`; }
        }
        return false;
      } finally {
        if (force === true) { pageLoading = false; controls.forEach(([e,disabled]) => {if(e.isConnected)e.disabled = disabled;}); }
        syncEntryPage(pageLoadError);
        if (refreshed) applyCachedSinglePhone();
      }
    }

    batchSelect.addEventListener("change", event => {
      if (currentBatch && batchSelect.value !== String(currentBatch.batch_id) &&
        (hasDraft() || pageLoading || pasteLoading || entryRows().some(row => row.dataset.busy === "yes"))) {
        cancelAutoSaves();batchSelect.value = String(currentBatch.batch_id);event.stopImmediatePropagation();
        syncEntryPage("Save or clear unfinished phone entries before changing the receipt.");
      }
    }, true);
    batchSelect.addEventListener("change", () => { cancelAutoSaves(); window.setTimeout(loadSelectedBatch, 80); });
    deviceKind?.addEventListener("change", () => { cancelAutoSaves(); syncEntryPage(); });
    new MutationObserver(() => {
      if (batchSelect.value && !currentBatch) window.setTimeout(loadSelectedBatch, 80);
    }).observe(batchSelect, { childList: true });
    if (batchSelect.value) window.setTimeout(loadSelectedBatch, 250);

    async function loadPastedImeis(imeis, options) {
      if (!currentBatch || String(currentBatch.batch_id) !== batchSelect.value) throw Error('Choose a stock batch and wait for its entry lines before pasting IMEIs.');
      if (!canEnter() || pasteLoading || entryRows().some(row => row.dataset.busy === 'yes')) throw Error('Wait for the current save or load to finish.');
      const batchId = String(currentBatch.batch_id), version = loadVersion, queue = pendingPaste();
      const occupied = new Set(entryRows().map(row => row.querySelector('.batch-row-imei').value).filter(Boolean));
      queue.forEach(imei => occupied.add(imei));
      const accepted = [], issues = [];
      for (const imei of imeis) { if (occupied.has(imei)) issues.push(imei+' — already in this tray or its queue'); else { accepted.push(imei); occupied.add(imei); } }
      const outstanding = entryRows().filter(row => row.dataset.saved !== 'yes' && row.querySelector('.batch-row-imei').value).length;
      if (outstanding + queue.length + accepted.length > Math.max(0, Number(currentBatch.remaining_quantity) - savedOnPage.size)) throw Error('The pasted list exceeds this receipt remaining quantity. No new IMEIs from this paste were added.');
      queue.push(...accepted);
      const blanks = entryRows().filter(row => !row.querySelector('.batch-row-imei').value && row.dataset.saved !== 'yes');
      const targets = queue.splice(0, blanks.length).map((imei,i) => { const row=blanks[i];row.hidden=false;row.querySelector('.batch-row-imei').value=imei;setRowStatus(row,'Pasted — checking IMEI');return row; });
      const current = () => options.isCurrent() && version === loadVersion && String(currentBatch?.batch_id) === batchId && batchSelect.value === batchId;
      pasteLoading = true; cancelAutoSaves(); syncEntryPage();
      let next=0,loaded=0;
      try {
        async function worker() { while(next<targets.length && current()) {
          const row=targets[next++],imei=row.querySelector('.batch-row-imei').value;
          try { const {data,error}=await api().rpc('get_imei_duplicate_stage_v1',{p_imei:imei});if(error)throw error;
            if(!current() || !panel.contains(row) || row.querySelector('.batch-row-imei').value!==imei)continue;
            if(data?.found){const text=data.matched_type==='secondary'?'IMEI 2; use '+data.primary_imei:'Already exists at '+data.current_stage;setRowStatus(row,text,'is-error');issues.push(imei+' — '+text);}
            else {setRowStatus(row,'Pasted — complete details and save');loaded++;}
          } catch(error) {if(current()&&panel.contains(row)){setRowStatus(row,error.message||'IMEI check failed','is-error');issues.push(imei+' — '+error.message);}}
        }}
        await Promise.all(Array.from({length:Math.min(4,targets.length)},worker));
        if(current()) {panel.hidden=false;panel.querySelector('.batch-entry-count').textContent=slots.length+' lines';}
        return {loaded,issues};
      } finally {
        pasteLoading=false;syncEntryPage();
        if(current()){entryRows().forEach(scheduleRowSave);applyCachedSinglePhone();}
      }
    }
    window.GREENLOOP_BULK_IMEI?.register({selector:'.batch-row-imei,#imei-1',capability:'entry',load:loadPastedImeis});
    panel.addEventListener('input', () => syncEntryPage());
    window.addEventListener('greenloop:permissions-changed', () => { if (canEnter()) syncBulkAutoSave(); else cancelAutoSaves(); syncEntryPage(); });
    for (const event of ["pagehide", "greenloop:office-locked", "greenloop:signed-out"]) {
      window.addEventListener(event, () => { cableCaptureStopped = true; cancelAutoSaves(); });
    }
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && cableContext()) entryRows().filter(row => row.dataset.batchCable === "yes").forEach(scheduleRowSave);
    });
    window.addEventListener("greenloop:entry-ready", loadSelectedBatch);
    window.addEventListener("greenloop:ipad-entry-saved", ({detail}) => {
      if (String(currentBatch?.batch_id) !== String(detail.batchId)) return;
      if (!batchSelect.value) { void loadSelectedBatch(); return; }
      currentBatch = {...currentBatch,remaining_quantity:Number(detail.remaining)+savedOnPage.size};
      syncEntryPage();
    });
    window.addEventListener("greenloop:device", (event) => applyCableDevice(event.detail));
    window.addEventListener("greenloop:imei-entry-saved", (event) => {
      panel.querySelectorAll("tbody tr").forEach((row) => {
        if (row.querySelector(".batch-row-imei")?.value === event.detail.imei) {
          row.dataset.saved = "yes";
          savedOnPage.add(event.detail.imei);
          row.querySelectorAll("input, select, button").forEach((control) => { control.disabled = true; });
          setRowStatus(row, event.detail.batteryHealthEstimated ? `Sent to Initial QC — BH ${event.detail.batteryHealth}% (Estimated)` : "Sent to Initial QC", "is-saved");
        }
      });
    });
    function applyCableDevice(device, automaticCable = false) {
      if (ipadMode() || !currentBatch || !panel || panel.hidden || pageLoading || pasteLoading) return;
      if (String(currentBatch.batch_id) !== batchSelect.value) return;
      if (!device) return;
      const rows = [...panel.querySelectorAll("tbody tr")];
      const connectedImei = String(device.imei || "").replace(/\D/g, "").slice(0, 15);
      const connection = device.connectionId || (/^\d{15}$/.test(connectedImei) ? `ios:${connectedImei}` : "");
      if (!connection || ignoredConnections.has(connection)) return true;
      if (savingImeis.has(connectedImei)) return automaticCable;
      if (automaticCable && savedImeis.has(connectedImei)) return true;
      if (savedImeis.has(connectedImei)) { window.GREENLOOP_CHECK_IMEI_DUPLICATE?.(connectedImei).catch(() => {}); return; }
      const rowKey = `${currentBatch.batch_id}:${connection}`;
      const rememberedRow = cableRows.get(rowKey);
      // The cable reader can publish once with basic data and again when color arrives.
      // Update that phone's existing unsaved row; never use a second blank row for it.
      const matchingRow = rememberedRow && panel.contains(rememberedRow) && rememberedRow.dataset.cableConnectionId === connection
        ? rememberedRow
        : connectedImei ? rows.find((item) => item.querySelector(".batch-row-imei")?.value.trim() === connectedImei) : null;
      if (matchingRow?.dataset.saved === "yes") { window.GREENLOOP_CHECK_IMEI_DUPLICATE?.(connectedImei).catch(() => {}); return; }
      const sameImeiOnOtherCable = automaticCable && matchingRow?.dataset.cableConnectionId &&
        matchingRow.dataset.cableConnectionId !== connection;
      const blank = rows.find((item) => item.dataset.saved !== "yes" && !item.dataset.cableConnectionId && !item.querySelector(".batch-row-imei").value.trim());
      const row = sameImeiOnOtherCable ? blank : matchingRow || blank;
      if (!row) {
        const next = panel.querySelector("[data-entry-next]");
        if (automaticCable && next && !next.disabled && cablePageAttempt !== next) {
          cablePageAttempt = next;
          void nextEntryPage();
        } else if (Number(currentBatch.remaining_quantity) > savedOnPage.size) {
          syncEntryPage("These entry lines are full. Save or clear unfinished phones, then choose Next 50 lines.");
        }
        return false;
      }
      if (row.dataset.busy === "yes") return;
      if (row.dataset.cableConnectionId !== connection) {
        // An IMEI may have been scanned before connecting the phone. Its row
        // still needs the detected platform/brand; default Apple is not a reading.
        // Preserve deliberate entries for this IMEI, but discard batch defaults.
        row.querySelectorAll(".batch-row-model, .batch-row-storage, .batch-row-color, .batch-row-battery").forEach((control) => {
          if (!matchingRow || control.dataset.cableEdited !== "yes") { control.value = ""; delete control.dataset.cableEdited; }
        });
        const previousPlatform = row.querySelector(".batch-row-platform").value;
        const previousBrand = row.querySelector(".batch-row-brand").value;
        row.querySelector(".batch-row-platform").value = device.platform === "android" ? "android" : "ios";
        row.querySelector(".batch-row-brand").value = device.brand || (device.platform === "android" ? matchingRow && previousPlatform === "android" ? previousBrand : "" : "Apple");
        if (!matchingRow || previousPlatform !== "android") row.querySelector(".batch-row-battery-unavailable").checked = false;
        syncRowKind(row);
      }
      cableRows.set(rowKey, row);
      row.dataset.cableConnectionId = connection;
      row.dataset.cableImei = connectedImei;
      if (automaticCable) row.dataset.batchCable = "yes";
      if (sameImeiOnOtherCable) {
        const input = row.querySelector(".batch-row-imei");
        input.value = connectedImei;
        input.setCustomValidity("Duplicate connected IMEI");
        row.dataset.cableAutoBlocked = "yes";
        setRowStatus(row, "Duplicate connected IMEI", "is-error");
        return true;
      }
      if (device.identitySchemaVersion) row.dataset.identitySchemaVersion = String(device.identitySchemaVersion);
      if (device.imei2) row.dataset.imei2 = device.imei2;
      if (device.serialNumber) row.dataset.serialNumber = device.serialNumber;
      if (device.phoneRegion) row.dataset.phoneRegion = device.phoneRegion;
      const setSelect = (selector, value) => {
        const select = row.querySelector(selector);
        if (select.dataset.cableEdited === "yes") return;
        const isStorage=selector===".batch-row-storage";
        const text = isStorage?String(storageValues.parse(value)||""):String(value ?? "").trim();
        if (!text) return;
        if (![...select.options].some((option) => option.value.toLocaleLowerCase() === text.toLocaleLowerCase())) select.add(new Option(isStorage?storageValues.label(text):text, text));
        const match = [...select.options].find((option) => option.value.toLocaleLowerCase() === text.toLocaleLowerCase());
        if (match) select.value = match.value;
        select.dataset.manuallyChanged = "yes";
      };
      if (connectedImei) {
        const input = row.querySelector(".batch-row-imei");
        if (input.value && input.value !== connectedImei) { input.setCustomValidity("The connected phone has a different IMEI. Check this line before saving."); setRowStatus(row, "Phone IMEI differs from the entered IMEI — review this line", "is-error"); return; }
        input.value = connectedImei;
      }
      setSelect(".batch-row-model", device.model);
      setSelect(".batch-row-storage", device.storageGb);
      setSelect(".batch-row-color", device.color);
      const batteryHealth = Number(device.batteryHealth);
      // Empty reader data converts to 0 in JavaScript; do not display that as a real reading.
      if (row.querySelector(".batch-row-battery").dataset.cableEdited !== "yes" && device.batteryHealth !== "" && device.batteryHealth != null && Number.isInteger(batteryHealth) && batteryHealth >= 0 && batteryHealth <= 100) {
        row.querySelector(".batch-row-battery-unavailable").checked = false;
        syncRowKind(row);
        row.querySelector(".batch-row-battery").value = batteryHealth;
      }
      const value = row.querySelector(".batch-row-imei").value;
      if (automaticCable) {
        const input = row.querySelector(".batch-row-battery");
        if (input.dataset.cableEdited !== "yes") {
          const estimated = device.batteryHealthSource === "capacity-estimate";
          input.dataset.estimated = estimated ? "yes" : "";
          input.title = estimated ? "Estimated from phone battery capacity." : "Read from connected phone";
        }
        scheduleRowSave(row);
        return true;
      }
      Promise.resolve(/^\d{15}$/.test(value) ? window.GREENLOOP_CHECK_IMEI_DUPLICATE?.(value) : false).then((duplicate) => {
        if (!panel.contains(row) || row.dataset.saved === "yes" || row.dataset.busy === "yes" || row.querySelector(".batch-row-imei").value !== value) return;
        if (duplicate) { setRowStatus(row, "Duplicate IMEI — see popup", "is-error"); return; }
        const complete = rowComplete(row);
        const estimated = device.batteryHealthSource === "capacity-estimate";
        if (row.querySelector(".batch-row-battery").dataset.cableEdited !== "yes") {
          row.querySelector(".batch-row-battery").title = estimated ? "Estimated from battery capacity; Auto Save includes this reading." : "Read from connected phone";
          row.querySelector(".batch-row-battery").dataset.estimated = estimated ? "yes" : "";
        }
        setRowStatus(row, !complete ? "Phone loaded — waiting for missing fields" : estimated ? "Phone loaded — Estimated BH" : "Phone loaded — review and save", "is-saving");
        if (autoSaveEnabled() && complete) scheduleRowSave(row);
        else row.querySelector(".batch-save-button")?.focus();
      }).catch(() => {
        setRowStatus(row, "IMEI check failed - see popup", "is-error");
      });
    }
  }

  function initialisePendingTable({ selectSelector, title, columns, workspaceSelector }) {
    const select = document.querySelector(selectSelector);
    if (!select) return;
    const anchor = select.closest(".qc-picker-row, .qc-scan-card");
    if (!anchor) return;
    const panel = document.createElement("section");
    panel.className = "pending-stage-panel";
    anchor.insertAdjacentElement("afterend", panel);
    const workspace = document.querySelector(workspaceSelector);
    const workspaceMarker = document.createComment(`${workspaceSelector} original position`);
    if (workspace?.parentNode) workspace.parentNode.insertBefore(workspaceMarker, workspace);

    function restoreWorkspace() {
      if (workspace && workspaceMarker.parentNode && workspace.parentNode !== workspaceMarker.parentNode) {
        workspaceMarker.parentNode.insertBefore(workspace, workspaceMarker.nextSibling);
      }
    }

    function parseText(text) {
      return String(text || "").split(/\s*(?:Â·|·|•)\s*/).map((value) => value.trim()).filter(Boolean);
    }

    function render() {
      restoreWorkspace();
      const options = [...select.options].filter((option) => option.value);
      panel.innerHTML = `
        <div class="pending-stage-title"><strong>${escapeHtml(title)}</strong><span>${options.length} pending</span></div>
        ${options.length ? `<div class="pending-table-scroll"><table class="pending-stage-table"><thead><tr><th>#</th>${columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("")}<th>Action</th></tr></thead><tbody>${options.map((option, index) => {
          const pieces = parseText(option.text);
          const cells = columns.map((column, columnIndex) => `<td>${escapeHtml(pieces[columnIndex] || (columnIndex === 0 ? option.text : "—"))}</td>`).join("");
          const selected = select.value === option.value;
          return `<tr data-value="${escapeHtml(option.value)}"${selected ? ' class="is-selected"' : ""}><td>${index + 1}</td>${cells}<td><button type="button" class="pending-open-button" data-value="${escapeHtml(option.value)}">Open</button></td></tr>${selected ? `<tr class="pending-details-row"><td colspan="${columns.length + 2}"><div class="pending-inline-workspace"></div></td></tr>` : ""}`;
        }).join("")}</tbody></table></div>` : '<p class="pending-stage-empty">No pending IMEIs at this stage.</p>'}`;
      const detailsHost = panel.querySelector(".pending-inline-workspace");
      if (detailsHost && workspace) detailsHost.append(workspace);
      panel.querySelectorAll(".pending-open-button").forEach((button) => button.addEventListener("click", () => {
        select.value = button.dataset.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }));
    }

    new MutationObserver(render).observe(select, { childList: true });
    select.addEventListener("change", render);
    window.setTimeout(render, 400);
  }

  function boot() {
    if (!window.supabase || !config.supabaseUrl || !config.supabaseAnonKey) return;
    initialiseBatchEntry().catch(() => {});
    initialisePendingTable({ selectSelector: "#qc-pending-imei", title: "Initial QC pending IMEIs", columns: ["IMEI", "Supplier", "Model", "GB", "Color"], workspaceSelector: "#qc-workspace" });
    initialisePendingTable({ selectSelector: "#lab-step-select", title: "Laboratory pending IMEIs", columns: ["Supplier", "Job", "Device", "Model"], workspaceSelector: "#lab-workspace" });
    initialisePendingTable({ selectSelector: "#final-qc-step-select", title: "Final QC pending IMEIs", columns: ["Supplier", "Job", "IMEI"], workspaceSelector: "#final-qc-workspace" });
  }

  window.addEventListener("DOMContentLoaded", () => window.setTimeout(boot, 120));
})();
