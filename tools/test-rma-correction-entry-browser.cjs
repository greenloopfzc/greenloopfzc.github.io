"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=root)=>fs.readFileSync(path.join(base,file),"utf8");
const config=read("js/config.js",source);
const client=config.slice(0,config.indexOf("\n})();")+7);
const cap=read("js/page-capabilities.js",source);
const guard=cap.slice(0,cap.indexOf("  const fieldSelector="))+"})();";
const css=["css/styles.css","css/appearance.css"].map(p=>read(p,source)).concat(read("css/customer-rma.css")).join("\n");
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
    received_on:"2026-12-01",quantity:55,entered:0,remaining:55};
  const second={...mockReceipt,id:"target",number:"RMA-2026-0002",quantity:60,remaining:60};
  window.__calls=[];window.__saved=[];window.__audit=[];window.__fail=null;window.__commit=0;window.__later=[];
  window.__receipt=mockReceipt;
  window.__cablePhone=null;
  window.GREENLOOP_GET_CONNECTED_DEVICE=()=>__cablePhone;
  window.__connect=(value,fields={})=>{
   __cablePhone=value ? {imei:value,platform:"ios",brand:"Apple",model:"iPhone 13",storageGb:128,
    color:"Black",batteryHealth:95,...fields} : null;
   if(__cablePhone)window.dispatchEvent(new CustomEvent("greenloop:device",{detail:__cablePhone}));
   else window.dispatchEvent(new CustomEvent("greenloop:device-reader-status",{detail:{state:"waiting",message:"Connect an unlocked phone"}}));
  };
  document.documentElement.dataset.mode=mode;document.documentElement.dataset.design="neumorphism";
  window.GREENLOOP_PAGE_ACCESS={pageKey:kind==="rma"?"stock_received":"reports"};
  window.GREENLOOP_CAPABILITIES={stock_received:["view","entry"],reports:["view","report_rma_correction",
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
        if(args.p_imei.endsWith("9999"))return {error:{code:"23505",message:"This phone is already entered."}};
        return ok({kind:args.p_imei.endsWith("0004")?"legacy":"export",imei:args.p_imei,
          context_token:"a".repeat(32),receipt:mockReceipt,model:"iPhone 13",storage_gb:128,color:"Black",battery_health:95});
      }
      if(name==="save_rma_receipt_phone_v1"){
        if(__fail===args.p_imei){
          __fail=null;return {error:{message:"Temporary write response failure."}};
        }
        __saved.push(args);mockReceipt.entered++;mockReceipt.remaining--;
        return ok({id:"case-"+__saved.length,receipt:mockReceipt});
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
 page.on("pageerror",error=>failures.push(error.message));
 try {
  await start(page,"rma",mode);
  await page.addScriptTag({content:read("js/rma-bulk-entry.js")});
  await page.addScriptTag({content:read("js/rma-receipts.js")});
  await page.waitForFunction(()=>document.querySelector("#rma-entry-receipt").options.length===3);
  assert(await page.locator("#rma-entry-panel").isVisible());
  assert(await page.getByRole("heading",{name:"Select customer receipt"}).isVisible());
  await page.locator("#rma-entry-receipt").selectOption("r");
  const root=page.locator("#rma-bulk-workspace"),rows=root.locator("tbody tr");
  const add=root.getByRole("button",{name:"Add connected phone"});
  const single=page.getByRole("button",{name:"Use connected phone"});
  assert.equal(await page.locator("#rma-imei,#rma-lookup,[data-rma-bulk-paste],[data-rma-bulk-load]").count(),0);
  assert.equal(await page.getByRole("textbox",{name:/^imei$/i}).count(),0);
  assert(await add.isDisabled());
  assert(await single.isDisabled());
  assert.equal(await rows.count(),0);
  await page.evaluate(value=>__connect(value),imei(1));
  await page.getByText("Connected phone · "+imei(1)).waitFor();
  await page.waitForFunction(value=>document.querySelector("#rma-preview [data-gl-copy-identifier]")?.textContent===value,imei(1));
  await page.locator("#rma-save-phone textarea").fill("Single phone return");
  assert.equal(await page.evaluate(()=>__saved.length),0);
  await page.locator("#rma-save-phone button[type=submit]").click();
  await page.getByText(imei(1)+" saved. 54 remaining.").waitFor();
  assert.equal(await page.evaluate(()=>__saved.length),1);
  const connect=async (value,metadata={})=>{
   await root.getByRole("region",{name:"RMA bulk IMEI entry"}).focus();
   await page.evaluate(({value,metadata})=>__connect(value,metadata),{value,metadata});
  };
  await connect(null);
  assert(await add.isDisabled());
  for(const n of [2,3,4]){
   await connect(imei(n),n===4?{model:"iPhone 12",storageGb:64,color:"White",batteryHealth:90,serialNumber:"FIXTURE-LEGACY"}:{});
   await add.click();
   await rows.nth(n-2).getByText("Reviewed · enter reason before saving").waitFor();
   assert.equal(await rows.nth(n-2).locator("[data-gl-copy-identifier]").innerText(),imei(n));
  }
  await add.click();
  await root.getByText("This phone is already in the bulk tray.").waitFor();
  assert.equal(await rows.count(),3);
  assert.equal(await root.getByRole("textbox",{name:/^imei$/i}).count(),0);
  assert.equal(await page.evaluate(()=>__saved.length),1);
  await rows.nth(0).locator("textarea").fill("Return A");
  await rows.nth(1).locator("textarea").fill("Return B");
  const legacy=rows.nth(2);
  await legacy.locator("summary").click();
  for(const [field,value] of [["model","iPhone 12"],["storage_gb","64"],["color","White"],["battery_health","90"]])
   assert.equal(await legacy.locator("[data-field="+field+"]").inputValue(),value);
  await legacy.locator("[data-confirm-legacy]").check();
  await legacy.locator("textarea").fill("Legacy phone received");
  await connect(null);
  assert(await add.isDisabled());
  await page.evaluate(value=>__fail=value,imei(3));
  await root.getByRole("button",{name:"Save reviewed lines"}).click();
  await root.getByText("Temporary write response failure.").waitFor();
  assert.equal(await page.evaluate(()=>__saved.length),2);
  await root.getByRole("button",{name:"Save reviewed lines"}).click();
  await page.waitForFunction(()=>__saved.length===4);
  const retry=await page.evaluate(value=>__calls.filter(c=>c.name==="save_rma_receipt_phone_v1"&&c.args.p_imei===value),imei(3));
  assert.equal(retry.length,2);assert.equal(retry[0].args.p_request_id,retry[1].args.p_request_id);
  assert.equal(await legacy.locator(".rma-status").innerText(),"Saved");
  const command=await page.evaluate(()=>__saved.at(-1));
  assert.equal(command.p_imei,imei(4));assert.equal(command.p_phone.serial,"FIXTURE-LEGACY");
  await connect(imei(9999));
  await add.click();
  await root.getByText("This phone is already entered.").waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event("greenloop:office-locked")));
  assert.equal(await rows.count(),0);
  assert(await page.locator("#rma-preview").isHidden());
  assert(await root.isHidden());
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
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

(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 const errors=[];
 try{
  for(const width of [1440,390])for(const mode of ["light","dark"]){
   await entry(browser,width,mode,errors);await correction(browser,width,mode,errors);
   console.log("PASS",width,mode,"RMA cable-only single and bulk intake, captured metadata, retry, correction preview and history");
  }
  assert.deepEqual(errors,[]);
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
