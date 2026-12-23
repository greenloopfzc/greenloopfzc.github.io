(() => {
  "use strict";

  const get = selector => document.querySelector(selector);
  const byId = id => document.getElementById(id);
  const referenceFields = {supplier:"Supplier",batch:"Batch",customer:"Customer",export_box:"Export box"};
  const allowed = capability => window.GREENLOOP_CAN?.(capability,"rma")===true;
  const validImei = value => /^\d{15}$/.test(value);
  const field = (form,name) => form.elements.namedItem(name);
  const customer = row => window.GREENLOOP_PARTNER_LABEL?.(row.customer_code,row.customer_name,"Not recorded")
    || row.customer_code || "Not recorded";
  const date = value => value ? new Date(value+"T12:00:00Z").toLocaleDateString("en-GB",{
    dateStyle:"medium",timeZone:"Asia/Dubai"
  }) : "—";
  const nowDubai = () => new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dubai",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const source = {opening:"Opening Stock",legacy:"Legacy RMA",export:"Software export"};
  const stages = {initial_qc_pending:"Initial QC",laboratory_pending:"Lab & Glass",laboratory_in_progress:"Lab & Glass",
    glass_pending:"Lab & Glass",glass_in_progress:"Lab & Glass",final_qc_pending:"Final QC",frame_pending:"B-DEPT",
    production_pending:"Ready Stock",qc_passed:"Ready Stock",box_entry:"Box Entry",accounts_pending:"Accounts",shipped:"Stock Exported"};

  async function rpc(name,args={}) {
    const {data,error} = await window.GREENLOOP_GET_CLIENT().rpc(name,args);
    if(error)throw error;
    return data;
  }
  function status(node,message="",error=false) {
    node.textContent=message;
    node.classList.toggle("is-error",error);
  }
  function option(label,value) {
    const node=document.createElement("option");
    node.textContent=label;node.value=value;
    return node;
  }
  function facts(container,values) {
    container.replaceChildren(...values.map(([label,value])=>{
      const wrapper=document.createElement("div");
      const title=document.createElement("dt");
      const body=document.createElement("dd");
      title.textContent=label;
      body.textContent=value??"—";
      if(label==="IMEI"&&validImei(value))body.dataset.glCopyIdentifier="";
      wrapper.append(title,body);
      return wrapper;
    }));
    container.hidden=!values.length;
  }
  function validateReceipt(row) {
    if (!row?.id||typeof row.number!=="string"||typeof row.received_on!=="string"||
      ![row.quantity,row.entered,row.remaining].every(value=>Number.isSafeInteger(value)&&value>=0)||
      row.quantity<1||row.entered+row.remaining!==row.quantity)throw Error("Receipt progress could not be verified.");
    return row;
  }

  const receivedPanel=byId("rma-received-panel"),entryPanel=byId("rma-entry-panel");
  const receiptForm=byId("rma-receipt-form"),customerField=byId("rma-receipt-customer");
  const addCustomer=byId("rma-add-customer"),customerDialog=byId("rma-customer-dialog");
  const customerForm=byId("rma-customer-form"),customerName=byId("rma-customer-name");
  const customerNotice=byId("rma-customer-notice");
  const receivedOn=byId("rma-receipt-date"),qty=byId("rma-receipt-qty"),receiptNotice=byId("rma-receipt-notice");
  const receiptSelect=byId("rma-entry-receipt"),progress=byId("rma-receipt-progress");
  const workspace=byId("rma-phone-workspace");
  const preview=byId("rma-preview"),phoneForm=byId("rma-save-phone"),legacy=byId("rma-legacy-fields");
  const imeiDisplay=byId("rma-reader-imei"), savePhoneButton=phoneForm.querySelector("[type=submit]");
  const legacyFields=[...phoneForm.querySelectorAll("[data-rma-legacy-field]")];
  const autoControls=[...entryPanel.querySelectorAll("[data-rma-autosave]")];
  let autoSave=false, singleTimer, autoBlocked=false, readerDeferred=false, singleArmed=false, singleEdited=false;
  const entryNotice=byId("rma-entry-notice"),readerStatus=byId("rma-cable-status"),useCable=byId("rma-use-cable");
  const report=byId("rma-case-report"),viewButtons=[...document.querySelectorAll("[data-rma-view]")];
  let currentView="received",selected=null,review=null,cableReading=null,lastSaved="",readerPromise;
  let blocked=true,previewVersion=0,writeBusy=false,lookupBusy=false,receiptCommand=null,phoneCommand=null;
  let customersLoaded=false,customerGeneration=0;
  const canWork=()=>!blocked&&allowed("view");
  const canSave=()=>canWork()&&allowed("entry");
  let bulkUnlock;
  const bulk=window.GREENLOOP_RMA_BULK_ENTRY.mount(byId("rma-bulk-workspace"),{
    rpc,validateReceipt,verifyPreview,showPreviousReference,connectedPhone,cableFields,auto:()=>autoSave,
    maySave:()=>canSave()&&currentView==="entry",receipt:()=>selected,busy:()=>writeBusy,
    setBusy(active) {
      if (active) bulkUnlock=setLockedControls(true);
      else {bulkUnlock?.();bulkUnlock=null;}
      writeBusy=active;
      syncSingleControls();
      if(!active){flushCable();scheduleSingle();}
    },
    afterSave(receipt, capturedImei, canonicalImei) {
      selected=receipt;pendingOptions=pendingOptions.filter(row=>row.id!==receipt.id);
      if(!receipt.remaining||cableReading?.imei===capturedImei||review?.data.imei===canonicalImei)clearReview();
      drawSelection();
    },
    refresh:committed,
    selectBulk(phone) {
      singleArmed=false;
      if(!phone||cableReading?.imei!==phone.imei)return true;
      if(singleEdited||phoneCommand){
        status(entryNotice,"This phone has changes in single entry. Save it there.",true);
        return false;
      }
      clearReview();syncSingleControls();
      return true;
    },
  });
  const canAddCustomer=()=>canSave()&&window.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true
    && window.GREENLOOP_CAN?.("manage_customers","accounts")===true;
  function historyRefresh() {document.dispatchEvent(new Event("greenloop:rma-history-refresh"));}
  function committed() {
    document.dispatchEvent(new Event("greenloop:workflow-committed"));
    document.dispatchEvent(new Event("greenloop:notifications-changed"));
    void pending.load();historyRefresh();
  }

  function receiptPager(mode,render) {
    const list=get('[data-receipt-list="'+mode+'"]');
    const form=list.querySelector("[data-receipt-filter]");
    const notice=list.querySelector("[data-receipt-status]");
    const prev=list.querySelector("[data-receipt-prev]"),next=list.querySelector("[data-receipt-next]");
    const range=list.querySelector("[data-receipt-range]"),pagination=list.querySelector("[data-receipt-pagination]");
    let offset=0,total=0,search="",version=0;
    async function load() {
      if(!canWork()||currentView!==mode)return;
      const ticket=++version;
      prev.disabled=next.disabled=true;
      status(notice,"Loading receipts…");
      try {
        const data=await rpc("get_rma_receipts_v1",{p_pending:mode==="entry",p_offset:offset,p_search:search||null});
        if(ticket!==version||!canWork()||currentView!==mode)return;
        total=data?.total;
        if(!Number.isSafeInteger(total)||total<0||!Array.isArray(data.rows)||
          data.rows.length!==Math.min(50,Math.max(0,total-offset)))throw Error("Receipt list could not be verified.");
        if(offset&&offset>=total){offset=Math.max(0,Math.floor((total-1)/50)*50);return load();}
        render(data.rows.map(validateReceipt),offset);
        status(notice,total?"":mode==="entry"?"No pending receipts match.":"No receipts match.");
        range.textContent=total?(offset+1)+"–"+Math.min(offset+50,total)+" of "+total:"";
        if(pagination)pagination.hidden=total<=50;
        prev.disabled=offset===0;next.disabled=offset+50>=total;
      } catch(error) {
        if(ticket!==version||!canWork())return;
        status(notice,error.message||"Receipts could not load.",true);
      }
    }
    form.addEventListener("submit",event=>{
      event.preventDefault();
      search=form.querySelector("input").value.trim();offset=0;void load();
    });
    prev.addEventListener("click",()=>{if(offset>0){offset-=50;void load();}});
    next.addEventListener("click",()=>{if(offset+50<total){offset+=50;void load();}});
    return {load,reset:()=>{++version;offset=0;search="";total=0;form.reset();range.textContent="";status(notice);}};
  }

  const received = receiptPager("received",(rows,offset)=>{
    const tbody=receivedPanel.querySelector("[data-receipt-rows]");
    tbody.replaceChildren(...rows.map((row,index)=>{
      const tr=document.createElement("tr");
      const number=document.createElement("button");
      number.type="button";number.className="secondary-button";number.textContent=row.number;
      number.dataset.capability="view";number.dataset.searchReadOnly="";
      number.addEventListener("click",()=>switchView("entry",row));
      for(const value of [offset+index+1,number,customer(row),date(row.received_on),row.quantity,row.entered,row.remaining]){
        const cell=tr.insertCell();
        if(value===number)cell.append(number);else cell.textContent=value;
      }
      return tr;
    }));
  });
  let pendingOptions=[];
  const pending=receiptPager("entry",rows=>{
    pendingOptions=rows;
    if(selected&&!writeBusy)selected=rows.find(row=>row.id===selected.id)||selected;
    drawSelection();
  });
  function drawSelection() {
    const rows=selected&&!pendingOptions.some(row=>row.id===selected.id)?[selected,...pendingOptions]:pendingOptions;
    receiptSelect.replaceChildren(option("Select receipt",""),...rows.map(row=>
      option(row.number+" · "+customer(row)+" · "+row.remaining+" remaining",row.id)));
    receiptSelect.value=selected?.id||"";
    facts(progress,selected?[
      ["RMA Receipt No.",selected.number],["Customer",customer(selected)],
      ["Received date · UAE",date(selected.received_on)],["Received",selected.quantity],
      ["Entered",selected.entered],["Remaining",selected.remaining]
    ]:[]);
    workspace.hidden=!selected?.remaining;
    const empty=byId("rma-select-to-enter");
    empty.hidden=Boolean(selected?.remaining);
    empty.textContent=selected?"This receipt is complete. Select another pending receipt.":"Select a pending customer receipt.";
    syncReaderControls();
  }

  function syncReaderControls() {
    syncSingleControls();
    bulk.update();
    scheduleSingle();
  }

  async function loadCustomers(selectedId=customerField.value,force=false) {
    receiptForm.hidden=!canSave();
    addCustomer.hidden=!canAddCustomer();
    if(!canSave()||customersLoaded&&!force)return;
    const ticket=++customerGeneration;
    const rows=await rpc("get_rma_receipt_customers_v1");
    if(ticket!==customerGeneration||!canSave())return;
    if(!Array.isArray(rows)||rows.some(row=>!row?.id||typeof row.customer_code!=="string"))throw Error("Customer list could not be verified.");
    if(force&&!rows.some(row=>row.id===selectedId))throw Error("Customer was saved. Retry to load it in the dropdown.");
    customerField.replaceChildren(option("Select customer",""),...rows.map(row=>option(customer(row),row.id)));
    customerField.value=rows.some(row=>row.id===selectedId)?selectedId:"";
    customersLoaded=true;
  }

  function connectedPhone() {
    const phone=window.GREENLOOP_GET_CONNECTED_DEVICE?.();
    return validImei(phone?.imei)?phone:null;
  }
  function cableFields(phone) {
    if(!phone)return {};
    return {imei2:phone.imei2||null,platform:phone.platform||null,brand:phone.brand||null,model:phone.model||null,
      storage_gb:phone.storageGb||null,color:phone.color||null,battery_health:phone.batteryHealth===""?null:phone.batteryHealth??null,
      battery_unavailable:phone.batteryHealthUnavailable===true,serial:phone.serialNumber||null,region:phone.phoneRegion||null};
  }
  function beginCable() {
    if(readerPromise)return;
    const loadScript=src=>new Promise((resolve,reject)=>{
      const script=document.createElement("script");script.src=src;
      script.onload=resolve;script.onerror=()=>{script.remove();reject(Error("Cable Reader could not load."));};
      document.head.append(script);
    });
    readerPromise=loadScript("js/reader-connection.js?v=20261106-reader-port-fallback-1")
      .then(()=>loadScript("js/device-reader.js?v=20261124-cable-reader-latency-1"))
      .catch(error=>{readerPromise=null;if(canWork())status(readerStatus,error.message,true);});
  }
  function clearReview(message="") {
    ++previewVersion;
    clearTimeout(singleTimer);
    review=phoneCommand=cableReading=null;lookupBusy=autoBlocked=singleEdited=false;
    facts(preview,[]);
    showPreviousReference(byId("rma-reference-field"));
    phoneForm.reset();imeiDisplay.value="";
    byId("rma-saved-case").hidden=true;
    status(entryNotice,message);
  }
  function selectReceipt(row) {
    selected=row;readerDeferred=singleArmed=false;
    clearReview();drawSelection();
    if(currentView==="entry"&&row?.remaining) {
      beginCable();
      handleCable();
    }
  }
  function switchView(mode,row) {
    if(!canWork()||writeBusy)return;
    currentView=mode;
    receivedPanel.hidden=mode!=="received";
    entryPanel.hidden=report.hidden=mode!=="entry";
    if(row||mode==="received")selectReceipt(row??null);
    for(const button of viewButtons)button.setAttribute("aria-pressed",String(button.dataset.rmaView===mode));
    if(mode==="entry"){
      beginCable();
      void pending.load();
      historyRefresh();
    }else{
      void loadCustomers().catch(error=>{
        if(canSave())status(receiptNotice,error.message||"Customers could not load.",true);
      });
      void received.load();
    }
  }
  function setLockedControls(locked) {
    const controls=[...receiptForm.elements,...customerForm.elements,...phoneForm.elements,receiptSelect,useCable,...viewButtons];
    const prior=controls.map(control=>[control,control.disabled]);
    if(locked)for(const control of controls)control.disabled=true;
    return ()=>{for(const [control,disabled] of prior)control.disabled=disabled;};
  }

  addCustomer.addEventListener("click",()=>{
    if(!canAddCustomer()||writeBusy)return;
    customerForm.reset();status(customerNotice);
    customerDialog.showModal();
    customerName.focus();
  });
  byId("rma-customer-cancel").addEventListener("click",()=>customerDialog.close());
  customerDialog.addEventListener("cancel",event=>{if(writeBusy)event.preventDefault();});
  customerForm.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!canAddCustomer()||!customerDialog.open||writeBusy)return;
    const name=customerName.value.trim().replace(/\s+/g," ");
    if(!name){status(customerNotice,"Enter the customer name.",true);return;}
    const unlock=setLockedControls(true);writeBusy=true;
    let selectedCustomer=false;
    status(customerNotice,"Saving customer…");
    try{
      const id=await rpc("add_accounts_customer_v1",{p_name:name});
      if(!canAddCustomer()||!customerDialog.open)return;
      if(typeof id!=="string"||!id)throw Error("Customer save could not be confirmed.");
      await loadCustomers(id,true);
      if(!canAddCustomer()||!customerDialog.open)return;
      receiptCommand=null;selectedCustomer=true;
      customerDialog.close();
      status(receiptNotice,"Customer selected.");
    }catch(error){
      if(canAddCustomer()&&customerDialog.open)status(customerNotice,error.message||"Customer could not be saved.",true);
    }finally{
      writeBusy=false;unlock();
      if(selectedCustomer&&canSave())qty.focus();
    }
  });

  receiptForm.addEventListener("input",()=>{receiptCommand=null;});
  receiptForm.addEventListener("submit",async event=>{
    event.preventDefault();
    if(!canSave()||writeBusy)return;
    receiptCommand||={p_customer:customerField.value,p_received_on:receivedOn.value,p_quantity:Number(qty.value),p_request_id:crypto.randomUUID()};
    const unlock=setLockedControls(true);writeBusy=true;
    status(receiptNotice,"Saving receipt…");
    try{
      const row=validateReceipt(await rpc("create_rma_receipt_v1",receiptCommand));
      if(!canSave())return;
      receiptCommand=null;qty.value="";
      status(receiptNotice,row.number+" saved. "+row.quantity+" phones received.");
      void received.load();
    }catch(error){if(canSave())status(receiptNotice,error.message||"Save could not be confirmed. Retry the receipt.",true);}
    finally{writeBusy=false;unlock();}
  });

  const needsLegacy = () => review?.data.kind==="legacy"&&!review.data.already_saved;

  function syncSingleControls() {
    const active=canSave()&&currentView==="entry"&&Boolean(selected?.remaining)&&!writeBusy&&!lookupBusy;
    useCable.disabled=!canWork()||writeBusy||lookupBusy||!selected?.remaining||!connectedPhone();
    savePhoneButton.disabled=!active||!review;
    const legacyEditable=active&&needsLegacy();
    for(const input of legacyFields)input.disabled=!legacyEditable;
    field(phoneForm,"legacy_confirmed").disabled=!legacyEditable;
    legacy.hidden=!needsLegacy();
    const reason=field(phoneForm,"reason");
    const existing=review?.data.already_saved===true;
    reason.disabled=!active||!review||existing;
    byId("rma-reason-field").hidden=existing;
    for(const toggle of autoControls) {
      toggle.checked=autoSave;
      toggle.disabled=!canSave()||!selected?.remaining||currentView!=="entry";
      toggle.closest("label").querySelector("strong").textContent=autoSave?"ON":"OFF";
    }
  }
  function showPhone(data, initial) {
    const capture=cableFields(cableReading);
    imeiDisplay.value=data.imei;
    const values={...capture,model:data.model||capture.model,storage_gb:data.storage_gb??capture.storage_gb,
      color:data.color||capture.color,battery_health:data.battery_health??capture.battery_health};
    for(const input of legacyFields) {
      if(initial||!input.value)input.value=values[input.name]??({platform:"ios",brand:"Apple"})[input.name]??"";
    }
    const context=[["Return type",source[data.kind]],["Current stage",stages[data.current_stage]||data.current_stage]];
    if(data.original_export_at)context.push(["Export date · UAE",new Date(data.original_export_at).toLocaleDateString("en-GB",{dateStyle:"medium",timeZone:"Asia/Dubai"})]);
    facts(preview,context.filter(([,value])=>value));
    showPreviousReference(byId("rma-reference-field"),data.previous_reference_data);
  }
  function showPreviousReference(host, data) {
    host.replaceChildren();
    host.hidden=data===undefined;
    if(host.hidden)return;
    const heading=document.createElement("strong");
    heading.textContent="Previous reference";
    host.append(heading);
    for(const [key,label] of Object.entries(referenceFields)){
      if(!data?.[key])continue;
      const line=document.createElement("div");
      line.textContent=label+" · "+data[key];
      host.append(line);
    }
    if(data===null){
      const empty=document.createElement("div");
      empty.textContent="No Previous Data Available";
      host.append(empty);
    }
  }
  function verifyPreview(data,receiptId) {
    if(!source[data?.kind]||!validImei(data.imei)||!/^[a-f0-9]{32}$/.test(data.context_token)||
      validateReceipt(data.receipt).id!==receiptId)throw Error("The phone preview could not be verified.");
    const previous=data.previous_reference_data;
    if(previous!==null&&(!previous||typeof previous!=="object"||Array.isArray(previous)||
      !Object.keys(previous).length||Object.entries(previous).some(([key,value])=>
        !Object.hasOwn(referenceFields,key)||typeof value!=="string"||!value.trim())))
      throw Error("Previous reference could not be verified. Review this phone again.");
  }
  async function reviewPhone(phone) {
    if(!canWork()||!selected?.remaining||writeBusy||!validImei(phone?.imei))return;
    const scanned=phone.imei,receiptId=selected.id;
    clearReview("Reviewing the connected phone…");
    cableReading={...phone};imeiDisplay.value=scanned;
    const ticket=previewVersion;
    lookupBusy=true;syncReaderControls();
    try{
      const data=await rpc("preview_rma_receipt_phone_v1",{p_receipt_id:receiptId,p_imei:scanned});
      if(ticket!==previewVersion||!canWork()||currentView!=="entry")return;
      verifyPreview(data,receiptId);
      if(!bulk.releaseForSingle(data.imei)){
        clearReview("This phone is already in the bulk tray.");
        syncReaderControls();
        return;
      }
      selected=data.receipt;
      review={data,scanned,receiptId};
      showPhone(data,true);
      const saved=byId("rma-saved-case");
      saved.hidden=!data.already_saved;
      saved.textContent=data.already_saved?"Link existing RMA record · "+data.reason:"";
      status(entryNotice);
    }catch(error){if(ticket===previewVersion&&canWork())status(entryNotice,error.message||"IMEI could not be reviewed.",true);}
    finally{if(ticket===previewVersion){lookupBusy=false;drawSelection();}}
  }
  function useConnected() {
    const phone=connectedPhone();
    if(!canWork()||currentView!=="entry"||!selected?.remaining||writeBusy||!phone)return;
    if(!bulk.releaseForSingle(phone.imei)){
      status(entryNotice,"This phone is already in the bulk tray.",true);return;
    }
    if(cableReading?.imei===phone.imei){
      if(!phoneCommand)cableReading={...phone};
      if(review){showPhone(review.data,false);scheduleSingle();}
      if(review||lookupBusy)return;
    }
    singleArmed=true;
    void reviewPhone(phone);
  }
  function handleCable() {
    const phone=connectedPhone();
    if(!canWork()||currentView!=="entry"||!selected?.remaining||!phone)return;
    if(writeBusy){readerDeferred=true;return;}
    if(phone.imei===lastSaved)return;
    if(cableReading?.imei===phone.imei){
      if(!phoneCommand)cableReading={...phone};
      if(review){showPhone(review.data,false);scheduleSingle();}
      return;
    }
    if(!canSave()||singleArmed&&!review&&!lookupBusy){
      void reviewPhone(phone);
    }else{
      bulk.capture(phone);
    }
  }
  function flushCable() {
    if(!readerDeferred)return;
    readerDeferred=false;
    queueMicrotask(handleCable);
  }
  window.addEventListener("greenloop:device",()=>{
    if(!canWork()||currentView!=="entry")return;
    const phone=connectedPhone();
    status(readerStatus,phone?"Connected phone · "+phone.imei:"Connect an unlocked phone");
    syncReaderControls();
    handleCable();
  });
  window.addEventListener("greenloop:device-reader-status",event=>{
    if(!canWork())return;
    const {state,message}=event.detail||{};
    syncReaderControls();
    status(readerStatus,message||"Cable Reader ready",state==="offline");
  });
  useCable.addEventListener("click",useConnected);
  byId("rma-retry-cable").addEventListener("click",()=>{
    beginCable();
    window.dispatchEvent(new Event("greenloop:retry-device"));
  });
  receiptSelect.addEventListener("change",()=>selectReceipt(pendingOptions.find(row=>row.id===receiptSelect.value)||null));

  function preparePhone() {
    const reason=field(phoneForm,"reason").disabled?null:field(phoneForm,"reason").value.trim()||null;
    if(reason?.length===1)throw Error("Enter at least two characters for the return reason, or leave it blank.");
    const fields=cableFields(cableReading);
    if(needsLegacy()){
      for(const input of legacyFields)fields[input.name]=input.value.trim()||null;
      if(!field(phoneForm,"legacy_confirmed").checked||!fields.brand||!fields.model||
        !/^[1-9]\d{0,7}$/.test(fields.storage_gb??"")||!fields.color)
        throw Error("Complete the legacy phone details and confirm the original export.");
      if(fields.battery_health==null&&fields.platform==="ios")throw Error("Enter iPhone battery health.");
    }
    if(fields.battery_health!=null&&!/^(100|[1-9]?\d)$/.test(fields.battery_health))
      throw Error("Enter a valid battery health percentage.");
    if(needsLegacy())fields.battery_unavailable=fields.platform==="android"&&fields.battery_health==null;
    else if(fields.battery_health!=null)fields.battery_unavailable=false;
    return {p_receipt_id:selected.id,p_imei:review.scanned,p_context_token:review.data.context_token,
      p_reason:reason,p_previous_reference:null,
      p_legacy_confirmed:needsLegacy()&&field(phoneForm,"legacy_confirmed").checked,p_phone:fields};
  }
  function readyToSave() {
    return canSave()&&currentView==="entry"&&selected?.remaining&&review&&!writeBusy&&!lookupBusy&&
      selected.id===review.receiptId&&cableReading?.imei===review.scanned&&!bulk.hasPhone(review.data.imei);
  }
  const editingSingle=()=>phoneForm.contains(document.activeElement?.closest("textarea, input:not([readonly]), select"));
  function scheduleSingle() {
    clearTimeout(singleTimer);
    if(!autoSave||autoBlocked||editingSingle()||!readyToSave())return;
    try{preparePhone();}catch{return;}
    const ticket=previewVersion;
    singleTimer=setTimeout(()=>{
      if(autoSave&&ticket===previewVersion&&!editingSingle())void savePhone(true);
    },650);
  }
  async function savePhone(automatic) {
    if(!readyToSave()||automatic&&(!autoSave||autoBlocked))return;
    clearTimeout(singleTimer);
    try{phoneCommand||={...preparePhone(),p_request_id:crypto.randomUUID()};}
    catch(error){status(entryNotice,error.message,true);return;}
    const unlock=setLockedControls(true),ticket=previewVersion;
    writeBusy=true;syncReaderControls();
    status(entryNotice,"Saving phone…");
    try{
      const result=await rpc("save_rma_receipt_phone_v1",phoneCommand);
      if(ticket!==previewVersion||!canSave())return;
      if(!result?.id||validateReceipt(result.receipt).id!==selected.id)throw Error("Save could not be confirmed. Retry the same phone.");
      selected=result.receipt;lastSaved=review.scanned;
      clearReview(lastSaved+" saved. "+(selected.remaining?selected.remaining+" remaining.":"Receipt complete."));
      pendingOptions=pendingOptions.filter(row=>row.id!==selected.id);
      drawSelection();
      committed();
    }catch(error){
      if(ticket!==previewVersion||!canWork())return;
      if(error.code==="40001")clearReview();
      autoBlocked=true;
      status(entryNotice,error.message||"Save could not be confirmed. Retry the same phone.",true);
    }finally{
      writeBusy=false;unlock();syncReaderControls();flushCable();
    }
  }
  for(const toggle of autoControls)toggle.addEventListener("change",()=>{
    autoSave=toggle.checked&&canSave()&&Boolean(selected?.remaining);
    syncReaderControls();
  });
  phoneForm.addEventListener("focusout",()=>queueMicrotask(scheduleSingle));
  phoneForm.addEventListener("input",()=>{phoneCommand=null;autoBlocked=false;singleEdited=true;scheduleSingle();});
  field(phoneForm,"platform").addEventListener("change",event=>{
    field(phoneForm,"brand").value=event.target.value==="ios"?"Apple":"";
  });
  phoneForm.addEventListener("submit",event=>{event.preventDefault();void savePhone(false);});
  for(const button of viewButtons)button.addEventListener("click",()=>switchView(button.dataset.rmaView));
  function lock() {
    blocked=true;autoSave=readerDeferred=singleArmed=false;customersLoaded=false;++customerGeneration;
    addCustomer.hidden=true;
    if(customerDialog.open)customerDialog.close();
    customerForm.reset();status(customerNotice);
    selected=null;pendingOptions=[];receiptCommand=null;cableReading=null;lastSaved="";
    receiptForm.reset();receiptForm.hidden=true;
    customerField.replaceChildren(option("Select customer",""));
    receiptSelect.replaceChildren(option("Select receipt",""));
    receivedPanel.querySelector("[data-receipt-rows]").replaceChildren();
    received.reset();pending.reset();clearReview();drawSelection();
    status(receiptNotice);status(readerStatus);
  }
  for(const name of ["greenloop:office-locked","greenloop:signed-out","greenloop:permissions-changed"]){
    window.addEventListener(name,lock);
  }
  Promise.resolve(window.GREENLOOP_ACCESS_READY).then(()=>{
    if(!allowed("view"))return;
    blocked=false;
    receivedOn.value=receivedOn.max=nowDubai();
    switchView("entry");
  });
})();
