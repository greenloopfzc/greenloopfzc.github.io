'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),old=p=>fs.readFileSync(path.join(source,p),'utf8');
const evidence=JSON.parse(fs.readFileSync(process.env.WORKFLOW_EVIDENCE||path.join(root,'work/workflow-handovers/sql-evidence.json'),'utf8'));
const balanceEvidence=JSON.parse(fs.readFileSync(process.env.STOCK_SQL_EVIDENCE||path.join(root,'work/intake-parts-handovers/sql-evidence.json'),'utf8'));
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
  await page.evaluate(({evidence,balanceEvidence,mode})=>{
   document.documentElement.dataset.mode=mode;document.documentElement.dataset.design='neumorphism';
   window.__proof=evidence;window.__mode='normal';window.__balanceMode='normal';window.__calls=[];window.__waiting=[];
   window.GREENLOOP_PAGE_ACCESS={pageKey:'reports'};
   window.GREENLOOP_CAPABILITIES={reports:['view','report_lab_qc_handover','report_lab_qc_handover_search']};
   window.GREENLOOP_ACCESS_READY=Promise.resolve();
   window.GREENLOOP_STOCK={ready:()=>{throw Error('Unexpected full stock aggregation');}};
   window.supabase={createClient:()=>({auth:{onAuthStateChange:()=>{}},rpc:async(name,args)=>{
    __calls.push({name,args});
    if(name==='get_workflow_handovers_v1'){
     const serve=()=>{
      if(__mode==='error')return {data:null,error:{message:'Office access denied'}};
      if(__mode==='changed')return {data:null,error:{message:'Transfers changed. Select Refresh.'}};
      const p=__mode==='zero'?evidence.empty:evidence.summary;
      const scope=args.p_scope;
      const matches=route=>scope&&(route===scope||route.startsWith(scope+':'));
      const total=Object.entries(p.totals).reduce((a,[key,n])=>a+(matches(key)?n:0),0);
      const all=__mode==='zero'?[]:evidence.lists[scope]||
        Object.entries(evidence.lists).filter(([key])=>!key.includes(':')).flatMap(([,r])=>r).filter(r=>matches(r.route));
      const data={...p,totals:{...p.totals},scope,offset:args.p_offset,total,rows:all.slice(args.p_offset,args.p_offset+50)};
      if(__mode==='malformed')delete data.totals['initial:issuance'];
      if(__mode==='duplicates'&&data.rows.length>1)data.rows[1]=data.rows[0];
      return {data,error:null};
     };
     if(__mode==='delay')return new Promise(resolve=>__waiting.push(()=>resolve(serve())));
     return serve();
    }
    if(name==='get_stock_movements_v2'){
     const {p_department:department,p_offset:offset,p_metric:metric,p_reason:reason,p_stock:stock}=args;
     const p=__balanceMode==='zero'?balanceEvidence.empty:balanceEvidence.summary;
     const selected=__balanceMode==='zero'?null:stock?balanceEvidence.stocks[stock]:
       department?balanceEvidence.balance[department+':'+(metric||'closing')]:null;
     const all=(selected?.rows||[]).filter(row=>!reason||row.kind===reason);
     if(__balanceMode==='changed')return {data:null,error:{message:'Stock movements changed. Select Refresh.'}};
     const payload={...p,department,metric,reason,stock,offset,breakdown:selected?.breakdown||{},
       total:all.length,rows:all.slice(offset,offset+50)};
     if(__balanceMode==='invalid')payload.ambiguous=1;
     return {data:payload,error:null};
    }
    throw Error('Unexpected RPC '+name);
   }})};
  },{evidence,balanceEvidence,mode});
  await page.addScriptTag({content:old('js/permission-catalog.js')});
  await page.addScriptTag({content:read('js/rpc-capabilities.js')});await page.addScriptTag({content:guard});await page.addScriptTag({content:client});
  await page.addScriptTag({content:read('js/department-handover-report.js')});
  await page.evaluate(()=>GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host')));
  const button=page.locator('[data-route="issuance:laboratory"]');
  const results=page.locator('[data-handover-results]');
  await page.waitForFunction(()=>!document.querySelector('[data-route="issuance:laboratory"]').disabled);
  assert.equal(await button.innerText(),'123');
  assert.equal(await page.locator('[data-department-handovers] > .handover-cards > section').count(),7);
  assert.deepEqual(await page.locator('[data-department-handovers] > .handover-cards > section h3').allTextContents(),[
    'Initial QC → Next Stage','Issuance → Next Stage','Laboratory & B-DEPT → Last QC',
    'Last QC → Laboratory & B-DEPT','Last QC → Ready Stock','Ready Stock → Rework','Department Balance']);
  for(const [scope,count] of [['initial',5],['issuance',125],['to_qc',2],['from_qc',2],['qc_ready',3],['rework',5]]){
   const card=page.locator(`[data-route="${scope}"]`);
   assert.equal(await card.innerText(),String(count));
   await card.click();await results.waitFor({state:'visible'});
   assert.equal(await results.locator('tbody tr').count(),Math.min(50,count));
   if(scope==='qc_ready'){
    assert.match(await results.innerText(),/Final Grade.*Final BH/s);
    assert.match(await results.innerText(),/Not available/);
   }
  }
  await button.click();await results.waitFor({state:'visible'});
  assert.equal(await page.locator('[data-handover-range]').innerText(),'1–50 of 123');
  assert.match(await results.innerText(),/Issuance.*Laboratory.*Actual Transfer User/s);
  await page.locator('[data-handover-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-handover-range]').textContent==='51–100 of 123');
  assert.equal(await results.locator('tbody tr').first().locator('td').first().innerText(),'51');
  await page.locator('[data-handover-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-handover-range]').textContent==='101–123 of 123');
  assert.equal(await results.locator('tbody tr').count(),23);
  assert(await page.locator('[data-handover-next]').isDisabled());
  await page.locator('[data-handover-prev]').click();
  await page.waitForFunction(()=>document.querySelector('[data-handover-range]').textContent==='51–100 of 123');
  if(process.env.WORKFLOW_SCREENSHOTS){
   fs.mkdirSync(process.env.WORKFLOW_SCREENSHOTS,{recursive:true});
   await page.screenshot({path:path.join(process.env.WORKFLOW_SCREENSHOTS,`handover-${width}-${mode}.png`),fullPage:true});
  }
  const n=await page.evaluate(()=>__calls.length);
  await page.waitForTimeout(100);assert.equal(await page.evaluate(()=>__calls.length),n,'No passive polling');
  await page.locator('[data-balance-department="last_qc"]').click();assert(await results.isHidden());
  await page.locator('[data-balance-results]').waitFor({state:'visible'});
  assert.deepEqual(await page.locator('[aria-labelledby="stock-movements-heading"] .handover-direction h3').allTextContents(),
    ['Chaman Transfers','Exports','Supplier Returns','Replacements','New Stock → Initial QC','Pending for Parts / Issued Back']);
  const movementDetail=page.locator('[data-balance-results]');
  for(const [kind,n,pattern] of [
    ['chaman_return_pending',0,/0 movements/],
    ['chaman_out_pending',1,/Laboratory.*Chaman Shop.*CH-OUT/s],
    ['reexported',1,/Ready Stock.*Exported/s],
    ['return_pending',1,/SERIAL-OLD.*SR-0003/s],
    ['replacement_received',2,/399900000000018.*399900000000019.*Ready Stock.*Initial QC/s]
  ]){
    const count=page.locator(`[data-stock-button="${kind}"]`);
    assert.equal(await count.innerText(),String(n));
    await count.click();await movementDetail.waitFor({state:'visible'});
    assert.equal(await movementDetail.locator('tbody tr').count(),n);
    assert(await page.locator('[data-balance-heading]').evaluate(node=>node===document.activeElement));
    assert.match(await movementDetail.innerText(),pattern);
  }
  const newCount=page.locator('[data-stock-button="new_stock_initial"]');
  assert.equal(await newCount.innerText(),'125');
  await newCount.click();await movementDetail.waitFor({state:'visible'});
  assert.match(await movementDetail.innerText(),/New Stock.*Initial QC.*BATCH-2026-0199-\(342\)/s);
  assert.equal(await movementDetail.locator('tbody tr').count(),50);
  await page.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='51–100 of 125');
  await page.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='101–125 of 125');
  assert.equal(await movementDetail.locator('tbody tr').count(),25);
  const held=page.locator('[data-stock-button="parts_hold"]'),issued=page.locator('[data-stock-button="parts_released"]');
  assert.equal(await held.innerText(),'4');assert.equal(await issued.innerText(),'3');
  await held.click();await movementDetail.waitFor({state:'visible'});
  assert.match(await movementDetail.innerText(),/Laboratory.*Pending for Parts.*Saved Action User/s);
  await issued.click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),3);
  assert.match(await movementDetail.innerText(),/Pending for Parts.*Laboratory.*Saved Action User/s);
  await page.locator('[data-balance-activity="laboratory"][data-metric="in"]').click();await movementDetail.waitFor({state:'visible'});
  await page.locator('[data-balance-reason="parts_released"]').click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),3);
  const readyOut=page.locator('[data-balance-activity="ready_stock"][data-metric="out"]');
  assert.equal(await readyOut.innerText(),'10');await readyOut.click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),10);
  await page.locator('[data-balance-reason="return_requested"]').click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),2);
  assert.match(await movementDetail.innerText(),/399900000000018.*Ready Stock.*Supplier Return/s);
  await page.locator('[data-balance-reason=""]').click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),10);
  await page.locator('[data-balance-activity="initial_qc"][data-metric="in"]').click();await movementDetail.waitFor({state:'visible'});
  await page.locator('[data-balance-reason="replacement_received"]').click();await movementDetail.waitFor({state:'visible'});
  assert.equal(await movementDetail.locator('tbody tr').count(),2);
  const closing=page.locator('[data-balance-results]');
  assert.deepEqual(await page.locator('[data-balance-row] th').allTextContents(),
    ['Initial QC','Issuance','Laboratory','B-DEPT','Last QC','Ready Stock']);
  for(const [stage,expected] of [['initial_qc',balanceEvidence.summary.totals.initial_qc.closing],['issuance',2],['ready_stock',127]]){
   const count=page.locator(`[data-balance-department="${stage}"]`);
   assert.equal(await count.innerText(),String(expected));
   await count.click();await closing.waitFor({state:'visible'});
   assert.equal(await closing.locator('tbody tr').count(),Math.min(50,expected));
   const last=await page.evaluate(()=>__calls.filter(c=>c.name==='get_stock_movements_v2').at(-1).args);
   assert.equal(last.p_department,stage);
   assert.equal(last.p_snapshot,balanceEvidence.summary.snapshot);
   assert.equal(last.p_as_of,balanceEvidence.summary.as_of);
  }
  await page.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='51–100 of 127');
  assert.equal(await closing.locator('tbody tr').first().locator('td').first().innerText(),'51');
  await page.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='101–127 of 127');
  assert.equal(await closing.locator('tbody tr').count(),27);
  assert(await page.locator('[data-balance-next]').isDisabled());
  await page.locator('[data-balance-prev]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='51–100 of 127');
  for(const mode of ['changed','invalid']){
   await page.evaluate(mode=>{__balanceMode=mode;},mode);
   await page.locator('[data-balance-next]').click();
   await page.waitForFunction(()=>document.querySelector('[data-balance-status]').classList.contains('is-error'));
   assert(await closing.isHidden());
   assert.equal(await page.locator('[data-balance-department="ready_stock"]').innerText(),'—');
   assert.equal(await button.innerText(),'123');
   assert(!(await button.isDisabled()));
   await page.evaluate(()=>{__balanceMode='normal';});
   await page.locator('[data-handover-refresh]').click();
   await closing.waitFor({state:'visible'});
  }
  await page.evaluate(()=>{__balanceMode='zero';});
  await page.locator('[data-handover-refresh]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='0 phones');
  assert.equal(await page.locator('[data-balance-department="ready_stock"]').innerText(),'0');
  await page.evaluate(()=>{__balanceMode='normal';});
  await page.locator('[data-handover-refresh]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='1–50 of 127');
  await page.locator('[name=p_from]').fill('2026-12-01T00:00');
  await page.locator('[name=p_to]').fill('2026-12-01T23:59');
  await page.locator('form').evaluate(f=>f.requestSubmit());
  await page.waitForFunction(()=>!document.querySelector('[data-route="issuance:laboratory"]').disabled);
  const args=await page.evaluate(()=>__calls.filter(c=>c.name==='get_workflow_handovers_v1').at(-1).args);
  assert.equal(args.p_from,'2026-12-01T00:00');assert.equal(args.p_to,'2026-12-01T23:59');assert.equal(args.p_as_of,null);
  for(const failure of ['error','malformed','duplicates','changed']){
   await page.evaluate(f=>__mode=f,failure);
   if(failure==='duplicates'||failure==='changed')await button.click();
   else await page.locator('[data-handover-refresh]').click();
   await page.waitForFunction(()=>document.querySelector('[data-transfer-status]').classList.contains('is-error'));
   assert.equal(await button.innerText(),'—');assert(await button.isDisabled());assert(await results.isHidden());
   assert(!(await page.locator('[data-balance-department="last_qc"]').isDisabled()));
   await page.evaluate(()=>__mode='normal');
   await page.locator('[data-handover-refresh]').click();
   await page.waitForFunction(()=>!document.querySelector('[data-route="issuance:laboratory"]').disabled);
  }
  await page.evaluate(()=>__mode='zero');
  await page.locator('[data-handover-refresh]').click();
  await page.waitForFunction(()=>document.querySelector('[data-route="issuance:laboratory"] strong').textContent==='0');
  await button.click();await results.waitFor({state:'visible'});
  assert.equal(await results.locator('tbody tr').count(),0);
  assert.equal(await page.locator('[data-handover-range]').innerText(),'0 transfers');
  await page.evaluate(()=>__mode='delay');
  await page.locator('[data-handover-refresh]').click();
  await page.locator('[name=p_from]').fill('2026-12-02T00:00');
  await page.locator('form').evaluate(f=>f.requestSubmit());
  await page.waitForFunction(()=>__waiting.length===2);
  await page.evaluate(()=>{__mode='zero';__waiting.pop()();});
  await page.waitForFunction(()=>document.querySelector('[data-route="issuance:laboratory"] strong').textContent==='0');
  await page.evaluate(()=>{__mode='normal';__waiting.shift()();});
  assert.equal(await button.innerText(),'0');
  // Actual shared permission guard stops backend calls; unknown writes still fail closed.
  await page.evaluate(()=>{GREENLOOP_CAPABILITIES.reports=['view'];});
  const before=await page.evaluate(()=>__calls.length);
  const denied=await page.evaluate(()=>GREENLOOP_GET_CLIENT().rpc('get_workflow_handovers_v1',{}));assert.equal(denied.error?.code,'42501',JSON.stringify(await page.evaluate(()=>({rule:GREENLOOP_RPC_RULE('get_workflow_handovers_v1'),allowed:GREENLOOP_RPC_ALLOWED('get_workflow_handovers_v1'),can:GREENLOOP_CAN('report_lab_qc_handover','reports'),client:GREENLOOP_GET_CLIENT().rpc.toString().slice(0,130),grants:GREENLOOP_CAPABILITIES}))));assert.equal(await page.evaluate(()=>__calls.length),before);
  const balanceDenied=await page.evaluate(()=>GREENLOOP_GET_CLIENT().rpc('get_stock_movements_v2',{}));
  assert.equal(balanceDenied.error?.code,'42501');
  assert.equal(await page.evaluate(()=>__calls.length),before);
  assert.equal(await page.evaluate(()=>GREENLOOP_RPC_ALLOWED('save_unmapped_action',{})),false);
  await page.evaluate(()=>{GREENLOOP_CAPABILITIES.reports=['view','report_lab_qc_handover'];GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));});
  await page.waitForFunction(()=>!document.querySelector('[data-route="issuance:laboratory"]').disabled);assert(await page.locator('[name=p_from]').isHidden());
  for(const event of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed','pagehide']){
   await page.evaluate(()=>{__mode='delay';GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));});
   await page.waitForFunction(()=>__waiting.length>0);
   await page.evaluate(event=>{window.dispatchEvent(new Event(event));__mode='normal';__waiting.splice(0).forEach(r=>r());},event);
   assert.equal(await page.locator('[data-department-handovers]').count(),0);
  }
  console.log('PASS',width,mode,'real UI + actual shared config/RPC permission guard; SQL-generated rows; six movement cards, intake 50/50/25 rows, Parts receive and Issue Back, In/Out reason filters, six balance rows; 127 Closing phones paged 50/50/27; transfer paging; zero; filters; existing cards; failure/recovery; stale/Office/signout/access clearing; no stock aggregate/polling');
  await context.close();
 }
 assert.deepEqual(errors,[]);console.log('PASS all browser traffic intercepted; no live business reads/writes');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
