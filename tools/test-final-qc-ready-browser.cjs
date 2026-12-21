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
  const page=await context.newPage();page.setDefaultTimeout(7000);page.on('pageerror',e=>errors.push(e.message));await page.goto('https://fixture.test/report');
  await page.addStyleTag({content:['css/styles.css','css/appearance.css','css/activity-log.css'].map(old).concat(read('css/lab-qc-handover-report.css')).join('\n')});
  await page.evaluate(({evidence,balanceEvidence,mode})=>{
   document.documentElement.dataset.mode=mode;document.documentElement.dataset.design='neumorphism';
   window.__proof=evidence;window.__mode='normal';window.__balanceMode='normal';window.__calls=[];window.__waiting=[];window.__aborts=0;
   window.GREENLOOP_PAGE_ACCESS={pageKey:'reports'};
   window.GREENLOOP_CAPABILITIES={reports:['view','report_lab_qc_handover','report_lab_qc_handover_search'],stock_exported:['view'],stock_received:['view'],imei_entry:['view']};
   window.__reconcileMode='normal';
   window.__exportMode='normal';
   window.GREENLOOP_ACCESS_READY=Promise.resolve();
   window.GREENLOOP_STOCK={ready:()=>{throw Error('Unexpected full stock aggregation');}};
   window.supabase={createClient:()=>({auth:{onAuthStateChange:()=>{}},rpc:(name,args)=>{
    let signal;
    const load=async()=>{
    __calls.push({name,args});
    if(name==='get_workflow_handovers_v2'){
     const serve=()=>{
      if(__mode==='error')return {data:null,error:{message:'Office access denied'}};
      if(__mode==='changed')return {data:null,error:{message:'Transfers changed. Select Refresh.'}};
      const p=__mode==='zero'?evidence.empty:evidence.summary;
      const scope=args.p_scope;
      const matches=route=>scope&&(route===scope||route.startsWith(scope+':'));
      const total=Object.entries(p.totals).reduce((a,[key,n])=>a+(matches(key)?n:0),0);
      const all=__mode==='zero'?[]:evidence.lists[scope]||
        Object.entries(evidence.lists).filter(([key])=>!key.includes(':')).flatMap(([,r])=>r).filter(r=>matches(r.route));
      const data={...p,version:'20261221-workflow-handovers-2',totals:{...p.totals},scope,offset:args.p_offset,total,rows:all.slice(args.p_offset,args.p_offset+50)};
      if(__mode==='malformed')delete data.totals['initial:issuance'];
      if(__mode==='duplicates'&&data.rows.length>1)data.rows[1]=data.rows[0];
      return {data,error:null};
     };
     if(__mode==='delay')return new Promise(resolve=>{
      __waiting.push(()=>resolve(serve()));
      signal?.addEventListener('abort',()=>{__aborts++;resolve({data:null,error:{code:'ABORT_ERR',message:'Aborted'}});},{once:true});
     });
     return serve();
    }
    if(name==='get_stock_movements_v3'){
     const {p_department:department,p_offset:offset,p_metric:metric,p_reason:reason,p_stock:stock}=args;
     const p=__balanceMode==='zero'?balanceEvidence.empty:balanceEvidence.summary;
     const selected=__balanceMode==='zero'?null:stock?balanceEvidence.stocks[stock]:
       department?balanceEvidence.balance[department+':'+(metric||'closing')]:null;
     const all=(selected?.rows||[]).filter(row=>!reason||row.kind===reason);
     if(__balanceMode==='timeout')return {data:null,error:{code:'57014',message:'canceling statement due to statement timeout'}};
     if(__balanceMode==='changed')return {data:null,error:{message:'Stock movements changed. Select Refresh.'}};
     const payload={...p,version:'20261221-stock-movements-3',department,metric,reason,stock,offset,breakdown:selected?.breakdown||{},
       total:all.length,rows:all.slice(offset,offset+50)};
     if(__balanceMode==='invalid')payload.ambiguous=1;
     return {data:payload,error:null};
    }
    if(name==='get_handover_current_exports_v1'){
     const {p_offset:offset,p_snapshot:snapshot}=args;
     const fingerprint='1'.repeat(32);
     if(__exportMode==='invalid')return {data:{offset,total:null,rows:[],snapshot:fingerprint},error:null};
     if(__exportMode==='changed')return {data:null,error:{code:'40001',message:'Currently Exported changed. Select Refresh report.'}};
     const total=__exportMode==='zero'?0:125;
     const rows=offset===null?[]:Array.from({length:Math.min(50,total-offset)},(_,i)=>({
      imei:'3999'+String(offset+i+1).padStart(11,'0'),serial_number:null,model:'Export fixture',storage_gb:128,color:'Black'
     }));
     if(offset!==null&&snapshot!==fingerprint)throw Error('Missing current export snapshot');
     return {data:{offset,total,snapshot:fingerprint,rows},error:null};
    }
    if(name==='get_handover_returns_intake_v1'){
     const {p_scope:scope,p_offset:offset,p_metric:key,p_snapshot:snapshot}=args;
     const fingerprint='2'.repeat(32),returns=scope==='returns';
     const counts=returns?{actual:78,archived:96,other_return:0}:{stock_received:4765,new_intake:4625,pending:117,
       difference:23,returned_before_imei:13,reserved_before_imei:0,rma:9,outside_intake:1,other_stock:0};
     const rowCount=returns?(counts[key]||0):9;
     const data={offset,snapshot:fingerprint,counts,row_count:key?rowCount:0,rows:[]};
     if(__reconcileMode==='bad')delete data.counts[returns?'archived':'pending'];
     if(__reconcileMode==='changed')return {data:null,error:{code:'40001',message:'The Handover breakdown changed.'}};
     if(offset!==null){
      if(snapshot!==fingerprint)throw Error('Reconciliation page is missing its snapshot');
      data.rows=Array.from({length:Math.min(50,rowCount-offset)},(_,i)=>returns?
       {return_number:'SR-'+(offset+i+1),imei:'399900000000001',batch:'BATCH-2026-0002-(342)',
        handed_over_at:'2026-10-01T01:02:03Z',archived_at:key==='archived'?'2026-10-14T01:02:03Z':null}:
       {...counts,batch:'BATCH-2026-0002-(342)'});
     }
     return {data,error:null};
    }
    if(name==='get_lab_qc_handover_v1'){
     const summary=args.p_mode==='technicians',time='2026-12-01T09:00:00Z';
     return {data:{version:'20261125-lab-qc-handover-1',mode:args.p_mode,offset:args.p_offset,as_of:args.p_as_of||time,
      totals:{completed:1},total:1,rows:summary?[{technician_key:'fixture',technician:'LAB TEST',completed:1}]:
      [{technician:'LAB TEST',imei:'399900000000006',completed_at:time,completed_by:'Test Actor'}]},error:null};
    }
    throw Error('Unexpected RPC '+name);
    };
    const request={then:(resolve,reject)=>load().then(resolve,reject),abortSignal(s){signal=s;return request;}};
    return request;
   }})};
  },{evidence,balanceEvidence,mode});
  await page.addScriptTag({content:old('js/permission-catalog.js')});
  await page.addScriptTag({content:read('js/rpc-capabilities.js')});await page.addScriptTag({content:guard});await page.addScriptTag({content:client});
  await page.addScriptTag({content:old('js/lab-qc-handover-report.js')});
  await page.addScriptTag({content:read('js/department-handover-report.js')});
  await page.evaluate(()=>GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host')));
  const transfer=page.locator('[data-route="issuance:laboratory"]');
  const balance=page.locator('[data-balance-department="ready_stock"]');
  const dialog=page.locator('[data-handover-dialog]');
  const transferPane=dialog.locator(':scope > [data-handover-results]');
  const balancePane=dialog.locator(':scope > [data-balance-results]');
  const close=()=>dialog.locator('[data-dialog-close]').click();
  async function open(button,pane){
   await button.click();await pane.waitFor({state:'visible'});
   assert(await dialog.evaluate(d=>d.open&&d.matches(':modal')));
   assert(await dialog.locator('[data-dialog-title]').evaluate(h=>h===document.activeElement));
  }
  async function summaryReady(){
   await page.waitForFunction(()=>!document.querySelector('[data-route="issuance:laboratory"]').disabled&&
     !document.querySelector('[data-balance-department="ready_stock"]').disabled);
  }
  await summaryReady();
  const currentExport=page.locator('[data-current-export-count]');
  const exportPane=dialog.locator(':scope > [data-current-export-results]');
  await page.waitForFunction(()=>!document.querySelector('[data-current-export-count]').disabled);
  assert.equal(await currentExport.innerText(),'125');
  for(const heading of await page.locator('.handover-panel h3').all()){
   const style=await heading.evaluate(node=>{
    const css=getComputedStyle(node);
    return {align:css.textAlign,font:parseFloat(css.fontSize),background:css.backgroundColor,color:css.color};
   });
   assert.equal(style.align,'center');
   assert(style.font>=18);
   assert.equal(style.background,'rgb(193, 226, 210)');
   assert.equal(style.color,'rgb(18, 62, 50)');
  }
  assert.deepEqual(await page.locator('.handover-group th').evaluateAll(headers=>
   [...new Set(headers.map(th=>getComputedStyle(th).backgroundColor))]),['rgb(193, 226, 210)']);
  const exportSection=page.locator('.handover-compact-grid tbody').filter({has:currentExport});
  assert.deepEqual(await exportSection.locator('th').allTextContents(),
   ['Exports','Currently Exported · Unique Phones','Selected Period · Export Activity','First Export','Re-export','Sent Back for Recheck','Stock out']);
  await open(currentExport,exportPane);
  assert.equal(await exportPane.locator('tbody tr').count(),50);
  assert.equal(await exportPane.locator('[data-gl-copy-identifier]').first().textContent(),'399900000000001');
  await dialog.locator('[data-current-export-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-current-export-range]').textContent==='51–100 of 125');
  assert.equal(await exportPane.locator('tbody tr td').first().textContent(),'51');
  await dialog.locator('[data-current-export-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-current-export-range]').textContent==='101–125 of 125');
  assert.equal(await exportPane.locator('tbody tr').count(),25);
  assert(await dialog.locator('[data-current-export-next]').isDisabled());
  await close();
  await currentExport.focus();
  await page.evaluate(()=>__exportMode='changed');
  await currentExport.click();
  await dialog.getByText('Currently Exported changed. Select Refresh report.').waitFor();
  assert.equal(await exportPane.locator('tbody tr').count(),0);
  await page.evaluate(()=>__exportMode='zero');
  await dialog.locator('[data-dialog-refresh]').click();
  await page.waitForFunction(()=>document.querySelector('[data-current-export-count]').textContent.trim()==='0');
  await open(currentExport,exportPane);
  assert.equal(await exportPane.locator('[data-current-export-range]').innerText(),'0 phones');
  await close();
  await page.evaluate(()=>__exportMode='invalid');
  await page.locator('[data-handover-refresh]').click();
  await page.locator('[data-current-export-notice]').waitFor();
  assert.equal(await currentExport.innerText(),'—');
  assert(await currentExport.isDisabled());
  await page.evaluate(()=>__exportMode='normal');
  await page.locator('[data-handover-refresh]').click();
  await summaryReady();
  await page.waitForFunction(()=>!document.querySelector('[data-current-export-count]').disabled);
  const returned=page.locator('[data-reconciliation-button=actual]');
  const archived=page.locator('[data-reconciliation-button=archived]');
  const pending=page.locator('[data-reconciliation-button=pending]');
  const diff=page.locator('[data-reconciliation-button=difference]');
  const reconciliationPane=dialog.locator(':scope > [data-reconciliation-results]');
  await page.waitForFunction(()=>!document.querySelector('[data-reconciliation-button=difference]').disabled);
  for(const [button,total] of [[returned,'78'],[archived,'96'],[pending,'117'],[diff,'23']])
   assert.equal(await button.innerText(),total);
  assert.equal(await page.locator('[data-reconciliation-value=returned_before_imei]').innerText(),'13');
  assert.equal(await page.locator('[data-reconciliation-value=rma]').innerText(),'9');
  assert.equal(await page.locator('[data-reconciliation-value=outside_intake]').innerText(),'1');
  assert(await page.locator('[data-reconciliation-row=other_return]').isHidden());
  await open(archived,reconciliationPane);
  assert.equal(await reconciliationPane.locator('tbody tr').count(),50);
  assert.match(await reconciliationPane.locator('tbody tr').first().innerText(),/SR-1.*BATCH-2026-0002-\(342\)/s);
  await dialog.locator('[data-reconciliation-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-reconciliation-range]').textContent==='51–96 of 96');
  assert.equal(await reconciliationPane.locator('tbody tr').count(),46);
  await close();
  await open(returned,reconciliationPane);await close();
  await open(pending,reconciliationPane);
  assert.equal(await reconciliationPane.locator('thead th').count(),6);
  assert.equal(await reconciliationPane.locator('tbody tr').first().locator('td').count(),6);
  await close();
  await open(diff,reconciliationPane);
  assert.equal(await reconciliationPane.locator('tbody tr').count(),9);
  assert.match(await reconciliationPane.locator('thead').innerText(),/Returned Before IMEI.*RMA.*Outside New Intake/s);
  await close();
  await page.evaluate(()=>__reconcileMode='bad');
  await page.locator('[data-handover-refresh]').click();
  await page.locator('[data-reconciliation-notice=intake]').waitFor();
  assert.equal(await pending.innerText(),'—');
  await page.evaluate(()=>__reconcileMode='normal');
  await page.locator('[data-handover-refresh]').click();
  await summaryReady();
  await page.waitForFunction(()=>!document.querySelector('[data-reconciliation-button=difference]').disabled);
  assert.equal(await transfer.innerText(),'123');
  assert.equal(await transfer.evaluate(b=>getComputedStyle(b).boxShadow),'none');
  assert.equal(await balance.innerText(),'127');
  assert.equal(await page.locator('.handover-compact > .handover-balance-panel tbody tr').count(),6);
  assert.equal(await page.locator('.handover-compact-grid > section').count(),2);
  assert.equal(await page.locator('.handover-compact-grid > section table').count(),2);
  const geometry=await page.locator('.handover-compact').evaluate(root=>{
   const [balance,left,right]=root.querySelectorAll('.handover-panel');
   const a=balance.getBoundingClientRect(),b=left.getBoundingClientRect(),c=right.getBoundingClientRect();
   return {a:{x:a.x,y:a.y},b:{x:b.x,y:b.y},c:{x:c.x,y:c.y},overflow:document.documentElement.scrollWidth>innerWidth};
  });
  assert(!geometry.overflow);assert(geometry.a.y<geometry.b.y);
  if(width>760){assert.equal(geometry.b.y,geometry.c.y);assert(geometry.b.x<geometry.c.x);}
  else{assert.equal(geometry.b.x,geometry.c.x);assert(geometry.b.y<geometry.c.y);}
  assert(await page.locator('[data-stock-button="chaman_return_pending"]').evaluate(b=>b.classList.contains('is-zero')));
  for(const [scope,count] of [['initial',5],['issuance',125],['to_qc',2],['from_qc',2],['qc_ready',3],['rework',5]]){
   const button=page.locator(`[data-route="${scope}"]`);
   assert.equal(await button.innerText(),String(count));
   await open(button,transferPane);
   assert.equal(await transferPane.locator('tbody tr').count(),Math.min(50,count));
   if(scope==='qc_ready')assert.match(await transferPane.innerText(),/Final Grade.*Final BH.*Not available/s);
   await close();
  }
  await open(transfer,transferPane);
  await dialog.locator('[data-handover-next]').click();
  await page.waitForFunction(()=>document.querySelector('dialog > [data-handover-results] [data-handover-range]').textContent==='51–100 of 123');
  assert.equal(await transferPane.locator('tbody tr:first-child td:first-child').innerText(),'51');
  await page.keyboard.press('Escape');assert(await dialog.isHidden());assert(await transfer.evaluate(b=>b===document.activeElement));
  for(const [kind,n,pattern] of [
    ['chaman_return_pending',0,/0 movements/],['chaman_out_pending',1,/Laboratory.*Chaman Shop.*CH-OUT/s],
    ['reexported',1,/Ready Stock.*Exported/s],['return_pending',1,/SERIAL-OLD.*SR-0003/s],
    ['replacement_received',2,/399900000000018.*399900000000019/s],
    ['parts_released',3,/Pending for Parts.*Laboratory.*Saved Action User/s],
    ['new_stock_initial',50,/New Stock.*Initial QC.*BATCH-2026-0199-\(342\)/s]
  ]){
   await open(page.locator(`[data-stock-button="${kind}"]`),balancePane);
   assert.equal(await balancePane.locator('tbody tr').count(),n);
   assert.match(await balancePane.innerText(),pattern);
   if(kind==='new_stock_initial'){
    await dialog.locator('[data-balance-next]').click();
    await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='51–100 of 125');
    await dialog.locator('[data-balance-next]').click();
    await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='101–125 of 125');
    assert.equal(await balancePane.locator('tbody tr').count(),25);
   }
   await close();
  }
  const readyOut=page.locator('[data-balance-activity="ready_stock"][data-metric="out"]');
  await open(readyOut,balancePane);assert.equal(await balancePane.locator('tbody tr').count(),10);
  await dialog.locator('[data-balance-reason="return_requested"]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='1–2 of 2');
  assert.match(await balancePane.innerText(),/399900000000018.*Ready Stock.*Supplier Return/s);
  const viewport=await dialog.evaluate(d=>{
   const rect=d.getBoundingClientRect();const table=d.querySelector('[data-balance-results] .handover-table');
   return {x:rect.x,y:rect.y,right:rect.right,bottom:rect.bottom,w:innerWidth,h:innerHeight,table:table.scrollWidth,scroller:table.clientWidth};
  });
  assert(viewport.x>=0&&viewport.right<=viewport.w&&viewport.y>=0&&viewport.bottom<=viewport.h);
  if(width===390)assert(viewport.table>viewport.scroller);
  if(process.env.WORKFLOW_SCREENSHOTS){
   fs.mkdirSync(process.env.WORKFLOW_SCREENSHOTS,{recursive:true});
   await page.screenshot({path:path.join(process.env.WORKFLOW_SCREENSHOTS,`popup-${width}-${mode}.png`)});
  }
  await close();
  await open(balance,balancePane);
  await dialog.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-range]').textContent==='51–100 of 127');
  await page.evaluate(()=>__balanceMode='changed');
  await dialog.locator('[data-balance-next]').click();
  await page.waitForFunction(()=>document.querySelector('[data-dialog-status]').textContent.includes('Stock movements changed'));
  assert(await balancePane.isHidden());assert.equal(await balance.innerText(),'127');
  await page.evaluate(()=>__balanceMode='normal');
  await dialog.locator('[data-dialog-refresh]').click();await summaryReady();assert(await dialog.isHidden());
  await page.locator('[data-lab-breakdown]').click();
  assert(await dialog.evaluate(d=>d.open&&d.matches(':modal')));
  await dialog.locator('.handover-count').click();
  assert.match(await dialog.locator('[data-lab-breakdown-host]').innerText(),/399900000000006/);
  await close();await page.waitForFunction(()=>!document.querySelector('[data-lab-breakdown-host] section'));
  await page.locator('[name=p_from]').fill('2026-11-01T00:00');
  await page.locator('[name=p_to]').fill('2026-12-21T23:59');
  await page.evaluate(()=>__balanceMode='timeout');
  await page.getByRole('button',{name:'View report',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('[data-balance-status]').textContent.includes('selected UAE date range took too long'));
  assert.equal(await balance.innerText(),'—');assert.equal(await transfer.innerText(),'123');
  await page.evaluate(()=>__balanceMode='normal');
  await page.locator('[data-handover-refresh]').click();await summaryReady();
  for(const name of ['get_workflow_handovers_v2','get_stock_movements_v3']){
   const args=await page.evaluate(name=>__calls.filter(c=>c.name===name).at(-1).args,name);
   assert.equal(args.p_from,'2026-11-01T00:00');assert.equal(args.p_to,'2026-12-21T23:59');
  }
  await page.locator('[data-lab-breakdown]').click();
  await dialog.locator('.handover-count').waitFor({state:'visible'});
  const techRange=await page.evaluate(()=>__calls.filter(c=>c.name==='get_lab_qc_handover_v1').at(-1).args);
  assert.equal(techRange.p_from,'2026-11-01T00:00');assert.equal(techRange.p_to,'2026-12-21T23:59');
  await close();await page.waitForFunction(()=>!document.querySelector('[data-lab-breakdown-host] section'));
  await page.evaluate(()=>__mode='delay');
  await transfer.click();await page.waitForFunction(()=>__waiting.length===1);
  await close();await page.waitForFunction(()=>__aborts===1);
  await page.evaluate(()=>{__mode='normal';__waiting.shift()();});
  assert(await dialog.isHidden());assert.equal(await transfer.innerText(),'123');
  await page.evaluate(()=>__mode='delay');
  await page.locator('[data-handover-refresh]').click();
  await page.waitForFunction(()=>__waiting.length===1);
  await page.evaluate(()=>__mode='zero');
  await page.locator('[data-handover-refresh]').click();
  await page.waitForFunction(()=>__aborts===2);
  await page.waitForFunction(()=>document.querySelector('[data-route="issuance:laboratory"]').textContent.trim()==='0');
  await page.evaluate(()=>__waiting.shift()());
  assert.equal(await transfer.innerText(),'0');
  await open(transfer,transferPane);assert.equal(await transferPane.locator('tbody tr').count(),0);await close();
  await page.evaluate(()=>{__mode='normal';GREENLOOP_CAPABILITIES.reports=['view'];});
  const before=await page.evaluate(()=>__calls.length);
  for(const name of ['get_workflow_handovers_v2','get_stock_movements_v3','get_handover_current_exports_v1']){
   const denied=await page.evaluate(name=>GREENLOOP_GET_CLIENT().rpc(name,{}),name);
   assert.equal(denied.error?.code,'42501');
  }
  assert.equal(await page.evaluate(()=>__calls.length),before);
  await page.evaluate(()=>{GREENLOOP_CAPABILITIES.reports=['view','report_lab_qc_handover'];GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));});
  await summaryReady();assert(await page.locator('[name=p_from]').isHidden());
  await open(currentExport,exportPane);
  await page.evaluate(()=>window.dispatchEvent(new Event('greenloop:office-locked')));
  assert.equal(await page.locator('[data-department-handovers]').count(),0);
  await page.evaluate(()=>GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host')));
  await summaryReady();
  const auditCalls=await page.evaluate(()=>__calls.filter(c=>c.name==='get_handover_returns_intake_v1'));
  assert(auditCalls.some(c=>c.args.p_scope==='returns'&&c.args.p_from==='2026-11-01T00:00'));
  assert(auditCalls.filter(c=>c.args.p_scope==='intake').every(c=>!('p_from' in c.args)));
  const periodReads=await page.evaluate(()=>__calls.filter(c=>c.name==='get_handover_current_exports_v1'));
  assert(periodReads.length>0);
  for(const {args} of periodReads)assert.deepEqual(Object.keys(args).sort(),['p_offset','p_snapshot']);
  await page.waitForFunction(()=>!document.querySelector('[data-current-export-count]').disabled);
  await page.evaluate(()=>{
   delete GREENLOOP_CAPABILITIES.stock_exported;
   delete GREENLOOP_CAPABILITIES.imei_entry;
   window.dispatchEvent(new Event('greenloop:permissions-changed'));
   GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));
  });
  await summaryReady();
  assert.equal(await currentExport.count(),0);
  assert.equal(await pending.count(),0);
  assert.equal(await page.evaluate(()=>__calls.filter(c=>c.name==='get_handover_current_exports_v1').length),periodReads.length);
  await page.evaluate(()=>{
   GREENLOOP_CAPABILITIES.stock_exported=['view'];
   GREENLOOP_CAPABILITIES.imei_entry=['view'];
   GREENLOOP_DEPARTMENT_HANDOVERS.mount(document.querySelector('#host'));
  });
  await summaryReady();
  await page.waitForFunction(()=>!document.querySelector('[data-current-export-count]').disabled);
  if(process.env.WORKFLOW_SCREENSHOTS)await page.screenshot({path:path.join(process.env.WORKFLOW_SCREENSHOTS,`handover-${width}-${mode}.png`),fullPage:true});
  console.log('PASS',width,mode,'compact grid, all IMEI popups, mobile scroll, 50-row paging, focus, cancel, timeout recovery, mint headings and date-independent export stock with separate permissions');
  await context.close();
 }
 assert.deepEqual(errors,[]);console.log('PASS all browser traffic intercepted');
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
