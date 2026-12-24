"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const Zip=require(path.join(source,"js/vendor/jszip-3.10.1.min.js"));
const {PDFDocument,PDFRawStream,decodePDFRawStream}=require(path.join(source,"js/vendor/pdf-lib-1.17.1.min.js"));
const raw=read("reports.html",root);
const html=raw.replace(/<script\b[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"");
const css=["styles","appearance","parts-usage-report"].map(name=>read("css/"+name+".css")).join("\n")+read("css/issuance-work-report.css",root);
const view="report_issuance_work",search="issuance_work_search",download="issuance_work_download";

async function test(browser,width,mode){
 const page=await browser.newPage({acceptDownloads:true,viewport:{width,height:960}});
 page.setDefaultTimeout(8000);
 const matchCount=width>1000?507:57;
 const lastImei="39990000000"+String(matchCount).padStart(4,"0");
 const errors=[];
 page.on("pageerror",error=>errors.push(error.message));
 await page.context().route("**/*",route=>{
   const url=new URL(route.request().url());
   if(url.origin!=="https://fixture.test")return route.abort();
   if(url.pathname==="/reports.html")return route.fulfill({contentType:"text/html",body:html});
   if(/^\/js\/vendor\/(?:pdf-lib|jszip)/.test(url.pathname))
     return route.fulfill({contentType:"application/javascript",body:read(url.pathname.slice(1))});
   return route.abort();
 });
 try{
  await page.goto("https://fixture.test/reports.html?report=issuance_work");
  await page.addStyleTag({content:css});
  await page.addScriptTag({content:read("js/permission-catalog.js")});
  await page.evaluate(({view,search,download,mode,matchCount})=>{
   document.documentElement.dataset.mode=mode;
   document.documentElement.dataset.design="neumorphism";
   window.__caps=["view",view,search,download,"report_device_details"];
   window.__requests=[];
   window.__outputs=[];
   window.__staleAt=null;
   window.__stalePending=false;
   window.__timeout=true;
   window.__delayRead=false;
   window.GREENLOOP_CAN=(cap,p)=>p==="reports"&&__caps.includes(cap);
   window.GREENLOOP_PAGE_ACCESS={pageKey:"reports"};
   window.GREENLOOP_ACCESS_READY=Promise.resolve();
   window.__catalogueReads=0;
   window.GREENLOOP_STOCK={ready:async()=>{__catalogueReads++;}};
   window.GREENLOOP_CAN_VIEW_PARTNER_NAMES=false;
   window.GREENLOOP_CONFIG={supabaseUrl:"https://fixture.test",supabaseAnonKey:"fixture"};
   window.supabase={};
   const make=(n,second=false)=>({imei:n===matchCount+2?null:"39990000000"+String(n).padStart(4,"0"),model:second?"iPhone 15":"iPhone 13",
    serial_number:n===matchCount+2?"WIFI-SERIAL":null,color:"Black",storage_gb:128,supplier_code:second?"SUP-07":"SUP-06",supplier_name:"Protected Supplier",
    batch_number:second?"BATCH-2026-0002":"BATCH-2026-0001",receipt_quantity:second?2:342,
    invoice_number:second?"INV-002":"INV-001",batch_id:second?"batch-2":"batch-1",supplier_id:second?"sup-2":"sup-1",
    parts:n===2?[]:n===matchCount?[{name:"Diagnostic Battery",saved:2,required:2,issued:1,returned:0,manual:0,pending:1,stages:"Last QC rework"}]:[
      {name:"Screen",saved:2,required:2,issued:2,returned:0,manual:0,pending:0,stages:"1st QC, Parts request"}
    ],
    services:n===matchCount?[{name:"Cleaning",required:true,released:false,completed:false,pending:true,stages:"Lab & Glass"}]:n===2?[]:[
      {name:"Polish",required:true,released:true,completed:n%2===0,pending:false,stages:"1st QC / Issuance"}
    ],stage:n===2?"initial_qc_pending":n===matchCount?"final_qc_pending":"laboratory_pending",
    qc_saved:n!==2,replacement:false,pending:n===matchCount});
   const stock=Array.from({length:matchCount},(_,i)=>make(i+1)).concat([make(matchCount+1,true),make(matchCount+2,true)]);
   const catalogue={suppliers:[{supplier_id:"sup-1",supplier_code:"SUP-06",supplier_name:"Protected Supplier"},
     {supplier_id:"sup-2",supplier_code:"SUP-07",supplier_name:"Protected Supplier"}],
    batches:[{batch_id:"batch-1",supplier_id:"sup-1",batch_number:"BATCH-2026-0001",receipt_quantity:342,invoice_number:"INV-001"},
     {batch_id:"batch-2",supplier_id:"sup-2",batch_number:"BATCH-2026-0002",receipt_quantity:2,invoice_number:"INV-002"}],
    models:["iPhone 13","iPhone 15"],invoices:["INV-001","INV-002"]};
   const keys={invoice:"invoice_number"};
   window.GREENLOOP_GET_CLIENT=()=>({
    auth:{getSession:async()=>({data:{session:{user:{id:"fixture"}}}})},
    async rpc(name,args,options){
     if(name==="has_role")return {data:true};
     if(!["get_stock_parts_services_catalog_v1","get_stock_parts_services_page_v1","export_stock_parts_services_page_v1"].includes(name))throw Error("Unexpected RPC "+name);
     __requests.push({name,args});
     if(name==="get_stock_parts_services_catalog_v1")return {data:{catalogue,names_allowed:false}};
     if(name==="get_stock_parts_services_page_v1"&&__timeout){
       __timeout=false;
       return {error:{code:"57014",message:"canceling statement due to statement timeout"}};
     }
     if(__delayRead){
       await new Promise(resolve=>setTimeout(resolve,350));
       if(options.signal.aborted)return {error:{message:"Aborted"}};
     }
     const exportMode=name.startsWith("export_");
     if(exportMode&&__staleAt===args.p_offset)return {error:{code:"40001",message:"Saved Issuance requirements changed. Refresh the report before continuing."}};
     if(__stalePending&&args.p_pending)return {error:{code:"40001",message:"Stock work changed. Refresh the report."}};
     const scope=stock.filter(row=>Object.entries(args.p_filters).every(([key,value])=>row[keys[key]||key]===value));
     const rows=scope.filter(row=>!args.p_pending||row.pending);
     const totals={received:args.p_filters.batch_id==="batch-1"?342:344,original_entered:scope.length,
       imei_pending:50,returned_without_imei:0,return_pending_without_imei:0,
       phones:scope.length,pending_issue:scope.filter(row=>row.pending).length,
       qc_pending:scope.filter(row=>!row.qc_saved).length,no_work:0,replacement_phones:0};
     const parts=new Map(),services=new Map();
     for(const row of rows){
       for(const part of row.parts){
         const entry=parts.get(part.name)||{name:part.name,phones:0,required_qty:0,issued_qty:0,returned_qty:0,manual_qty:0,pending_qty:0};
         entry.phones++;
         for(const key of ["required","issued","returned","manual","pending"])entry[key+"_qty"]+=part[key];
         parts.set(part.name,entry);
       }
       for(const service of row.services){
         const entry=services.get(service.name)||{name:service.name,phones:0,released_phones:0,completed_phones:0,pending_phones:0};
         entry.phones++;
         for(const key of ["released","completed","pending"])entry[key+"_phones"]+=Number(service[key]);
         services.set(service.name,entry);
       }
     }
     const sorted=map=>[...map.values()].sort((a,b)=>a.name.localeCompare(b.name));
     const offset=args.p_offset||0;
     return {data:{filters:args.p_filters,offset,total:rows.length,totals,pending_only:args.p_pending,
      part_summary:sorted(parts),service_summary:sorted(services),
      names_allowed:false,snapshot:"a".repeat(32),rows:rows.slice(offset,offset+(exportMode?500:50))}};
    }
   });
  },{view,search,download,mode,matchCount});
  await page.addScriptTag({content:read("js/report-downloads.js")});
  await page.evaluate(()=>{
   const output=GREENLOOP_REPORT_DOWNLOADS.output;
   GREENLOOP_REPORT_DOWNLOADS.output=(kind,file,...rest)=>{
    __outputs.push({kind,file});
    return output(kind,file,...rest);
   };
  });
  await page.addScriptTag({content:read("js/issuance-work-report.js",root)});
  await page.addScriptTag({content:read("js/reports.js",root)});
  await page.addScriptTag({content:read("js/rpc-capabilities.js",root)});
  const permissions=await page.evaluate(()=>[
    GREENLOOP_RPC_CAPABILITIES.rpcs.get_stock_parts_services_catalog_v1,
    GREENLOOP_RPC_CAPABILITIES.rpcs.get_stock_parts_services_page_v1,
    GREENLOOP_RPC_CAPABILITIES.rpcs.export_stock_parts_services_page_v1
  ]);
  assert.deepEqual(permissions.map(rule=>[rule.capability,rule.read]),[[search,true],[view,true],[download,true]]);
  const report=page.locator(".issuance-work-report"),body=report.locator("[data-iwr-phone-rows]");
  const parts=report.getByRole("table",{name:"Parts Summary"}),services=report.getByRole("table",{name:"Services Summary"});
  await report.getByText("The report took too long. Choose a supplier or batch, or use Refresh.").waitFor();
  assert.equal(await body.locator("tr").count(),0);
  assert.equal(await page.evaluate(()=>__catalogueReads),0);
  await report.getByLabel("Supplier",{exact:true}).selectOption("sup-1");
  await report.getByText("1–50 of "+matchCount).waitFor();
  assert.equal(await body.locator("tr").count(),50);
  assert.equal(await body.getByText("Protected Supplier").count(),0);
  assert.equal(await body.getByText("SUP-06-(342)",{exact:true}).count(),50);
  await report.getByLabel("Stock / Batch",{exact:true}).selectOption("batch-1");
  await report.getByText("1–50 of "+matchCount).waitFor();
  assert.equal(await report.getByText("Original stock received",{exact:true}).locator("..").locator("strong").innerText(),"342");
  assert.match(await parts.innerText(),/Diagnostic Battery/);
  assert.match(await services.innerText(),/Cleaning/);
  assert.equal(await page.locator('[data-report="issuance_work"] .report-tab-label').innerText(),"Issuance Parts & Services");
  await report.getByRole("table",{name:"Parts Summary"}).waitFor();
  assert.equal(await report.getAttribute("aria-label"),"Issuance Parts & Services");
  assert(await report.locator("[data-iwr-parts-summary]").evaluate(node=>
    node.previousElementSibling.matches("[data-iwr-summary]") &&
    !!(node.compareDocumentPosition(node.parentElement.querySelector("[data-iwr-phone-rows]")) & Node.DOCUMENT_POSITION_FOLLOWING)));


  await report.getByRole("button",{name:"Next",exact:true}).click();
  await report.getByText("51–"+Math.min(100,matchCount)+" of "+matchCount).waitFor();
  assert.equal(await body.locator("tr").first().locator("td").first().innerText(),"51");
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(width<500)assert(await report.getByRole("region",{name:"Stock phone work"}).evaluate(node=>node.scrollWidth>node.clientWidth));
  const pendingCard=report.getByRole("button",{name:/Pending Issue 1/});
  await pendingCard.click();
  await report.getByText("1–1 of 1",{exact:true}).waitFor();
  assert.equal(await body.locator("tr").count(),1);
  await body.getByText(lastImei,{exact:true}).waitFor();
  assert.match(await body.innerText(),/Last QC rework/);
  assert.match(await body.innerText(),/Cleaning — Pending release/);
  assert.equal(await pendingCard.getAttribute("aria-pressed"),"true");
  const click=await page.evaluate(()=>__requests.at(-1));
  assert.equal(click.args.p_pending,true);
  assert.equal(click.args.p_expected,"a".repeat(32));
  assert.equal(click.args.p_filters.batch_id,"batch-1");
  assert.equal(await parts.getByText("Screen",{exact:true}).count(),0);
  await report.getByRole("button",{name:"Back to all phones",exact:true}).click();
  await report.getByText("1–50 of "+matchCount).waitFor();

  for(const [button,kind] of [["Download Excel","excel"],["Download PDF","pdf"]]){
   const result=page.waitForEvent("download",{timeout:25000});
   await report.getByRole("button",{name:button,exact:true}).click();
   const file=await result;
   const exported=await page.evaluate(()=>__outputs.at(-1));
   assert.equal(exported.file.rows.length,matchCount);
   assert.equal(exported.file.rows.at(-1)[1],lastImei);
   assert.deepEqual(exported.file.appendixTables[0].rows[0],[1,"Diagnostic Battery",1,2,1,0,0,1]);
   assert.deepEqual(exported.file.appendixTables[1].rows[0],[1,"Cleaning",1,0,0,1]);
   const bytes=fs.readFileSync(await file.path());
   if(kind==="excel"){
    const zip=await Zip.loadAsync(bytes);
    const main=await zip.file("xl/worksheets/sheet1.xml").async("string");
    assert(main.includes(lastImei));
    assert.match(main,/<c r="B\d+" t="inlineStr"[^>]*><is><t xml:space="preserve">399900000000001<\/t>/);
    const rows=await zip.file("xl/worksheets/sheet2.xml").async("string");
    assert.match(rows,/Diagnostic Battery<\/t>[\s\S]*?<c r="D5" t="n"[^>]*><v>2<\/v>[\s\S]*?<c r="H5" t="n"[^>]*><v>1<\/v>/);
   }else{
    const pdf=await PDFDocument.load(bytes);
    const pages=pdf.getPages().slice(-2);
    const hex=value=>Buffer.from(value).toString("hex").toUpperCase();
    for(const [i,name] of ["Parts Summary","Services Summary"].entries()){
     const contents=pages[i].node.Contents();
     const streams=contents instanceof PDFRawStream?[contents]:contents.asArray().map(ref=>pdf.context.lookup(ref));
     const decoded=streams.map(stream=>Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1")).join("");
     assert(decoded.includes(hex(name)));
    }
   }
  }
  await page.evaluate(()=>__stalePending=true);
  await pendingCard.click();
  await report.getByText("Stock work changed. Refresh the report.",{exact:true}).waitFor();
  assert.equal(await body.locator("tr").count(),0);
  assert.equal(await parts.count(),0);
  await report.getByRole("button",{name:"Refresh",exact:true}).click();
  await report.getByText("1–50 of "+matchCount).waitFor();
  await page.evaluate(()=>{__caps=["view","report_issuance_work"];window.dispatchEvent(new Event("greenloop:permissions-changed"));});
  await report.getByText("1–50 of "+(matchCount+2)).waitFor();
  assert(await report.getByLabel("Supplier",{exact:true}).isDisabled());
  assert.equal(await report.getByRole("button",{name:"Download Excel",exact:true}).count(),0);
  await page.evaluate(()=>window.dispatchEvent(new Event("greenloop:office-locked")));
  await report.waitFor({state:"detached"});
  assert.deepEqual(errors,[]);
  console.log("PASS",width,mode,"scope, Pending Issue, permissions, stale response and complete Excel/PDF");
 }finally{await page.close();}
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 try{
  for(const [width,mode] of [[1440,"light"],[390,"dark"]])await test(browser,width,mode);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
