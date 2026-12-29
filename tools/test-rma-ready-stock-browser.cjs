"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,"..");
const source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(name,base=source)=>fs.readFileSync(path.join(base,name),"utf8");
const html=read("ready-stock.html",root).replace(/<script\b[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"");
const css=["styles","appearance","ready-stock","ready-stock-daily"].map(name=>read("css/"+name+".css")).join("\n")+
 read("css/customer-rma.css");
const Zip=require(path.join(source,"js/vendor/jszip-3.10.1.min.js"));
const {PDFDocument,PDFRawStream,decodePDFRawStream}=require(path.join(source,"js/vendor/pdf-lib-1.17.1.min.js"));

async function test(browser,width,mode){
 const page=await browser.newPage({acceptDownloads:true,viewport:{width,height:900}});
 const errors=[];
 page.on("pageerror",error=>errors.push(error.message));
 await page.context().route("**/*",route=>{
  const request=new URL(route.request().url());
  if(request.origin!=="https://fixture.test")return route.abort();
  if(request.pathname==="/ready-stock.html")return route.fulfill({contentType:"text/html",body:html});
  if(/^\/js\/vendor\/(pdf-lib|jszip)/.test(request.pathname)){
   return route.fulfill({contentType:"application/javascript",body:read(request.pathname.slice(1))});
  }
  return route.abort();
 });
 try{
  await page.goto("https://fixture.test/ready-stock.html");
  await page.addStyleTag({content:css});
  await page.evaluate(({mode})=>{
   document.documentElement.dataset.mode=mode;
   document.documentElement.dataset.design="neumorphism";
   window.__calls=[];
   window.__allowed=true;
   window.__stale=false;
   window.__delay=false;
   window.GREENLOOP_CAN=(cap,page)=>__allowed&&page==="ready_stock"&&cap==="view";
   window.GREENLOOP_CAN_VIEW_PARTNER_NAMES=false;
   window.GREENLOOP_PARTNER_LABEL=(code,name,fallback)=>[code,GREENLOOP_CAN_VIEW_PARTNER_NAMES&&name].filter(Boolean).join(" ")||fallback;
   const button=document.createElement("button");
   button.dataset.rmaReady="";
   button.textContent="RMA Stock 255";
   document.querySelector("#ready-stock-app").hidden=false;
   document.querySelector("#ready-stock-grades").append(button);
   const items=Array.from({length:255},(_,i)=>({
    imei:String(399400000000001+i),serial_number:null,
    model:i<253?"15 Pro":"16 Pro",model_key:i<253?"15 pro":"16 pro",
    storage_gb:i%2===0?128:256,color:i%2===0?"Blue":"Silver",final_grade:i%2===0?"A":"B",
    batch_number:i%2===0?"BATCH-2026-0028":"BATCH-2026-0098",receipt_quantity:i%2===0?1000:80,
    customer_code:"CUS-FIXTURE",customer_name:null,original_box_number:i<253?"BOX-2026-0073":"BOX-2026-0090",
    ready_date:i<253?"2026-12-30":"2026-12-29"
   }));
   function grouped(phones,key,make){
    const map=new Map();
    for(const phone of phones){
     const k=key(phone);
     if(!map.has(k))map.set(k,make(phone));
     map.get(k).quantity++;
    }
    return [...map.values()];
   }
   const groupId=(phone,showColor)=>String(phone.storage_gb).padStart(32,"0").replace(/^./,phone.model_key==="15 pro"?"a":"b");
   window.GREENLOOP_GET_CLIENT=()=>({async rpc(name,args,options){
    if(name!=="get_rma_ready_report_v1")throw Error("Unexpected RPC "+name);
    __calls.push(args);
    if(__delay)await new Promise(resolve=>setTimeout(resolve,260));
    if(options.signal.aborted)return {error:{message:"Cancelled"}};
    const {p_from,p_to,p_view,p_filter,p_offset,p_show_color,p_snapshot}=args;
    if(__stale&&p_snapshot)return {error:{code:"40001",message:"RMA Stock changed. Refresh the list before opening details or downloading."}};
    const phones=items.filter(row=>(!p_from||row.ready_date>=p_from)&&(!p_to||row.ready_date<=p_to))
     .map(row=>({...row,customer_name:GREENLOOP_CAN_VIEW_PARTNER_NAMES?"Protected customer":null}));
    const chosen=phones.filter(row=>!p_filter||(p_filter.group?groupId(row,p_show_color)===p_filter.group:
     row.model_key===p_filter.model&&(p_view!=="phones"||row.storage_gb===p_filter.gb&&row.final_grade===p_filter.grade)));
    let rows=chosen,grades=[];
    if(p_view==="groups"){
     rows=grouped(chosen,row=>groupId(row,p_show_color),row=>({...row,group_key:groupId(row,p_show_color),
       color:p_show_color?row.color:null,quantity:0}));
    }else if(p_view==="models"){
     rows=grouped(chosen,row=>row.model_key,row=>({model_key:row.model_key,model:row.model,quantity:0}));
    }else if(p_view==="matrix"){
     grades=[...new Set(chosen.map(row=>row.final_grade))].sort();
     rows=grouped(chosen,row=>row.storage_gb,row=>({storage_gb:row.storage_gb,quantity:0,grades:{}}));
     for(const row of rows)for(const phone of chosen.filter(phone=>phone.storage_gb===row.storage_gb)){
      row.grades[phone.final_grade]=(row.grades[phone.final_grade]||0)+1;
     }
    }
    const limit=p_view==="download"?250:50;
    return {data:{from:p_from,to:p_to,view:p_view,show_color:p_show_color,filter:p_filter,offset:p_offset,limit,
      names_allowed:GREENLOOP_CAN_VIEW_PARTNER_NAMES,snapshot:"a".repeat(32),phone_total:phones.length,
      selected_total:chosen.length,grades,total:rows.length,rows:rows.slice(p_offset,p_offset+limit)}};
   }});
  },{mode});
  await page.addScriptTag({content:read("js/report-downloads.js")});
  await page.addScriptTag({content:read("js/rma-ready-stock.js",root)});
  const trigger=page.getByRole("button",{name:"RMA Stock 255"});
  const popup=page.getByRole("dialog",{name:"RMA Stock"});
  await trigger.click();
  await popup.getByText(/255 phones ready for re-export/).waitFor();
  await popup.getByRole("columnheader",{name:"Stock / Batch",exact:true}).waitFor();
  await popup.getByText("BATCH-2026-0028-(1000)",{exact:true}).first().waitFor();
  await popup.getByText("BATCH-2026-0098-(80)",{exact:true}).first().waitFor();
  assert.equal(await popup.getByText("Protected customer",{exact:true}).count(),0);
  assert.equal(await popup.getByRole("columnheader",{name:"Color",exact:true}).count(),0);
  await popup.getByRole("button",{name:"Show Color",exact:true}).click();
  await popup.getByRole("columnheader",{name:"Color",exact:true}).waitFor();
  await popup.getByText("Blue",{exact:true}).first().waitFor();
  await popup.getByRole("button",{name:"View phones for 15 Pro · 128 GB · A",exact:true}).click();
  await popup.getByRole("columnheader",{name:"IMEI / Serial",exact:true}).waitFor();
  await popup.getByText("1–50 of 127",{exact:true}).waitFor();
  await popup.getByRole("button",{name:"Next",exact:true}).click();
  await popup.getByText("51–100 of 127",{exact:true}).waitFor();
  assert.equal(await popup.locator("tbody [data-gl-copy-identifier]").count(),100);
  assert.equal(await popup.locator("tbody [data-batch-raw]").count(),50);
  if(width<500)assert(await popup.locator(".rsd-table-wrap").evaluate(node=>node.scrollWidth>node.clientWidth));
  await popup.getByRole("button",{name:/Back to summary/}).click();
  await popup.getByRole("button",{name:"Model Summary",exact:true}).click();
  await popup.getByRole("button",{name:"View GB / Grade for 15 Pro",exact:true}).click();
  await popup.getByRole("columnheader",{name:"A",exact:true}).waitFor();
  await popup.getByRole("button",{name:"View 126 phones · 256 GB · B",exact:true}).click();
  await popup.getByText("1–50 of 126",{exact:true}).waitFor();
  await popup.getByRole("button",{name:/GB \/ Grade/,exact:false}).click();
  await popup.getByRole("columnheader",{name:"B",exact:true}).waitFor();
  await popup.getByRole("button",{name:/Back to summary/}).click();
  await popup.getByLabel("Ready from · UAE").fill("2026-12-30");
  await popup.getByLabel("Ready to · UAE").fill("2026-12-30");
  await popup.getByRole("button",{name:"Apply dates"}).click();
  await popup.getByText("253 phones ready for re-export",{exact:true}).waitFor();
  for(const kind of ["Excel","PDF"]){
   const [download]=await Promise.all([page.waitForEvent("download"),popup.getByRole("button",{name:"Download "+kind}).click()]);
   const bytes=fs.readFileSync(await download.path());
   if(kind==="Excel"){
    const sheet=await (await Zip.loadAsync(bytes)).file("xl/worksheets/sheet1.xml").async("string");
    assert(sheet.includes("399400000000253"));
    assert(sheet.includes("BATCH-2026-0028-(1000)")&&sheet.includes("BATCH-2026-0098-(80)"));
    assert(!sheet.includes("399400000000254")&&!sheet.includes("Protected customer"));
   }else{
    const pdf=await PDFDocument.load(bytes);
    assert(pdf.getPageCount()>1);
    const content=pdf.getPages().flatMap(page=>{
      const stream=page.node.Contents();
      return stream instanceof PDFRawStream ? [stream] : stream.asArray().map(ref=>pdf.context.lookup(ref));
    }).map(stream=>Buffer.from(decodePDFRawStream(stream).decode()).toString("ascii")).join("\n").toLowerCase();
    assert(content.includes(Buffer.from("BATCH-2026-0028-(1000)","ascii").toString("hex")));
   }
   await popup.getByText("253 phones downloaded.",{exact:true}).waitFor();
  }
  assert.deepEqual(await page.evaluate(()=>__calls.filter(call=>call.p_view==="download").map(call=>call.p_offset)),[0,250,0,250]);
  await page.evaluate(()=>__stale=true);
  await popup.getByRole("button",{name:"Download Excel"}).click();
  await popup.getByText(/RMA Stock changed. Refresh the list/).waitFor();
  await page.evaluate(()=>{__stale=false;GREENLOOP_CAN_VIEW_PARTNER_NAMES=true;});
  await popup.getByRole("button",{name:"Refresh list"}).click();
  await popup.getByRole("button",{name:"Detailed View"}).click();
  await popup.getByText("CUS-FIXTURE Protected customer",{exact:true}).first().waitFor();
  await page.evaluate(()=>__delay=true);
  await popup.getByRole("button",{name:"Refresh list"}).click();
  await page.evaluate(()=>{__allowed=false;window.dispatchEvent(new Event("greenloop:office-locked"));});
  await popup.waitFor({state:"hidden"});
  assert.equal(await popup.locator("tbody tr").count(),0);
  assert(await trigger.getAttribute("aria-expanded")==="false");
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  console.log("PASS",width,mode,"RMA Stock batch labels, grouped and matrix IMEIs, mobile table, dates, complete PDF/Excel, stale guard and lock");
 }finally{await page.close();}
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 try{await test(browser,1440,"light");await test(browser,390,"dark");}
 finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
