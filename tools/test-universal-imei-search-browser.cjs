"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {createRequire}=require("node:module");
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||"playwright");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const prior=read("tools/test-imei-activity-time.cjs");
const fixture=prior.slice(0,prior.indexOf("(async()=>")).replace(/const \{chromium\}=require\([^\n]+\);/,"");
const {history,setup}=new Function("require","__dirname",fixture+";return {history,setup};")(
 createRequire(path.join(source,"tools/test-imei-activity-time.cjs")),path.join(source,"tools"));
const html=read("imei-search.html",root).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,"").replace(/<link\b[^>]*>/gi,"").replace(/<img\b[^>]*>/gi,"");
const css=["styles","appearance","imei-search","record-search"].map(name=>read("css/"+name+".css")).join("\n");
const primary="399400000000001",secondary="399500000000001";

async function test(browser,width,mode){
 const context=await browser.newContext({viewport:{width,height:950}});
 const page=await context.newPage(),errors=[];
 page.setDefaultTimeout(8000);
 page.on("pageerror",e=>errors.push(e.message));
 await context.route("https://fixture.test/**",route=>route.fulfill({contentType:"text/html",body:html}));
 try{
  await page.goto("https://fixture.test/imei-search.html");
  await page.addStyleTag({content:css});
  await page.evaluate(setup,{history,correctionPages:{},denied:false});
  await page.evaluate(({primary,secondary,mode})=>{
   document.documentElement.dataset.mode=mode;
   delete window.GREENLOOP_RECORD_SEARCH;
   window.__allowBoxDetail=false;
   window.GREENLOOP_STOCK={ready:()=>{
    if(!__allowBoxDetail)throw Error("Universal suggestions must not load the stock catalogue.");
   }};
   window.__trace=[];
   window.__waitHistory=false;
   window.__waitRelated=false;
   window.__locked=false;
   window.__slowWork=false;
   const base=GREENLOOP_GET_CLIENT(),phone=structuredClone(__history);
   const may=key=>!__locked&&["imei_search","stock_exported"].includes(key);
   window.GREENLOOP_CAN=(cap,key)=>may(key)&&["view","search"].includes(cap);
   const result=(kind,id,title,matched_field,detail,extra={})=>({
     kind,id,title,identifier:title,detail,matched_field,match_rank:0,kind_rank:1,...extra
   });
   const sourceKinds={box:["box"],phone:["device"],stock:["receipt"],work:["technician","part","service"],rma:["rma_case","rma_receipt"]};
   const retried=new Set();
   const timeout={error:{code:"57014",message:"canceling statement due to statement timeout"}};
   const tech=result("technician","zulfiqar test","Zulfiqar Test","Technician","76 matching phones");
   const box=result("box","box-id","BOX-2026-0028","Box number","Exported",{box_number:"BOX-2026-0028",state:"exported"});
   const receipt=result("receipt","receipt-id","BATCH-2026-0028-(1000)","Invoice","INV-2026-028",{invoice_number:"INV-2026-028"});
   const rma=result("rma_case","rma-id",primary,"Status","RMA Ready",{imei_1:primary});
   const rmaReceipt=result("rma_receipt","rma-receipt-id","RMA-2026-0001","Receipt number","CUS-01 · 1 of 4 entered");
   const part=result("part","diagnostic battery","Diagnostic Battery","Part","1 matching phone");
   const service=result("service","polish","Polish","Service","1 matching phone");
   const device=result("device","phone-id",primary,"Model / GB","iPhone 15 Pro · 256 GB",{imei_1:primary});
   let releaseHistory, releaseRelated, releaseWork;
   window.__resumeHistory=()=>releaseHistory?.();
   window.__resumeRelated=()=>releaseRelated?.();
   window.__resumeWork=()=>releaseWork?.();
   window.GREENLOOP_GET_CLIENT=()=>({...base,rpc:async(name,args,options)=>{
    __trace.push({name,args});
    if(name==="search_greenloop_universal_v1"){
     const source=args.p_source,term=args.p_query,offset=args.p_offset;
     if(!sourceKinds[source])throw Error("Every universal lookup must select an independent source.");
     if(term==="retry"&&!retried.has(source)){retried.add(source);return timeout;}
     if(term==="box"&&source==="work"){
       if(__slowWork)await new Promise(resolve=>{releaseWork=resolve;});
       if(options.signal.aborted)return {error:{message:"cancelled"}};
       return timeout;
     }
     if(term==="am"&&source==="work"){
       await new Promise(resolve=>setTimeout(resolve,420));
       if(options.signal.aborted)return {error:{message:"cancelled"}};
     }
     let items=({"box":[box],"0028":[receipt,box],"BOX-2026-0028":[box],"retry":[tech],"RMA Ready":[rma],
       "rma-2026-0001":[rmaReceipt],"zulfiqar":[tech],"am":[tech],"diag batt":[part],
       "pol":[service],"15 pro 256":[device],"3994000":[device]})[term]||[];
     if(term==="boxes")items=Array.from({length:25},(_,i)=>{
       const number="BOX-2026-"+String(i+70).padStart(4,"0");
       return result("box","box-"+i,number,"Box number","Exported",{box_number:number,state:"exported",kind_rank:i+1});
     });
     items=items.filter(item=>sourceKinds[source].includes(item.kind));
     const hasMore=items.length>offset+12;
     return {data:{source,items:items.slice(offset,offset+12),has_more:hasMore,
       next_offset:hasMore?offset+12:null,exact_match:false}};
    }
    if(name==="get_imei_search_box_v1")return {data:{
      box:{id:box.id,box_number:box.box_number,state:"exported"},snapshot:"box-fixture",
      phones_offset:0,activity_offset:0,phone_total:1,activity_total:0,
      phones:[{serial_no:1,imei:primary,model:"15 Pro",storage_gb:256}],activity:[]
    }};
    if(name==="get_universal_imei_matches_v1"){
     if(__waitRelated)await new Promise(resolve=>{releaseRelated=resolve;});
     if(options.signal.aborted)return {error:{message:"cancelled"}};
     const count=args.p_kind==="technician"?76:1,start=args.p_offset;
     const rows=Array.from({length:Math.min(50,count-start)},(_,i)=>({id:"id-"+(start+i),
       imei:String(Number(primary)+start+i),model:"15 Pro",storage_gb:256,color:"Blue",stage:"laboratory pending"}));
     return {data:{kind:args.p_kind,key:args.p_key,offset:start,title:args.p_kind==="technician"?tech.title:
       args.p_kind==="rma_receipt"?rmaReceipt.title:args.p_kind==="service"?service.title:part.title,
       detail:"",total:count,snapshot:"a".repeat(32),rows}};
    }
    if(name==="get_imei_activity_journey_v1"){
     if(__waitHistory)await new Promise(resolve=>{releaseHistory=resolve;});
     const h=structuredClone(phone);
     h.device.imei_1=args.p_imei===secondary?primary:args.p_imei;
     h.device.imei_2=secondary;
     return {data:h};
    }
    if(name==="get_imei_replacement_history_v1")return {data:{found:true,imei:args.p_imei,rows:[]}};
    return base.rpc(name,args);
   }});
  },{primary,secondary,mode});
  await page.addScriptTag({content:read("js/permission-catalog.js")});
  await page.addScriptTag({content:read("js/rpc-capabilities.js",root)});
  const guard=await page.evaluate(()=>GREENLOOP_RPC_CAPABILITIES.rpcs.search_greenloop_universal_v1);
  assert.deepEqual(guard,{page:"imei_search",capability:"search",read:true});
  await page.addScriptTag({content:read("config.js",root).split(/\r?\n/)[0]});
  for(const f of ["stock-journey-summary","imei-corrections","imei-phone-history","imei-box-history","record-search","imei-search"]){
   await page.addScriptTag({content:read("js/"+f+".js",["imei-search","record-search"].includes(f)?root:source)});
  }
  const input=page.locator("#imei-query"),dropdown=page.locator(".gl-record-search-list");
  const related=page.locator("#imei-related-result");
  await page.locator("#history-app").waitFor({state:"visible"});
  assert.equal(await input.evaluate(node=>node===document.activeElement),true);
  async function option(term,value){
   await input.fill(term);
   const item=dropdown.getByRole("option",{name:value});
   await item.waitFor();
   return item;
  }
  assert.equal(await page.locator("[data-imei-search-mode]").count(),0);
  assert.equal(await input.getAttribute("placeholder"),"IMEI, invoice, batch, box, RMA, technician or part");
  await page.evaluate(()=>__slowWork=true);
  await option("box",/BOX-2026-0028.*Matched Box number/);
  await page.waitForFunction(()=>__trace.some(x=>x.args?.p_query==="box"&&x.args.p_source==="work"));
  await dropdown.getByText("Searching more records…",{exact:true}).waitFor();
  await page.evaluate(()=>{__slowWork=false;__resumeWork();});
  await dropdown.getByText("Some records could not be searched. Press Search to retry.",{exact:true}).waitFor();
  assert.equal(await dropdown.getByRole("option",{name:/BOX-2026-0028/}).count(),1);
  await option("boxes",/BOX-2026-0070/);
  await dropdown.getByRole("button",{name:"Show more matches"}).click();
  await dropdown.getByRole("option",{name:/BOX-2026-0093/}).waitFor();
  await dropdown.getByRole("button",{name:"Show more matches"}).click();
  await dropdown.getByRole("option",{name:/BOX-2026-0094/}).waitFor();
  assert.equal(await dropdown.getByRole("option").count(),25);
  const paged=await page.evaluate(()=>__trace.filter(x=>x.args?.p_query==="boxes"&&x.args.p_offset>0).map(x=>x.args.p_source));
  assert.deepEqual(paged,["box","box"]);
  await option("3994000",/Phone.*Matched Model/);
  const boxOption=await option("BOX-2026-0028",/BOX-2026-0028.*Matched Box number/);
  await page.evaluate(()=>__allowBoxDetail=true);
  await boxOption.click();
  const boxResult=page.locator("#imei-box-result");
  await boxResult.getByText("Phones in box",{exact:true}).waitFor();
  await boxResult.getByText("View box contents (1)",{exact:true}).waitFor();
  await page.evaluate(()=>__allowBoxDetail=false);
  await input.fill("retry");
  await dropdown.getByText("Search took too long. Press Search to try again.").waitFor();
  await page.getByRole("button",{name:"Search",exact:true}).click();
  await dropdown.getByRole("option",{name:/Zulfiqar Test/}).waitFor();
  await option("0028",/BATCH-2026-0028-\(1000\).*Matched Invoice/);
  await dropdown.getByRole("option",{name:/BOX-2026-0028.*Matched Box number/}).waitFor();
  assert.equal(await page.evaluate(()=>__trace.filter(x=>x.name==="search_imei_export_boxes_v1").length),0);
  await option("RMA Ready",/RMA case.*Matched Status.*RMA Ready/);
  await option("15 pro 256",/Phone.*Matched Model \/ GB/);
  await (await option("rma-2026-0001",/RMA receipt.*Matched Receipt number/)).click();
  await related.getByRole("heading",{name:"RMA-2026-0001"}).waitFor();
  await related.getByText("1–1 of 1",{exact:true}).waitFor();
  await (await option("diag batt",/Diagnostic Battery.*Matched Part/)).click();
  await related.getByRole("heading",{name:"Diagnostic Battery"}).waitFor();
  await (await option("pol",/Polish.*Matched Service/)).click();
  await related.getByRole("heading",{name:"Polish"}).waitFor();

  await option("zulfiqar",/Zulfiqar Test.*Matched Technician/);
  await input.press("ArrowDown");
  await input.press("Enter");
  await related.getByText("1–50 of 76",{exact:true}).waitFor();
  await related.getByRole("button",{name:"Next",exact:true}).click();
  await related.getByText("51–76 of 76",{exact:true}).waitFor();
  assert.equal(await related.locator("[data-related-rows] button").count(),26);
  const call=await page.evaluate(()=>__trace.find(item=>item.name==="get_universal_imei_matches_v1"&&item.args.p_offset===50));
  assert.equal(call.args.p_expected,"a".repeat(32));
  await related.locator("[data-related-rows] button").first().click();
  const modal=page.locator("#imei-history-dialog");
  await modal.locator("#history-device").waitFor({state:"visible"});
  assert.match(await modal.locator("#history-device").innerText(),/399400000000051/);
  await modal.getByRole("button",{name:"Close",exact:true}).click();
  assert(await related.isVisible());

  await input.fill("am");
  await page.waitForFunction(()=>__trace.some(x=>x.args?.p_query==="am"&&x.args.p_source==="work"));
  await option("diag batt",/Diagnostic Battery.*Matched Part/);
  await page.waitForTimeout(450);
  assert.equal(await dropdown.getByText("Zulfiqar Test",{exact:true}).count(),0);
  await page.evaluate(()=>{__trace=[];__waitHistory=true;});
  await input.fill(primary);
  await input.press("Enter");
  await page.locator("#imei-search-form").evaluate(form=>form.requestSubmit());
  await page.waitForFunction(()=>__trace.some(x=>x.name==="get_imei_activity_journey_v1"));
  assert(await dropdown.isHidden());
  const reads=await page.evaluate(()=>__trace);
  assert.equal(reads.filter(x=>x.name==="search_greenloop_universal_v1").length,0);
  assert.equal(reads.filter(x=>x.name==="get_imei_activity_journey_v1").length,1);
  await page.evaluate(()=>{__waitHistory=false;__resumeHistory();});
  await page.locator("#history-result").waitFor({state:"visible"});
  await input.fill(secondary);
  await page.locator("#history-result").waitFor({state:"visible"});
  assert.match(await page.locator("#history-device").innerText(),new RegExp(primary));
  assert(await dropdown.isHidden());

  await page.evaluate(()=>__waitRelated=true);
  await (await option("zulfiqar",/Zulfiqar Test.*Matched Technician/)).click();
  await related.getByText("Loading matching phones…",{exact:true}).waitFor();
  await page.evaluate(()=>{
   __locked=true;window.dispatchEvent(new Event("greenloop:office-locked"));__resumeRelated();
  });
  await related.waitFor({state:"hidden"});
  assert.equal(await related.locator("[data-related-rows] button").count(),0);
  assert(await dropdown.isHidden());
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.deepEqual(errors,[]);
  console.log("PASS",width,mode,"universal dropdown, matching field, keyboard and related pages, native IMEI scan and Office clearing");
 }finally{await context.close();}
}
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"});
 try{
  for(const [width,mode] of [[1440,"light"],[390,"dark"]])await test(browser,width,mode);
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
