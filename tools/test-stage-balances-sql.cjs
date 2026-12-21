'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),prior=p=>fs.readFileSync(path.join(source,p),'utf8');
const migration=read('supabase/migrations/20261221_436_stage_balances.sql');
const version='20261221-stage-balances-1',uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
async function setup(){
 const db=new PGlite();await db.exec(read('tools/fixtures/stage-balances-base.sql'));
 const rp=prior('supabase/migrations/20261104_244_report_section_access.sql');
 await db.exec(rp.slice(rp.indexOf('create or replace function greenloop_private.rp_require('),rp.indexOf('create or replace function greenloop_private.rp_dates(')));
 const hand=prior('supabase/migrations/20261217_421_department_handovers.sql');
 await db.exec(hand.slice(hand.indexOf('create or replace function greenloop_private.department_handover_route('),hand.indexOf('create or replace function public.get_department_handovers_v1(')));
 await db.exec(prior('supabase/migrations/20261217_422_handover_department_breakdown.sql'));
 await db.exec(prior('supabase/migrations/20261217_423_department_balance.sql'));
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
 await db.query("insert into greenloop_private.chaman_events values($1,$2,$3,1,'send'),($1,$2,$4,2,'company_receive')",[line,d(5),at(1),at(2)]);
 await move(5,2,3,at(6),'Ready Stock rework to Lab & Glass Issuance');await event(5,'ready_stock_rework_started',at(6),'issuance');
 await move(6,0,2,oldTime);await move(6,2,10,at(3));await event(6,'box_accounts_verified',at(3));
 await move(6,10,9,at(4),'Exported box returned for Recheck');await event(6,'box_returned_for_recheck',at(4),null,'Exported box returned for Recheck');
 await db.query('insert into stock_out_records values($1,$2)',[j(6),at(5)]);await event(6,'stock_out_completed',at(5));
 await move(7,0,3,'2026-11-30T18:00:00Z');await event(7,'initial_qc_saved',oldTime);
 await db.query('insert into greenloop_private.workflow_reopened_qc values($1,$2,$3,$4)',[d(7),j(7),at(1),{receipt:{}}]);
 await event(7,'initial_qc_resaved',at(5));
 await move(8,0,4,oldTime);
 await db.query('insert into greenloop_private.lab_parts_holds(device_id,held_at,released_at,job_id) values($1,$2,$3,$4)',[d(8),at(1),at(2),j(8)]);
 await move(8,4,1,at(3));
 await move(9,0,5,oldTime);await move(9,5,1,at(3));await move(9,1,2,at(4));
 await move(10,0,2,oldTime);
 await db.query("insert into supplier_returns values($1,$2,$3,'cancelled',$4,null)",[d(10),j(10),at(1),at(3)]);
 await move(11,0,3,oldTime);await move(11,3,1,at(8));await move(11,1,5,at(8)); // automatic routing is one effective transfer
 await move(12,0,2,oldTime);await move(12,2,9,at(3)); // still in stock waiting for Accounts
 await move(13,0,2,oldTime);
 await db.query('insert into export_boxes values($1,$2)',[uuid(9013),at(5)]);
 await db.query("insert into greenloop_private.box_workflow values($1,'legacy')",[uuid(9013)]);
 await db.query('insert into export_box_items values($1,$2,$3,$4)',[uuid(9013),j(13),d(13),at(4)]);
 for(let n=20;n<143;n++){
  await phone(n);await move(n,0,2,oldTime);
 }
 return {db,move,at,d,j};
}
const day='2026-12-01';
async function readReport(db,{department=null,offset=0,snapshot=null,asOf=null,from=day,to=day+'T23:59'}={}){
 return (await db.query('select public.get_department_balance_v2($1,$2,$3,$4,$5,$6)v',[from,to,department,offset,asOf,snapshot])).rows[0].v;
}
const argsFor=(p,department,offset=0)=>({department,offset,snapshot:p.snapshot,asOf:p.as_of});
const marker=async db=>(await db.query('select public.get_stage_balances_version()v')).rows[0].v;
const records=async db=>(await db.query(`select md5(concat(
  (select jsonb_agg(to_jsonb(m) order by id)::text from device_location_history m),
  (select jsonb_agg(to_jsonb(e) order by id)::text from device_events e),
  (select jsonb_agg(to_jsonb(j) order by id)::text from jobs j),
  (select jsonb_agg(to_jsonb(d) order by id)::text from devices d))) v`)).rows[0].v;
const totals=(opening,incoming,out,closing)=>({opening,in:incoming,out,closing});
(async()=>{
 const evidence={};
 for(const crlf of [false,true]){
  const {db,move,at,d}=await setup();try{
   const before=await records(db);
   const oldBefore=(await db.query("select get_department_balance_v1('2026-12-01','2026-12-01 23:59')v")).rows[0].v.totals;
   const sql=crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);assert.equal(await marker(db),version);
   await db.exec(sql);assert.equal(await marker(db),version);
   const p=await readReport(db);
   assert.equal(p.ambiguous,0);assert.equal(p.rows.length,0);
   assert.deepEqual(p.totals,{
    initial_qc:totals(3,2,4,1),issuance:totals(2,3,3,2),laboratory:totals(1,2,2,1),
    b_dept:totals(1,1,1,1),last_qc:totals(0,2,1,1),ready_stock:totals(128,6,7,127)
   });
   evidence.summary=p;evidence.rows={};
   for(const [key,count] of Object.entries(p.totals)){
    const list=[];
    for(let offset=0;offset<count.closing;offset+=50){
     const r=await readReport(db,argsFor(p,key,offset));
     assert.equal(r.total,count.closing);assert.equal(r.rows.length,Math.min(50,r.total-offset));list.push(...r.rows);
    }
    assert.equal(new Set(list.map(r=>r.id)).size,count.closing);evidence.rows[key]=list;
   }
   assert.deepEqual(evidence.rows.initial_qc.map(r=>r.id),[d(2)]);
   assert.deepEqual(evidence.rows.issuance.map(r=>r.id),[d(7),d(5)]);
   assert(evidence.rows.ready_stock.some(r=>r.id===d(12)));
   assert(!evidence.rows.ready_stock.some(r=>[4,5,6,13].some(n=>r.id===d(n))));
   const early=await readReport(db,{to:day+'T06:00'});
   assert( (await readReport(db,{...argsFor(early,'ready_stock'),to:day+'T06:00'})).totals.ready_stock.closing > p.totals.ready_stock.closing );
   assert.deepEqual((await db.query("select get_department_balance_v1('2026-12-01','2026-12-01 23:59')v")).rows[0].v.totals,oldBefore);
   assert.equal(await records(db),before);
   evidence.zero=await readReport(db,{from:'2026-11-01',to:'2026-11-01T23:59'});
   assert(Object.values(evidence.zero.totals).every(r=>Object.values(r).every(n=>n===0)));
   await db.query("update devices set imei_1='399900000001234' where id=$1",[d(20)]);
   await assert.rejects(()=>readReport(db,argsFor(p,'ready_stock')),/changed/);
   await move(1,4,5,at(9));await move(1,4,1,at(9)); // conflicting same-time arrivals
   assert.equal((await readReport(db)).ambiguous,1);
   for(const invalid of [{offset:1},{offset:50,department:'ready_stock'},{department:'elsewhere'},{from:'infinity'},{to:null}])
    await assert.rejects(()=>readReport(db,invalid),/valid UAE/);
   await db.exec('set role authenticated');await readReport(db);
   for(const [key,value] of [['office','off'],['tv','on'],['view','off'],['report_lab_qc_handover','off'],['report_lab_qc_handover_search','off']]){
    await db.query('select set_config($1,$2,false)',['fixture.'+key,value]);await assert.rejects(()=>readReport(db),/denied/);
    if(key.endsWith('_search'))await readReport(db,{from:null,to:null});
    await db.query('select set_config($1,$2,false)',['fixture.'+key,key==='tv'?'off':'on']);
   }
   await db.exec('reset role;set role anon');assert.equal(await marker(db),version);await assert.rejects(()=>readReport(db),/permission denied/);
   await db.exec('reset role;begin;alter table greenloop_private.stage_balances_installation disable row level security');
   assert.equal(await marker(db),null);await assert.rejects(()=>db.exec(sql),/differ/);
   await db.exec('rollback');assert.equal(await marker(db),version);
   console.log('PASS',crlf?'CRLF':'LF','all six reconciled balances; issuance save/Move Back; direct routing; export, stock out, recheck, Chaman and returns; 50-row snapshots; permissions; legacy reader and business data preserved');
  }finally{await db.close();}
 }
 const {db}=await setup();
 try{
  const sql=migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Injected late failure';end;$$;");
  await assert.rejects(()=>db.exec(sql),/Injected late failure/);await db.exec('rollback');
  assert.equal((await db.query("select to_regprocedure('public.get_stage_balances_version()')v")).rows[0].v,null);
  assert.equal((await db.query("select count(*)::int n from greenloop_private.capability_rpc_rules where rpc_name='get_department_balance_v2'")).rows[0].n,0);
 }finally{await db.close();}
 const output=process.env.BALANCE_SQL_EVIDENCE||path.join(root,'work/stage-balances/sql-evidence.json');
 fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(evidence));
 console.log('PASS late installation rollback, no live operations');
})().catch(error=>{console.error(error.stack,error.where||'');process.exitCode=1;});
