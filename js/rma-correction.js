(() => {
  "use strict";
  const capability = {
    receipt:"rma_correct_receipt",customer:"rma_correct_customer",phone:"rma_correct_phone"
  };
  const labels = {receipt:"Correct RMA Receipt",customer:"Change RMA Customer",phone:"Correct RMA Phone Entry",history:"Audit History"};
  const read = "report_rma_correction";
  const can = key => window.GREENLOOP_CAN?.(key,"reports") === true;
  const uae = new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Dubai",dateStyle:"medium",timeStyle:"medium"});
  const dateTime = value => value && Number.isFinite(Date.parse(value)) ? uae.format(new Date(value)) : "Not recorded";
  const stage = value => ({
    initial_qc_pending:"Initial QC",initial_qc_completed:"Initial QC complete",frame_pending:"B-DEPT",
    frame_in_progress:"B-DEPT",production_pending:"Ready Stock",qc_passed:"Ready Stock",
    box_entry:"Box Entry",accounts_pending:"Accounts",shipped:"Stock Exported",final_qc_pending:"Last QC",
    laboratory_pending:"Laboratory",laboratory_in_progress:"Laboratory",glass_pending:"Glass",glass_in_progress:"Glass"
  }[value] || (value ? value.replaceAll("_"," ") : "Not recorded"));
  let active;

  function identifier(value) {
    const node = document.createElement("bdi");
    node.textContent = value || "Not recorded";
    if(value)node.dataset.glCopyIdentifier = "";
    return node;
  }
  function cell(row,value) {
    const td=row.insertCell();
    if(value instanceof Node)td.append(value);
    else td.textContent=value ?? "Not recorded";
    return td;
  }
  function button(label,action) {
    const node = document.createElement("button");
    node.type="button";node.textContent=label;node.className="secondary-button";
    node.addEventListener("click",action);
    return node;
  }
  function labelCustomer(row) {
    return window.GREENLOOP_PARTNER_LABEL?.(row.customer_code,row.customer_name,"Not recorded") || row.customer_code;
  }
  function message(target,text="",bad=false) {
    target.textContent=text;target.classList.toggle("is-error",bad);
  }
  function assertReceipt(row) {
    if(!row?.id||typeof row.number!=="string"||typeof row.received_on!=="string"||
      ![row.entered,row.remaining,row.quantity].every(n=>Number.isSafeInteger(n)&&n>=0)||
      row.entered+row.remaining!==row.quantity)throw Error("Receipt progress could not be verified.");
    return row;
  }
  async function rpc(name,args,signal) {
    const {data,error}=await window.GREENLOOP_GET_CLIENT().rpc(name,args,signal?{signal}:undefined);
    if(error)throw error;
    return data;
  }
  function pager(state,host,options) {
    const {view,receipt,columns,draw,empty,searchLabel}=options;
    host.innerHTML = (searchLabel ? '<form class="rma-controls"><label>'+searchLabel+
      '<input type="search" maxlength="120"></label><button class="secondary-button">Search</button></form>' : "")+
      '<p class="rma-status" role="status"></p><div class="rma-table-wrap" role="region" aria-label="'+view+
      '" tabindex="0"><table data-no-serial data-no-table-filters data-preserve-table-layout><thead><tr>'+
      columns.map(name=>'<th scope="col">'+name+"</th>").join("")+
      '</tr></thead><tbody></tbody></table></div>'+
      '<div class="rma-paging"><button type="button" class="secondary-button" data-prev disabled>Previous</button>'+
      '<span data-range aria-live="polite"></span><button type="button" class="secondary-button" data-next disabled>Next</button></div>';
    const find=selector=>host.querySelector(selector);
    const body=find("tbody"),status=find("[role=status]"),range=find("[data-range]");
    const previous=find("[data-prev]"),next=find("[data-next]");
    let offset=0,query="",snapshot,controller,stopped=false;
    async function load(fresh=false) {
      if(stopped||active!==state||!can(read))return;
      if(fresh){offset=0;snapshot=null;}
      controller?.abort();
      const request=controller=new AbortController();
      const current=()=>!request.signal.aborted&&!stopped&&active===state&&can(read);
      previous.disabled=next.disabled=true;range.textContent="";body.replaceChildren();
      message(status,"Loading…");
      try {
        const data=await rpc("get_rma_correction_v1",{p_view:view,p_receipt:receipt||null,
          p_search:query||null,p_offset:offset,p_snapshot:snapshot||null},request.signal);
        if(!current())return;
        if(!Number.isSafeInteger(data?.total)||data.total<0||data.offset!==offset||
          !/^[a-f0-9]{32}$/.test(data.snapshot)||snapshot&&data.snapshot!==snapshot||
          !Array.isArray(data.rows)||data.rows.length!==Math.max(0,Math.min(50,data.total-offset)))
          throw Error("The records could not be verified.");
        snapshot=data.snapshot;
        const fragment=document.createElement("tbody");
        data.rows.forEach((row,i)=>{
          const tr=fragment.insertRow();cell(tr,offset+i+1);draw(tr,row);
        });
        body.replaceChildren(...fragment.children);
        range.textContent=data.rows.length ? (offset+1)+"–"+(offset+data.rows.length)+" of "+data.total : "0 records";
        previous.disabled=offset===0;next.disabled=offset+50>=data.total;
        message(status,data.total?"":empty);
      }catch(error){
        if(!current())return;
        message(status,error.message||"The records could not load.",true);
      }
    }
    const form=find("form");
    form?.addEventListener("submit",event=>{event.preventDefault();query=form.querySelector("input").value.trim();void load(true);});
    previous.addEventListener("click",()=>{offset-=50;void load();});
    next.addEventListener("click",()=>{offset+=50;void load();});
    void load(true);
    return {load,stop(){stopped=true;controller?.abort();}};
  }
  function previewRows(host,before,after) {
    const fields={number:"Receipt",customer_code:"Customer Code",received_on:"Received Date · UAE",quantity:"Received",
      entered:"IMEI Entered",remaining:"Pending",imei:"IMEI",stage:"Stage",return_reason:"Return Reason",
      previous_reference:"Previous Reference",destination:"Destination Receipt",
      destination_entered:"Destination Entered After Save",destination_pending:"Destination Pending After Save"};
    const display = (key,value) => key==="imei" ? identifier(value) : key==="stage" ? stage(value) :
      key==="destination" ? value ? value.number+" · "+value.customer_code+" · "+value.entered+" entered / "+value.remaining+" pending before save" : "—" :
      key==="return_reason" ? value||"Not recorded" : value ?? "—";
    host.innerHTML='<div class="rma-table-wrap" role="region" aria-label="Before and after" tabindex="0">'+
      '<table data-no-serial data-no-table-filters data-preserve-table-layout><thead><tr><th scope="col">Field</th>'+
      '<th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody></tbody></table></div>';
    const tbody=host.querySelector("tbody");
    for(const [key,label] of Object.entries(fields)) {
      if(!Object.hasOwn(before,key)&&!Object.hasOwn(after,key))continue;
      const tr=tbody.insertRow();cell(tr,label);cell(tr,display(key,before[key]));cell(tr,display(key,after[key]));
    }
  }
  function unmount() {
    const state=active;active=null;
    if(!state)return;
    state.directory?.stop();state.list?.stop();state.picker?.stop();state.reviewRequest?.abort();
    if(state.dialog.open)state.dialog.close();
    state.root.remove();
  }
  function mount(host) {
    unmount();
    if(!can(read))return;
    const root=document.createElement("section");
    root.className="rma-correction customer-rma";
    root.dataset.capability=read;root.dataset.capabilityPage="reports";
    root.innerHTML='<section class="rma-entry-card"><h3>Find RMA receipt</h3><div data-directory></div></section>'+
      '<section class="rma-entry-card" data-selected hidden><h3 data-receipt-title></h3><dl class="rma-preview" data-summary></dl>'+
      '<div class="rma-controls" data-actions></div><div data-work></div></section>'+
      '<dialog aria-labelledby="rma-correction-preview-title" class="rma-customer-dialog rma-correction-dialog">'+
      '<h3 id="rma-correction-preview-title" tabindex="-1">Review RMA correction</h3><div data-preview></div>'+
      '<p class="rma-status" data-save-status role="status"></p><div class="rma-dialog-actions">'+
      '<button type="button" class="secondary-button" data-cancel>Close</button>'+
      '<button type="button" class="primary-button" data-confirm hidden>Confirm correction</button></div></dialog>';
    host.replaceChildren(root);
    const find=selector=>root.querySelector(selector);
    const state=active={root,dialog:find("dialog"),receipt:null,review:null,saving:false,writeEpoch:0};
    const work=find("[data-work]"),confirm=find("[data-confirm]"),cancel=find("[data-cancel]");
    const saveStatus=find("[data-save-status]"),preview=find("[data-preview]");
    const selected=find("[data-selected]");
    function clearWork() {
      ++state.writeEpoch;
      state.reviewRequest?.abort();state.reviewRequest=null;
      state.list?.stop();state.picker?.stop();
      state.list=state.picker=null;state.review=null;
      confirm.hidden=true;work.replaceChildren();preview.replaceChildren();message(saveStatus);
    }
    function chooseReceipt(row) {
      if(state.saving)return;
      clearWork();
      state.receipt=assertReceipt(row);
      selected.hidden=false;find("[data-receipt-title]").textContent=row.number;
      const summary=find("[data-summary]");
      summary.replaceChildren();
      for(const [title,value] of [["Customer",labelCustomer(row)],["Received Date · UAE",row.received_on],
        ["Received",row.quantity],["IMEI Entered",row.entered],["Pending",row.remaining]]) {
        const box=document.createElement("div"),dt=document.createElement("dt"),dd=document.createElement("dd");
        dt.textContent=title;dd.textContent=value;box.append(dt,dd);summary.append(box);
      }
      const actions=find("[data-actions]");
      actions.replaceChildren();
      for(const [key,title] of Object.entries(labels)) {
        if(capability[key]&&!can(capability[key]))continue;
        const action=button(title,()=>showAction(key));
        action.dataset.capability=capability[key]||read;
        actions.append(action);
      }
    }
    function listReceipts() {
      state.directory?.stop();
      state.directory=pager(state,find("[data-directory]"),{
        view:"receipts",columns:["S.No","Receipt","Customer","Received Date · UAE","Received","Entered","Pending"],
        searchLabel:"Receipt, customer code or IMEI",empty:"No RMA receipts match.",
        draw(tr,row) {
          assertReceipt(row);
          cell(tr,button(row.number,()=>chooseReceipt(row)));cell(tr,labelCustomer(row));cell(tr,row.received_on);
          cell(tr,row.quantity);cell(tr,row.entered);cell(tr,row.remaining);
        }
      });
    }
    function showAction(key) {
      if(state.saving||!state.receipt||capability[key]&&!can(capability[key]))return;
      clearWork();
      if(key==="history") {
        state.list=pager(state,work,{
          view:"history",receipt:state.receipt.id,columns:["S.No","Action","Changed by","UAE date and time","Reason","Details"],
          empty:"No corrections saved for this receipt.",
          draw(tr,item){
            cell(tr,labels[item.action]);cell(tr,item.actor);cell(tr,dateTime(item.corrected_at));cell(tr,item.reason);
            cell(tr,button("View",()=>{
              previewRows(preview,item.before,item.after);confirm.hidden=true;state.review=null;
              state.dialog.showModal();
            }));
          }
        });
      } else if(key==="phone") {
        const list=document.createElement("div"),editor=document.createElement("div");
        work.append(list,editor);
        state.list=pager(state,list,{
          view:"phones",receipt:state.receipt.id,columns:["S.No","IMEI","Model","GB","Color","Stage","Action"],
          searchLabel:"Find IMEI or model",empty:"No entered phones match.",
          draw(tr,row){
            cell(tr,identifier(row.imei));cell(tr,row.model);cell(tr,row.gb);cell(tr,row.color);cell(tr,stage(row.stage));
            cell(tr,button("Edit phone",()=>createEditor(editor,"phone",row)));
          }
        });
      } else createEditor(work,key);
    }
    function createEditor(host,key,phone) {
      ++state.writeEpoch;
      state.reviewRequest?.abort();state.picker?.stop();state.review=null;
      host.innerHTML='<h4>'+labels[key]+'</h4><form class="rma-controls" data-capability="'+capability[key]+'">'+
        (key==="receipt" ? '<label>Received Date · UAE<input type="date" name="received_on" required></label>'+
            '<label>Quantity<input type="number" name="quantity" required step="1"></label>' :
          key==="customer" ? '<span role="status" data-choice-label>Select the corrected customer below.</span>'+
            '<input type="hidden" name="customer_id" required>' :
          '<label>Return Reason <span class="optional-mark">Optional</span><textarea name="return_reason" rows="2" minlength="2" maxlength="1000"></textarea></label>'+
          '<label>Previous Reference<input name="previous_reference" maxlength="120"></label>'+
          '<span role="status" data-choice-label>Current receipt selected.</span><button type="button" class="secondary-button" data-stay>Keep current receipt</button>'+
          '<input type="hidden" name="destination_id">')+
        '<label class="rma-reason">Correction Reason<textarea name="audit_reason" rows="2" minlength="5" maxlength="2000" required></textarea></label>'+
        '<button type="submit" class="primary-button">Review correction</button></form>'+
        '<p class="rma-status" role="status" data-editor-status></p><div data-picker></div>';
      const form=host.querySelector("form"),status=host.querySelector("[data-editor-status]");
      const pick=host.querySelector("[data-picker]"),choice=host.querySelector("[data-choice-label]");
      const receipt=state.receipt;
      if(key==="receipt") {
        form.elements.received_on.value=receipt.received_on;
        form.elements.quantity.min=Math.max(1,receipt.entered);
        form.elements.quantity.value=receipt.quantity;
      } else if(key==="customer") {
        state.picker=pager(state,pick,{
          view:"customers",columns:["S.No","Customer","Select"],searchLabel:"Find customer",empty:"No active customers match.",
          draw(tr,row) {
            cell(tr,labelCustomer(row));cell(tr,button("Select",()=>{
              form.elements.customer_id.value=row.id;choice.textContent=labelCustomer(row);
              form.dispatchEvent(new Event("input"));
            }));
          }
        });
      } else {
        form.elements.return_reason.value=phone.reason;
        form.elements.previous_reference.value=phone.previous_reference||"";
        state.picker=pager(state,pick,{
          view:"targets",receipt:receipt.id,columns:["S.No","Destination Receipt","Customer","Pending","Select"],
          searchLabel:"Find another receipt for this customer",empty:"No other matching receipts with open slots.",
          draw(tr,row){
            assertReceipt(row);cell(tr,row.number);cell(tr,labelCustomer(row));cell(tr,row.remaining);
            cell(tr,button("Select",()=>{
              form.elements.destination_id.value=row.id;choice.textContent="Move entry to "+row.number;
              form.dispatchEvent(new Event("input"));
            }));
          }
        });
        host.querySelector("[data-stay]").addEventListener("click",()=>{
          form.elements.destination_id.value="";choice.textContent="Current receipt selected.";
          form.dispatchEvent(new Event("input"));
        });
      }
      form.addEventListener("input",()=>{++state.writeEpoch;state.reviewRequest?.abort();state.review=null;message(status);});
      form.addEventListener("submit",async event=>{
        event.preventDefault();
        if(active!==state||state.saving||!can(capability[key]))return;
        const values=form.elements;
        if(key==="customer"&&!values.customer_id.value){message(status,"Select the corrected customer.",true);return;}
        const proposed=key==="receipt"?{received_on:values.received_on.value,quantity:Number(values.quantity.value)}:
          key==="customer"?{customer_id:values.customer_id.value}:{reason:values.return_reason.value,
            previous_reference:values.previous_reference.value,destination_id:values.destination_id.value||null};
        const args={p_action:key,p_receipt:receipt.id,p_case:phone?.id||null,p_proposed:proposed,p_reason:values.audit_reason.value.trim()};
        const token=++state.writeEpoch;
        state.reviewRequest?.abort();
        const controller=state.reviewRequest=new AbortController();
        const current=()=>active===state&&token===state.writeEpoch&&can(capability[key]);
        message(status,"Reviewing saved records…");
        try {
          const data=await rpc("preview_rma_correction_v1",args,controller.signal);
          if(!current())return;
          if(!data?.before||!data?.after||!/^[a-f0-9]{32}$/.test(data.snapshot))
            throw Error("Correction preview could not be verified.");
          state.review={...args,p_snapshot:data.snapshot,p_request_id:crypto.randomUUID()};
          previewRows(preview,data.before,data.after);
          confirm.dataset.capability=capability[key];confirm.hidden=false;confirm.disabled=false;
          message(saveStatus);message(status);
          state.dialog.showModal();state.dialog.querySelector("h3").focus();
        }catch(error){if(current())message(status,error.message||"The correction could not be reviewed.",true);}
      });
    }
    cancel.addEventListener("click",()=>{if(!state.saving)state.dialog.close();});
    state.dialog.addEventListener("cancel",event=>{if(state.saving)event.preventDefault();});
    state.dialog.addEventListener("close",()=>{state.review=null;confirm.hidden=true;preview.replaceChildren();message(saveStatus);});
    confirm.addEventListener("click",async ()=>{
      const command=state.review;
      if(!command||state.saving||!can(capability[command.p_action]))return;
      state.saving=true;confirm.disabled=cancel.disabled=true;
      message(saveStatus,"Saving correction…");
      try {
        const data=await rpc("apply_rma_correction_v1",command);
        if(active!==state||!can(read))return;
        if(data?.request_id!==command.p_request_id)throw Error("Save could not be confirmed. Retry this correction.");
        state.dialog.close();clearWork();selected.hidden=true;state.receipt=null;listReceipts();
        document.dispatchEvent(new Event("greenloop:workflow-committed"));
        document.dispatchEvent(new Event("greenloop:notifications-changed"));
        const status = document.createElement("p");
        status.className="rma-status";status.setAttribute("role","status");status.textContent="Correction saved. Select the receipt to view its audit history.";
        find("[data-directory]").prepend(status);
      }catch(error){
        if(active!==state)return;
        if(error.code==="40001")state.review=null;
        message(saveStatus,error.message||"Save could not be confirmed. Retry this correction.",true);
      }finally{
        if(active===state){state.saving=false;confirm.disabled=!state.review;cancel.disabled=false;}
      }
    });
    listReceipts();
  }
  for(const name of ["greenloop:office-locked","greenloop:signed-out","greenloop:permissions-changed","pagehide"])
    window.addEventListener(name,unmount);
  window.GREENLOOP_RMA_CORRECTION={mount,unmount,isSaving:()=>active?.saving===true,refresh:()=>active?.directory?.load(true)};
})();
