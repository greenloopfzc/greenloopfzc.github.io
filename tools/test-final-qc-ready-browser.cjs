'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),old=p=>fs.readFileSync(path.join(source,p),'utf8');
const evidence=JSON.parse(fs.readFileSync(process.env.READY_SQL_EVIDENCE||path.join(root,'work/final-qc-ready-tests/sql-evidence.json'),'utf8'));
const config=read('js/config.js'),client=config.slice(0,config.indexOf('\n})();')+7);
const caps=old('js/page-capabilities.js'),guard=caps.slice(0,caps.indexOf('  const fieldSelector='))+'})();';
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
 const errors=[];
 try{for(const width of [2500,1400,390])for(const mode of ['light','dark']){
  const context=await browser.newContext({viewport:{width,height:1100}});
  await context.route('**/*',r=>r.request().url()==='https://fixture.test/report'?r.fulfill({contentType:'text/html',body:'<!doctype html><html><head></head><body><main id="host"></main></body></html>'}):r.abort());
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));await page.goto('https://fixture.test/report');
  await page.addStyleTag({content:['css/styles.css','css/appearance.css','css/activity-log.css','css/lab-qc-handover-report.css'].map(old).join('\n')});
  await page.evaluate(({evidence,mode})=>{
   document.documentElement.dataset.mode=mode;document.documentElement.dataset.design='neumorphism';
   window.__proof=evidence;window.__mode='normal';window.__calls=[];window.__waiting=[];
   window.GREENLOOP_PAGE_ACCESS={pageKey:'reports'};
   window.GREENLOOP_CAPABILITIES={reports:['view','report_lab_qc_handover','report_lab_qc_handover_search']};
   window.GREENLOOP_ACCESS_READY=Promise.resolve();
   window.GREENLOOP_STOCK={ready:()=>{throw Error('Unexpected full stock aggregation');}};
   window.supabase={createClient:()=>({auth:{onAuthStateChange:()=>{}},rpc:async(name,args)=>{
    __calls.push({name,args});
    if(name==='get_final_qc_ready_handovers_v1'){
     const serve=()=>{
      if(__mode==='error')return {data:null,error:{message:'Office access denied'}};
      const p=__mode==='zero'?evidence.zero:evidence.summary;
      let data={...p,details:args.p_details,offset:args.p_offset,rows:args.p_details?(__mode==='zero'?[]:evidence.rows.slice(args.p_offset,args.p_offset+50)):[]};
      if(__mode==='malformed')data.total=null;
      if(__mode==='duplicates'&&data.rows.length>1)data.rows[1]=data.rows[0];
      return {data,error:null};
     };
     if(__mode==='delay')return new Promise(resolve=>__waiting.push(()=>resolve(serve())));
     return serve();
    }
    const as_of=args.p_as_of||evidence.summary.as_of;
    if(name==='get_department_handovers_v1'){
     const totals={};for(const r of ['to_qc','from_qc','issuance'])for(const d of ['',':laboratory',':b_dept'])totals[r+d]={sent:0};
     return {data:{version:'20261217-department-handovers-1',as_of,route:args.p_route,metric:args.p_metric,offset:args.p_offset,total:0,rows:[],totals},error:null};
    }
    if(name==='get_department_balance_v1')return {data:{version:'20261217-department-balance-1',as_of,closing_at:as_of,department:args.p_department,offset:args.p_offset,total:0,rows:[],ambiguous:0,totals:Object.fromEntries(['laboratory','b_dept','last_qc'].map(k=>[k,{opening:0,in:0,out:0,closing:0}]))},error:null};
    throw Error('Unexpected RPC '+name);
   }})};
  },{evidence,mode});
  await page.addScriptTag({content:old('js/permission-catalog.js')});
  await page.addScriptTag({content:read('js/rpc-capabilities.js')});await page.addScriptTag({content:guard});await page.addScriptTag({content:client});
  await page.addScriptTag({content:read('js/department-handover-report.js')});
  await page.evaluate(()=>GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host')));
  const button=page.locator('[data-ready-count]');await button.waitFor();await page.waitForFunction(()=>!document.querySelector('[data-ready-count]').disabled);
  assert.equal(await button.innerText(),'139');
  assert.equal(await page.locator('.handover-cards > section').count(),5);
  assert.match(await page.locator('.handover-cards > section').nth(3).innerText(),/Last QC → Ready Stock/);
  assert.match(await page.locator('.handover-cards > section').nth(4).innerText(),/Department Balance/);
  await button.click();await page.locator('[data-ready-results]').waitFor({state:'visible'});
  assert.equal(await page.locator('[data-ready-results] tbody tr').count(),50);
  assert.equal(await page.locator('[data-ready-range]').innerText(),'1–50 of 139');
  assert.match(await page.locator('[data-ready-results]').innerText(),/Actual Transfer User/);
  await page.locator('[data-ready-next]').click();await page.waitForFunction(()=>document.querySelector('[data-ready-range]').textContent==='51–100 of 139');
  assert.equal(await page.locator('[data-ready-results] tbody tr').first().locator('td').first().innerText(),'51');
  await page.locator('[data-ready-next]').click();await page.waitForFunction(()=>document.querySelector('[data-ready-range]').textContent==='101–139 of 139');
  assert.equal(await page.locator('[data-ready-results] tbody tr').count(),39);assert(await page.locator('[data-ready-next]').isDisabled());
  await page.locator('[data-ready-prev]').click();await page.waitForFunction(()=>document.querySelector('[data-ready-range]').textContent==='51–100 of 139');
  if(process.env.READY_SCREENSHOTS){fs.mkdirSync(process.env.READY_SCREENSHOTS,{recursive:true});await page.screenshot({path:path.join(process.env.READY_SCREENSHOTS,`handover-${width}-${mode}.png`),fullPage:true});}
  const n=await page.evaluate(()=>__calls.length);await page.waitForTimeout(150);assert.equal(await page.evaluate(()=>__calls.length),n,'No passive polling');
  await page.locator('[data-route="to_qc"]').click();assert(await page.locator('[data-ready-results]').isHidden());
  await button.click();await page.locator('[data-ready-results]').waitFor({state:'visible'});
  await page.locator('[data-balance-department="last_qc"]').click();assert(await page.locator('[data-ready-results]').isHidden());
  // Filter values are sent unchanged in UAE local time; all cards refresh independently.
  await page.locator('[name=p_from]').fill('2026-12-01T00:00');await page.locator('[name=p_to]').fill('2026-12-01T23:59');
  await page.locator('form').evaluate(f=>f.requestSubmit());await page.waitForFunction(()=>!document.querySelector('[data-ready-count]').disabled);
  const args=await page.evaluate(()=>__calls.filter(c=>c.name==='get_final_qc_ready_handovers_v1').at(-1).args);assert.equal(args.p_from,'2026-12-01T00:00');assert.equal(args.p_to,'2026-12-01T23:59');assert.equal(args.p_as_of,null);
  for(const failure of ['error','malformed','duplicates']){
   await page.evaluate(f=>__mode=f,failure);if(failure==='duplicates')await button.click();else await page.locator('[data-handover-refresh]').click();
   await page.waitForFunction(()=>document.querySelector('[data-ready-status]').classList.contains('is-error'));
   assert.equal(await button.innerText(),'—');assert(await button.isDisabled());assert(await page.locator('[data-ready-results]').isHidden());
   assert(!(await page.locator('[data-route="to_qc"]').isDisabled()),'Other cards survive independent read failure');
   await page.evaluate(()=>__mode='normal');await page.locator('[data-handover-refresh]').click();await page.waitForFunction(()=>!document.querySelector('[data-ready-count]').disabled);
  }
  await page.evaluate(()=>__mode='zero');await page.locator('[data-handover-refresh]').click();await page.waitForFunction(()=>document.querySelector('[data-ready-count] strong').textContent==='0');
  await button.click();await page.locator('[data-ready-results]').waitFor({state:'visible'});assert.equal(await page.locator('[data-ready-results] tbody tr').count(),0);assert.equal(await page.locator('[data-ready-range]').innerText(),'0 transfers');
  // A superseded refresh cannot repaint a newer verified count.
  await page.evaluate(()=>__mode='delay');
  await page.locator('[data-handover-refresh]').click();
  await page.locator('[name=p_from]').fill('2026-12-02T00:00');
  await page.locator('form').evaluate(f=>f.requestSubmit());
  await page.waitForFunction(()=>__waiting.length===2);
  await page.evaluate(()=>{__mode='zero';__waiting.pop()();});
  await page.waitForFunction(()=>document.querySelector('[data-ready-count] strong').textContent==='0');
  await page.evaluate(()=>{__mode='normal';__waiting.shift()();});
  assert.equal(await button.innerText(),'0');
  // Actual shared permission guard stops backend calls; unknown writes still fail closed.
  await page.evaluate(()=>{GREENLOOP_CAPABILITIES.reports=['view'];});
  const before=await page.evaluate(()=>__calls.length);
  const denied=await page.evaluate(()=>GREENLOOP_GET_CLIENT().rpc('get_final_qc_ready_handovers_v1',{}));assert.equal(denied.error?.code,'42501',JSON.stringify(await page.evaluate(()=>({rule:GREENLOOP_RPC_RULE('get_final_qc_ready_handovers_v1'),allowed:GREENLOOP_RPC_ALLOWED('get_final_qc_ready_handovers_v1'),can:GREENLOOP_CAN('report_lab_qc_handover','reports'),client:GREENLOOP_GET_CLIENT().rpc.toString().slice(0,130),grants:GREENLOOP_CAPABILITIES}))));assert.equal(await page.evaluate(()=>__calls.length),before);
  assert.equal(await page.evaluate(()=>GREENLOOP_RPC_ALLOWED('save_unmapped_action',{})),false);
  await page.evaluate(()=>{GREENLOOP_CAPABILITIES.reports=['view','report_lab_qc_handover'];GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));});
  await page.waitForFunction(()=>!document.querySelector('[data-ready-count]').disabled);assert(await page.locator('[name=p_from]').isHidden());
  for(const event of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed','pagehide']){
   await page.evaluate(()=>{__mode='delay';GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));});
   await page.waitForFunction(()=>__waiting.length>0);
   await page.evaluate(event=>{window.dispatchEvent(new Event(event));__mode='normal';__waiting.splice(0).forEach(r=>r());},event);
   assert.equal(await page.locator('[data-department-handovers]').count(),0);
  }
  console.log('PASS',width,mode,'real UI + actual shared config/RPC permission guard; SQL-generated rows; 139/50 paging; zero; filters; existing cards; failure/recovery; stale/Office/signout/access clearing; no stock aggregate/polling');
  await context.close();
 }
 assert.deepEqual(errors,[]);console.log('PASS all browser traffic intercepted; no live business reads/writes');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
