'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createRequire}=require('node:module');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const root=path.resolve(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p),'utf8');
const proofPath=process.env.IMEI_HOLD_EVIDENCE||path.join(root,'work/imei-parts-hold-tests/sql-evidence.json');
assert(fs.existsSync(proofPath),'Run test-imei-parts-hold-sql.cjs first to generate actual PostgreSQL reader responses.');
const proof=JSON.parse(fs.readFileSync(proofPath,'utf8'))[0];
assert.equal(proof.held.device.current_stage,'Pending for Parts');assert.equal(proof.released.device.current_stage,'Laboratory');
// Reuse the existing rich UI fixture, without its Windows-only browser runner.
const prior=read('tools/test-imei-activity-time.cjs');
let prefix=prior.slice(0,prior.indexOf('(async()=>'));
prefix=prefix.replace(/const \{chromium\}=require\([^\n]+\);/,'');
const fixture=new Function('require','__dirname',prefix+';return {history,setup};')(createRequire(path.join(root,'tools/test-imei-activity-time.cjs')),__dirname);
const primary=proof.held.device.imei_1,secondary='399900000000002';
const rich=JSON.parse(JSON.stringify(fixture.history).replaceAll('355149933063758',primary));
function payload(data){return {...rich,...data,device:{...rich.device,...data.device,imei_2:secondary}};}
const held=payload(proof.held),released=payload(proof.released);
const html=read('imei-search.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*>/gi,'').replace(/<img\b[^>]*>/gi,'');
(async()=>{
 const browser=await chromium.launch({headless:true,...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{})});
 const errors=[];
 try{
  for(const width of [1400,390])for(const mode of ['light','dark']){
   const context=await browser.newContext({viewport:{width,height:1000}});
   await context.route('**/*',route=>route.request().url()==='https://fixture.test/imei-search.html'?route.fulfill({contentType:'text/html',body:html}):route.abort());
   const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
   await page.goto('https://fixture.test/imei-search.html');
   await page.addStyleTag({content:['styles.css','imei-search.css','appearance.css'].map(n=>read('css/'+n)).join('\n')});
   await page.evaluate(fixture.setup,{history:held,correctionPages:{},denied:false});
   await page.evaluate(mode=>{document.documentElement.dataset.mode=mode;document.documentElement.dataset.design='neumorphism';},mode);
   await page.addScriptTag({content:read('config.js').split(/\r?\n/)[0]});
   for(const name of ['stock-journey-summary','imei-corrections','imei-phone-history','imei-box-history','imei-search'])await page.addScriptTag({content:read('js/'+name+'.js')});
   await page.locator('#history-app').waitFor({state:'visible'});
   async function search(imei){
    await page.locator('#imei-query').fill(imei);
    await page.locator('#imei-search-form').evaluate(form=>form.requestSubmit());
    await page.locator('#history-result').waitFor({state:'visible',timeout:5000}).catch(async error=>{
     throw new Error(error.message+'\nPage message: '+await page.locator('#search-message').textContent()+'\nScript errors: '+JSON.stringify(errors));
    });
   }
   await search(primary);
   assert.match(await page.locator('#history-device').innerText(),/Pending for Parts/);
   assert.match(await page.locator('#history-device').innerText(),new RegExp(primary));
   assert(!/PRIVATE/.test(await page.locator('#history-result').innerText()));
   const before=await page.evaluate(()=>__calls.filter(call=>call.n==='get_imei_activity_journey_v1').length);
   await page.evaluate(history=>{__history=history;},released);
   await page.locator('#imei-search-form').evaluate(form=>form.requestSubmit());
   await page.waitForFunction(n=>__calls.filter(call=>call.n==='get_imei_activity_journey_v1').length===n+1,before);
   await page.waitForFunction(()=>document.querySelector('#history-device').innerText.includes('Lab & Glass')&&!document.querySelector('#history-device').innerText.includes('Pending for Parts'));
   assert(!/Pending for Parts/.test(await page.locator('#history-device').innerText()));
   await page.evaluate(history=>{__history=history;},held);
   await search(secondary);
   await page.waitForFunction(()=>document.querySelector('#history-device').innerText.includes('Pending for Parts'));
   assert.match(await page.locator('#history-device').innerText(),new RegExp(primary));
   if(process.env.IMEI_HOLD_SCREENSHOTS){
    fs.mkdirSync(process.env.IMEI_HOLD_SCREENSHOTS,{recursive:true});
    await page.locator('#history-device').screenshot({path:path.join(process.env.IMEI_HOLD_SCREENSHOTS,'imei-pending-'+width+'-'+mode+'.png')});
   }
   await page.evaluate(()=>{__mode='error';});
   await page.locator('#imei-search-form').evaluate(form=>form.requestSubmit());
   await page.waitForFunction(()=>document.querySelector('#search-message').textContent.includes('Office access denied'));
   assert(await page.locator('#history-result').isHidden());
   console.log('PASS',width,mode,'actual SQL-held/released responses in real IMEI Search UI, fresh refresh, IMEI2, name privacy and Office rejection');
   await context.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS browser UI regression using local SQL proof and intercepted RPCs; no live account/database');
 }finally{await browser.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
