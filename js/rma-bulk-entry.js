(() => {
  "use strict";
  const pageSize = 50;
  const validImei = value => /^\d{15}$/.test(value);
  const sources = {export:"Software export", opening:"Opening Stock", legacy:"Legacy RMA"};
  const emptyStatus = "Waiting for Cable Reader";

  function mount(root, hooks) {
    const find = selector => root.querySelector(selector);
    const body = find("tbody"), add = find("[data-rma-bulk-add]"), next = find("[data-rma-bulk-next]");
    const notice = find("[data-rma-bulk-status]"), lineCount = find("[data-rma-line-count]");
    const savedPhones = new Set();
    let rows = [], generation = 0, receiptId = null, startingLine = 1, saving = false, autoTimer;
    const available = () => hooks.maySave() && receiptId !== null &&
      hooks.receipt()?.id === receiptId && hooks.receipt()?.remaining > 0;
    const busy = () => saving || hooks.busy();
    const canChange = row => available() && !busy() && !row.saved && !row.loading;
    const legacyEntry = row => row.preview?.kind === "legacy" && !row.preview.already_saved;
    const editable = row => canChange(row) && legacyEntry(row);

    function tell(row, message, state = "") {
      row.status.textContent = message;
      row.status.className = "batch-row-status " + state;
    }

    function controls() {
      const receipt = hooks.receipt();
      root.hidden = !hooks.maySave() || !receiptId || (!receipt?.remaining && !rows.length);
      add.disabled = !available() || busy() || !hooks.connectedPhone();
      const pageFinished = rows.length > 0 && rows.every(row => row.saved);
      next.hidden = !receipt?.remaining || (rows.length < pageSize && !pageFinished);
      next.disabled = !available() || busy() || !pageFinished;
      lineCount.textContent = rows.length + (rows.length === 1 ? " line" : " lines");
      if (receiptId) {
        notice.textContent = receipt.remaining + " remaining" +
          (receipt.remaining > pageSize ? " · Up to 50 lines at a time" : "");
      }
      for (const row of rows) {
        const allowed = canChange(row);
        for (const field of Object.values(row.fields)) field.disabled = !editable(row);
        row.reason.disabled = !allowed || !row.preview || row.preview.already_saved;
        row.reference.disabled = row.reason.disabled || row.preview.kind === "export";
        row.confirm.disabled = !editable(row);
        row.reviewButton.hidden = !row.capturedImei || !!row.preview || row.saved || row.loading;
        row.reviewButton.disabled = !allowed;
        row.clearButton.hidden = !row.capturedImei || row.saved;
        row.clearButton.disabled = !allowed;
        row.saveButton.disabled = !allowed || !row.preview;
        if (!row.capturedImei) tell(row, emptyStatus + (hooks.auto() ? " · Auto Save ON" : " · Save manually"));
      }
    }

    function hasPhone(value, except) {
      return rows.some(row => row !== except && (row.capturedImei === value || row.preview?.imei === value)) || savedPhones.has(value);
    }

    function makeRow() {
      const row = {version:0};
      row.element = body.insertRow();
      row.element.innerHTML = [
        "<th scope='row'></th>",
        "<td><input class='batch-row-imei' aria-label='Cable Reader IMEI' placeholder='Cable Reader' readonly data-gl-copy-identifier></td>",
        "<td class='batch-row-kind'><select data-device-field='platform' aria-label='Phone type'><option value='ios'>iPhone (iOS)</option><option value='android'>Android</option></select>" +
          "<input class='batch-row-brand' data-device-field='brand' aria-label='Brand' maxlength='80'></td>",
        "<td><input data-device-field='model' aria-label='Model' placeholder='Model' maxlength='120'></td>",
        "<td><input data-device-field='storage_gb' aria-label='GB' type='number' min='1' step='1' placeholder='GB'></td>",
        "<td><input data-device-field='color' aria-label='Color' placeholder='Color' maxlength='80'></td>",
        "<td class='batch-row-battery-cell'><input data-device-field='battery_health' aria-label='Battery health' type='number' min='0' max='100' step='1' placeholder='BH %'></td>",
        "<td><div class='rma-line-actions'><button type='button' class='batch-save-button' data-save-line>Save</button>" +
          "<button type='button' class='secondary-button' data-review-line hidden>Review</button>" +
          "<button type='button' class='secondary-button' data-clear-line hidden>Clear line</button></div></td>",
        "<td><span class='batch-row-status' aria-live='polite'></span><details class='rma-line-details' hidden>" +
          "<summary>RMA return details</summary><div class='form-field'><label>Return reason <span class='optional-mark' aria-hidden='true'>Optional</span><textarea rows='2' minlength='2' maxlength='1000' aria-label='Return reason'></textarea></label></div>" +
          "<div class='form-field' data-reference><label>Previous reference<input maxlength='120' aria-label='Previous reference'></label></div>" +
          "<label class='rma-check' data-legacy-confirm><input type='checkbox'>Confirmed pre-software export</label></details></td>"
      ].join("");
      const field = selector => row.element.querySelector(selector);
      row.imei = field(".batch-row-imei");
      row.fields = Object.fromEntries([...row.element.querySelectorAll("[data-device-field]")].map(node=>[node.dataset.deviceField,node]));
      row.details=field("details");row.reason=field("textarea");
      row.referenceWrap=field("[data-reference]");row.reference=row.referenceWrap.querySelector("input");
      row.confirmWrap=field("[data-legacy-confirm]");row.confirm=row.confirmWrap.querySelector("input");
      row.saveButton=field("[data-save-line]");row.reviewButton=field("[data-review-line]");row.clearButton=field("[data-clear-line]");
      row.status=field(".batch-row-status");
      row.element.addEventListener("focusout",()=>queueMicrotask(schedule));
      row.element.addEventListener("input", () => {
        row.command=null;row.edited=true;row.autoBlocked=false;
        schedule();
      });
      row.reviewButton.addEventListener("click",()=>void review(row));
      row.clearButton.addEventListener("click",()=>{if(canChange(row)){clear(row);update();}});
      row.saveButton.addEventListener("click",()=>void save(row,false));
      clear(row);
      return row;
    }

    function clear(row) {
      ++row.version;
      row.capturedImei=row.capture=row.preview=row.command=null;
      row.loading=row.saved=row.edited=row.autoBlocked=false;
      row.imei.value=row.reason.value=row.reference.value="";
      row.confirm.checked=false;
      row.details.hidden=true;row.details.open=false;
      for(const [key,field] of Object.entries(row.fields))field.value=({platform:"ios",brand:"Apple"})[key]||"";
    }

    function loadFields(row, data = {}) {
      const raw = row.capture || {};
      const values = {...raw,model:data.model||raw.model,storage_gb:data.storage_gb??raw.storage_gb,
        color:data.color||raw.color,battery_health:data.battery_health??raw.battery_health};
      for(const [key,field] of Object.entries(row.fields)) {
        if(!row.edited||!field.value)field.value=values[key]??({platform:"ios",brand:"Apple"})[key]??"";
      }
    }

    async function review(row) {
      if(!canChange(row)||!row.capturedImei)return;
      const current=generation, token=++row.version, selected=receiptId;
      const stillCurrent=()=>current===generation&&token===row.version&&available();
      row.loading=true;row.autoBlocked=false;
      tell(row,"Checking IMEI…","is-loading");controls();
      try {
        const data=await hooks.rpc("preview_rma_receipt_phone_v1",{p_receipt_id:selected,p_imei:row.capturedImei});
        if(!stillCurrent())return;
        hooks.verifyPreview(data,selected);
        if(hasPhone(data.imei,row))throw Error("This phone is already on another line.");
        row.preview=data;
        row.imei.value=data.imei;
        loadFields(row,data);
        row.details.hidden=data.already_saved;
        row.details.open=legacyEntry(row);
        row.referenceWrap.hidden=data.kind==="export";
        row.confirmWrap.hidden=!legacyEntry(row);
        tell(row,data.already_saved ? "Ready to link existing RMA" :
          sources[data.kind]+(legacyEntry(row) ? " · Confirm original export" : " · Ready to save"));
      }catch(error){
        if(stillCurrent())tell(row,error.message||"Phone review failed.","is-error");
      }finally{
        if(current===generation&&token===row.version){
          row.loading=false;controls();schedule();
        }
      }
    }

    function capture(phone) {
      if(!validImei(phone?.imei)||!available()||busy()||savedPhones.has(phone.imei))return;
      const existing=rows.find(row=>row.capturedImei===phone.imei||row.preview?.imei===phone.imei);
      if(existing) {
        if(!existing.saved&&!existing.command&&!existing.edited){
          existing.capture=hooks.cableFields(phone);
          loadFields(existing,existing.preview||{});
          schedule();
        }
        return;
      }
      const row=rows.find(item=>!item.capturedImei);
      if(!row){
        const suffix=rows.every(item=>item.saved) ? "Select Next 50 lines." : "Save or clear a line to read another phone.";
        notice.textContent="These lines are full. "+suffix;
        return;
      }
      row.capturedImei=phone.imei;
      row.imei.value=phone.imei;
      row.capture=hooks.cableFields(phone);
      loadFields(row);
      void review(row);
    }

    function commandFields(row) {
      const reason=row.reason.value.trim();
      if(reason.length===1)throw Error("Enter at least two characters for the return reason, or leave it blank.");
      const phone={...row.capture};
      if(legacyEntry(row)){
        for(const [key,field] of Object.entries(row.fields))phone[key]=field.value.trim()||null;
        if(!row.confirm.checked||!phone.brand||!phone.model||!/^[1-9]\d{0,7}$/.test(phone.storage_gb??"")||!phone.color)
          throw Error("Complete the legacy device details and confirm the original export.");
        if(phone.battery_health!=null&&!/^(100|[1-9]?\d)$/.test(phone.battery_health))
          throw Error("Enter a valid battery health percentage.");
        if(phone.battery_health==null&&phone.platform==="ios")throw Error("Enter iPhone battery health.");
        phone.battery_unavailable=phone.platform==="android"&&phone.battery_health==null;
      }
      return {p_receipt_id:receiptId,p_imei:row.capturedImei,p_context_token:row.preview.context_token,
        p_reason:row.preview.already_saved?null:reason||null,
        p_previous_reference:row.referenceWrap.hidden||row.preview.already_saved?null:row.reference.value.trim()||null,
        p_legacy_confirmed:legacyEntry(row)&&row.confirm.checked,p_phone:phone};
    }

    function canAutoSave(row) {
      if(!row.preview||row.autoBlocked||!canChange(row)||
        row.element.contains(document.activeElement?.closest("textarea, input:not([readonly]), select")))return false;
      try{commandFields(row);return true;}catch{return false;}
    }
    function schedule() {
      clearTimeout(autoTimer);
      if(!hooks.auto()||!available()||busy())return;
      const row=rows.find(canAutoSave);
      if(!row)return;
      const current=generation;
      autoTimer=setTimeout(()=>{
        if(current===generation&&hooks.auto()&&canAutoSave(row))void save(row,true);
      },650);
    }

    async function save(row, automatic) {
      if(!canChange(row)||!row.preview||automatic&&(!hooks.auto()||!canAutoSave(row)))return;
      const current=generation, selected=receiptId;
      try{
        row.command||={...commandFields(row),p_request_id:crypto.randomUUID()};
      }catch(error){
        tell(row,error.message,"is-error");
        if(!row.details.hidden)row.details.open=true;
        return;
      }
      clearTimeout(autoTimer);
      saving=true;hooks.setBusy(true);
      tell(row,"Saving…","is-saving");controls();
      try{
        const data=await hooks.rpc("save_rma_receipt_phone_v1",row.command);
        if(current!==generation||!hooks.maySave())return;
        if(!data?.id||hooks.validateReceipt(data.receipt).id!==selected)
          throw Error("Save could not be confirmed. Retry this line.");
        row.saved=true;row.details.open=false;
        savedPhones.add(row.capturedImei);savedPhones.add(row.preview.imei);
        tell(row,"Saved","is-saved");
        hooks.afterSave(data.receipt,row.capturedImei,row.preview.imei);
        hooks.refresh();
      }catch(error){
        if(current!==generation)return;
        if(error.code==="40001"){row.preview=null;row.command=null;}
        row.autoBlocked=true;
        tell(row,error.message||"Save could not be confirmed. Retry this line.","is-error");
      }finally{
        saving=false;hooks.setBusy(false);update();
      }
    }

    function update() {
      const nextReceipt=hooks.maySave()?hooks.receipt()?.id||null:null;
      if(nextReceipt!==receiptId){
        ++generation;clearTimeout(autoTimer);receiptId=nextReceipt;startingLine=1;rows=[];savedPhones.clear();body.replaceChildren();
      }
      if(receiptId){
        const desired=Math.min(pageSize,hooks.receipt().remaining+rows.filter(row=>row.saved).length);
        for(let i=rows.length-1;i>=0&&rows.length>desired;i--){
          if(!rows[i].capturedImei){rows[i].element.remove();rows.splice(i,1);}
        }
        while(rows.length<desired)rows.push(makeRow());
        rows.forEach((row,i)=>{row.element.cells[0].textContent=startingLine+i;});
      }
      controls();schedule();
    }

    const readIntoNextLine=()=>{
      const phone=hooks.connectedPhone();
      if(hooks.selectBulk(phone))capture(phone);
    };
    add.addEventListener("click",readIntoNextLine);
    next.addEventListener("click",()=>{
      if(!available()||busy()||!rows.length||!rows.every(row=>row.saved))return;
      ++generation;clearTimeout(autoTimer);startingLine+=rows.length;rows=[];body.replaceChildren();update();
      rows[0]?.imei.focus({preventScroll:true});
      readIntoNextLine();
    });
    return {
      capture,
      update,
      hasPhone,
      releaseForSingle(value){
        const row=rows.find(item=>item.capturedImei===value||item.preview?.imei===value);
        if(!row)return !savedPhones.has(value);
        if(row.saved||row.edited||row.command||busy())return false;
        clear(row);update();
        return true;
      }
    };
  }

  window.GREENLOOP_RMA_BULK_ENTRY={mount};
})();
