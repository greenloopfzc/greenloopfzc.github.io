'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),prior=p=>fs.readFileSync(path.join(source,p),'utf8');
const migration=read('supabase/migrations/20261221_435_workflow_handovers.sql');
const version='20261221-workflow-handovers-1',uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
async function setup(){
 const db=new PGlite();await db.exec(read('tools/fixtures/workflow-handovers-base.sql'));
 const rp=prior('supabase/migrations/20261104_244_report_section_access.sql');
 await db.exec(rp.slice(rp.indexOf('create or replace function greenloop_private.rp_require('),rp.indexOf('create or replace function greenloop_private.rp_dates(')));
 const hand=prior('supabase/migrations/20261217_421_department_handovers.sql');
 await db.exec(hand.slice(hand.indexOf('create or replace function greenloop_private.department_handover_route('),hand.indexOf('create or replace function public.get_department_handovers_v1(')));
 await db.exec(prior('supabase/migrations/20261217_422_handover_department_breakdown.sql'));
 await db.exec(prior('supabase/migrations/20261217_423_department_balance.sql'));
 for(const [n,code]of [[1,'FINAL-QC'],[2,'PRODUCTION'],[3,'INITIAL-QC'],[4,'LAB'],[5,'FRAME'],[7,'GLASS'],[8,'RECEIVING']])await db.query('insert into locations values($1,$2)',[uuid(n),code]);
 await db.query('insert into user_profiles values($1,$2)',[uuid(6),'Actual Transfer User']);
 async function phone(n,{from=1,to=2,time='2026-12-01T08:00:00.123456Z',inspection=true,event=null,grade='A',bh=91,unavailable=false,routed=false,result='pass',destination=null,reason='Saved transfer'}={}){
  const d=uuid(1000+n),j=uuid(2000+n),m=uuid(3000+n);
  await db.query('insert into devices values($1,$2,null,null,$3,128,$4,null)on conflict do nothing',[d,'3999'+String(n).padStart(11,'0'),'Synthetic Model','Black']);
  await db.query("insert into jobs values($1,$2,'2026-11-01',null)on conflict do nothing",[j,d]);
  await db.query('insert into device_location_history values($1,$2,$3,$4,$5,$6,$7,$8)',[m,d,j,uuid(from),uuid(to),time,uuid(6),reason]);
  if(inspection)await db.query('insert into final_qc_inspections values($1,$2,$3,$4,$5,$6,1,$7,$8,$9,null)',[uuid(4000+n),d,j,time,result,routed,grade,bh,unavailable]);
  if(event)await db.query('insert into device_events values($1,$2,$3,$4,$5,$6,$7)',[uuid(5000+n),d,j,time,event,{destination},uuid(6)]);
 }
 return {db,phone};
}
const day='2026-12-01';
async function readReport(db,{scope=null,offset=0,snapshot=null,asOf=null,from=day,to=day+'T23:59'}={}){
 return (await db.query('select public.get_workflow_handovers_v1($1,$2,$3,$4,$5,$6)v',[from,to,scope,offset,asOf,snapshot])).rows[0].v;
}
const marker=async db=>(await db.query('select public.get_workflow_handovers_version()v')).rows[0].v;
const argsFor = (p,scope,offset=0) => ({scope,offset,snapshot:p.snapshot,asOf:p.as_of});
const evidence={};
(async()=>{
 for(const crlf of [false,true]){
  const {db,phone}=await setup();
  try{
   const saved='initial_qc_saved', issued='initial_qc_issued', rework='ready_stock_rework_started';
   for(let n=1;n<=121;n++)await phone(n,{from:3,to:4,inspection:false,event:issued,destination:'lab_glass'});
   await phone(122,{from:3,to:4,inspection:false}); // legacy direct Initial QC -> Lab
   await phone(123,{from:3,to:3,inspection:false,event:saved});
   await phone(124,{from:3,to:3,inspection:false,event:'initial_qc_resaved'});
   await phone(125,{from:3,to:2,inspection:false,event:'initial_qc_direct_ready'});
   await phone(126,{from:3,to:2,inspection:false,event:issued,destination:'ready_stock',reason:'Initial QC - no work required - directly to Ready Stock'});
   await phone(127,{from:1,to:5,inspection:true,event:'initial_qc_direct_to_frame',routed:true});
   await phone(128,{from:1,to:5,inspection:true,event:issued,destination:'b_dept',routed:true});
   await phone(129,{from:4,to:1,inspection:false});
   await phone(130,{from:5,to:1,inspection:false});
   await phone(131,{from:1,to:7,result:'fail'});
   await phone(132,{from:1,to:5,routed:true});
   await phone(133,{from:1,to:2,grade:'A',bh:99});
   await phone(134,{from:1,to:2,bh:null,unavailable:true});
   await phone(135,{from:2,to:3,inspection:false,event:rework,destination:'issuance'});
   await phone(136,{from:2,to:3,inspection:false,event:rework,destination:'initial_qc'});
   await phone(137,{from:2,to:1,inspection:false,event:rework,destination:'final_qc'});
   await phone(138,{from:2,to:4,inspection:false});
   await phone(139,{from:2,to:5,inspection:false});
   await phone(140,{from:5,to:2,inspection:false}); // direct B-DEPT release is outside the six cards
   await phone(141,{from:8,to:3,inspection:false}); // receiving intake is not a transfer
   await phone(142,{from:3,to:4,inspection:false,event:issued,destination:'lab_glass',time:'2026-11-30T19:59:59.999999Z'});
   await phone(143,{from:3,to:4,inspection:false,event:issued,destination:'lab_glass',time:'2026-11-30T20:00:00Z'});
   await phone(144,{from:3,to:4,inspection:false,event:issued,destination:'lab_glass',time:'2026-12-01T19:59:59.999999Z'});
   await phone(145,{from:3,to:4,inspection:false,event:issued,destination:'lab_glass',time:'2026-12-01T20:00:00Z'});
   await phone(146,{from:3,to:3,inspection:false}); // unrelated movement
   await db.query('insert into device_events select $1,device_id,job_id,created_at,$2,$3,actor_id from device_events where id=$4',
    [uuid(7000),saved,{},uuid(5125)]);
   await db.query("insert into device_location_history select $1,device_id,job_id,$2,$3,moved_at,moved_by,'Automatic routing' from device_location_history where id=$4",
    [uuid(7001),uuid(3),uuid(1),uuid(3128)]);
   await db.query("insert into device_location_history select $1,device_id,job_id,from_location_id,to_location_id,moved_at+interval '1 microsecond',moved_by,movement_reason from device_location_history where id=$2",
    [uuid(7002),uuid(3133)]);
   const originalLedger=(await db.query('select count(*)::int tally from device_location_history')).rows[0].tally;
   const beforeOld=(await db.query("select get_department_handovers_v1('2026-12-01','2026-12-01 23:59')v")).rows[0].v.totals;
   const sql=crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);assert.equal(await marker(db),version);
   await db.exec(sql);assert.equal(await marker(db),version);
   const p=await readReport(db);
   assert.deepEqual(p.totals,{
    'initial:issuance':2,'initial:laboratory':1,'initial:b_dept':1,'initial:ready_stock':1,
    'issuance:laboratory':123,'issuance:b_dept':1,'issuance:ready_stock':1,
    'to_qc:laboratory':1,'to_qc:b_dept':1,'from_qc:laboratory':1,'from_qc:b_dept':1,
    qc_ready:3,'rework:initial_qc':1,'rework:issuance':1,'rework:final_qc':1,'rework:laboratory':1,'rework:b_dept':1
   });
   assert.equal(p.rows.length,0);
   evidence.summary=p;evidence.lists={};
   for(const [scope,count] of [['initial',5],['issuance',125],['to_qc',2],['from_qc',2],['qc_ready',3],['rework',5],['issuance:laboratory',123]]){
    const rows=[];
    for(let offset=0;offset<count;offset+=50){
     const page=await readReport(db,argsFor(p,scope,offset));assert.equal(page.total,count);
     assert.equal(page.rows.length,Math.min(50,count-offset));rows.push(...page.rows);
    }
    assert.equal(new Set(rows.map(x=>x.id)).size,count);
    evidence.lists[scope]=rows;
   }
   const ready=evidence.lists.qc_ready;
   assert.equal(ready.filter(r=>r.imei==='399900000000133').length,2);
   assert.equal(ready.find(r=>r.id==='movement:'+uuid(3133)).final_battery_health,99);
   assert.equal(ready.find(r=>r.id==='movement:'+uuid(3134)).final_battery_health_unavailable,true);
   assert(ready.every(r=>r.sent_by==='Actual Transfer User'));
   assert.equal(evidence.lists.issuance[0].id,'movement:'+uuid(3144));
   const lastMinute=await readReport(db,{from:day+'T23:59',to:day+'T23:59',scope:'issuance'});
   assert.equal(lastMinute.total,1);
   evidence.empty=await readReport(db,{from:'2026-12-03',to:'2026-12-03T23:59'});
   assert(Object.values(evidence.empty.totals).every(n=>n===0));
   const older=(await db.query("select get_department_handovers_v1('2026-12-01','2026-12-01 23:59')v")).rows[0].v;
   assert.deepEqual(older.totals,beforeOld);
   assert.equal((await db.query('select count(*)::int tally from device_location_history')).rows[0].tally,originalLedger);
   await db.query('update device_location_history set moved_by=null where id=$1',[uuid(3129)]);
   await assert.rejects(()=>readReport(db,argsFor(p,'issuance')),/Transfers changed/);
   for(const options of [{offset:1},{offset:50,scope:'issuance'},{scope:'unexpected'},{from:'infinity'},{to:null}])
    await assert.rejects(()=>readReport(db,options),/valid UAE/);
   await db.exec('set role authenticated');assert.equal(typeof (await readReport(db)).totals.qc_ready,'number');
   for(const [key,value] of [['office','off'],['tv','on'],['view','off'],['report_lab_qc_handover','off'],['report_lab_qc_handover_search','off']]){
    await db.query('select set_config($1,$2,false)',['fixture.'+key,value]);
    await assert.rejects(()=>readReport(db),/denied/);
    if(key.endsWith('_search'))await readReport(db,{from:null,to:null});
    await db.query('select set_config($1,$2,false)',['fixture.'+key,key==='tv'?'off':'on']);
   }
   await db.exec('reset role;set role anon');assert.equal(await marker(db),version);
   await assert.rejects(()=>readReport(db),/permission denied/);
   await db.exec('reset role');
   await db.exec('begin;alter table greenloop_private.workflow_handovers_installation disable row level security');
   assert.equal(await marker(db),null);await assert.rejects(()=>db.exec(sql),/differ/);
   await db.exec('rollback');assert.equal(await marker(db),version);
   console.log('PASS',crlf?'CRLF':'LF','six cards, all 17 routes, 50-row paging, actual SQL permissions, exact UAE boundaries, prior API and ledger preserved, repeat/tamper');
  }finally {await db.close();}
 }
 const {db}=await setup();
 try{
  const sql=migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Injected late failure';end;$$;");
  await assert.rejects(()=>db.exec(sql),/Injected late failure/);await db.exec('rollback');
  assert.equal((await db.query("select to_regprocedure('public.get_workflow_handovers_version()')v")).rows[0].v,null);
  assert.equal((await db.query("select count(*)::int n from greenloop_private.capability_rpc_rules where rpc_name='get_workflow_handovers_v1'")).rows[0].n,0);
 }finally{await db.close();}
 const evidencePath=process.env.WORKFLOW_EVIDENCE||path.join(root,'work/workflow-handovers/sql-evidence.json');
 fs.mkdirSync(path.dirname(evidencePath),{recursive:true});fs.writeFileSync(evidencePath,JSON.stringify(evidence));
 console.log('PASS atomic late rollback and fixture evidence');
})().catch(error=>{console.error(error.stack,error.where||'');process.exitCode=1;});
