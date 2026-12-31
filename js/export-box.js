(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#export-box-app");
  const permissionMessage = document.querySelector("#permission-message");
  const imeiInput = document.querySelector("#export-imei");
  const message = document.querySelector("#export-message");
  const boxNumber = document.querySelector("#export-box-number");
  const boxStatus = document.querySelector("#export-box-status");
  const boxCount = document.querySelector("#export-box-count");
  const boxRemaining = document.querySelector("#export-box-remaining");
  const boxTabs = document.querySelector("#export-box-tabs");
  const newBoxButton = document.querySelector("#export-new-box");
  const progressBar = document.querySelector("#export-progress-bar");
  const startNextButton = document.querySelector("#start-next-box");
  const printButton = document.querySelector("#print-box-sheet");
  const tableBody = document.querySelector("#export-box-lines");
  const sortButtons = app.querySelectorAll("[data-box-sort]");
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const sheetTitle = document.querySelector("#export-sheet-title");
  const sheetTotal = document.querySelector("#export-sheet-total");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  const toast = document.querySelector("#toast");

  const confirmPrintButton=document.querySelector("#confirm-box-print");
  let printedSnapshot=null;
  let workflow=null;
  let client;
  let currentBox;
  let openDrafts = [];
  let createRequestId;
  let renderedTabs = "";
  let lines = [];
  let sortField = "", descending = false;
  let issueBoxId=null;
  let scanEntries=[],scanNeedsReload=false;
  let toastTimer;
  let scanning = false;
  let boxBusy = false;
  let scannerLocked=false,scanFocusFrame=0,lastCapture=-Infinity;
  const can = capability => window.GREENLOOP_CAN?.(capability,"export_boxes") === true;

  // Disabled identifier mirrors settle on the next animation frame. Restore
  // scanner focus after that display update, without stealing it from a dialog.
  function focusScanner() {
    cancelAnimationFrame(scanFocusFrame);
    const focus=()=>{
      if(scannerLocked || document.hidden || !can("scan") || imeiInput.disabled || boxBusy ||
        !currentBox || currentBox.box_status!=="open" || !imeiInput.getClientRects().length ||
        document.querySelector('dialog[open],.office-access-lock'))return;
      const active=document.activeElement;
      if(active!==imeiInput && active?.matches('input,textarea,select,[contenteditable="true"]'))return;
      imeiInput.focus({preventScroll:true});
    };
    focus();
    scanFocusFrame=requestAnimationFrame(()=>{focus();scanFocusFrame=requestAnimationFrame(()=>{scanFocusFrame=0;focus();});});
  }

  function getClient() {
    if (!client) client = window.GREENLOOP_GET_CLIENT();
    return client;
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

  function setMessage(text = "", type = "error") {
    message.textContent = text;
    message.classList.toggle("is-visible", Boolean(text));
    message.classList.toggle("is-success", type === "success");
  }

  function showToast(text) {
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.hidden = false;
    toast.classList.add("is-visible");
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toast.classList.remove("is-visible");
    }, 3400);
  }

  function phoneType(line) {
    const labels=[];
    if(line.esim_only===true)labels.push("e-Sim");
    if(line.is_rma===true)labels.push("RMA");
    return labels.join("/") || "-";
  }
  function invalidatePrint() { printedSnapshot=null;confirmPrintButton.hidden=true; }
  function setIssueBox(id) {
    if (issueBoxId !== id) {
      issueBoxId = id;
      for(const entry of scanEntries)entry.finish?.(false);
      scanEntries=[];scanNeedsReload=false;
      sortField = "";
      descending = false;
      invalidatePrint();
    }
  }
  function removableDraft() {
    return can("scan") && currentBox?.box_status === "open" && workflow?.state === "draft" && !workflow?.saved_at;
  }
  function sortedLines() {
    if (!sortField || !can("sort")) return lines;
    return [...lines].sort((a, b) => {
      const first = String(a[sortField] ?? "").trim();
      const second = String(b[sortField] ?? "").trim();
      const firstMissing = !first || first === "-";
      const secondMissing = !second || second === "-";
      if (firstMissing || secondMissing) return Number(firstMissing) - Number(secondMissing);
      const comparison = sortField === "storage_gb" ? Number(first) - Number(second) : collator.compare(first, second);
      return descending ? -comparison : comparison;
    });
  }
  function updateSortHeadings() {
    const canSort = can("sort");
    for (const button of sortButtons) {
      const active = canSort && button.dataset.boxSort === sortField;
      button.closest("th").setAttribute("aria-sort", active ? (descending ? "descending" : "ascending") : "none");
      button.querySelector("span").textContent = active ? (descending ? "↓" : "↑") : "↕";
      button.disabled = !canSort || scannerLocked || boxBusy || scanning;
    }
  }
  function renderTabs() {
    const disabled = boxBusy || scanning || scannerLocked;
    newBoxButton.hidden = !can("scan") || scannerLocked;
    newBoxButton.disabled = disabled || !can("scan");
    const active = currentBox?.box_id;
    const markup = openDrafts.map(box => `<button type="button" class="secondary-button" data-box-tab="${escapeHtml(box.box_id)}" aria-pressed="${active === box.box_id}" data-capability="view" data-capability-page="export_boxes" data-search-read-only><strong>${escapeHtml(box.box_number)}</strong><span class="export-box-tab-count">${box.item_count} pcs</span></button>`).join("");
    if (renderedTabs !== markup) {
      boxTabs.innerHTML = markup;
      renderedTabs = markup;
      const selected = boxTabs.querySelector('[aria-pressed="true"]');
      if (selected) {
        const tab = selected.getBoundingClientRect(), strip = boxTabs.getBoundingClientRect();
        if (tab.right > strip.right) boxTabs.scrollLeft += tab.right - strip.right + 4;
        if (tab.left < strip.left) boxTabs.scrollLeft -= strip.left - tab.left + 4;
      }
    }
    for (const button of boxTabs.children) button.disabled = disabled || !can("view");
  }

  function render(drawRows=true) {
    renderTabs();
    updateSortHeadings();
    const removable=removableDraft();
    document.querySelector('#export-delete-heading').hidden=!removable;
    if (!currentBox) {
      boxNumber.textContent = "No open export box";
      boxStatus.textContent = can("scan") ? "Use + New Box to begin" : "View only";
      boxCount.textContent = sheetTotal.textContent = "0 phones";
      boxRemaining.textContent = "No open box to display";
      progressBar.style.width = "0";
      sheetTitle.textContent = "Export Box";
      startNextButton.disabled = imeiInput.disabled = printButton.disabled = true;
      tableBody.innerHTML = '<tr><td class="export-sheet-empty" colspan="9">No open export box is available.</td></tr>';
      return;
    }
    const count = lines.length,mayRemove=removable;
    const isDraft = workflow?.state === "draft" && !workflow.saved_at;
    const hasCapacity = currentBox.box_status === "open";

    boxNumber.textContent = currentBox.box_number || "Export Box";
    boxStatus.textContent = !workflow ? "Select this box again to refresh" :
      !isDraft ? "Saved to Accounts" : hasCapacity ? "Open for scanning" : "Ready to print and save";
    boxCount.textContent = `${count} phone${count === 1 ? "" : "s"}`;
    const loading=scanEntries.filter(entry=>entry.state==="pending").length;
    boxRemaining.textContent = loading ? loading+" scanned · Loading…" : isDraft && hasCapacity ? "Ready to scan" : "";
    progressBar.style.width = count ? "100%" : "0";
    startNextButton.disabled = scannerLocked || !can("save") || !isDraft || boxBusy || scanning || count === 0 ||
      workflow.printed_revision !== workflow.revision || !workflow.printed_at;
    printButton.disabled = scannerLocked || !can("print") || !isDraft || count === 0 || scanning || boxBusy;
    confirmPrintButton.disabled = scannerLocked || !can("print") || scanning || boxBusy;
    imeiInput.disabled = scanNeedsReload || scannerLocked || !can("scan") || boxBusy || !isDraft || !hasCapacity;
    sheetTitle.textContent = `${currentBox.box_number || "Export Box"} - Export packing list`;
    const channelSummary = window.GREENLOOP_STOCK?.channelSummary?.(lines) || "";
    sheetTotal.textContent = [`${count} valid phone${count === 1 ? "" : "s"}`, channelSummary].filter(Boolean).join(" · ");
    if(!drawRows){tableBody.querySelectorAll('[data-draft-remove]').forEach(b=>b.disabled=boxBusy||scanning);return;}

    const renderLine=line=>`<tr><td>${escapeHtml(line.serial_no)}</td><td>${escapeHtml(line.imei)}</td><td>${escapeHtml(line.model||"-")}</td><td>${escapeHtml(line.storage_gb?`${line.storage_gb} GB`:"-")}</td><td>${escapeHtml(line.final_grade||"-")}</td><td>${escapeHtml(line.color||"-")}</td><td class="export-esim">${phoneType(line)}</td><td>${escapeHtml(line.stock_channel || "Not recorded")}</td><td>${escapeHtml(line.box_number||currentBox.box_number)}</td>${mayRemove?`<td class="export-line-action">${removable?`<button type="button" class="secondary-button" data-draft-remove="${escapeHtml(line.id)}" data-capability="scan" data-capability-page="export_boxes" ${boxBusy||scanning?'disabled':''} aria-label="Delete ${escapeHtml(line.imei)} from this box">Delete</button>`:''}</td>`:''}</tr>`;
    const byImei=new Map(lines.map(line=>[line.imei,line]));
    const intake=new Set(scanEntries.filter(entry=>entry.state==='saved').map(entry=>entry.imei));
    const visibleRows=sortedLines().filter(line=>sortField||!intake.has(line.imei)).map(renderLine);
    for(const entry of scanEntries){
      if(entry.state==='saved'){
        if(!sortField&&byImei.has(entry.imei))visibleRows.push(renderLine(byImei.get(entry.imei)));
        continue;
      }
      const css=entry.state==='error'?'export-scan-issue':'export-scan-loading';
      visibleRows.push('<tr class="'+css+'"><td>—</td><td>'+escapeHtml(entry.imei)+'</td><td colspan="'+(mayRemove?8:7)+'" class="export-scan-reason">'+escapeHtml(entry.reason||'Loading…')+'</td></tr>');
    }
    tableBody.innerHTML=visibleRows.join('')||`<tr><td class="export-sheet-empty" colspan="${9+(mayRemove?1:0)}">Scan the first Ready Stock IMEI to add it to this box.</td></tr>`;

  }

  async function removeDraftLine(itemId) {
    if (scannerLocked || !removableDraft() || boxBusy || scanning) return;
    boxBusy=true;render();setMessage();
    try {
      const {error}=await getClient().rpc('remove_draft_box_imei_v1',{p_box_id:currentBox.box_id,p_revision:workflow.revision,p_item_id:itemId});
      if(error)throw error;
      await loadWorkflow();
      scanEntries=scanEntries.filter(entry=>entry.state!=="saved"||lines.some(line=>line.imei===entry.imei));
      setMessage('Phone removed from this draft box and returned to Ready Stock. Print the updated sheet before saving.','success');
    } catch(error) {
      setMessage(error.message||'The phone could not be removed.');
      try { await loadWorkflow(); } catch (_) {}
    } finally { boxBusy=false;render();focusScanner(); }
  }
  function assertBoxAccess() {
    if (scannerLocked || !can("view")) throw Error("Box Entry access changed. Reload the page to continue.");
  }

  async function readDrafts() {
    const { data, error } = await getClient().rpc("list_open_export_box_drafts_v1");
    if (error) throw error;
    assertBoxAccess();
    if (!Array.isArray(data) || new Set(data.map(box => box?.box_id)).size !== data.length ||
      data.some(box => !box?.box_id || !box.box_number || !Number.isSafeInteger(box.item_count) || box.item_count < 0)) {
      throw Error("The open box list could not be verified. Refresh Box Entry.");
    }
    return data;
  }

  async function createDraft(forceNew) {
    const requestId = forceNew ? (createRequestId ||= crypto.randomUUID()) : crypto.randomUUID();
    const { data, error } = await getClient().rpc("create_open_export_box_draft_v1", {
      p_request_id: requestId, p_force_new: forceNew
    });
    if (error) throw error;
    assertBoxAccess();
    if (typeof data !== "string" || !data) throw Error("The new box could not be verified. Try opening it again.");
    return data;
  }

  async function readBox(boxId) {
    const { data, error } = await getClient().rpc("get_box_workflow_v1", { p_box_id: boxId });
    if (error) throw error;
    assertBoxAccess();
    if (data?.box?.box_id !== boxId || !Number.isSafeInteger(data.box.revision) || !Array.isArray(data.lines)) {
      throw Error("The selected box could not be verified. Refresh Box Entry.");
    }
    return data;
  }

  function applyBox(data) {
    setIssueBox(data?.box.box_id);
    currentBox = workflow = data?.box ?? null;
    lines = data?.lines ?? [];
    const draft = openDrafts.find(box => box.box_id === currentBox?.box_id);
    if (draft) draft.item_count = lines.length;
    invalidatePrint();
  }

  async function loadCurrentBox(preferredId, createIfEmpty = false) {
    let drafts = await readDrafts();
    if (!drafts.length && createIfEmpty && can("scan")) {
      preferredId = await createDraft(false);
      drafts = await readDrafts();
    }
    const next = preferredId ? drafts.find(box => box.box_id === preferredId) : drafts[0];
    if (preferredId && !next) {
      openDrafts = drafts;
      if (!drafts.some(box => box.box_id === currentBox?.box_id)) applyBox(null);
      throw Error("That box is no longer open. Select an open box.");
    }
    const data = next ? await readBox(next.box_id) : null;
    if (data && (data.box.state !== "draft" || data.box.saved_at)) {
      throw Error("This box was already saved. Refresh Box Entry.");
    }
    openDrafts = drafts;
    applyBox(data);
    imeiInput.value = "";
  }

  async function loadWorkflow() {
    if (!currentBox?.box_id) return;
    invalidatePrint();
    workflow = null;
    const data = await readBox(currentBox.box_id);
    applyBox(data);
  }

  async function chooseDraft(id, forceNew = false) {
    if (scannerLocked || !can("view") || boxBusy || scanning ||
      (forceNew && !can("scan"))) return;
    boxBusy = true;

    setMessage();
    render(false);
    try {
      if (forceNew) id = await createDraft(true);
      await loadCurrentBox(id);
      scanNeedsReload=false;
      if (forceNew) createRequestId = undefined;
    } catch (error) {
      setMessage(error.message || "The selected box could not be opened.");
    } finally {
      boxBusy = false;
      render();
      if (can("scan")) focusScanner();
      else boxTabs.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
    }
  }

  async function downloadCurrentBox(kind){
    if(scannerLocked||!can('view')||!can('print')||boxBusy||scanning||!lines.length)return;
    const id=currentBox.box_id;boxBusy=true;render();
    const allowed=()=>can('view')&&can('print')&&currentBox?.box_id===id&&!scannerLocked;
    try{const data=await readBox(id);await window.GREENLOOP_REPORT_DOWNLOADS.output(kind,window.GREENLOOP_REPORT_DOWNLOADS.boxReport(data),allowed,'export_boxes','print');}catch(e){setMessage(e.message);}finally{boxBusy=false;render();}
  }
  const downloadActions=document.createElement('span');downloadActions.className='box-actions';printButton.before(downloadActions);
  Promise.resolve(window.GREENLOOP_ACCESS_READY).then(()=>{downloadActions.innerHTML=window.GREENLOOP_REPORT_DOWNLOADS.buttons('data-export-current','export_boxes','print');});
  downloadActions.addEventListener('click',e=>{const b=e.target.closest('[data-export-current]');if(b)downloadCurrentBox(b.dataset.exportCurrent);});
  async function printBox() {
    if(scannerLocked || !can("print") || boxBusy || scanning || !lines.length || workflow?.state !== "draft")return;
    boxBusy=true;render();setMessage();
    try {
      await loadWorkflow();
      if (workflow.state !== "draft" || !lines.length) throw Error("This box is empty or already saved.");
      const snapshot={boxId:currentBox.box_id,revision:workflow.revision};
      await window.GREENLOOP_BOX_PRINT.open({box:{...workflow},lines:[...lines]},{allowed:()=>!scannerLocked && can("print") && currentBox?.box_id === snapshot.boxId});
      assertBoxAccess();
      printedSnapshot=snapshot;
      confirmPrintButton.hidden=!can("print");
      setMessage("Print from the preview. After printing succeeds, close the preview and choose Printing completed.","success");
    } catch(error){setMessage(error.message || "Printing could not start.");}
    finally{boxBusy=false;render();}
  }
  async function confirmPrint() {
    if(scannerLocked || !can("print") || boxBusy || scanning || !printedSnapshot || printedSnapshot.boxId !== currentBox?.box_id)return;
    boxBusy=true;render();
    try {
      const {error}=await getClient().rpc("mark_box_printed_v1",{p_box_id:printedSnapshot.boxId,p_revision:printedSnapshot.revision});if(error)throw error;
      await loadWorkflow();setMessage("Printing confirmed. Save Box to send it to Accounts.","success");
    }catch(error){printedSnapshot=null;confirmPrintButton.hidden=true;setMessage(error.message);}
    finally{boxBusy=false;render();}
  }
  function applyScanSnapshot(data,imeis) {
    if(!data?.box || data.box.box_id!==currentBox.box_id || !Number.isSafeInteger(data.box.revision) ||
      !Array.isArray(data.lines) || !Array.isArray(data.results) || data.results.length!==imeis.length ||
      data.results.some((r,i)=>r.imei!==imeis[i] || typeof r.ok!=="boolean") ||
      data.loaded!==data.results.filter(r=>r.ok).length ||
      data.results.some(r=>r.ok&&!data.lines.some(line=>line.imei===r.imei)))throw Error("The scan response could not be verified. Check the box before retrying.");
    applyBox(data);
  }
  function queueScans(values,options) {
    if(scanNeedsReload||scannerLocked||!can("scan")||boxBusy||workflow?.state!=="draft"||currentBox?.box_status!=="open"){
      return Promise.resolve({loaded:0,issues:[]});
    }
    const paste=options.paste?{}:null;
    const accepted=values.map(imei=>({imei,paste,isCurrent:options.isCurrent,reason:"",state:"pending"}));
    const rejected=(options.rejected||[]).map(item=>({imei:item.imei,reason:item.message,state:"error"}));
    scanEntries.push(...accepted,...rejected);
    const result=Promise.all(accepted.map(entry=>new Promise(resolve=>{entry.finish=resolve;})));
    imeiInput.value="";
    lastCapture=performance.now();
    if(!scanning&&accepted.length){
      setMessage();
      scanning=true;
      void drainScans(currentBox.box_id);
    }
    render();
    return result.then(results=>({loaded:results.filter(Boolean).length,issues:[]}));
  }

  function settleScan(entry,ok,reason="") {
    entry.state=ok?"saved":"error";
    entry.reason=reason;
    entry.finish?.(ok);
    delete entry.finish;
  }

  async function drainScans(boxId) {
    const active=()=>!scannerLocked&&can("scan")&&currentBox?.box_id===boxId;
    let failed=false;
    try{
      while(active()){
        const waiting=scanEntries.filter(entry=>entry.state==="pending");
        if(!waiting.length)break;
        const paste=waiting[0].paste;
        const nextPaste=waiting.findIndex(entry=>entry.paste!==paste);
        const group=waiting.slice(0,nextPaste<0?undefined:nextPaste);
        if(!paste)group.length=Math.min(group.length,25);
        for(const entry of group)if(!entry.isCurrent())settleScan(entry,false,"Scan was cancelled.");
        const pending=group.filter(entry=>entry.state==="pending");
        if(!pending.length)continue;
        const candidates=[];
        try{
          const identities=await window.GREENLOOP_IMEI_CANONICAL.resolve(pending.map(entry=>entry.imei),active);
          if(!active())return;
          const seen=new Set(lines.map(line=>line.imei));
          for(const entry of pending){
            if(!entry.isCurrent()){settleScan(entry,false,"Scan was cancelled.");continue;}
            const identity=identities.get(entry.imei);
            if(!identity){settleScan(entry,false,"Could not verify this IMEI. Scan again.");continue;}
            entry.imei=identity.imei;
            if(seen.has(entry.imei)){settleScan(entry,false,"Duplicate IMEI in this box.");continue;}
            seen.add(entry.imei);
            candidates.push(entry);
          }
        }catch(error){
          if(!active())return;
          for(const entry of pending)settleScan(entry,false,error.message||"Could not verify this IMEI. Scan again.");
          render();
          continue;
        }

        if(candidates.length){
          const imeis=candidates.map(entry=>entry.imei);
          try{
            const {data,error}=await getClient().rpc("scan_imeis_to_selected_export_box_v1",{p_box_id:boxId,p_revision:workflow.revision,p_imeis:imeis});
            if(!active())return;
            if(error)throw error;
            applyScanSnapshot(data,imeis);
            const rejected=[];
            for(const [i,entry] of candidates.entries()){
              const result=data.results[i];
              settleScan(entry,result.ok,result.message);
              if(!result.ok)rejected.push(entry);
            }
            render();
            // A rejected phone stays in its line. Add its authorized current stage when available.
            for(let offset=0;offset<rejected.length&&active();offset+=4){
              await Promise.allSettled(rejected.slice(offset,offset+4).map(async entry=>{
                const record=await window.GREENLOOP_IMEI_STAGE_NOTICE?.lookup?.(entry.imei);
                if(active()&&record?.current_stage)entry.reason+=" · Current stage: "+(window.GREENLOOP_DEPT_NAME?.(record.current_stage)||record.current_stage);
              }));
            }
          }catch(error){
            if(!active())return;
            // Read once after an ambiguous response. Never replay a box write.
            let verified=false;
            try{await loadWorkflow();verified=active();}catch{}
            if(!active())return;
            for(const entry of candidates){
              const saved=verified&&lines.some(row=>row.imei===entry.imei);
              const reason=verified?(error.message||"Scan could not be saved. Check the box and scan again."):"Save could not be verified. Reload Box Entry before retrying.";
              settleScan(entry,saved,saved?"":reason);
            }
            failed=!verified;
            if(failed)scanNeedsReload=true;
          }
        }
        if(failed||workflow?.state!=="draft"||currentBox?.box_status!=="open")break;
        render();
      }
    }finally{
      for(const entry of scanEntries.filter(row=>row.state==="pending")){
        settleScan(entry,false,failed?"Waiting scans stopped. Reload Box Entry before retrying.":"Box unavailable. Select an open box and scan again.");
      }
      scanning=false;
      if(!scannerLocked){render();focusScanner();}
    }
  }

  function scanImei() {
    const imei=imeiInput.value.replace(/\D/g,"").slice(0,15);
    if(!imei)return;
    if(imei.length!==15){
      void queueScans([],{isCurrent:()=>!scannerLocked,rejected:[{imei,message:"Use a valid 15-digit IMEI."}]});
      return;
    }
    void queueScans([imei],{isCurrent:()=>!scannerLocked});
  }

  async function finishAndStartNext() {
    if (scannerLocked || !currentBox || workflow?.state !== "draft" || !can("save") || scanning || boxBusy || !lines.length) return;
    if (workflow.printed_revision !== workflow.revision || !workflow.printed_at) {
      setMessage("Print and confirm printing before saving this box.");
      return;
    }
    boxBusy = true;

    render();
    try {
      const { box_id: savedId, box_number: savedNumber } = currentBox;
      const { error } = await getClient().rpc("close_export_box", { p_box_id: savedId });
      if (error) throw error;
      assertBoxAccess();
      openDrafts = openDrafts.filter(box => box.box_id !== savedId);
      applyBox(null);
      try {
        await loadCurrentBox(undefined, true);
        setMessage(savedNumber + " saved to Accounts." + (currentBox ? " " + currentBox.box_number + " selected." : ""), "success");
      } catch (error) {
        setMessage(savedNumber + " saved to Accounts. " + (error.message || "Refresh Box Entry to load the open boxes."));
      }
    } finally { boxBusy = false; render(); focusScanner(); }
  }

  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) {
      permissionMessage.textContent = "Supabase authentication is not configured.";
      permissionMessage.hidden = false;
      return;
    }
    const { data: sessionData } = await getClient().auth.getSession();
    if (!sessionData.session) { window.location.replace("index.html"); return; }
    const { data: canUse, error } = await getClient().rpc("has_role", {
      required_roles: ["super_admin", "owner", "manager", "production", "shipping"]
    });
    if (error) throw error;
    if (!canUse) {
      permissionMessage.textContent = "Your account does not have Export Box permission.";
      permissionMessage.hidden = false;
      return;
    }
    await window.GREENLOOP_ACCESS_READY;
    if (window.GREENLOOP_PAGE_ACCESS?.pageKey !== "export_boxes") return;
    app.hidden = false;
    boxBusy = true;
    render();
    try { await loadCurrentBox(undefined, true); }
    finally { boxBusy = false; render(); focusScanner(); }
  }

  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  window.GREENLOOP_BULK_IMEI?.register({selector:'#export-imei',capability:'scan',cancellable:false,inlineIssues:true,canonical:false,load:(imeis,options)=>queueScans(imeis,{...options,paste:true})});
  imeiInput.addEventListener("input", () => {
    imeiInput.value = imeiInput.value.replace(/\D/g, "").slice(0, 15);

    if (imeiInput.value.length === 15) void scanImei();
  });
  imeiInput.addEventListener("keydown", (event) => {
    // A scanner Tab suffix must not move focus out of the scanner.
    if(event.key==="Tab" && !imeiInput.value && performance.now()-lastCapture<250){event.preventDefault();return;}
    if (event.key === "Enter" || event.key === "Tab" && /^\d{15}$/.test(imeiInput.value)) { event.preventDefault(); scanImei(); }
  });
  startNextButton.addEventListener("click", () => finishAndStartNext().catch((error) => setMessage(error.message || "The next export box could not be opened.")));
  printButton.addEventListener("click", printBox);
  confirmPrintButton.addEventListener("click", confirmPrint);
  newBoxButton.addEventListener("click", () => chooseDraft(null, true));
  boxTabs.addEventListener("click", event => {
    const tab = event.target.closest("[data-box-tab]");
    if (tab) void chooseDraft(tab.dataset.boxTab);
  });
  for (const button of sortButtons) {
    button.addEventListener("click", event => {
      if (button.disabled || !can("sort")) return;
      const field = button.dataset.boxSort;
      descending = sortField === field && !descending;
      sortField = field;
      render();
      if (event.detail > 0) focusScanner();
    });
  }
  tableBody.addEventListener('click',event=>{const button=event.target.closest('[data-draft-remove]');if(button)removeDraftLine(button.dataset.draftRemove);});
  for(const event of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])window.addEventListener(event,()=>{scannerLocked=true;cancelAnimationFrame(scanFocusFrame);openDrafts=[];applyBox(null);imeiInput.value="";setMessage();render();});
  window.addEventListener("pagehide",()=>{scannerLocked=true;cancelAnimationFrame(scanFocusFrame);});
  initialize().catch((error) => {
    permissionMessage.textContent = error.message || "Export Boxes could not be loaded.";
    permissionMessage.hidden = false;
  });
})();
