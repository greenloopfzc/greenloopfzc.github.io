'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const {PGlite} = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const root = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root,p),'utf8');
const migration = read('supabase/migrations/20261218_433_imei_search_pending_for_parts.sql');
const baseMigration = read('supabase/migrations/20261109_267_imei_activity_journey.sql');
const expected = '20261220-imei-search-parts-hold-1';
const device='00000000-0000-0000-0000-000000000001',job='00000000-0000-0000-0000-000000000011',oldJob='00000000-0000-0000-0000-000000000012';
const primary='399900000000001',secondary='399900000000002';

async function create({crlf=false,spacing=false,searchPath=false}={}) {
  const db=new PGlite();
  await db.exec(read('tools/fixtures/imei-parts-hold-base.sql'));
  await db.exec(crlf?baseMigration.replace(/\r?\n/g,'\r\n'):baseMigration);
  let ddl=(await db.query("select pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure)s")).rows[0].s;
  // Same final-render boundary patched by SQL296; the custody helper is mocked.
  ddl=ddl.replace("return jsonb_set(data,'{rows}',output)||jsonb_build_object('activity_presentation_version','20261109-imei-activity-1');",
    "return greenloop_private.chaman_journey(jsonb_set(data,'{rows}',output)||jsonb_build_object('activity_presentation_version','20261109-imei-activity-1'),p_imei);");
  if(spacing)ddl=ddl.replace('select *into latest from public.jobs','select  * into  latest\n from public . jobs');
  await db.exec(ddl);
  await db.exec("update greenloop_private.imei_activity_installation set hash=md5(pg_get_functiondef(to_regprocedure(identity)));"+
    "update greenloop_private.office_routines set original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)));"+
    "insert into greenloop_private.capability_routines select *from greenloop_private.office_routines;"+
    "insert into greenloop_private.imei_qc_corrections_installation select 'greenloop_private.ia_read(text)',md5(pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure));"+
    "insert into greenloop_private.chaman_flow_installation select *from greenloop_private.imei_qc_corrections_installation;"+
    "insert into greenloop_private.additional_reader_installation select *from greenloop_private.imei_qc_corrections_installation;");
  await db.query("insert into devices values($1,$2,$3,null,87,'A','laboratory_in_progress','Laboratory')",[device,primary,secondary]);
  await db.query("insert into jobs values($1,$2,null,'2026-12-20','2026-12-20','laboratory_in_progress','B','CURRENT',null),($3,$2,null,'2026-12-01','2026-12-01','laboratory_in_progress','C','OLD',null)",[job,device,oldJob]);
  if(searchPath)await db.exec('set search_path=greenloop_private,public,pg_catalog');
  return db;
}
const version=async db=>(await db.query('select public.get_imei_search_parts_hold_version()v')).rows[0].v;
const history=async(db,imei=primary)=>(await db.query('select public.get_imei_activity_journey_v1($1)v',[imei])).rows[0].v;
const stage=async(db,imei)=>(await history(db,imei)).device.current_stage;
const snapshot=async db=>(await db.query("select "+
 "(select md5(coalesce(jsonb_agg(to_jsonb(d)order by id)::text,''))from devices d) devices,"+
 "(select md5(coalesce(jsonb_agg(to_jsonb(j)order by id)::text,''))from jobs j) jobs,"+
 "(select md5(coalesce(jsonb_agg(to_jsonb(h)order by device_id,job_id)::text,''))from greenloop_private.lab_parts_holds h) holds")).rows;

(async()=>{
 const scenarios=[];
 for(const options of [{},{crlf:true},{spacing:true},{searchPath:true}]){
  const db=await create(options);
  try{
   await db.query('insert into greenloop_private.lab_parts_holds values($1,$2,null)',[device,job]);
   const before=await snapshot(db),original=await history(db);
   const sql=options.crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);
   assert.equal(await version(db),expected);
   assert.equal(await stage(db),'Pending for Parts');assert.equal(await stage(db,secondary),'Pending for Parts');
   const heldPayload=await history(db);
   assert.deepEqual((await history(db)).rows,original.rows);
   assert.equal((await history(db)).device.initial_battery_health,original.device.initial_battery_health);
   assert.deepEqual(await snapshot(db),before,'Installation/reads do not change business rows');
   await db.exec(sql);assert.equal(await version(db),expected,'Repeat installation is verified');
   for(const status of ['laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress']){
    await db.query('update jobs set current_status=$1 where id=$2',[status,job]);assert.equal(await stage(db),'Pending for Parts');
   }
   for(const status of ['final_qc_pending','frame_pending','production_pending','returned_to_supplier']){
    await db.query('update jobs set current_status=$1 where id=$2',[status,job]);assert.equal(await stage(db),'Laboratory');
   }
   await db.query("update jobs set current_status='laboratory_in_progress'where id=$1",[job]);
   await db.exec('update greenloop_private.lab_parts_holds set released_at=now()');assert.equal(await stage(db),'Laboratory');
   const releasedPayload=await history(db);
   await db.query('update greenloop_private.lab_parts_holds set job_id=$1,released_at=null',[oldJob]);assert.equal(await stage(db),'Laboratory');
   await db.query('update greenloop_private.lab_parts_holds set job_id=$1',[job]);
   await db.query('update greenloop_private.lab_parts_holds set device_id=$1',['00000000-0000-0000-0000-000000000099']);assert.equal(await stage(db),'Laboratory');
   await db.query('update greenloop_private.lab_parts_holds set device_id=$1',[device]);
   for(const custody of ['Chaman Shop — awaiting receipt','Chaman Shop — received','Chaman return — awaiting Greenloop receipt']){
    await db.query("select set_config('fixture.chaman_stage',$1,false)",[custody]);assert.equal(await stage(db),custody);
   }
   await db.exec("select set_config('fixture.chaman_stage','',false);set role authenticated;");
   assert.equal(await stage(db),'Pending for Parts','IMEI view works without Laboratory entry access');
   for(const setting of ['fixture.office','fixture.imei_view']){
    await db.query('select set_config($1,$2,false)',[setting,'off']);await assert.rejects(()=>history(db),/denied/);
    await db.query('select set_config($1,$2,false)',[setting,'on']);
   }
   await assert.rejects(()=>db.exec('select *from greenloop_private.imei_search_parts_hold_installation'),/permission denied/);
   await assert.rejects(()=>db.exec("select greenloop_private.ia_read('399900000000001')"),/permission denied/);
   await db.exec('reset role;set role anon;');assert.equal(await version(db),expected);
   await assert.rejects(()=>history(db),/permission denied/);await db.exec('reset role;');
   assert.equal((await history(db,'999999999999999')).found,false);
   scenarios.push({options,held:heldPayload,released:releasedPayload});
   console.log('PASS',JSON.stringify(options),'actual reader/installer, repeat, IMEI2, current/previous/released holds, four Lab statuses, other stages, custody, unchanged history/data and permissions');
  }finally{await db.close();}
 }
 // Installation failure is tested without an outer transaction.
 for(const mutation of ['receipt','anchor','extra-receipt','capability','ambiguous','disconnected','late-failure']){
  const db=await create();
  try{
   if(mutation==='receipt')await db.exec("update greenloop_private.imei_activity_installation set hash=repeat('0',32)where identity='greenloop_private.ia_read(text)'");
   if(mutation==='extra-receipt')await db.exec("update greenloop_private.additional_reader_installation set hash=repeat('0',32)");
   if(mutation==='capability')await db.exec("update greenloop_private.capability_routines set original_hash=repeat('0',32)");
   if(mutation==='ambiguous')await db.exec("insert into greenloop_private.office_routines select 'public.get_imei_activity_journey_v1( text )',implementation,original_hash,wrapped_hash from greenloop_private.office_routines");
   if(mutation==='disconnected')await db.exec("update greenloop_private.office_routines set implementation='public.is_initial_qc_service(text)',original_hash=md5(pg_get_functiondef('public.is_initial_qc_service(text)'::regprocedure))");
   if(mutation==='anchor'){
    let ddl=(await db.query("select pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure)s")).rows[0].s;
    await db.exec(ddl.replace('order by received_at desc nulls last,created_at desc,id limit 1','order by created_at desc,id limit 1'));
    await db.exec("update greenloop_private.imei_activity_installation set hash=md5(pg_get_functiondef(to_regprocedure(identity)));update greenloop_private.office_routines set original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)));");
   }
   const before=(await db.query("select pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure)s")).rows[0].s;
   const sql=mutation==='late-failure'?migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'SIMULATED FINAL FAILURE';end;$$;"):migration;
   await assert.rejects(()=>db.exec(sql),/required|changed|differs|ambiguous|SIMULATED/);await db.exec('rollback');
   assert.equal((await db.query("select pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure)s")).rows[0].s,before);
   assert.equal((await db.query("select to_regclass('greenloop_private.imei_search_parts_hold_installation')v")).rows[0].v,null);
   console.log('PASS atomic refusal/rollback:',mutation);
  }finally{await db.close();}
 }
 {
  const db=await create();
  try{
   await db.exec(migration);
   for(const mutation of [
    'alter table greenloop_private.imei_search_parts_hold_installation disable row level security',
    'grant select on greenloop_private.imei_search_parts_hold_installation to anon',
    'grant execute on function public.get_imei_search_parts_hold_version()to public',
    "update greenloop_private.imei_search_parts_hold_installation set hash=repeat('0',32)where identity='greenloop_private.ia_read(text)'",
    "update greenloop_private.office_routines set original_hash=repeat('0',32)"
   ]){
    await db.exec('begin');await db.exec(mutation);assert.equal(await version(db),null);
    await assert.rejects(()=>db.exec(migration),/differs|required/);await db.exec('rollback');assert.equal(await version(db),expected);
   }
   await db.exec("create or replace function public.get_imei_search_parts_hold_version()returns text language sql stable security definer set search_path=pg_catalog as $$select '20261220-imei-search-parts-hold-1'::text$$");
   await assert.rejects(()=>db.exec(migration),/differs/);await db.exec('rollback');
   console.log('PASS receipt/registry/RLS/grant/verifier changes fail closed and are not silently repaired');
  }finally{await db.close();}
 }
 const evidence=process.env.IMEI_HOLD_EVIDENCE||path.join(root,'work/imei-parts-hold-tests/sql-evidence.json');
 fs.mkdirSync(path.dirname(evidence),{recursive:true});fs.writeFileSync(evidence,JSON.stringify(scenarios,null,2));
 console.log('PASS local PostgreSQL regression suite; no live Supabase changes');
})().catch(error=>{console.error(error.stack,error.where||'');process.exitCode=1;});
