"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=root)=>fs.readFileSync(path.join(base,file),"utf8");
const config=read("js/config.js",source);
const client=config.slice(0,config.indexOf("\n})();")+7);
const cap=read("js/page-capabilities.js",source);
const guard=cap.slice(0,cap.indexOf("  const fieldSelector="))+"})();";
const css=["css/styles.css","css/appearance.css","css/stock-entry.css","css/batch-workflow.css"].map(p=>read(p,source)).concat(read("css/customer-rma.css",source)).join("\n");
const fixture=kind=>read(kind+".html",kind==="reports"?source:root).replace(/<script\b[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"");
assert.match(read("reports.html",source),/data-report="rma_correction"/);
assert.match(read("js/reports.js",source),/GREENLOOP_RMA_CORRECTION\?\.mount\(reportContent\)/);
const imei=n=>"39990000000"+String(n).padStart(4,"0");

async function start(page,kind,mode) {
 await page.context().route("**/*",route=>{
  const url=new URL(route.request().url());
  if(url.origin!=="https://fixture.test")return route.abort();
  if(url.pathname==="/"+kind)return route.fulfill({contentType:"text/html",body:fixture(kind)});
  if(["/js/reader-connection.js","/js/device-reader.js"].includes(url.pathname))
   return route.fulfill({contentType:"application/javascript",body:";"});
  return route.abort();
 });
 await page.goto("https://fixture.test/"+kind);
 await page.addStyleTag({content:css});
 await page.evaluate(({kind,mode})=>{
  const mockReceipt={id:"r",number:"RMA-2026-0001",customer_code:"CUS-01",customer_name:null,
    received_on:"2026-12-01",quantity:kind==="rma"?41:55,entered:0,remaining:kind==="rma"?41:55};
  const second={...mockReceipt,id:"target",number:"RMA-2026-0002",quantity:60,remaining:60};
  window.__calls=[];window.__saved=[];window.__audit=[];window.__fail=null;window.__commit=0;window.__later=[];
  window.__receipt=mockReceipt;window.__pauseImei=null;
  window.__cablePhone=null;
  window.GREENLOOP_GET_CONNECTED_DEVICE=()=>__cablePhone;
  window.__connect=(value,fields={})=>{
   __cablePhone=value ? {imei:value,platform:"ios",brand:"Apple",model:"iPhone 13",storageGb:128,
    color:"Black",batteryHealth:95,...fields} : null;
   if(__cablePhone)window.dispatchEvent(new CustomEvent("greenloop:device",{detail:__cablePhone}));
   else window.dispatchEvent(new CustomEvent("greenloop:device-reader-status",{detail:{state:"waiting",message:"Connect an unlocked phone"}}));
  };
  document.documentElement.dataset.mode=mode;document.documentElement.dataset.design="neumorphism";
  window.GREENLOOP_PAGE_ACCESS={pageKey:kind==="rma"?"rma":"reports"};
  window.GREENLOOP_CAPABILITIES={rma:["view","entry"],reports:["view","report_rma_correction",
    "rma_correct_receipt","rma_correct_customer","rma_correct_phone"]};
  window.GREENLOOP_ACCESS_READY=Promise.resolve();
  window.GREENLOOP_STOCK={ready:()=>{if(kind!=="reports")throw Error("Full inventory unexpectedly loaded.");}};
  const selectedPhone={id:"case",imei:"399900000000001",model:"iPhone 13",gb:128,color:"Black",
    stage:"initial_qc_pending",reason:"Recorded return",previous_reference:""};
  window.supabase={createClient:()=>({auth:{onAuthStateChange(){},getSession:async()=>({data:{session:{user:{id:"fixture"}}}})},rpc:(name,args)=>{
    let signal;
    const request={then:(resolve,reject)=>run().then(resolve,reject),abortSignal(s){signal=s;return request;}};
    const ok=data=>({data,error:null});
    const run=async()=>{
      __calls.push({name,args});
      if(name==="has_role")return ok(true);
      if(name==="get_rma_receipts_v1")return ok({total:2,rows:[mockReceipt,second]});
      if(name==="get_rma_receipt_customers_v1")return ok([{id:"x",customer_code:"CUS-01"}]);
      if(name==="preview_rma_receipt_phone_v1") {
        if(__pauseImei===args.p_imei){
         __pauseImei=null;await new Promise(resolve=>__later.push(resolve));
        }
        if(args.p_imei.endsWith("9999"))return {error:{code:"23505",message:"This phone is already entered."}};
        const receipt={...(args.p_receipt_id==="target"?second:mockReceipt)};
        const legacy=args.p_imei.endsWith("0004");
        return ok({kind:legacy?"legacy":"export",imei:args.p_imei,context_token:"a".repeat(32),receipt,
          ...(args.p_imei.endsWith("9997")?{}:{previous_reference_data:legacy?null:{
           supplier:"SUP-06-(342)",batch:"BATCH-2026-0100-(342)",customer:"CUS-01",export_box:"BOX-01"}}),
          ...(legacy?{model:"iPhone 12",storage_gb:64,color:"White",battery_health:90}:
           {model:"iPhone 13",storage_gb:128,color:"Black",battery_health:95})});
      }
      if(name==="save_rma_receipt_phone_v1"){
        if(__fail===args.p_imei){
          __fail=null;return {error:{message:"Temporary write response failure."}};
        }
        const receipt=args.p_receipt_id==="target"?second:mockReceipt;
        __saved.push(args);receipt.entered++;receipt.remaining--;
        return ok({id:"case-"+__saved.length,receipt:{...receipt}});
      }
      if(name==="get_rma_correction_v1"){
        if(args.p_view==="receipts")return ok({total:2,offset:0,snapshot:"1".repeat(32),rows:[mockReceipt,second]});
        if(args.p_view==="phones")return ok({total:1,offset:0,snapshot:"1".repeat(32),rows:[selectedPhone]});
        if(args.p_view==="customers")return ok({total:1,offset:0,snapshot:"1".repeat(32),rows:[{id:"next",customer_code:"CUS-02",customer_name:null}]});
        if(args.p_view==="targets")return ok({total:1,offset:0,snapshot:"1".repeat(32),rows:[second]});
        const rows=(__audit.length?__audit:Array.from({length:63},(_,i)=>({id:String(i),action:"receipt",
          actor:"Fixture Actor",corrected_at:"2026-12-01T01:02:03Z",reason:"Fixture audit note",
          before:{quantity:55},after:{quantity:56}}))).slice(args.p_offset,args.p_offset+50);
        return ok({total:__audit.length||63,offset:args.p_offset,snapshot:"1".repeat(32),rows});
      }
      if(name==="preview_rma_correction_v1"){
        if(__fail==="pause"){
          await new Promise(resolve=>{__later.push(resolve);signal?.addEventListener("abort",resolve,{once:true});});
        }
        return ok({snapshot:"5".repeat(32),before:{number:mockReceipt.number,quantity:55,customer_code:"CUS-01"},
          after:{number:mockReceipt.number,quantity:args.p_proposed.quantity||55,customer_code:args.p_action==="customer"?"CUS-02":"CUS-01"}});
      }
      if(name==="apply_rma_correction_v1") {
        if(__fail==="apply"){__fail=null;return {error:{message:"No confirmation received."}};}
        __commit++;
        __audit.push({id:args.p_request_id,action:args.p_action,actor:"Fixture Actor",
          corrected_at:"2026-12-01T01:02:03Z",reason:args.p_reason,before:{quantity:55},after:{quantity:56}});
        return ok({request_id:args.p_request_id});
      }
      throw Error("Unexpected RPC "+name);
    };
    return request;
  }})};
 },{kind,mode});
 await page.addScriptTag({content:read("js/permission-catalog.js",source)});
 await page.addScriptTag({content:read("js/rpc-capabilities.js",source)});
 await page.addScriptTag({content:guard});await page.addScriptTag({content:client});
}

async function entry(browser,width,mode,failures) {
 const page=await browser.newPage({viewport:{width,height:940}});
 page.setDefaultTimeout(5500);
 page.on("pageerror",error=>failures.push(error.message));
 try {
  await start(page,"rma",mode);
  await page.addScriptTag({content:read("js/rma-bulk-entry.js")});
  await page.addScriptTag({content:read("js/rma-receipts.js")});
  const receipt=page.locator("#rma-entry-receipt");
  const root=page.locator("#rma-bulk-workspace"),rows=root.locator("tbody tr");
  const single=page.locator("#rma-phone-workspace"),singleImei=single.locator("#rma-reader-imei");
  const singleReason=single.getByRole("textbox",{name:"Return reason"}),singleSave=single.getByRole("button",{name:"Save RMA IMEI"});
  const chooseSingle=single.getByRole("button",{name:"Use connected phone"});
  const add=root.getByRole("button",{name:"Read into next line"});
  const autoSingle=single.locator("[data-rma-autosave]"),autoBulk=root.locator("[data-rma-autosave]");
  const connect=(value,metadata={})=>page.evaluate(({value,metadata})=>__connect(value,metadata),{value,metadata});
  const saveTotal=()=>page.evaluate(()=>__saved.length);
  const waitTotal=total=>page.waitForFunction(expected=>__saved.length===expected,total);
  await page.waitForFunction(()=>document.querySelector("#rma-entry-receipt").options.length===3);
  assert(await page.getByRole("heading",{name:"Select customer receipt"}).isVisible());
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent("greenloop:device-reader-status",{
   detail:{state:"offline",message:"Cable Reader unavailable."}
  })));
  await receipt.selectOption("r");
  assert(await page.getByText("Cable Reader unavailable.").isVisible());
  assert(await single.isVisible());
  assert(await root.isVisible());
  assert.equal(await rows.count(),41);
  assert.equal(await rows.last().locator("th").innerText(),"41");
  assert.equal(await root.locator("[data-rma-line-count]").innerText(),"41 lines");
  assert.equal(await page.locator("#rma-imei,#rma-lookup,[data-rma-bulk-paste],[data-rma-bulk-load]").count(),0);
  assert.equal(await root.locator("input.batch-row-imei[readonly]").count(),41);
  assert.equal(await singleImei.getAttribute("readonly"),"");
  assert(await add.isDisabled());
  assert(await chooseSingle.isDisabled());
  assert(await rows.first().getByRole("button",{name:"Save",exact:true}).isDisabled());
  assert(!await autoSingle.isChecked());
  assert(!await autoBulk.isChecked());
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(width===390) assert(await root.getByRole("region").evaluate(node=>node.scrollWidth>node.clientWidth));
  if(process.env.GREENLOOP_TEST_SCREENSHOT_DIR)
   await page.screenshot({path:path.join(process.env.GREENLOOP_TEST_SCREENSHOT_DIR,"rma-"+width+"-"+mode+".png")});

  await receipt.selectOption("target");
  assert.equal(await rows.count(),50);
  assert(await root.getByRole("button",{name:"Next 50 lines"}).isDisabled());
  await page.evaluate(()=>__pauseImei="399900000009998");
  await connect(imei(9998));
  await page.waitForFunction(()=>__later.length===1);
  await connect(null);
  await receipt.selectOption("r");
  await page.evaluate(()=>__later.shift()());
  assert.equal(await rows.count(),41);
  assert.equal(await rows.first().getByRole("textbox",{name:"Cable Reader IMEI"}).inputValue(),"");

  await connect(imei(1));
  const row1=rows.nth(0);
  await row1.getByText("Software export · Ready to save").waitFor();
  await row1.getByText("Supplier · SUP-06-(342)").waitFor();
  await row1.getByText("Batch · BATCH-2026-0100-(342)").waitFor();
  await row1.getByText("Customer · CUS-01").waitFor();
  await row1.getByText("Export box · BOX-01").waitFor();
  assert.equal(await row1.getByRole("textbox",{name:"Previous reference"}).count(),0);
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),0);
  await row1.getByRole("button",{name:"Save",exact:true}).click();
  await row1.getByText("Saved",{exact:true}).waitFor();
  assert.equal(await rows.count(),41);
  assert.equal(await page.evaluate(()=>__saved[0].p_reason),null);
  assert.equal(await page.evaluate(()=>__saved[0].p_previous_reference),null);

  await connect(imei(2));
  const row2=rows.nth(1);
  await row2.getByText("Software export · Ready to save").waitFor();
  await chooseSingle.click();
  await page.waitForFunction(value=>document.querySelector("#rma-reader-imei").value===value&&
   !document.querySelector("#rma-reason").disabled,imei(2));
  assert.equal(await row2.getByRole("textbox",{name:"Cable Reader IMEI"}).inputValue(),"");
  await single.locator("#rma-reference-field").getByText("Supplier · SUP-06-(342)").waitFor();
  await single.locator("#rma-reference-field").getByText("Customer · CUS-01").waitFor();
  await autoSingle.check();
  assert(await autoBulk.isChecked());
  assert.equal(await saveTotal(),1);
  assert.equal(await singleReason.inputValue(),"");
  await autoBulk.uncheck();
  assert(!await autoSingle.isChecked());
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),1);
  await autoBulk.check();
  await waitTotal(2);
  await single.getByText(imei(2)+" saved. 39 remaining.").waitFor();
  assert.equal(await page.evaluate(()=>__saved[1].p_reason),null);
  assert(await singleSave.isDisabled());

  await autoBulk.uncheck();
  await connect(imei(3));
  await page.waitForFunction(()=>!document.querySelector("#rma-reason").disabled);
  await add.click();
  await row2.getByText("Software export · Ready to save").waitFor();
  await page.evaluate(value=>__fail=value,imei(3));
  await autoBulk.check();
  await row2.getByText("Temporary write response failure.").waitFor();
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),2);
  await row2.getByRole("button",{name:"Save",exact:true}).click();
  await row2.getByText("Saved",{exact:true}).waitFor();
  const retry=await page.evaluate(value=>__calls.filter(c=>c.name==="save_rma_receipt_phone_v1"&&c.args.p_imei===value),imei(3));
  assert.equal(retry.length,2);
  assert.equal(retry[0].args.p_request_id,retry[1].args.p_request_id);

  const legacy=rows.nth(2);
  await connect(imei(4),{serialNumber:"FIXTURE-LEGACY",phoneRegion:"AE"});
  await legacy.getByText("Legacy RMA · Confirm original export").waitFor();
  await legacy.getByText("No Previous Data Available").waitFor();
  assert.equal(await legacy.getByText("Customer · CUS-01").count(),0);
  for(const [label,value] of [["Model","iPhone 12"],["GB","64"],["Color","White"],["Battery health","90"]])
   assert.equal(await legacy.getByLabel(label,{exact:true}).inputValue(),value);
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),3);
  const legacyReason=legacy.getByRole("textbox",{name:"Return reason"});
  await legacyReason.fill("Legacy phone received");
  await page.evaluate(()=>document.querySelector("#rma-bulk-workspace tbody tr:nth-child(3) [data-legacy-confirm] input").click());
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),3);
  await legacyReason.blur();
  await legacy.getByText("Saved",{exact:true}).waitFor();
  const command=await page.evaluate(()=>__saved.at(-1));
  assert.equal(command.p_imei,imei(4));
  assert.equal(command.p_phone.serial,"FIXTURE-LEGACY");
  assert.equal(command.p_reason,"Legacy phone received");

  await connect(imei(9997));
  await rows.nth(3).getByText("Previous reference could not be verified. Review this phone again.").waitFor();
  assert.equal(await rows.nth(3).getByText("No Previous Data Available").count(),0);
  await rows.nth(3).getByRole("button",{name:"Clear line"}).click();
  await connect(imei(9999));
  const rejected=rows.nth(3);
  await rejected.getByText("This phone is already entered.").waitFor();
  await rejected.getByRole("button",{name:"Clear line"}).click();
  await connect(imei(5));
  await rejected.getByText("Software export · Ready to save").waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event("greenloop:office-locked")));
  await page.waitForTimeout(750);
  assert.equal(await saveTotal(),4);
  assert.equal(await rows.count(),0);
  assert(await single.isHidden());
  assert(await root.isHidden());
 }finally{await page.close();}
}


async function correction(browser,width,mode,failures) {
 const page=await browser.newPage({viewport:{width,height:940}});
 page.on("pageerror",error=>failures.push(error.message));
 try {
  await start(page,"reports",mode);
  await page.addScriptTag({content:read("js/rma-correction.js",source)});
  await page.addScriptTag({content:read("js/reports.js",source)});
  await page.locator('[data-report="rma_correction"]').waitFor({state:"visible"});
  await page.locator('[data-report="rma_correction"]').click();
  const root=page.locator(".rma-correction"),modal=root.locator("dialog");
  const select=()=>root.locator("[data-directory]").getByRole("button",{name:"RMA-2026-0001",exact:true}).click();
  await select();
  await root.getByRole("button",{name:"Audit History"}).click();
  await root.getByText("1–50 of 63").waitFor();
  await root.locator("[data-work]").getByRole("button",{name:"Next"}).click();
  await root.getByText("51–63 of 63").waitFor();
  await root.locator("[data-work]").getByRole("button",{name:"View",exact:true}).first().click();
  await modal.getByText("Before",{exact:true}).waitFor();
  await modal.getByRole("button",{name:"Close"}).click();
  await root.getByRole("button",{name:"Correct RMA Receipt"}).click();
  await root.locator("[name=quantity]").fill("56");
  await root.locator("[name=audit_reason]").fill("Reviewed the supplier paperwork");
  await root.getByRole("button",{name:"Review correction"}).click();
  await modal.getByText("56",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>__commit),0);
  await page.evaluate(()=>__fail="apply");
  await modal.getByRole("button",{name:"Confirm correction"}).click();
  await modal.getByText("No confirmation received.").waitFor();
  await modal.getByRole("button",{name:"Confirm correction"}).click();
  await root.getByText(/Correction saved/).waitFor();
  const writes=await page.evaluate(()=>__calls.filter(x=>x.name==="apply_rma_correction_v1"));
  assert.equal(writes[0].args.p_request_id,writes[1].args.p_request_id);
  await select();
  await root.getByRole("button",{name:"Change RMA Customer"}).click();
  await root.locator("[data-picker]").getByRole("button",{name:"Select",exact:true}).click();
  await root.locator("[name=audit_reason]").fill("Corrected customer on the receipt");
  await root.getByRole("button",{name:"Review correction"}).click();
  await modal.getByText("CUS-02",{exact:true}).waitFor();
  await modal.getByRole("button",{name:"Close"}).click();
  await root.getByRole("button",{name:"Correct RMA Phone Entry"}).click();
  await root.getByRole("button",{name:"Edit phone"}).click();
  await root.locator("[data-picker]").getByRole("button",{name:"Select",exact:true}).click();
  await root.locator("[name=return_reason]").fill("Updated phone intake reason");
  await root.locator("[name=audit_reason]").fill("Wrong receipt selected at entry");
  await page.evaluate(()=>__fail="pause");
  await root.getByRole("button",{name:"Review correction"}).click();
  await page.waitForFunction(()=>__later.length===1);
  await page.evaluate(()=>window.dispatchEvent(new Event("greenloop:office-locked")));
  await page.evaluate(()=>__later.shift()());
  assert.equal(await root.count(),0);
  assert.equal(await page.evaluate(()=>__commit),1);
  await page.evaluate(()=>{
   GREENLOOP_CAPABILITIES.reports=['view','report_rma_correction'];
   GREENLOOP_RMA_CORRECTION.mount(document.querySelector("#report-content"));
  });
  await select();
  assert.equal(await root.getByRole("button",{name:"Change RMA Customer"}).count(),0);
  const denied=await page.evaluate(()=>GREENLOOP_GET_CLIENT().rpc("apply_rma_correction_v1",{p_action:"customer"}));
  assert.equal(denied.error.code,"42501");
 }finally{await page.close();}
}

async function userAccess(browser,failures) {
 const page=await browser.newPage({viewport:{width:1440,height:940}});
 page.setDefaultTimeout(5500);
 page.on("pageerror",error=>failures.push(error.message));
 try {
  await page.context().route("**/*",route=>new URL(route.request().url()).pathname==="/user-access"
   ? route.fulfill({contentType:"text/html",body:read("user-access.html",source).replace(/<script\b[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"")}):route.abort());
  await page.goto("https://fixture.test/user-access#greenloop-accounts");
  await page.addScriptTag({content:read("js/permission-catalog.js",source)});
  await page.evaluate(()=>{
   const catalog=window.GREENLOOP_PERMISSION_CATALOG;
   let caps=Object.fromEntries(catalog.pages.map(p=>[p.key,[]]));
   caps.overview=["view"];
   window.__accessWrites=[];
   window.GREENLOOP_CONFIG={supabaseUrl:"https://fixture.test",supabaseAnonKey:"fixture"};
   window.supabase={};
   window.GREENLOOP_PAGE_ACCESS={pageKey:"user_access"};
   window.GREENLOOP_CAN=(action,key)=>key==="user_access"&&["view","manage_access","create_users"].includes(action);
   window.GREENLOOP_ACCESS_READY=Promise.resolve();
   window.GREENLOOP_OFFICE_ADMIN={update(){},renderUser(){},selection:()=>({mode:"anywhere",revision:"0"})};
   window.GREENLOOP_FILTERS={use:(_key,users)=>users};
   window.GREENLOOP_GET_CLIENT=()=>({
    auth:{getSession:async()=>({data:{session:{user:{id:"operator"}}}})},
    async rpc(name,args){
     const values={
      has_role:true,get_closing_stock_access_catalog_v1:[{key:"view",label:"View page",write:false}],
      get_user_page_access_matrix_v2:[{user_id:"staff",full_name:"RMA Staff",login_username:"rma-staff",is_active:true}],
      get_user_page_capabilities_v1:[{user_id:"staff",capabilities:caps}],
      get_user_damage_tv_settings_v1:[{user_id:"staff",tv_only:false,protected_account:false,revision:"0"}],
      get_user_partner_name_access_matrix:[],
      get_damage_tv_employee_access_v1:{accounts:[{user_id:"staff",employee_keys:null}],employees:[]},
      get_office_access_settings_v1:{accounts:[{user_id:"staff"}]},
      get_user_tv_rotation_v1:[{user_id:"staff",show_damage:true,show_overdue:false,
       damage_seconds:15,pending_seconds:15,overdue_days:7,revision:"0"}]
     };
     if(name==="save_user_access_tv_rotation_v1"){__accessWrites.push(args);caps=args.p_capabilities;return {data:true};}
     if(!Object.hasOwn(values,name))throw Error("Unexpected RPC "+name);
     return {data:values[name]};
    }
   });
  });
  await page.addScriptTag({content:read("js/user-access.js",source)});
  const rma=page.locator('#role-options [data-page-permission="rma"]');
  const view=rma.getByRole("checkbox",{name:"RMA: View",exact:true});
  const entry=rma.locator('[data-access-capability="entry"]');
  await view.waitFor();
  assert(await entry.isDisabled());
  await view.check();
  await entry.check();
  await page.locator("#save-access").click();
  await page.getByText("User access was saved.").waitFor();
  const write=await page.evaluate(()=>__accessWrites.at(-1));
  assert.equal(write.p_page_permissions.rma,"edit");
  assert.deepEqual(write.p_capabilities.rma,["view","entry"]);
  assert.deepEqual(write.p_capabilities.stock_received,[]);
  await page.locator('[data-access-section="add-greenloop-user"]').click();
  const newCard=page.locator('#new-role-options [data-page-permission="rma"]');
  await newCard.getByRole("checkbox",{name:"RMA: View",exact:true}).waitFor();
  assert(await newCard.locator('[data-access-capability="entry"]').isDisabled());
 }finally{await page.close();}
}

(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 const errors=[];
 try{
  for(const width of [1440,390])for(const mode of ["light","dark"]){
   await entry(browser,width,mode,errors);await correction(browser,width,mode,errors);
   console.log("PASS",width,mode,"receipt-sized RMA lines, Cable Reader, manual and automatic save, retry, lock and correction history");
  }
  await userAccess(browser,errors);
  assert.deepEqual(errors,[]);
  console.log("PASS User Access displays RMA for existing and new staff, with independent View and Entry");
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
