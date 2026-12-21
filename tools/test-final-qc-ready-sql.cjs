'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),prior=p=>fs.readFileSync(path.join(source,p),'utf8');
const migration=read('supabase/migrations/20261221_434_final_qc_ready_handover.sql');
const version='20261221-final-qc-ready-handover-1',uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
async function setup(){
 const db=new PGlite();await db.exec(read('tools/fixtures/final-qc-ready-base.sql'));
 const rp=prior('supabase/migrations/20261104_244_report_section_access.sql');
 await db.exec(rp.slice(rp.indexOf('create or replace function greenloop_private.rp_require('),rp.indexOf('create or replace function greenloop_private.rp_dates(')));
 const hand=prior('supabase/migrations/20261217_421_department_handovers.sql');
 await db.exec(hand.slice(hand.indexOf('create or replace function greenloop_private.department_handover_route('),hand.indexOf('create or replace function public.get_department_handovers_v1(')));
 await db.exec(prior('supabase/migrations/20261217_422_handover_department_breakdown.sql'));
 await db.exec(prior('supabase/migrations/20261217_423_department_balance.sql'));
 for(const [n,code]of [[1,'FINAL-QC'],[2,'PRODUCTION'],[3,'INITIAL-QC'],[4,'LAB'],[5,'FRAME']])await db.query('insert into locations values($1,$2)',[uuid(n),code]);
 await db.query('insert into user_profiles values($1,$2)',[uuid(6),'Actual Transfer User']);
 async function phone(n,{from=1,to=2,time='2026-12-01T08:00:00.123456Z',inspection=true,event=null,grade='A',bh=91,unavailable=false,routed=false}={}){
  const d=uuid(1000+n),j=uuid(2000+n),m=uuid(3000+n);
  await db.query('insert into devices values($1,$2,null,null,$3,128,$4,null)on conflict do nothing',[d,'3999'+String(n).padStart(11,'0'),'Synthetic Model','Black']);
  await db.query("insert into jobs values($1,$2,'2026-11-01',null)on conflict do nothing",[j,d]);
  await db.query('insert into device_location_history values($1,$2,$3,$4,$5,$6,$7,$8)',[m,d,j,uuid(from),uuid(to),time,uuid(6),'Saved transfer']);
  if(inspection)await db.query('insert into final_qc_inspections values($1,$2,$3,$4,$5,$6,1,$7,$8,$9,null)',[uuid(4000+n),d,j,time,'pass',routed,grade,bh,unavailable]);
  if(event)await db.query('insert into device_events values($1,$2,$3,$4,$5,$6,$7)',[uuid(5000+n),d,j,time,event,{},uuid(6)]);
 }
 return {db,phone};
}
const call=async(db,extra={})=>(await db.query('select public.get_final_qc_ready_handovers_v1($1,$2,$3,$4,$5,$6)v',[
 extra.from===undefined?'2026-12-01T00:00':extra.from,extra.to===undefined?'2026-12-01T23:59':extra.to,extra.details||false,extra.offset||0,extra.as_of||null,extra.snapshot||null])).rows[0].v;
const marker=async db=>(await db.query('select public.get_final_qc_ready_handover_version()v')).rows[0].v;
const business=async db=>(await db.query("select md5(jsonb_build_object('moves',(select jsonb_agg(to_jsonb(t)order by id)from device_location_history t),'devices',(select jsonb_agg(to_jsonb(t)order by id)from devices t),'jobs',(select jsonb_agg(to_jsonb(t)order by id)from jobs t),'qc',(select jsonb_agg(to_jsonb(t)order by id)from final_qc_inspections t),'events',(select jsonb_agg(to_jsonb(t)order by id)from device_events t))::text)v")).rows[0].v;
(async()=>{
 for(const crlf of [false,true]){
  const {db,phone}=await setup();try{
   for(let i=1;i<=135;i++)await phone(i,{event:'final_qc_passed',bh:i===1?null:91,unavailable:i===1});
   await phone(140,{from:3,event:'initial_qc_direct_ready'});await phone(141,{from:5});
   await phone(142,{to:5});await phone(143,{time:'2026-12-01T19:59:59.999999Z'});
   await phone(144,{time:'2026-12-01T20:00:00Z'});await phone(145,{time:'2026-11-30T20:00:00Z'});
   await phone(146,{time:'2026-11-30T19:59:59Z'});await phone(147,{event:'initial_qc_direct_ready'});
   await phone(148,{inspection:false}); // historical movement still counts; absent final values remain absent
   await db.exec("insert into device_location_history select '00000000-0000-0000-0000-000000009001',device_id,job_id,from_location_id,to_location_id,'2026-12-01T09:00:00Z',moved_by,movement_reason from device_location_history where id='"+uuid(3001)+"'");
   // Later saved QC grade on this job must never overwrite an earlier transfer's detail.
   await db.exec("insert into final_qc_inspections select '00000000-0000-0000-0000-000000009002',device_id,job_id,'2026-12-02',result,false,2,'D',50,false,null from final_qc_inspections where id='"+uuid(4002)+"'");
   const oldCards=await db.query("select get_department_handovers_v1('2026-12-01','2026-12-01 23:59')v");
   const before=await business(db),sql=crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);assert.equal(await marker(db),version);await db.exec(sql);assert.equal(await marker(db),version);
   assert.deepEqual(await db.query("select get_department_handovers_v1('2026-12-01','2026-12-01 23:59')v" ).then(r=>r.rows[0].v.totals),oldCards.rows[0].v.totals);
   const summary=await call(db);assert.equal(summary.total,139);assert.equal(summary.rows.length,0);
   let all=[];for(const offset of [0,50,100]){
    const p=await call(db,{details:true,offset,as_of:summary.as_of,snapshot:summary.snapshot});all.push(...p.rows);assert.equal(p.rows.length,offset===100?39:50);
   }
   assert.equal(new Set(all.map(r=>r.id)).size,139);assert.equal(all.filter(r=>r.imei==='399900000000001').length,2);
   assert.equal(all.find(r=>r.id===uuid(3002)).final_grade,'A');assert.equal(all.find(r=>r.id===uuid(3148)).final_grade,null);
   assert.equal(all.find(r=>r.id===uuid(3001)).final_battery_health_unavailable,true);
   const filtered=await call(db,{from:'2026-12-01T23:59',to:'2026-12-01T23:59'});assert.equal(filtered.total,1);
   const zero=await call(db,{from:'2026-12-03',to:'2026-12-03T23:59',details:true});assert.equal(zero.total,0);assert.deepEqual(zero.rows,[]);
   assert.equal(await business(db),before,'Installer and readers never change business records');
   for(const opts of [{offset:1},{offset:50,details:true},{from:null},{from:'infinity',to:'infinity'},{from:'2026-12-04',to:'2026-12-01'}])await assert.rejects(()=>call(db,opts),/valid UAE/);
   // Membership changes with the same total still invalidate the viewed count/list.
   await db.query('update device_location_history set device_id=$1,job_id=$2 where id=$3',[uuid(1140),uuid(2140),uuid(3003)]);
   await assert.rejects(()=>call(db,{details:true,as_of:summary.as_of,snapshot:summary.snapshot}),/changed/);
   await db.query('update device_location_history set device_id=$1,job_id=$2 where id=$3',[uuid(1003),uuid(2003),uuid(3003)]);
   await db.exec('set role authenticated');
   const permitted=await call(db);assert.equal(permitted.total,139);
   for(const key of ['office','report_lab_qc_handover','view','report_lab_qc_handover_search']){
    await db.query('select set_config($1,$2,false)',['fixture.'+key,'off']);await assert.rejects(()=>call(db),/denied/);await db.query('select set_config($1,$2,false)',['fixture.'+key,'on']);
   }
   await db.exec("select set_config('fixture.report_lab_qc_handover_search','off',false)");assert.equal(typeof(await call(db,{from:null,to:null})).total,'number');
   await db.exec("select set_config('fixture.report_lab_qc_handover_search','on',false);select set_config('fixture.tv','on',false)");await assert.rejects(()=>call(db),/denied/);
   await db.exec("select set_config('fixture.tv','off',false)");
   await assert.rejects(()=>db.exec('select *from greenloop_private.final_qc_ready_handover_installation'),/permission denied/);
   await db.exec('reset role;set role anon');assert.equal(await marker(db),version);await assert.rejects(()=>call(db),/permission denied/);await db.exec('reset role');
   const evidence=process.env.READY_SQL_EVIDENCE||path.join(root,'work/final-qc-ready-tests/sql-evidence.json');fs.mkdirSync(path.dirname(evidence),{recursive:true});fs.writeFileSync(evidence,JSON.stringify({summary,rows:all,zero,filtered},null,2));
   console.log('PASS',crlf?'CRLF':'LF','actual new SQL plus existing 422/423 readers; repeat; 139 transfers; exact UAE boundaries; no mirrored duplicates; repeated visits; missing final fields; snapshot; 50-row paging; actual report guard/denial dependencies; unchanged business data');
  }finally{await db.close();}
 }
 for(const mutation of ['rules','late-failure']){
  const{db}=await setup();try{
   if(mutation==='rules')await db.exec("update greenloop_private.page_capability_installation set hash='broken'where identity='rules'");
   const before=await business(db);let sql=migration;
   if(mutation==='late-failure')sql=sql.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'SIMULATED LATE FAILURE';end;$$;");
   await assert.rejects(()=>db.exec(sql),/rules|SIMULATED/);await db.exec('rollback');
   assert.equal((await db.query("select to_regprocedure('public.get_final_qc_ready_handover_version()')v")).rows[0].v,null);assert.equal(await business(db),before);
   console.log('PASS atomic refusal/rollback',mutation);
  }finally{await db.close();}
 }
 {const{db}=await setup();try{
  await db.exec(migration);
  for(const sql of ["update greenloop_private.final_qc_ready_handover_installation set hash='broken'",'alter table greenloop_private.final_qc_ready_handover_installation disable row level security',
    'grant execute on function public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)to anon']){
   await db.exec('begin;'+sql);assert.equal(await marker(db),null);await assert.rejects(()=>db.exec(migration),/differs|differ/);await db.exec('rollback');assert.equal(await marker(db),version);
  }
  console.log('PASS receipt/permission/RLS tamper stops repeat installation');
 }finally{await db.close();}}
 console.log('PASS disposable PostgreSQL tests; existing Office/capability dependencies are reduced mocks, not a production database clone');
})().catch(e=>{console.error(e.stack,e.where||'');process.exitCode=1;});
