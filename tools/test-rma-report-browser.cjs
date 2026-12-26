"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const Zip=require(path.join(source,"js/vendor/jszip-3.10.1.min.js"));
const {PDFDocument,PDFRawStream,decodePDFRawStream}=require(path.join(source,"js/vendor/pdf-lib-1.17.1.min.js"));
const raw=read("rma.html",root);
const html=raw.replace(/<script\b[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"");
const css=["styles","appearance","stock-entry","batch-workflow"].map(name=>read("css/"+name+".css")).join("\n")+read("css/customer-rma.css",root);
const idA="10000000-0000-0000-0000-000000000001",idB="10000000-0000-0000-0000-000000000002";
const imei=n=>String(399400000000000+n);
async function test(browser,width,mode){
 const page=await browser.newPage({acceptDownloads:true,viewport:{width,height:960}});
 page.setDefaultTimeout(9000);
 const total=width>1000?1007:53,errors=[];
 page.on("pageerror",error=>errors.push(error.message));
 await page.context().route("**/*",route=>{
  const url=new URL(route.request().url());
  if(url.origin!=="https://fixture.test")return route.abort();
  if(url.pathname==="/rma.html")return route.fulfill({contentType:"text/html",body:html});
  if(/^\/js\/vendor\/(?:pdf-lib|jszip)/.test(url.pathname)){
   return route.fulfill({contentType:"application/javascript",body:read(url.pathname.slice(1))});
  }
  return route.abort();
 });
 try{
  await page.goto("https://fixture.test/rma.html");
  await page.addStyleTag({content:css});
  await page.evaluate(({mode,total,idA,idB})=>{
   document.documentElement.dataset.mode=mode;
   document.documentElement.dataset.design="neumorphism";
   window.__calls=[];
   window.__outputs=[];
   window.__staleOffset=null;
   window.__exportDelay=false;
   window.__allowed=true;
   window.GREENLOOP_CAN=(cap,page)=>__allowed&&cap==="view"&&page==="rma";
   window.GREENLOOP_CAN_VIEW_PARTNER_NAMES=false;
   window.GREENLOOP_PARTNER_LABEL=(code,name,fallback)=>[code,window.GREENLOOP_CAN_VIEW_PARTNER_NAMES&&name]
    .filter(Boolean).join(" ")||fallback;
   const statuses=["Received","In Repair","RMA Ready","Re-exported","Record unavailable"];
   const statusFields=["received","in_repair","ready","reexported","unavailable"];
   const make=(n,customer=idA,status="In Repair",date="2026-12-23")=>({
    id:String(n),date,imei:String(399400000000000+n),model:"15 Pro",storage_gb:256,
    customer_id:customer,customer_code:customer===null?null:customer===idA?"CUS-A":"CUS-B",
    receipt_number:customer===null?null:"RMA-2026-0001",received_on:customer===null?null:date,
    recorded_at:date+"T20:00:00Z",received_by:"Fixture operator",status,
    original_box_number:"EX-01",reexport_box:null,reason:n===total?"Cable port damage":"Needs review"
   });
   const cases=Array.from({length:total},(_,i)=>make(i+1)).concat([
    make(total+1,idA,"Received"),make(total+2,idB,"In Repair"),make(total+3,null,"In Repair","2026-12-24")
   ]);
   window.GREENLOOP_GET_CLIENT=()=>({async rpc(name,args,options){
    if(!["get_rma_report_page_v1","export_rma_report_page_v1"].includes(name))throw Error("Unexpected RPC "+name);
    __calls.push({name,args});
    const exporting=name.startsWith("export_");
    if(__exportDelay&&exporting){
     await new Promise(resolve=>setTimeout(resolve,250));
     if(options.signal.aborted)return {error:{message:"Cancelled"}};
    }
    if(exporting&&args.p_offset===__staleOffset){
     return {error:{code:"40001",message:"RMA records changed. Apply filters again before downloading or paging."}};
    }
    const filters={p_from:args.p_from,p_to:args.p_to,p_customer:args.p_customer,p_status:args.p_status};
    const selected=cases.filter(row=>
     (!args.p_customer||args.p_customer==="unrecorded"&&row.customer_id===null||row.customer_id===args.p_customer)&&
     (!args.p_from||row.date>=args.p_from)&&(!args.p_to||row.date<=args.p_to)&&(!args.p_status||row.status===args.p_status));
    const names=window.GREENLOOP_CAN_VIEW_PARTNER_NAMES;
    const customerName=row=>names&&row.customer_id?"Protected "+row.customer_code:null;
    const customers=[cases[0],cases.at(-2),cases.at(-1)].map(row=>({
     customer_id:row.customer_id,customer_code:row.customer_code,customer_name:customerName(row)
    }));
    return {data:{filters,total:selected.length,offset:args.p_offset,names_allowed:names,snapshot:"b".repeat(32),
     ...Object.fromEntries(statuses.map((status,i)=>[statusFields[i],selected.filter(row=>row.status===status).length])),
     customers:!exporting&&args.p_offset===0?customers:null,
     rows:selected.slice(args.p_offset,args.p_offset+(exporting?500:50)).map(row=>({...row,customer_name:customerName(row)}))
    }};
   }});
  },{mode,total,idA,idB});
  await page.addScriptTag({content:read("js/permission-catalog.js")});
  await page.addScriptTag({content:read("js/rpc-capabilities.js",root)});
  assert.equal(await page.evaluate(()=>GREENLOOP_RPC_CAPABILITIES.rpcs.export_rma_report_page_v1.page),"rma");
  await page.addScriptTag({content:read("js/report-downloads.js")});
  await page.evaluate(()=>{
   const output=GREENLOOP_REPORT_DOWNLOADS.output;
   GREENLOOP_REPORT_DOWNLOADS.output=(kind,file,...rest)=>{
    __outputs.push({kind,file});
    return output(kind,file,...rest);
   };
  });
  await page.addScriptTag({content:read("js/customer-rma.js",root)});
  await page.evaluate(()=>{
   document.querySelector("#rma-case-report").hidden=false;
   document.dispatchEvent(new Event("greenloop:rma-history-refresh"));
  });
  const report=page.locator("#rma-case-report");
  const rows=report.locator("[data-rma-rows] tr");
  const excel=report.getByRole("button",{name:"Download Excel"}),pdf=report.getByRole("button",{name:"Download PDF"});
  const apply=report.getByRole("button",{name:"Apply filters"});
  const customer=report.getByLabel("Customer",{exact:true}),status=report.getByLabel("Status",{exact:true});
  await report.getByText("1–50 of "+(total+3),{exact:true}).waitFor();
  assert.equal(await rows.count(),50);
  assert.equal(await report.getByText(/Protected CUS-/).count(),0);
  await customer.selectOption(idA);
  await status.selectOption("In Repair");
  await report.getByLabel("Received from · UAE").fill("2026-12-23");
  await report.getByLabel("Received to · UAE").fill("2026-12-23");
  assert(await excel.isDisabled());
  await apply.click();
  await report.getByText("1–50 of "+total,{exact:true}).waitFor();
  await report.getByRole("button",{name:"Next",exact:true}).click();
  await report.getByText("51–"+Math.min(100,total)+" of "+total,{exact:true}).waitFor();
  assert.equal(await rows.first().locator("td").first().innerText(),"51");
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(width<500)assert(await report.locator(".rma-table-wrap").evaluate(node=>node.scrollWidth>node.clientWidth));

  for(const [button,kind] of [[excel,"excel"],[pdf,"pdf"]]){
   const before=await page.evaluate(()=>__calls.length);
   const pending=page.waitForEvent("download",{timeout:30000});
   await button.click();
   const saved=await pending;
   const outputs=await page.evaluate(()=>__outputs.at(-1));
   assert.equal(outputs.kind,kind);
   assert.equal(outputs.file.rows.length,total);
   assert.equal(outputs.file.rows[0][1],imei(1));
   assert.equal(outputs.file.rows.at(-1)[1],imei(total));
   assert.match(outputs.file.subtitle,/CUS-A · In Repair · UAE dates: 23 Dec 2026/);
   assert.match(outputs.file.summaryRows[0],new RegExp(total+" records"));
   const reads=await page.evaluate(start=>__calls.slice(start),before);
   assert.deepEqual(reads.map(call=>call.args.p_offset),total>1000?[0,500,1000]:[0]);
   assert(reads.every(call=>call.args.p_customer===idA&&call.args.p_status==="In Repair"&&call.args.p_expected==="b".repeat(32)));
   const bytes=fs.readFileSync(await saved.path());
   if(kind==="excel"){
    const zipped=await Zip.loadAsync(bytes);
    const xml=await zipped.file("xl/worksheets/sheet1.xml").async("string");
    assert.match(xml,/<c r="B7" t="inlineStr"[^>]*><is><t xml:space="preserve">399400000000001<\/t>/);
    assert(xml.includes(imei(total)) && xml.includes("Cable port damage") && xml.includes("RMA-2026-0001"));
   }else{
    const output=await PDFDocument.load(bytes);
    const end=output.getPages().at(-1).node.Contents();
    const streams=end instanceof PDFRawStream?[end]:end.asArray().map(ref=>output.context.lookup(ref));
    const decoded=streams.map(stream=>Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1")).join("");
    assert(decoded.includes(Buffer.from(imei(total)).toString("hex").toUpperCase()));
   }
  }
  await page.evaluate(offset=>__staleOffset=offset,total>500?500:0);
  const savedCount=await page.evaluate(()=>__outputs.length);
  await excel.click();
  await report.getByText("RMA records changed. Apply filters again before downloading or paging.",{exact:true}).waitFor();
  assert(await excel.isDisabled());
  assert.equal(await page.evaluate(()=>__outputs.length),savedCount);
  await customer.selectOption("unrecorded");
  await report.getByLabel("Received from · UAE").fill("");
  await report.getByLabel("Received to · UAE").fill("");
  await apply.click();
  await report.getByText("1–1 of 1",{exact:true}).waitFor();
  assert.match(await rows.first().innerText(),/Not recorded/);
  await page.evaluate(()=>{__staleOffset=null;__exportDelay=true;});
  await excel.click();
  await page.evaluate(()=>{
   __allowed=false;
   window.dispatchEvent(new Event("greenloop:office-locked"));
  });
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(()=>__outputs.length),savedCount);
  assert.equal(await rows.count(),0);
  assert.equal(await customer.locator("option").count(),1);
  assert.deepEqual(errors,[]);
  console.log("PASS",width,mode,"RMA filters, 50-row screen, full PDF and Excel, stale downloads and Office Lock");
 }finally{await page.close();}
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 try{
  for(const [width,mode] of [[1440,"light"],[390,"dark"]])await test(browser,width,mode);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
