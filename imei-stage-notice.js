(() => {
  "use strict";

  const pending = new Map();
  let revision = 0;
  let dialog;
  let afterClose,openedAt=0;
  function userClose(){revision++;const callback=afterClose;afterClose=null;if(dialog?.open)dialog.close();if(callback)setTimeout(callback,0);}
  function currentDialog() {
    if (dialog) return dialog;
    dialog = document.querySelector("#duplicate-imei-dialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "duplicate-imei-dialog";
      dialog.setAttribute("aria-labelledby", "duplicate-imei-title");
      dialog.innerHTML = '<div class="duplicate-imei-dialog-heading"><span aria-hidden="true">!</span><h2 id="duplicate-imei-title"></h2></div><p></p><div class="duplicate-imei-actions"><button id="duplicate-imei-close" class="primary-button" type="button">OK</button></div>';
      document.body.append(dialog);
    }
    dialog.classList.add("imei-duplicate-dialog", "gl-imei-stage-dialog");
    const closeButton=dialog.querySelector('#duplicate-imei-close');closeButton.dataset.capability='view';closeButton.dataset.capabilityPage=window.GREENLOOP_PAGE_ACCESS?.pageKey||'imei_search';
    const details = document.createElement("div");
    details.className = "gl-imei-stage-details";
    details.setAttribute("role", "status");
    details.setAttribute("aria-live", "polite");
    details.innerHTML = '<span>IMEI</span><strong data-notice-imei></strong><span>Current stage</span><strong data-notice-stage></strong>';
    dialog.querySelector(".duplicate-imei-actions").before(details);
    const open=document.createElement("button");open.type="button";open.className="secondary-button";open.dataset.openCurrentStage="true";open.textContent="Open Current Stage";open.hidden=true;
    dialog.querySelector(".duplicate-imei-actions").prepend(open);
    dialog.querySelector("#duplicate-imei-close").addEventListener("click", userClose);
    dialog.addEventListener("cancel", event => { event.preventDefault();userClose(); });
    dialog.addEventListener("keydown",event=>{if(afterClose&&event.key==='Enter'&&performance.now()-openedAt<180){event.preventDefault();event.stopPropagation();}});
    return dialog;
  }
  async function lookup(imei) {
    const value = String(imei || "").trim();
    if (!/^\d{15}$/.test(value)) return null;
    if (!pending.has(value)) {
      const request = (async () => {
        let timer;
        try {
          const response = await Promise.race([
            window.GREENLOOP_GET_CLIENT().rpc("get_imei_duplicate_stage_v1", { p_imei: value }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Stage check timed out")), 12000); })
          ]);
          if (response.error) throw response.error;
          const data = response.data;
          if (!data || Array.isArray(data) || typeof data.found !== "boolean" || data.current_stage !== null && typeof data.current_stage !== "string") throw new Error("Invalid stage response");
          return data;
        } finally { clearTimeout(timer); }
      })().catch(() => null).finally(() => pending.delete(value));
      pending.set(value, request);
    }
    return pending.get(value);
  }
  async function show({ imei, title = "Duplicate phone", message = "This phone already exists in the system.", isCurrent = () => true, onlyIfFound = false, knownRecord = null, onClose = null } = {}) {
    if(!isCurrent())return false;
    window.GREENLOOP_LAB_TRANSFER?.dismiss?.();
    afterClose=null;
    const ticket = ++revision;
    const valid = () => ticket === revision && isCurrent();
    // A newer scan owns the notice. Close an older one while the new lookup
    // is pending; a late native close event must not cancel the new lookup.
    if (dialog?.open) dialog.close();
    const result = knownRecord ? Promise.resolve(knownRecord) : lookup(imei);
    let record;
    if (onlyIfFound) {
      record = await result;
      if (!valid() || !record?.found) return false;
    }
    if (!valid()) return false;
    const modal = currentDialog();
    modal.querySelector("#duplicate-imei-title").textContent = title;
    modal.querySelector(":scope > p").textContent = message;
    modal.dataset.imei = String(imei || "");
    modal.querySelector(".gl-imei-stage-details").hidden = false;
    modal.querySelector("[data-notice-imei]").textContent = String(imei || "");
    modal.querySelector("[data-notice-stage]").textContent = "Checking current stage…";
    const open=modal.querySelector('[data-open-current-stage]');open.hidden=true;open.onclick=null;
    afterClose=typeof onClose==='function'?onClose:null;openedAt=performance.now();
    if (!modal.open) modal.showModal();
    record ||= await result;
    if (!valid() || !modal.open) {
      if (ticket === revision && modal.open) modal.close();
      return false;
    }
    if (record?.matched_type === "secondary" && /^\d{15}$/.test(record.primary_imei || "")) {
      modal.querySelector("#duplicate-imei-title").textContent = "Duplicate phone";
      modal.querySelector(":scope > p").textContent = `This is IMEI 2 of IMEI 1 ${record.primary_imei}. Both belong to the same phone. Use IMEI 1 to continue.`;
      modal.querySelector("[data-notice-imei]").textContent = record.primary_imei;
    }
    modal.querySelector("[data-notice-stage]").textContent = record?.found && record.current_stage
      ? (window.GREENLOOP_DEPT_NAME?.(record.current_stage) ?? record.current_stage).replace(/â€”|â€“|—|–/g,' - ') : record?.found===false ? "Not found in software" : "Current stage could not be checked. Please try again.";
    const destination=record?.found&&window.GREENLOOP_IMEI_SCAN?.target(record.current_stage);
    const mayOpen=()=>destination&&window.GREENLOOP_CAN?.('view',destination.page);
    if(mayOpen()){
      open.hidden=false;open.dataset.capability='view';open.dataset.capabilityPage=destination.page;
      open.onclick=()=>{if(!valid()||!mayOpen())return;const url=new URL(destination.url,window.location.href);url.searchParams.set('scan_imei',record.primary_imei||String(imei));window.location.assign(url.href);};
    }
    return true;
  }
  function clear() {
    revision++;afterClose=null;
    const details = document.querySelector(".gl-imei-stage-details");
    if (details) details.hidden = true;
    if(dialog)dialog.querySelector('[data-open-current-stage]').hidden=true;
  }
  async function checkPrimary(imei, {isCurrent = () => true} = {}) {
    const value=String(imei || "").trim();if(!/^\d{15}$/.test(value))return true;
    const r=await lookup(value);if(!isCurrent())return false;
    if(!r || r.found && !["primary","secondary"].includes(r.matched_type))throw new Error("Phone identity could not be verified. Refresh before continuing.");
    if(r.matched_type === "secondary"){await show({imei:value,isCurrent,knownRecord:r});return false;}
    return true;
  }
  function dismiss(){revision++;afterClose=null;if(dialog?.open)dialog.close();}
  for(const event of ['pagehide','greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])window.addEventListener(event,()=>{dismiss();if(dialog){dialog.querySelector('[data-notice-imei]').textContent='';dialog.querySelector('[data-notice-stage]').textContent='';dialog.querySelector(':scope > p').textContent='';}});
  window.GREENLOOP_IMEI_STAGE_NOTICE = { show, clear, checkPrimary, lookup, dismiss };
})();
