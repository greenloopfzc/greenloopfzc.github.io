'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),prior=p=>fs.readFileSync(path.join(source,p),'utf8');
const migration=read('supabase/migrations/20261221_438_stock_intake_parts.sql');
const version='20261221-stock-intake-parts-1',uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
async function setup(crlf=false,spaced=false){
 const db=new PGlite();await db.exec(read('tools/fixtures/intake-parts-handovers-base.sql'));
 const rp=prior('supabase/migrations/20261104_244_report_section_access.sql');
 await db.exec(rp.slice(rp.indexOf('create or replace function greenloop_private.rp_require('),rp.indexOf('create or replace function greenloop_private.rp_dates(')));
 const hand=prior('supabase/migrations/20261217_421_department_handovers.sql');
 await db.exec(hand.slice(hand.indexOf('create or replace function greenloop_private.department_handover_route('),hand.indexOf('create or replace function public.get_department_handovers_v1(')));
 await db.exec(prior('supabase/migrations/20261217_422_handover_department_breakdown.sql'));
 await db.exec(prior('supabase/migrations/20261217_423_department_balance.sql'));
 await db.exec(prior('supabase/migrations/20261221_436_stage_balances.sql'));
 let parent=prior('supabase/migrations/20261221_437_stock_movements.sql');
 if(spaced)parent=parent.replace('flow_sources as (','flow_sources\n    as  (')
   .replace('select * from return_facts union all select * from replacement_facts',
     'select  * from return_facts\n     union   all  select * from replacement_facts')
   .replace("case when f.kind='return_cancelled'", "case  when f.kind =  'return_cancelled'");
 await db.exec(crlf?parent.replace(/\r?\n/g,'\r\n'):parent);
 for(const [n,code]of [[1,'FINAL-QC'],[2,'PRODUCTION'],[3,'INITIAL-QC'],[4,'LAB'],[5,'FRAME'],[7,'GLASS'],[8,'RECEIVING'],[9,'BOX-ENTRY'],[10,'OUTBOUND'],[11,'PACKING']])await db.query('insert into locations values($1,$2)',[uuid(n),code]);
 let id=8000;
 const d=n=>uuid(1000+n),j=n=>uuid(2000+n);
 async function phone(n){
  await db.query('insert into devices values($1,$2,null,null,$3,128,$4,null)',[d(n),'3999'+String(n).padStart(11,'0'),'Synthetic Model','Black']);
  await db.query("insert into jobs values($1,$2,'2026-11-01',null)",[j(n),d(n)]);
 }
 async function move(n,from,to,time,reason='Saved transfer'){
  await db.query('insert into device_location_history values($1,$2,$3,$4,$5,$6,null,$7)',[uuid(++id),d(n),j(n),from?uuid(from):null,uuid(to),time,reason]);
 }
 async function event(n,type,time,destination=null,title=type){
  await db.query('insert into device_events values($1,$2,$3,$4,$5,$6,null,$7)',[uuid(++id),d(n),j(n),time,type,{destination},title]);
 }
 const oldTime='2026-11-30T19:59:59.999999Z';
 const at=hour=>'2026-12-01T'+String(hour).padStart(2,'0')+':00:00Z';
 for(let n=1;n<=13;n++)await phone(n);
 await move(1,0,8,oldTime);await event(1,'stock_batch_imei_received',oldTime);
 await event(1,'initial_qc_saved',at(1));await move(1,8,4,at(2));
 await move(2,0,8,'2026-11-30T20:00:00Z');await event(2,'replacement_received','2026-11-30T20:00:00Z');
 await move(3,0,8,oldTime);await event(3,'initial_qc_saved',at(2));
 await event(3,'initial_qc_direct_ready',at(2));await move(3,8,2,at(2));
 await move(4,0,8,'2026-11-30T18:00:00Z');await event(4,'initial_qc_saved',oldTime);
 await move(4,8,2,at(3));await move(4,2,11,at(4));await move(4,11,9,at(5));
 await move(4,9,10,at(6),'Accounts verified box');await event(4,'box_accounts_verified',at(6));
 await move(5,0,2,oldTime);
 const line=uuid(9005);
 await db.query("insert into greenloop_private.chaman_lines values($1,$2,null)",[line,d(5)]);
 await db.query("insert into greenloop_private.chaman_events(line_id,device_id,occurred_at,event_order,action) values($1,$2,$3,1,'send'),($1,$2,$4,2,'company_receive')",[line,d(5),at(1),at(2)]);
 await move(5,2,3,at(6),'Ready Stock rework to Lab & Glass Issuance');await event(5,'ready_stock_rework_started',at(6),'issuance');
 await move(6,0,2,oldTime);await move(6,2,10,at(3));await event(6,'box_accounts_verified',at(3));
 await move(6,10,9,at(4),'Exported box returned for Recheck');await event(6,'box_returned_for_recheck',at(4),null,'Exported box returned for Recheck');
 await db.query("insert into stock_out_records values($1,$2,'00000000-0000-0000-0000-000000009006')",[j(6),at(5)]);await event(6,'stock_out_completed',at(5));
 await move(7,0,3,'2026-11-30T18:00:00Z');await event(7,'initial_qc_saved',oldTime);
 await db.query('insert into greenloop_private.workflow_reopened_qc values($1,$2,$3,$4)',[d(7),j(7),at(1),{receipt:{}}]);
 await event(7,'initial_qc_resaved',at(5));
 await move(8,0,4,oldTime);
 await db.query('insert into greenloop_private.lab_parts_holds(device_id,held_at,released_at,job_id) values($1,$2,$3,$4)',[d(8),at(1),at(2),j(8)]);
 await move(8,4,1,at(3));
 await move(9,0,5,oldTime);await move(9,5,1,at(3));await move(9,1,2,at(4));
 await move(10,0,2,oldTime);
 await db.query("insert into supplier_returns(device_id,job_id,requested_at,status,closed_at,archived_at) values($1,$2,$3,'cancelled',$4,null)",[d(10),j(10),at(1),at(3)]);
 await move(11,0,3,oldTime);await move(11,3,1,at(8));await move(11,1,5,at(8)); // automatic routing is one effective transfer
 await move(12,0,2,oldTime);await move(12,2,9,at(3)); // still in stock waiting for Accounts
 await move(13,0,2,oldTime);
 await db.query('insert into export_boxes values($1,$2)',[uuid(9013),at(5)]);
 await db.query("insert into greenloop_private.box_workflow values($1,'legacy')",[uuid(9013)]);
 await db.query('insert into export_box_items values($1,$2,$3,$4)',[uuid(9013),j(13),d(13),at(4)]);
 for(let n=20;n<143;n++){
  await phone(n);await move(n,0,2,oldTime);
 }
 await db.query('insert into user_profiles values($1,$2)',[uuid(6),'Saved Action User']);
 await db.query("update supplier_returns set id=$1,return_number='SR-0001',requested_by=$2,closed_by=$2 where device_id=$3",[uuid(9010),uuid(6),d(10)]);
 await db.query("update greenloop_private.chaman_events set id=case when action='send' then $1::uuid else $2::uuid end,job_id=$3,actor=$4,details=$5",[uuid(9001),uuid(9002),j(5),uuid(6),{imei:'399900000000005'}]);
 await phone(15);await move(15,0,4,oldTime);
 await phone(16);await move(16,0,5,oldTime);
 await phone(17);await move(17,0,3,oldTime);
 const outgoing=uuid(9050),returnDoc=uuid(9051);
 await db.query("insert into greenloop_private.chaman_documents values($1,'CH-OUT'),($2,'CH-RETURN')",[outgoing,returnDoc]);
 const chaman=async(n,order,type,hour,doc)=>db.query(
  "insert into greenloop_private.chaman_events values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
  [uuid(9100+n),d(n),at(hour),order,type,uuid(9200+order),j(n),doc,uuid(6),{imei:'3999'+String(n).padStart(11,'0')}]);
 await chaman(15,10,'send',4,outgoing);
 await chaman(16,11,'send',4,outgoing);
 await chaman(16,12,'shop_receive',5,outgoing);
 await chaman(16,13,'return_send',6,returnDoc);
 await chaman(16,14,'company_receive',10,returnDoc); // after the partial test window
 await chaman(17,15,'send',2,outgoing);
 await chaman(17,16,'shop_receive',3,outgoing);
 await chaman(17,17,'return_send',4,returnDoc);
 await chaman(17,18,'company_receive',5,returnDoc);
 await chaman(17,19,'company_receipt_undone',6,returnDoc);
 await chaman(17,20,'company_receive',7,returnDoc);
 await phone(18);await move(18,0,2,oldTime);
 await db.query("insert into supplier_returns(id,return_number,imei_1,device_id,job_id,requested_at,status,requested_by,handed_over_at,handed_over_by) values($1,'SR-0002',$2,$3,$4,$5,'returned',$6,$7,$6)",
  [uuid(9018),'399900000000018',d(18),j(18),at(1),uuid(6),at(3)]);
 await db.query("insert into supplier_returns(id,return_number,serial_number,requested_at,status,requested_by) values($1,'SR-0003','SERIAL-OLD',$2,'approved',$3)",[uuid(9019),at(1),uuid(6)]);
 await phone(19);await move(19,0,8,at(5),'Replacement received into original stock');
 await db.query('update jobs set received_at=$1,received_by=$2 where id=$3',[at(5),uuid(6),j(19)]);
 await db.query('insert into greenloop_private.srp_phone_links values($1,$2,$3)',[uuid(9018),j(19),d(19)]);
 await db.query('insert into greenloop_private.srma_pairs values($1,$2)',[uuid(9018),'399900000000018']);
 await event(19,'replacement_received',at(5));
 await phone(143);await move(143,0,8,at(5),'Stock batch IMEI received');
 await db.query('update jobs set received_at=$1,received_by=$2 where id=$3',[at(5),uuid(6),j(143)]);
 await db.query("insert into supplier_returns(id,return_number,serial_number,requested_at,status,requested_by,handed_over_at) values($1,'SR-0004','SERIAL-LEGACY',$2,'returned',$3,$4)",[uuid(9043),oldTime,uuid(6),oldTime]);
 await db.query('insert into greenloop_private.srp_phone_links values($1,$2,$3)',[uuid(9043),j(143),d(143)]);
 // A reserved replacement with no received job must stay outside the count.
 await db.query('insert into greenloop_private.srma_pairs values($1,null)',[uuid(9019)]);
 await phone(144);await move(144,0,2,oldTime);await move(144,2,10,at(2),'Accounts verified box');await event(144,'box_accounts_verified',at(2));
 await move(144,10,9,at(3),'Exported box returned for Recheck');await event(144,'box_returned_for_recheck',at(3),null,'Exported box returned for Recheck');
 await move(144,9,10,at(4),'Accounts verified box');await event(144,'box_accounts_verified',at(4));await event(144,'customer_rma_reexported',at(4));
 const batch=uuid(30000),internal=uuid(30001);
 await db.query("insert into receiving_batches values($1,'BATCH-2026-0199',342),($2,'INTERNAL-REPLACEMENT',7)",[batch,internal]);
 await db.query('insert into greenloop_private.srp_receipts values($1)',[internal]);
 const tag=async(n,which=batch,kind='company_refurbishment')=>db.query(
  "update jobs set ownership_type='company_owned',job_type=$1,receiving_batch_id=$2 where id=$3",[kind,which,j(n)]);
 const received=async(n,opts={})=>{
  const {time=at(8),withEvent=true,type='company_refurbishment',which=batch}=opts;
  await phone(n);await tag(n,which,type);await move(n,0,8,time,'Stock batch IMEI received');
  if(withEvent)await event(n,'stock_batch_imei_received',time);
 };
 for(let n=200;n<322;n++)await received(n);
 await received(322,{withEvent:false});
 await received(323,{type:'rma'});
 await received(324,{which:internal});
 await received(325);await event(325,'replacement_received',at(8));
 await tag(143); // legacy linked replacement has a generic intake movement
 await received(326,{time:'2026-11-30T19:59:59.999999Z'});
 await received(327,{time:'2026-12-01T20:00:00Z'});
 await received(328,{time:'2026-11-30T20:00:00Z'});
 await received(329,{time:'2026-12-01T19:59:59.999999Z'});
 // Duplicated representations and a re-scan on the same receiving job cannot add a unit.
 await event(200,'stock_batch_imei_received',at(8));
 await event(200,'stock_batch_imei_received',at(9));
 await db.query('update device_events set actor_id=$1 where job_id=$2 and event_type=$3',[uuid(6),j(201),'stock_batch_imei_received']);
 await db.query('update greenloop_private.lab_parts_holds set id=$1,held_by=$2,released_by=$2,release_request_id=$3 where job_id=$4',
  [uuid(70008),uuid(6),uuid(71008),j(8)]);
 const hold=async(n,key,held,released)=>{
  await db.query(`insert into greenloop_private.lab_parts_holds
   (device_id,job_id,held_at,released_at,id,held_by,released_by,release_request_id)
   values($1,$2,$3,$4,$5,$6,$7,$8)`,
   [d(n),j(n),held,released,uuid(key),uuid(6),released?uuid(6):null,released?uuid(key+1000):null]);
  await event(n,'lab_parts_hold_received',held);
  if(released)await event(n,'lab_parts_hold_issued',released);
 };
 for(const n of [400,401,402]){
  await phone(n);await move(n,0,4,'2026-11-30T18:00:00Z');
 }
 await hold(400,70400,oldTime,at(3)); // opened before the date filter
 await hold(400,70401,at(5),at(6)); // a real second visit
 await hold(401,70402,at(5),null); // still pending
 await hold(402,70403,at(18),at(20)); // exactly midnight UAE, release appears next day
 return {db,d,at};
}
const day='2026-12-01';
const pin=p=>({snapshot:p.snapshot,asOf:p.as_of});
async function readReport(db,{department=null,offset=0,snapshot=null,asOf=null,from=day,to=day+'T23:59',metric=null,reason=null,stock=null}={}){
 return (await db.query('select public.get_stock_movements_v2($1,$2,$3,$4,$5,$6,$7,$8,$9)v',
   [from,to,department,offset,asOf,snapshot,metric,reason,stock])).rows[0].v;
}
const marker=async db=>(await db.query('select public.get_stock_intake_parts_version()v')).rows[0].v;
const business=async db=>(await db.query(`select md5(concat_ws('|',
 (select jsonb_agg(to_jsonb(d) order by id) from devices d),
 (select jsonb_agg(to_jsonb(j) order by id) from jobs j),
 (select jsonb_agg(to_jsonb(h) order by id) from device_location_history h),
 (select jsonb_agg(to_jsonb(e) order by id) from device_events e),
 (select jsonb_agg(to_jsonb(p) order by id) from greenloop_private.lab_parts_holds p)))v`)).rows[0].v;
(async()=>{
 const evidence={};
 for(const [crlf,spaced] of [[false,false],[true,false],[true,true]]){
  const {db,d}=await setup(crlf,spaced);
  try{
   const before=await business(db);
   const old=(await db.query("select get_stock_movements_v1('2026-12-01','2026-12-01 23:59')v")).rows[0].v;
   const sql=crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);assert.equal(await marker(db),version);
   await db.exec(sql);assert.equal(await marker(db),version);
   const summary=await readReport(db);
   assert.equal(summary.version,'20261221-stock-movements-2');
   assert.equal(summary.ambiguous,0);
   assert.deepEqual(summary.totals,old.totals);
   assert.deepEqual(summary.stock_totals,{...old.stock_totals,new_stock_initial:125,parts_hold:4,parts_released:3});
   const newStock=[];
   for(const offset of [0,50,100]){
    const page=await readReport(db,{...pin(summary),stock:'new_stock_initial',offset});
    assert.equal(page.total,125);assert.equal(page.rows.length,offset===100?25:50);
    newStock.push(...page.rows);
   }
   const imei=n=>'3999'+String(n).padStart(11,'0');
   assert.equal(new Set(newStock.map(r=>r.id)).size,125);
   assert.equal(newStock.filter(x=>x.imei===imei(200)).length,1);
   assert(newStock.some(x=>x.imei===imei(322)));
   assert(newStock.some(x=>x.imei===imei(328)));assert(newStock.some(x=>x.imei===imei(329)));
   for(const n of [19,143,323,324,325,326,327])assert(!newStock.some(x=>x.imei===imei(n)),String(n));
   assert(newStock.every(x=>x.reference==='BATCH-2026-0199-(342)'&&x.from_stage==='new_stock'&&x.to_stage==='initial_qc'));
   assert.equal(newStock.find(x=>x.imei===imei(201)).actor,'Saved Action User');
   const intake=await readReport(db,{...pin(summary),department:'initial_qc',metric:'in',reason:'new_stock_initial'});
   assert.equal(intake.total,125);assert.equal(intake.breakdown.new_stock_initial,125);
   const laboratoryOut=await readReport(db,{...pin(summary),department:'laboratory',metric:'out',reason:'parts_hold'});
   assert.equal(laboratoryOut.total,4);assert(laboratoryOut.rows.every(r=>r.to_stage==='pending_for_parts'));
   const laboratoryIn=await readReport(db,{...pin(summary),department:'laboratory',metric:'in',reason:'parts_released'});
   assert.equal(laboratoryIn.total,3);assert(laboratoryIn.rows.every(r=>r.from_stage==='pending_for_parts'));
   const held=await readReport(db,{...pin(summary),stock:'parts_hold'}),released=await readReport(db,{...pin(summary),stock:'parts_released'});
   assert.equal(held.total,4);assert.equal(released.total,3);
   assert(held.rows.every(r=>r.actor==='Saved Action User'&&r.to_stage==='pending_for_parts'));
   assert.equal(released.rows.filter(r=>r.imei===imei(400)).length,2);
   assert(!released.rows.some(r=>r.imei===imei(401)));
   assert.equal((await readReport(db,{from:'2026-12-02',to:'2026-12-02T23:59',stock:'parts_released'})).total,1);
   assert.equal((await readReport(db,{from:day+'T23:59',to:day+'T23:59',stock:'new_stock_initial'})).total,1);
   assert.equal(await business(db),before);
   assert.equal((await db.query('select get_stock_movements_version() v')).rows[0].v,'20261221-stock-movements-1');
   evidence.summary=summary;evidence.balance={};evidence.stocks={};
   for(const [stock,count] of Object.entries(summary.stock_totals)){
    const first=await readReport(db,{...pin(summary),stock});
    evidence.stocks[stock]={...first,rows:stock==='new_stock_initial'?newStock:first.rows};
    assert.equal(first.total,count);
   }
   for(const department of Object.keys(summary.totals))for(const metric of ['closing','in','out']){
    const first=await readReport(db,{...pin(summary),department,metric});
    const rows=[...first.rows];
    for(let offset=50;offset<first.total;offset+=50)rows.push(...(await readReport(db,{...pin(summary),department,metric,offset})).rows);
    evidence.balance[department+':'+metric]={...first,rows};
   }
   evidence.empty=await readReport(db,{from:'2026-11-01',to:'2026-11-01T23:59'});
   await db.query('update devices set model=$1 where id=$2',['Changed Model',d(201)]);
   await assert.rejects(()=>readReport(db,{...pin(summary),stock:'new_stock_initial'}),/changed/);
   await db.exec('set role authenticated');await readReport(db);
   await assert.rejects(()=>db.exec("select * from greenloop_private.stock_intake_parts_facts(now(),now(),now())"),/permission denied/);
   for(const [key,value] of [['office','off'],['tv','on'],['view','off'],['report_lab_qc_handover','off'],['report_lab_qc_handover_search','off']]){
    await db.query('select set_config($1,$2,false)',['fixture.'+key,value]);await assert.rejects(()=>readReport(db),/denied/);
    if(key.endsWith('_search'))await readReport(db,{from:null,to:null});
    await db.query('select set_config($1,$2,false)',['fixture.'+key,key==='tv'?'off':'on']);
   }
   await db.exec('reset role;set role anon');assert.equal(await marker(db),version);
   await assert.rejects(()=>readReport(db),/permission denied/);await db.exec('reset role');
   await db.exec('begin;alter table greenloop_private.stock_intake_parts_installation disable row level security');
   assert.equal(await marker(db),null);await assert.rejects(()=>db.exec(sql),/differ/);
   await db.exec('rollback');assert.equal(await marker(db),version);
   console.log('PASS',spaced?'CRLF + varied whitespace in v1':crlf?'CRLF':'LF','125 exact ordinary intakes; four holds and three releases; UAE boundaries, job-link exclusions, mirrors, immutable history, balance reasons, 50-row snapshots and access');
  }finally{await db.close();}
 }
 for(const scenario of ['tampered parent','late failure']){
  const {db}=await setup();
  try{
   if(scenario==='tampered parent')await db.exec("update greenloop_private.stock_movements_installation set hash='broken'");
   const sql=scenario==='late failure'?migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Injected late failure';end;$$;"):migration;
   await assert.rejects(()=>db.exec(sql),/Verify the existing Stock Movements|Injected late failure/);await db.exec('rollback');
   assert.equal((await db.query("select to_regprocedure('public.get_stock_intake_parts_version()')v")).rows[0].v,null);
   assert.equal((await db.query("select to_regprocedure('greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)')v")).rows[0].v,null);
  }finally{await db.close();}
 }
 const output=process.env.STOCK_SQL_EVIDENCE||path.join(root,'work/intake-parts-handovers/sql-evidence.json');
 fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(evidence));
 console.log('PASS parent seal refusal and late rollback; no live operations');
})().catch(error=>{console.error(error.stack,error.where||'');process.exitCode=1;});
