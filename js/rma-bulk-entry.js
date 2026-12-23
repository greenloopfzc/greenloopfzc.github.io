(() => {
  "use strict";
  const validImei = value => /^\d{15}$/.test(value);
  const legacyFields = [
    ["brand", "Brand", "text"], ["model", "Model", "text"], ["storage_gb", "GB", "number"],
    ["color", "Color", "text"], ["battery_health", "Battery health %", "number"],
    ["serial", "Serial", "text"], ["region", "Phone region", "text"]
  ];
  const types = {export: "Software export", opening: "Opening Stock", legacy: "Legacy RMA"};

  function mount(root, hooks) {
    const find = selector => root.querySelector(selector);
    const body = find("tbody"), paste = find("[data-rma-bulk-paste]");
    const add = find("[data-rma-bulk-add]"), load = find("[data-rma-bulk-load]");
    const save = find("[data-rma-bulk-save]"), notice = find("[data-rma-bulk-status]");
    const reviewAll = find("[data-rma-bulk-review]");
    let rows = [], generation = 0, receiptId = null, saving = false;
    const available = () => hooks.maySave() && hooks.receipt()?.id === receiptId && hooks.receipt()?.remaining > 0;
    const pending = () => hooks.busy() || saving;
    const ready = row => !!row.preview && !row.saved && !row.loading;
    const lock = row => {
      const active = available() && !pending() && !row.saved;
      for (const control of row.element.querySelectorAll("input, select, textarea, button")) control.disabled = !active;
      row.reviewButton.disabled = !active || row.loading;
      row.saveButton.disabled = !active || !ready(row);
    };
    function controls() {
      root.hidden = !hooks.maySave();
      for (const button of [paste, add, load, reviewAll]) button.disabled = !available() || pending();
      save.disabled = !available() || pending() || !rows.some(ready);
      for (const row of rows) lock(row);
    }
    function tell(row, message, error = false) {
      row.status.textContent = message;
      row.status.classList.toggle("is-error", error);
    }
    function resetReview(row) {
      ++row.version;
      if (row.saved) return;
      row.preview = row.command = null;
      row.loading = false;
      row.status.textContent = "";
      row.info.textContent = "";
      row.reason.hidden = row.reference.hidden = row.legacy.hidden = true;
    }
    function addRow(value = "") {
      const row = {version: 0, loading: false, saved: false};
      row.element = body.insertRow();
      row.element.innerHTML = [
        "<th scope='row'></th>",
        "<td><input type='text' inputmode='numeric' autocomplete='off' aria-label='IMEI'></td>",
        "<td><span data-phone-info></span><details hidden><summary>Legacy device details</summary><div class='rma-controls'>" +
          "<label>Type<select data-field='platform'><option value='ios'>iPhone (iOS)</option><option value='android'>Android</option></select></label>" +
          legacyFields.map(([key,label,type]) => '<label>'+label+'<input data-field="'+key+'" type="'+type+'"></label>').join("") +
          "<label class='rma-check'><input type='checkbox' data-confirm-legacy>Confirmed pre-software export</label></div></details></td>",
        "<td><textarea rows='2' maxlength='1000' aria-label='Return reason' hidden></textarea>" +
          "<input type='text' maxlength='120' aria-label='Previous box or invoice' placeholder='Previous box or invoice' hidden></td>",
        "<td><div class='rma-row-actions'><button type='button' class='secondary-button' data-review-line>Review</button>" +
          "<button type='button' class='primary-button' data-save-line>Save</button></div></td>",
        "<td><span class='rma-status' aria-live='polite'></span></td>"
      ].join("");
      const field = selector => row.element.querySelector(selector);
      row.element.cells[0].textContent = rows.length + 1;
      row.imei = field("[aria-label=IMEI]"); row.imei.value = value;
      row.info = field("[data-phone-info]"); row.legacy = field("details"); row.reason = field("textarea");
      row.reference = field("input[placeholder]"); row.reviewButton = field("[data-review-line]");
      row.saveButton = field("[data-save-line]"); row.status = field(".rma-status");
      row.fields = [...row.element.querySelectorAll("[data-field]")];
      row.confirm = field("[data-confirm-legacy]");
      row.fields.find(node => node.dataset.field === "brand").value = "Apple";
      row.imei.addEventListener("input", () => {resetReview(row);controls();});
      row.element.addEventListener("input", event => {
        if (event.target !== row.imei) row.command = null;
      });
      row.imei.addEventListener("keydown", event => {
        if (!["Enter","Tab"].includes(event.key) || event.shiftKey || !row.imei.value.trim()) return;
        event.preventDefault();
        void review(row, true);
      });
      row.reviewButton.addEventListener("click", () => void review(row, false));
      row.saveButton.addEventListener("click", () => void saveLines([row]));
      rows.push(row);lock(row);
      return row;
    }
    async function review(row, scanner) {
      if (!available() || pending() || row.loading || row.saved) return;
      const value = row.imei.value.trim();
      resetReview(row);
      if (!validImei(value)) {
        tell(row, "Enter a 15-digit IMEI.", true);
        controls();
        return;
      }
      if (rows.some(other => other !== row && (other.preview?.imei === value || other.imei.value.trim() === value))) {
        tell(row, "This IMEI is already on another line.", true);
        controls();
        return;
      }
      const ticket = row.version, current = generation, selected = receiptId;
      const stillCurrent = () => current === generation && ticket === row.version && available();
      row.loading = true;
      tell(row, "Reviewing…");controls();
      try {
        const data = await hooks.rpc("preview_rma_receipt_phone_v1", {p_receipt_id: selected, p_imei: value});
        if (!stillCurrent()) return;
        hooks.verifyPreview(data, selected);
        if (rows.some(other => other !== row && other.preview?.imei === data.imei))
          throw Error("This phone is already on another line.");
        row.preview = data;
        row.scanned = value;
        row.imei.value = data.imei;
        row.info.textContent = [types[data.kind], data.model, data.storage_gb && data.storage_gb+" GB", data.color,
          data.battery_health != null && data.battery_health+"%"].filter(Boolean).join(" · ");
        row.legacy.hidden = data.kind !== "legacy" || data.already_saved;
        row.reason.hidden = data.already_saved;
        row.reference.hidden = data.kind === "export" || data.already_saved;
        tell(row,data.already_saved ? "Existing RMA · ready to link" : "Reviewed · enter reason before saving");
        if (scanner && document.activeElement === row.imei) {
          const next = rows.slice(rows.indexOf(row)+1).find(item => !item.saved) || addRow();
          next.imei.focus();
        }
      } catch(error) {
        if (stillCurrent()) tell(row,error.message||"Phone review failed.",true);
      } finally {
        if (current === generation && ticket === row.version) {
          row.loading = false;controls();
        }
      }
    }
    function command(row) {
      const reason = row.reason.hidden ? null : row.reason.value.trim();
      if (!row.preview.already_saved && (!reason || reason.length<2)) throw Error("Enter a return reason.");
      const phone = {};
      if (!row.legacy.hidden) {
        for (const input of row.fields) phone[input.dataset.field] = input.value.trim() || null;
        if (!row.confirm.checked || !phone.brand || !phone.model || !/^[1-9]\d*$/.test(phone.storage_gb ?? "") || !phone.color)
          throw Error("Complete the legacy device details and confirm the original export.");
        if (phone.battery_health != null && !/^(100|[1-9]?\d)$/.test(phone.battery_health))
          throw Error("Enter a valid battery health percentage.");
        if (phone.battery_health == null && phone.platform === "ios") throw Error("Enter iPhone battery health.");
        phone.battery_unavailable = phone.platform === "android" && phone.battery_health == null;
      }
      return {p_receipt_id:receiptId,p_imei:row.scanned,p_context_token:row.preview.context_token,p_reason:reason,
        p_previous_reference:row.reference.hidden ? null : row.reference.value.trim()||null,
        p_legacy_confirmed:!row.legacy.hidden&&row.confirm.checked,p_phone:phone,p_request_id:crypto.randomUUID()};
    }
    async function saveLines(lines) {
      if (!available() || pending()) return;
      const current = generation, selected = receiptId;
      saving = true;hooks.setBusy(true);controls();notice.textContent="";
      let saved = 0;
      try {
        for (const row of lines) {
          if (current !== generation || !available()) break;
          if (!ready(row)) continue;
          try {
            row.command ||= command(row);
          } catch(error) {
            tell(row,error.message,true);
            continue;
          }
          try {
            tell(row,"Saving…");
            const result = await hooks.rpc("save_rma_receipt_phone_v1",row.command);
            if (current !== generation || !hooks.maySave()) break;
            if (!result?.id || hooks.validateReceipt(result.receipt).id !== selected)
              throw Error("Save could not be confirmed. Retry this line.");
            row.saved = true;++saved;
            tell(row,"Saved");
            hooks.afterSave(result.receipt);
          } catch(error) {
            if (current !== generation) break;
            if (error.code === "40001") resetReview(row);
            tell(row,error.message||"Save could not be confirmed. Retry this line.",true);
            break;
          }
        }
        if (current === generation && saved) notice.textContent = saved+" saved · "+hooks.receipt().remaining+" remaining";
      } finally {
        saving = false;hooks.setBusy(false);controls();
        if (current === generation && saved) hooks.refresh();
      }
    }
    add.addEventListener("click", () => {if (available()) addRow().imei.focus();});
    load.addEventListener("click", () => {
      if (!available() || pending()) return;
      const values = paste.value.split(/[\n\r\t,;]+/).map(value => value.trim()).filter(Boolean);
      if (!values.length) return;
      const empty = rows.find(row => !row.imei.value.trim() && !row.saved);
      for (const [index,value] of values.entries()) {
        const row = index === 0 && empty ? empty : addRow();
        row.imei.value = value;resetReview(row);
        if (!validImei(value)) tell(row,"Enter a 15-digit IMEI.",true);
      }
      paste.value="";controls();
    });
    reviewAll.addEventListener("click",async () => {
      const current = generation;
      for (const row of [...rows]) {
        if (current !== generation || !available() || pending()) break;
        if (row.imei.value.trim() && !ready(row) && !row.saved) await review(row,false);
      }
    });
    save.addEventListener("click", () => void saveLines([...rows]));
    return {
      update() {
        const next = hooks.receipt()?.id || null;
        if (next !== receiptId) {
          ++generation;receiptId=next;rows=[];body.replaceChildren();paste.value="";notice.textContent="";
          if (receiptId && hooks.maySave()) addRow();
        }
        controls();
      }
    };
  }

  window.GREENLOOP_RMA_BULK_ENTRY = {mount};
})();
