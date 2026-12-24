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
    parts:n===2?[]:n===matchCount?[{name:"Diagnostic Battery",quantity:2},{name:"Glass",quantity:1}]:[{name:"Screen",quantity:2}],
    services:n===2?[]:n===matchCount?["Cleaning"]:["Polish"],
    requirement_history:n===2?[{same_inspection:true,inspected_at:"2026-12-17T07:48:28Z",
      parts:[{name:"Housing (4G)",quantity:1,status:"not_required"},{name:"Diagnostic Battery",quantity:1,status:"not_required"}],services:[]},
      {same_inspection:false,inspected_at:"2026-12-16T07:00:00Z",parts:[],services:["Diagnosis"]}]:[],saved_at:"2026-12-20T23:00:00Z",state:n%2===0?"issued":"awaiting_issuance"});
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
     if(!["get_issuance_work_catalog_v1","get_issuance_work_page_v2","export_issuance_work_page_v2"].includes(name))throw Error("Unexpected RPC "+name);
     __requests.push({name,args});
     if(name==="get_issuance_work_catalog_v1")return {data:{catalogue,names_allowed:false}};
     if(name==="get_issuance_work_page_v2"&&__timeout){
       __timeout=false;
       return {error:{code:"57014",message:"canceling statement due to statement timeout"}};
     }
     if(__delayRead){
       await new Promise(resolve=>setTimeout(resolve,350));
       if(options.signal.aborted)return {error:{message:"Aborted"}};
     }
     const exportMode=name.startsWith("export_");
     if(exportMode&&__staleAt===args.p_offset)return {error:{code:"40001",message:"Saved Issuance requirements changed. Refresh the report before continuing."}};
     const rows=stock.filter(row=>Object.entries(args.p_filters).every(([key,value])=>row[keys[key]||key]===value));
     const offset=args.p_offset||0;
     const parts=new Map(),services=new Map();
     for(const row of rows){
       for(const part of row.parts){
         const entry=parts.get(part.name)||{name:part.name,phones:0,required_qty:0};
         entry.phones++;
         entry.required_qty+=part.quantity;
         parts.set(part.name,entry);
       }
       for(const name of row.services){
         const entry=services.get(name)||{name,phones:0};
         entry.phones++;
         services.set(name,entry);
       }
     }
     const sorted=map=>[...map.values()].sort((a,b)=>a.name.localeCompare(b.name));
     const part_summary=sorted(parts),service_summary=sorted(services);
     const part_units=part_summary.reduce((n,row)=>n+row.required_qty,0);
     const service_count=service_summary.reduce((n,row)=>n+row.phones,0);
     return {data:{filters:args.p_filters,offset,total:rows.length,part_units,service_count,part_summary,service_summary,
      names_allowed:false,snapshot:"a".repeat(32),rows:rows.slice(offset,offset+(exportMode?500:50))}};
    }
   });
  },{view,search,download,mode,matchCount});
  await page.addScriptTag({content:read("js/report-downloads.js",root)});
  await page.evaluate(()=>{
   const output=GREENLOOP_REPORT_DOWNLOADS.output;
   GREENLOOP_REPORT_DOWNLOADS.output=(kind,file,...rest)=>{
    __outputs.push({kind,file});
    return output(kind,file,...rest);
   };
  });
  await page.addScriptTag({content:read("js/issuance-work-report.js",root)});
  await page.addScriptTag({content:read("js/reports.js")});
  const report=page.locator(".issuance-work-report"),body=report.locator("[data-iwr-phone-rows]");
  await report.getByText("The report took too long. Choose a supplier or batch, or use Refresh.").waitFor();
  assert.equal(await page.evaluate(()=>__catalogueReads),0);
  assert.equal(await body.locator("tr").count(),0);
  await report.getByLabel("Supplier",{exact:true}).selectOption("sup-1");
  await report.getByText("1–50 of "+matchCount).waitFor();
  assert.equal(await body.locator("tr").count(),50);
  assert.equal(await body.getByText("Protected Supplier").count(),0);
  assert.equal(await body.getByText("SUP-06-(342)",{exact:true}).count(),50);
  const savedExample=body.locator("tr").filter({hasText:"399900000000002"});
  await savedExample.getByText(/Housing \(4G\) × 1 \(No longer required\)/).waitFor();
  await savedExample.getByText(/Diagnostic Battery × 1 \(No longer required\)/).waitFor();
  assert.match(await savedExample.locator(".iwr-work").nth(1).textContent(),/Earlier 1st QC[\s\S]*Diagnosis/);
  await report.getByLabel("Stock / Batch",{exact:true}).selectOption("batch-1");
  await report.getByText("1–50 of "+matchCount).waitFor();
  await report.getByLabel("Invoice",{exact:true}).selectOption("INV-001");
  await report.getByText("1–50 of "+matchCount).waitFor();
  const parts=report.getByRole("table",{name:"Required Parts Summary"});
  const services=report.getByRole("table",{name:"Required Services Summary"});
  const summaryCells=(table,name)=>table.getByRole("row").filter({has:page.getByRole("rowheader",{name,exact:true})}).getByRole("cell").allTextContents();
  assert.deepEqual(await summaryCells(parts,"Diagnostic Battery"),["1","1","2"]);
  assert.deepEqual(await summaryCells(parts,"Glass"),["2","1","1"]);
  assert.deepEqual(await summaryCells(parts,"Screen"),["3",String(matchCount-2),(2*(matchCount-2)).toLocaleString("en-GB")]);
  assert.deepEqual(await summaryCells(services,"Cleaning"),["1","1"]);
  assert.equal(await services.getByText("Diagnosis",{exact:true}).count(),0);
  assert.equal(await parts.getByText("Housing (4G)",{exact:true}).count(),0);
  const partsBox=await parts.boundingBox(), servicesBox=await services.boundingBox();
  assert.equal(partsBox.y===servicesBox.y,width>500);
  await report.getByRole("button",{name:"Next",exact:true}).click();
  await report.getByText("51–"+Math.min(100,matchCount)+" of "+matchCount).waitFor();
  assert.equal(await body.locator("tr").count(),Math.min(50,matchCount-50));
  assert.equal(await body.locator("tr").first().locator("td").first().innerText(),"51");
  assert.deepEqual(await summaryCells(parts,"Diagnostic Battery"),["1","1","2"]);
  assert.deepEqual(await summaryCells(services,"Cleaning"),["1","1"]);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(width<500)assert(await report.getByRole("region",{name:"Saved Issuance requirements"}).evaluate(node=>node.scrollWidth>node.clientWidth));

  for(const [button,kind,ext] of [["Download Excel","excel",".xlsx"],["Download PDF","pdf",".pdf"]]){
   const before=await page.evaluate(()=>__requests.filter(r=>r.name==="export_issuance_work_page_v2").length);
   const result=page.waitForEvent("download",{timeout:25000});
   await report.getByRole("button",{name:button,exact:true}).click();
   const saved=await result;
   assert(saved.suggestedFilename().endsWith(ext));
   const exported=await page.evaluate(()=>__outputs.at(-1));
   assert.equal(exported.kind,kind);
   assert.equal(exported.file.rows.length,matchCount);
   assert.equal(exported.file.rows[0][1],"399900000000001");
   assert.equal(exported.file.rows.at(-1)[1],lastImei);
   assert.deepEqual(exported.file.appendixTables.map(table=>table.rows),[
     [[1,"Diagnostic Battery",1,2],[2,"Glass",1,1],[3,"Screen",matchCount-2,2*(matchCount-2)]],
     [[1,"Cleaning",1],[2,"Polish",matchCount-2]]
   ]);
   const offsets=await page.evaluate(before=>__requests.filter(r=>r.name==="export_issuance_work_page_v2").slice(before).map(r=>r.args.p_offset),before);
   assert.deepEqual(offsets,matchCount>500?[0,500]:[0]);
   const savedExample=exported.file.rows[1];
   assert.match(savedExample[8],/Housing \(4G\) × 1 \(No longer required\)/);
   assert.match(savedExample[8],/Diagnostic Battery × 1 \(No longer required\)/);
   assert.match(savedExample[9],/Diagnosis/);
   const bytes=fs.readFileSync(await saved.path());
   if(kind==="excel"){
    const zipped=await Zip.loadAsync(bytes);
    const xml=await zipped.file("xl/worksheets/sheet1.xml").async("string");
    assert.match(xml,/<c r="B8" t="inlineStr"[^>]*><is><t xml:space="preserve">399900000000001<\/t>/);
    assert(xml.includes(lastImei));
    assert.match(xml,/Screen × 2/);
    assert.match(xml,/Polish/);
    assert.match(xml,/Housing \(4G\) × 1 \(No longer required\)/);
    assert.match(xml,/Diagnostic Battery × 1 \(No longer required\)/);
    const workbook=await zipped.file("xl/workbook.xml").async("string");
    assert.match(workbook,/<sheet name="Parts Summary" sheetId="2" r:id="rId2"/);
    assert.match(workbook,/<sheet name="Services Summary" sheetId="3" r:id="rId3"/);
    const partXml=await zipped.file("xl/worksheets/sheet2.xml").async("string");
    const serviceXml=await zipped.file("xl/worksheets/sheet3.xml").async("string");
    assert.match(partXml,/Diagnostic Battery<\/t>[\s\S]*?<c r="C5" t="n"[^>]*><v>1<\/v>[\s\S]*?<c r="D5" t="n"[^>]*><v>2<\/v>/);
    assert.match(serviceXml,/Cleaning<\/t>[\s\S]*?<c r="C5" t="n"[^>]*><v>1<\/v>/);
   }else{
    const pdf=await PDFDocument.load(bytes);
    assert(pdf.getPageCount()>=4);
    const pageContents=page=>{
      const contents=page.node.Contents();
      const streams=contents instanceof PDFRawStream?[contents]:contents.asArray().map(ref=>pdf.context.lookup(ref));
      return streams.map(stream=>Buffer.from(decodePDFRawStream(stream).decode()).toString("latin1")).join("");
    };
    const hex=value=>Buffer.from(value).toString("hex").toUpperCase();
    const [partPage,servicePage]=pdf.getPages().slice(-2).map(pageContents);
    assert(partPage.includes(hex("Required Parts Summary")) && partPage.includes(hex("Diagnostic Battery")));
    assert(servicePage.includes(hex("Required Services Summary")) && servicePage.includes(hex("Cleaning")));
   }
  }
  if(width>1000){
   const legacyDownload=page.waitForEvent("download");
   await page.evaluate(()=>GREENLOOP_REPORT_DOWNLOADS.output("excel",{
     title:"Single worksheet report",headers:["S.No","IMEI"],rows:[[1,"399900000000001"]],
     numericColumns:[0],summaryRows:["Phones · 1"]
   },()=>true,"reports","issuance_work_download"));
   const workbook=await Zip.loadAsync(fs.readFileSync(await (await legacyDownload).path()));
   const sheets=await workbook.file("xl/workbook.xml").async("string");
   assert.match(sheets,/<sheets><sheet name="Report" sheetId="1" r:id="rId1"\/><\/sheets>/);
   assert.equal(workbook.file("xl/worksheets/sheet2.xml"),null);
   assert.match(await workbook.file("xl/worksheets/sheet1.xml").async("string"),/<mergeCells count="4">/);
  }
  await page.evaluate(offset=>__staleAt=offset,matchCount>500?500:0);
  await report.getByRole("button",{name:"Download Excel",exact:true}).click();
  await report.getByText(/Saved Issuance requirements changed/).waitFor();
  assert(await report.getByRole("button",{name:"Download Excel",exact:true}).isDisabled());
  assert.equal(await parts.count(),0);
  assert.equal(await services.count(),0);

  await page.evaluate(({view})=>{
    __caps=["view",view,"report_device_details"];
    window.dispatchEvent(new Event("greenloop:permissions-changed"));
  },{view});
  await report.getByText("1–50 of "+(matchCount+2)).waitFor();
  assert(await report.getByLabel("Supplier",{exact:true}).isDisabled());
  assert.equal(await report.getByRole("button",{name:"Download Excel",exact:true}).count(),0);
  await page.evaluate(()=>__delayRead=true);
  await report.getByRole("button",{name:"Refresh",exact:true}).click();
  await page.locator('[data-report="complete_device_details"]').click();
  await report.waitFor({state:"detached"});
  await page.waitForTimeout(425);
  assert.equal(await report.count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS",width,mode,"timeout recovery, independent filters, 50-row history, whole-selection summaries and real PDF and Excel, snapshot and access cancellation");
 }finally{await page.close();}
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 try{
  for(const [width,mode] of [[1440,"light"],[390,"dark"]])await test(browser,width,mode);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
