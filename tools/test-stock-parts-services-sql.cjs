"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const sql=read("supabase/migrations/20261224_449_stock_parts_services.sql",root);
const previousInstallers=[
  "20261224_445_issuance_parts_services.sql","20261224_446_issuance_requirements_history.sql",
  "20261224_447_issuance_report_page_reads.sql","20261224_448_issuance_parts_services_summary.sql"
];
const readRPC=async(db,name,...args)=>(await db.query("select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") as data",args)).rows[0].data;
const id=(kind,n)=>"00000000-0000-0000-"+String(kind).padStart(4,"0")+"-"+String(n).padStart(12,"0");
const oldFixture=read("tools/test-issuance-work-report-sql.cjs");
function fixturePart(start,end){
 const from=oldFixture.indexOf(start),to=oldFixture.indexOf(end,from+start.length);
 assert(from>=0&&to>from);
 return oldFixture.slice(from+start.length,to);
}
function routine(source,start,end){
 const at=source.indexOf(start);
 assert(at>=0);
 const stop=source.indexOf(end,at);
 assert(stop>at);
 return source.slice(at,stop+end.length);
}
async function setup(db){
 await db.exec(fixturePart("async function setup(db){\n await db.exec(`","\x60);"));
 await db.exec(read("supabase/migrations/20261028_213_qc_work_options.sql").split("\n")
   .find(line=>line.startsWith("create or replace function public.is_initial_qc_service(")));
 const roles=read("supabase/migrations/20261104_244_report_section_access.sql");
 for(const name of ["rp_cap_allowed","rp_require"]){
   if(name==="rp_require")await db.exec(fixturePart("await db.exec(body(\"rp_cap_allowed\"));\n await db.exec(`","\x60);"));
   await db.exec(routine(roles,"create or replace function greenloop_private."+name+"(","$$;"));
 }
 await db.exec(fixturePart("await db.exec(body(\"rp_require\"));\n await db.exec(`","\x60);"));
 await db.exec(`
  alter table public.jobs add column received_at timestamptz,add column created_at timestamptz;
  alter table public.receiving_batches add column received_at timestamptz;
  alter table greenloop_private.srp_receipts add column quantity integer;
  update greenloop_private.srp_receipts set quantity=7;
  create table public.supplier_returns(id uuid,batch_id uuid,device_id uuid,job_id uuid,imei_1 text,status text,archived_at timestamptz);
  create table public.job_part_requests(id uuid primary key,job_id uuid,device_id uuid,part_name text,status text,
    quantity_requested integer,request_source text);
  create table public.part_issue_transactions(id uuid primary key,part_request_id uuid,quantity_issued integer,quantity_returned integer);
  create table public.lab_manual_part_installations(job_id uuid,device_id uuid,part_name text,quantity integer);
  create table greenloop_private.parts_flow_requests(request_id uuid primary key,order_id uuid);
  create table greenloop_private.parts_flow_audit(order_id uuid,action text);
  create table public.job_work_orders(id uuid primary key,job_id uuid,device_id uuid);
  create table public.job_work_order_steps(id uuid primary key,work_order_id uuid,department text);
  create table public.lab_service_reviews(job_id uuid,work_order_step_id uuid,service_name text,is_required boolean,reviewed_at timestamptz);
  create table greenloop_private.lab_only_services(job_id uuid,step_id uuid,names jsonb,saved_at timestamptz,completed_at timestamptz);
  create table greenloop_private.parts_flow_orders(id uuid,job_id uuid,device_id uuid,services jsonb,submitted_at timestamptz,completed_at timestamptz);
  create table greenloop_private.fixture_offsite(job_id uuid primary key);
  create function greenloop_private.company_job_available(p_job uuid)returns boolean language sql stable as
    $$select not exists(select 1 from greenloop_private.fixture_offsite where job_id=p_job)$$;
  create index on public.jobs(receiving_batch_id);
  create index on public.initial_qc_inspections(job_id,device_id);
  create index on public.initial_qc_part_requirements(inspection_id);
  create index on public.initial_qc_findings(inspection_id);
  create index on public.job_part_requests(job_id,device_id);
  create index on public.part_issue_transactions(part_request_id);
  create index on public.lab_service_reviews(job_id);
  create index on public.lab_manual_part_installations(job_id,device_id);
  create index on greenloop_private.lab_only_services(job_id);
  create index on greenloop_private.parts_flow_orders(job_id,device_id);
  insert into public.supplier_returns values
    (fixture_id(20,1),fixture_id(2,1),null,null,null,'returned',null),
    (fixture_id(20,2),fixture_id(2,1),null,null,null,'approved',null),
    (fixture_id(20,3),fixture_id(2,1),null,null,null,'returned',now());
  delete from greenloop_private.qc_saved_issuance where job_id in(fixture_id(4,3),fixture_id(4,4),fixture_id(4,5));
  delete from public.initial_qc_part_requirements where job_id in(fixture_id(4,3),fixture_id(4,4));
  delete from public.initial_qc_findings where inspection_id in(fixture_id(5,3),fixture_id(5,4));
  delete from public.initial_qc_inspections where job_id=fixture_id(4,3);
  update public.jobs set current_status='initial_qc_pending' where id=fixture_id(4,3);
  update public.jobs set current_status='production_pending' where id=fixture_id(4,4);
  insert into public.jobs select fixture_id(4,500),device_id,receiving_batch_id,supplier_id,'laboratory_pending',null,now(),now()
    from public.jobs where id=fixture_id(4,2);
  insert into public.job_part_requests values
    (fixture_id(7,1),fixture_id(4,1),fixture_id(3,1),' screen ','partially_issued',2,'initial_qc'),
    (fixture_id(7,2),fixture_id(4,5),fixture_id(3,5),'Glass','requested',2,'technician_additional'),
    (fixture_id(7,3),fixture_id(4,6),fixture_id(3,6),'Screen','cancelled',2,'initial_qc'),
    (fixture_id(7,4),fixture_id(4,500),fixture_id(3,2),'Diagnostic Battery','requested',1,'technician_additional');
  insert into public.part_issue_transactions values
    (fixture_id(8,1),fixture_id(7,1),1,0),
    (fixture_id(8,2),fixture_id(7,2),2,1);
  insert into greenloop_private.parts_flow_requests values(fixture_id(7,2),fixture_id(9,5));
  insert into greenloop_private.parts_flow_audit values(fixture_id(9,5),'final_qc_rework_ordered');
  insert into public.lab_manual_part_installations values(fixture_id(4,7),fixture_id(3,7),'Screen',2);
  insert into public.job_work_orders values(fixture_id(11,1),fixture_id(4,1),fixture_id(3,1)),
    (fixture_id(11,2),fixture_id(4,2),fixture_id(3,2)),(fixture_id(11,6),fixture_id(4,6),fixture_id(3,6));
  insert into public.job_work_order_steps values(fixture_id(12,1),fixture_id(11,1),'laboratory'),
    (fixture_id(12,2),fixture_id(11,2),'laboratory'),(fixture_id(12,6),fixture_id(11,6),'laboratory');
  insert into public.lab_service_reviews values
    (fixture_id(4,1),fixture_id(12,1),' polish ',true,now()),
    (fixture_id(4,2),fixture_id(12,2),'Only from Lab',true,now()),
    (fixture_id(4,6),fixture_id(12,6),'Polish',false,now());
  insert into greenloop_private.lab_only_services values(fixture_id(4,1),fixture_id(12,1),'["Polish"]',now(),now()),
    (fixture_id(4,5),fixture_id(12,1),'["Lab special"]',now(),null);
  insert into greenloop_private.parts_flow_orders values(fixture_id(9,5),fixture_id(4,5),fixture_id(3,5),
    '[{"name":"Confirmed service","status":"confirmed"}]',now(),null);
  insert into greenloop_private.fixture_offsite values(fixture_id(4,8));
 `);
 const stock=read("supabase/migrations/20261105_246_stock_consistency.sql");
 await db.exec(routine(stock,"create or replace function greenloop_private.sc_receipts()","$$;"));
 const normalizer=read("supabase/migrations/20261026_202_parts_simple.sql");
 await db.exec(routine(normalizer,"create or replace function greenloop_private.pp_key(","$$;"));
 for(const file of previousInstallers)await db.exec(read("supabase/migrations/"+file));
}
const full=["view","report_issuance_work","issuance_work_search","issuance_work_download"];
const cap=(db,values)=>db.query("select set_config('fixture.caps',$1,false)",[JSON.stringify(values)]);
async function test(windows){
 const db=new PGlite();
 try{
  await setup(db);
  const installer=windows?sql.replace(/\n/g,"\r\n"):sql;
  await assert.rejects(db.exec(installer.replace("commit;",()=>"do $$begin raise exception 'Late test failure'; end$$;")),/Late test failure/);
  await db.exec("rollback");
  assert.equal(await readRPC(db,"get_issuance_work_summary_version"),"20261224-issuance-work-summary-1");
  assert.equal((await db.query("select to_regprocedure('public.get_stock_parts_services_version()') is null as absent")).rows[0].absent,true);
  await db.exec(installer);
  await db.exec(windows?sql:sql.replace(/\n/g,"\r\n"));
  assert.equal(await readRPC(db,"get_stock_parts_services_version"),"20261224-stock-parts-services-1");
  const page=(...args)=>readRPC(db,"get_stock_parts_services_page_v1",...args);
  const exported=(...args)=>readRPC(db,"export_stock_parts_services_page_v1",...args);
  const catalogue=()=>readRPC(db,"get_stock_parts_services_catalog_v1");
  await cap(db,full);
  await db.exec("set role authenticated");
  const filter={batch_id:id(2,1)};
  const catalog=await catalogue();
  assert.equal(catalog.catalogue.batches.length,2);
  assert(!JSON.stringify(catalog).includes("Protected Supplier"));
  assert.equal(catalog.catalogue.batches[0].receipt_quantity,342);
  const first=await page(filter);
  assert.equal(first.total,90);
  assert.equal(first.totals.original_entered,88);
  assert.equal(first.totals.received,342);
  assert.equal(first.totals.replacement_phones,2);
  assert.equal(first.totals.imei_pending,252);
  assert.equal(first.totals.qc_pending,1);
  assert.equal(first.totals.no_work,1);
  assert.equal(first.rows.length,50);
  const all=await exported(filter,0,first.snapshot,false);
  assert.equal(new Set(all.rows.map(row=>row.imei||row.serial_number)).size,90);
  const wifi=all.rows.find(row=>row.serial_number==="WIFI-SERIAL");
  assert.deepEqual(wifi.parts.map(({required,issued,pending})=>({required,issued,pending})),[{required:2,issued:1,pending:1}]);
  assert.equal(wifi.services.length,1);
  assert.equal(wifi.services[0].completed,true);
  const rework=all.rows.find(row=>row.imei==="399800000000005");
  const glass=rework.parts.find(part=>part.name==="Glass");
  assert.equal(glass.issued,2);
  assert.equal(glass.returned,1);
  assert.match(glass.stages,/Last QC rework/);
  assert(rework.services.some(s=>s.name==="Lab special"&&s.pending));
  assert(rework.services.some(s=>s.name==="Confirmed service"&&s.released&&!s.pending));
  assert.equal(all.rows.find(row=>row.imei==="399800000000006").pending,false);
  assert.equal(all.rows.find(row=>row.imei==="399800000000008").pending,false);
  assert.equal(all.rows.find(row=>row.imei==="399800000000089").supplier_code,"SUP-06");
  assert.equal(all.rows.find(row=>row.imei==="399800000000089").receipt_quantity,342);
  assert.equal(all.rows.find(row=>row.imei==="399800000000002").parts.filter(part=>part.name==="Diagnostic Battery").length,1);
  const pending=await page(filter,0,first.snapshot,true);
  assert.equal(pending.total,first.totals.pending_issue);
  const completePending=await exported(filter,0,first.snapshot,true);
  assert.deepEqual(completePending.rows,all.rows.filter(row=>row.pending));
  assert.deepEqual((await page(filter,50,first.snapshot,false)).part_summary,first.part_summary);
  assert.deepEqual((await page(filter,50,first.snapshot,false)).service_summary,first.service_summary);
  const model=await page({...filter,model:"iPhone 13"});
  assert.equal(model.totals.imei_pending,null);
  assert(model.rows.every(row=>row.model==="iPhone 13"));
  await assert.rejects(page(filter,0,null,true),{code:"22023"});
  await cap(db,["view","report_issuance_work"]);
  await assert.rejects(catalogue(),{code:"42501"});
  await assert.rejects(page(filter),{code:"42501"});
  assert((await page({})).total>=90);
  await assert.rejects(exported({},0,first.snapshot,false),{code:"42501"});
  await cap(db,full);
  await db.exec("set fixture.office='locked'");
  await assert.rejects(page(filter),{code:"42501"});
  await db.exec("reset fixture.office; set fixture.names='on'");
  const named=await page(filter);
  assert(named.rows.every(row=>row.supplier_name==="Protected Supplier A"));
  await assert.rejects(exported(filter,0,first.snapshot,false),{code:"40001"});
  await db.exec("reset fixture.names;reset role");
  await db.exec("update initial_qc_part_requirements set quantity_required=5 where job_id=fixture_id(4,88)");
  await assert.rejects(page(filter,0,first.snapshot,true),{code:"40001"});
  assert.equal((await db.query("select has_function_privilege('anon','public.get_stock_parts_services_page_v1(jsonb,integer,text,boolean)','execute') ok")).rows[0].ok,false);
  if(!windows){
   await db.exec(`
    insert into public.receiving_batches select fixture_id(2,n),fixture_id(1,1),'BATCH-'||n,'INV-'||n,250,now() from generate_series(20,49)n;
    insert into public.devices select fixture_id(3,n),(399800000000000+n)::text,'iPhone 15',128,'Black',null,null from generate_series(1000,6999)n;
    insert into public.jobs select fixture_id(4,n),fixture_id(3,n),fixture_id(2,20+n%30),fixture_id(1,1),
      'laboratory_pending',null,now(),now() from generate_series(1000,6999)n;
    insert into public.initial_qc_inspections select fixture_id(5,n),fixture_id(4,n),fixture_id(3,n),now() from generate_series(1000,6999)n;
    insert into public.initial_qc_part_requirements select fixture_id(4,n),fixture_id(5,n),part,1,'identified'
      from generate_series(1000,6999)n cross join unnest(array['Screen','Housing (4G)','Diagnostic Battery']) part;
    insert into public.initial_qc_findings select fixture_id(5,n),'Polish',true from generate_series(1000,6999)n;
    analyze;
    set statement_timeout='3s';
   `);
   const start=performance.now(),big=await page({});
   assert.equal(big.total,6120);
   assert.equal(big.rows.length,50);
   const last=await exported({},6000,big.snapshot,false);
   assert.equal(last.rows.length,120);
   assert.deepEqual(last.part_summary,big.part_summary);
   console.log("PASS 6,120 phones, 33 receiving batches, 50-row UI and 500-row export pages in",Math.round(performance.now()-start),"ms");
  }
  console.log("PASS",windows?"CRLF":"LF","complete stock, unique IMEIs, issues/returns/services, clickable scope, locks and rollback");
 }finally{await db.close();}
}
(async()=>{for(const windows of [false,true])await test(windows);})().catch(error=>{console.error(error.message,error.code,error.position,error.where||error.stack);process.exitCode=1;});
