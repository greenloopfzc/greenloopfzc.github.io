"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const install=read("supabase/migrations/20261224_445_issuance_parts_services.sql");
const historyInstall=read("supabase/migrations/20261224_446_issuance_requirements_history.sql");
const pageInstall=read("supabase/migrations/20261224_447_issuance_report_page_reads.sql");
const summaryInstall=read("supabase/migrations/20261224_448_issuance_parts_services_summary.sql",root);
const roles=read("supabase/migrations/20261104_244_report_section_access.sql");
const body=(name)=>{
 const tail=roles.slice(roles.indexOf("create or replace function greenloop_private."+name+"("));
 return tail.slice(0,tail.indexOf("$$;",tail.indexOf("$$")+2)+3);
};
const rpc=async(db,name,...args)=>(await db.query("select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") result",args)).rows[0].result;

async function setup(db){
 await db.exec(`
  create role anon;
  create role authenticated;
  create schema greenloop_private;
  create table public.user_profiles(id uuid primary key,is_active boolean not null);
  create table public.roles(id integer primary key,role_key text);
  create table public.user_roles(user_id uuid,role_id integer);
  create table greenloop_private.user_page_capabilities(user_id uuid primary key,capabilities jsonb);
  create table greenloop_private.page_capability_catalog(page_key text primary key,capabilities jsonb);
  create table greenloop_private.page_capability_installation(identity text primary key,hash text);
  create table greenloop_private.report_access_sections(report_key text primary key,config jsonb);
  create table greenloop_private.report_access_dependencies(capability text primary key,required_views jsonb);
  create table greenloop_private.report_access_config_seal(singleton boolean primary key,sections_hash text,dependencies_hash text);
  create table greenloop_private.capability_rpc_rules(rpc_name text primary key,rule jsonb);
  insert into greenloop_private.page_capability_catalog values ('reports','[{"key":"view","write":false}]');
  insert into greenloop_private.page_capability_installation values ('catalog',''),('rules','');
  insert into greenloop_private.report_access_config_seal values(true,'','');
  insert into public.user_profiles values ('00000000-0000-0000-0000-000000000001',true);
  insert into roles values(1,'super_admin');
  insert into user_roles values ('00000000-0000-0000-0000-000000000001',1);
  create function public.get_rma_previous_reference_version() returns text language sql as $$select '20261223-rma-previous-reference-1'$$;
  create function greenloop_private.rmac_reports_ready() returns boolean language sql as $$select true$$;
  create function greenloop_private.damage_tv_only(uuid) returns boolean language sql as $$select false$$;
  create function public.get_my_partner_name_access() returns boolean language sql stable as
    $$select coalesce(current_setting('fixture.names',true)='on',false)$$;
  create function greenloop_private.user_capabilities(uuid) returns jsonb language sql stable as
    $$select coalesce((select capabilities from greenloop_private.user_page_capabilities where user_id=$1),'{"reports":["view"]}'::jsonb)$$;
  create function greenloop_private.require_office_network() returns void language plpgsql stable as $$begin
    if current_setting('fixture.office',true)='locked' then raise exception 'Office required' using errcode='42501'; end if; end$$;
  create table public.devices(id uuid primary key,imei_1 text,model text,storage_gb integer,color text,deleted_at timestamptz,serial_number text);
  create table public.jobs(id uuid primary key,device_id uuid,receiving_batch_id uuid,supplier_id uuid,current_status text,deleted_at timestamptz);
  create table public.initial_qc_inspections(id uuid primary key,job_id uuid,device_id uuid,inspected_at timestamptz);
  create table public.initial_qc_part_requirements(job_id uuid,inspection_id uuid,part_name text,quantity_required integer,status text);
  create table public.initial_qc_findings(inspection_id uuid,check_item text,issue_found boolean);
  create table public.receiving_batches(id uuid primary key,supplier_id uuid,batch_number text,invoice_number text,planned_quantity integer);
  create table public.suppliers(id uuid primary key,supplier_code text,company_name text);
  create table greenloop_private.qc_saved_issuance(job_id uuid primary key,device_id uuid,inspection_id uuid,state text,saved_at timestamptz);
  create table greenloop_private.srp_receipts(original_batch_id uuid,replacement_batch_id uuid);
  create table greenloop_private.qc_service_options(name text,initial_qc boolean);
  insert into greenloop_private.qc_service_options values('Diagnosis',true),('Lab-only service',false);
  create function fixture_id(kind integer,n integer) returns uuid language sql immutable as
    $$select ('00000000-0000-0000-'||lpad(kind::text,4,'0')||'-'||lpad(n::text,12,'0'))::uuid$$;
 `);
 const serviceSource=read("supabase/migrations/20261028_213_qc_work_options.sql");
 const classifier=serviceSource.split("\n").find(line=>line.startsWith("create or replace function public.is_initial_qc_service("));
 assert(classifier);
 await db.exec(classifier);
 await db.exec(body("rp_cap_allowed"));
 await db.exec(`
  create function greenloop_private.pf_cap(p text,c text) returns void language plpgsql stable as $$begin
    if p<>'reports' or not greenloop_private.rp_cap_allowed(c,current_setting('fixture.caps')::jsonb)
      then raise exception 'Report capability required' using errcode='42501'; end if; end$$;
  `);
 await db.exec(body("rp_require"));
 await db.exec(`
  insert into public.suppliers values(fixture_id(1,1),'SUP-06','Protected Supplier A'),(fixture_id(1,2),'SUP-07','Protected Supplier B');
  insert into public.receiving_batches values
    (fixture_id(2,1),fixture_id(1,1),'BATCH-2026-0001','INV-001',342),
    (fixture_id(2,2),fixture_id(1,2),'BATCH-2026-0002','INV-002',72),
    (fixture_id(2,3),fixture_id(1,2),'ALLOCATION','INTERNAL',7);
  insert into greenloop_private.srp_receipts values(fixture_id(2,1),fixture_id(2,3));
  insert into devices select fixture_id(3,n),lpad((399800000000000+n)::text,15,'0'),
    case when n%2=0 then 'iPhone 13' else 'iPhone 15' end,128,'Black',
    case when n=122 then now() end,case when n=1 then 'WIFI-SERIAL' end from generate_series(1,122) n;
  update devices set imei_1=null where id=fixture_id(3,1);
  insert into jobs select fixture_id(4,n),fixture_id(3,n),fixture_id(2,case when n<=88 then 1 when n<=90 then 3 else 2 end),
    fixture_id(1,case when n<=88 then 1 else 2 end),
    case when n%2=0 then 'initial_qc_pending' else 'laboratory_pending' end,
    case when n=121 then now() end from generate_series(1,122)n;
  insert into initial_qc_inspections select fixture_id(5,n),fixture_id(4,n),fixture_id(3,n),'2026-12-17T07:48:28Z'::timestamptz
    from generate_series(1,122)n;
  insert into greenloop_private.qc_saved_issuance select fixture_id(4,n),fixture_id(3,n),fixture_id(5,n),
    case when n%2=0 then 'awaiting_issuance' else 'issued' end,
    '2026-12-01T21:00Z'::timestamptz+n*interval '1 minute' from generate_series(1,122)n;
  insert into initial_qc_part_requirements select fixture_id(4,n),fixture_id(5,n), 'Screen',2,'identified' from generate_series(1,122)n;
  insert into initial_qc_part_requirements values(fixture_id(4,90),fixture_id(5,90),'Retired part',1,'identified'),
    (fixture_id(4,90),fixture_id(5,90),'Cancelled part',1,'cancelled');
  insert into initial_qc_findings select fixture_id(5,n),'Polish',true from generate_series(1,122)n;
  insert into initial_qc_findings values(fixture_id(5,90),'Polish',true),(fixture_id(5,90),'Diagnosis',false),
    (fixture_id(5,90),'Screen',true);
 `);
}
const full=["view","report_issuance_work","issuance_work_search","issuance_work_download"];
const cap=(db,values)=>db.query("select set_config('fixture.caps',$1,false)",[JSON.stringify(values)]);
(async()=>{
 for(const windows of [false,true]){
  const db=new PGlite();
  try{
   await setup(db);
   const source=windows?install.replace(/\n/g,"\r\n"):install;
   const broken=source.replace("commit;",()=>"do $$begin raise exception 'Fixture late failure'; end$$;");
   await assert.rejects(db.exec(broken),/Fixture late failure/);
   await db.exec("rollback");
   assert.equal((await db.query("select count(*)::int n from greenloop_private.report_access_sections")).rows[0].n,0);
   await db.exec(source);
   await db.exec(windows?install:install.replace(/\n/g,"\r\n"));
   assert.equal(await rpc(db,"get_issuance_work_report_version"),"20261224-issuance-work-report-1");
   const readReport=(filter={},offset=0,expected=null)=>rpc(db,"get_issuance_work_report_v1",filter,offset,expected);
   const exportReport=(filter,expected)=>rpc(db,"export_issuance_work_report_v1",filter,expected);
   const filter={batch_id:"00000000-0000-0000-0002-000000000001",invoice:"INV-001"};
   await cap(db,full);
   await db.exec("set role authenticated");
   const report=await readReport(filter);
   assert.equal(report.total,90);
   assert.equal(report.rows.length,50);
   assert.equal(report.service_count,90);
   assert.equal(report.part_units,181);
   assert.equal(report.rows[0].imei,"399800000000090");
   assert.equal(report.rows[0].supplier_code,"SUP-06");
   assert.equal(report.rows[0].batch_number,"BATCH-2026-0001");
   assert.equal(report.rows[0].receipt_quantity,342);
   assert.equal(report.rows[0].supplier_name,null);
   assert.deepEqual(report.rows[0].parts,[{name:"Retired part",quantity:1},{name:"Screen",quantity:2}]);
   assert.deepEqual(report.rows[0].services,["Polish"]);
   assert.equal(report.catalogue.batches.length,2);
   assert.equal((await readReport(filter,50,report.snapshot)).rows.length,40);
   const fullExport=await exportReport(filter,report.snapshot);
   assert.equal(fullExport.rows.length,90);
   assert.equal(fullExport.rows.at(-1).imei,null);
   assert.equal(fullExport.rows.at(-1).serial_number,"WIFI-SERIAL");
   assert.equal((await readReport({model:"iPhone 15",state:"issued"})).total,60);
   assert.equal((await readReport({supplier_id:"00000000-0000-0000-0001-000000000002"})).total,30);
   assert.equal((await readReport({invoice:"no matching invoice"})).total,0);
   await db.exec("set fixture.names='on'");
   assert.equal((await readReport(filter)).rows[0].supplier_name,"Protected Supplier A");
   await assert.rejects(exportReport(filter,report.snapshot),{code:"40001"});
   await db.exec("reset fixture.names");
   await cap(db,["view","report_issuance_work"]);
   assert.equal((await readReport()).total,120);
   await assert.rejects(readReport(filter),{code:"42501"});
   await assert.rejects(exportReport({},report.snapshot),{code:"42501"});
   await cap(db,["view","issuance_work_download"]);
   await assert.rejects(exportReport({},report.snapshot),{code:"42501"});
   await cap(db,full);
   await db.exec("set fixture.office='locked'");
   await assert.rejects(readReport(),{code:"42501"});
   await db.exec("reset fixture.office;reset role");
   await db.exec("update initial_qc_part_requirements set quantity_required=3 where job_id=fixture_id(4,1)");
   await assert.rejects(exportReport(filter,report.snapshot),{code:"40001"});
   await assert.rejects(readReport(filter,50,report.snapshot),{code:"40001"});
   await db.exec("set role anon");
   await assert.rejects(readReport(),{code:"42501"});
   await db.exec(`
     reset role;
     update initial_qc_part_requirements set part_name='Housing (4G)',quantity_required=1,status='not_required'
       where inspection_id=fixture_id(5,89);
     insert into initial_qc_part_requirements values(fixture_id(4,89),fixture_id(5,89),'Diagnostic Battery',1,'not_required');
     update initial_qc_findings set issue_found=false where inspection_id=fixture_id(5,89);
     insert into initial_qc_inspections values
       (fixture_id(5,189),fixture_id(4,89),fixture_id(3,89),'2026-12-16T07:00Z'),
       (fixture_id(5,190),fixture_id(4,190),fixture_id(3,89),'2026-12-15T07:00Z');
     insert into initial_qc_findings values(fixture_id(5,189),'Diagnosis',true),(fixture_id(5,190),'Polish',true);
     insert into initial_qc_part_requirements values
       (fixture_id(4,89),fixture_id(5,189),'Prior part',1,'identified'),
       (fixture_id(4,190),fixture_id(5,190),'Different job part',1,'identified');
   `);
   const brokenHistory=historyInstall.replace("commit;",()=>"do $$begin raise exception 'Fixture late history failure'; end$$;");
   await assert.rejects(db.exec(brokenHistory),/Fixture late history failure/);
   await db.exec("rollback");
   assert.equal(await rpc(db,"get_issuance_work_report_version"),"20261224-issuance-work-report-1");
   const prior=await readReport(filter);
   assert.deepEqual(prior.rows[1].parts,[]);
   assert.deepEqual(prior.rows[1].services,[]);
   const historySource=windows?historyInstall.replace(/\n/g,"\r\n"):historyInstall;
   await db.exec(historySource);
   await db.exec(windows?historyInstall:historyInstall.replace(/\n/g,"\r\n"));
   assert.equal(await rpc(db,"get_issuance_work_history_version"),"20261224-issuance-work-history-1");
   const current=await readReport(filter);
   assert.equal(current.part_units,prior.part_units);
   assert.equal(current.service_count,prior.service_count);
   assert.deepEqual(current.rows[1].parts,[]);
   assert.deepEqual(current.rows[1].services,[]);
   assert.deepEqual(current.rows[1].requirement_history,[
     {same_inspection:true,inspected_at:"2026-12-17T07:48:28+00:00",services:[],parts:[
       {name:"Diagnostic Battery",quantity:1,status:"not_required"},{name:"Housing (4G)",quantity:1,status:"not_required"}]},
     {same_inspection:false,inspected_at:"2026-12-16T07:00:00+00:00",services:["Diagnosis"],parts:[
       {name:"Prior part",quantity:1,status:"identified"}]}
   ]);
   assert(!Object.hasOwn(current.rows[1],"device_id"));
   assert.deepEqual((await exportReport(filter,current.snapshot)).rows[1],current.rows[1]);
   await assert.rejects(exportReport(filter,prior.snapshot),{code:"40001"});
   await db.exec("update initial_qc_part_requirements set quantity_required=2 where part_name='Prior part'");
   await assert.rejects(exportReport(filter,current.snapshot),{code:"40001"});
   await assert.rejects(db.exec(pageInstall.replace("commit;",()=>"do $$begin raise exception 'Fixture late page failure'; end$$;")),/Fixture late page failure/);
   await db.exec("rollback");
   assert.equal(await rpc(db,"get_issuance_work_history_version"),"20261224-issuance-work-history-1");
   const pageSource=windows?pageInstall.replace(/\n/g,"\r\n"):pageInstall;
   await db.exec(pageSource);
   await db.exec(windows?pageInstall:pageInstall.replace(/\n/g,"\r\n"));
   assert.equal(await rpc(db,"get_issuance_work_page_reads_version"),"20261224-issuance-page-reads-1");
   const summarySource=windows?summaryInstall.replace(/\n/g,"\r\n"):summaryInstall;
   await assert.rejects(db.exec(summarySource.replace("commit;",()=>"do $$begin raise exception 'Fixture late summary failure'; end$$;")),/Fixture late summary failure/);
   await db.exec("rollback");
   assert.equal((await db.query("select to_regprocedure('public.get_issuance_work_summary_version()') is null as rolled_back")).rows[0].rolled_back,true);
   assert.equal(await rpc(db,"get_issuance_work_page_reads_version"),"20261224-issuance-page-reads-1");
   await db.exec(summarySource);
   await db.exec(windows?summaryInstall:summaryInstall.replace(/\n/g,"\r\n"));
   assert.equal(await rpc(db,"get_issuance_work_summary_version"),"20261224-issuance-work-summary-1");
   const page=(filter={},offset=0,expected=null)=>rpc(db,"get_issuance_work_page_v2",filter,offset,expected);
   const exportPage=(filter,offset,expected)=>rpc(db,"export_issuance_work_page_v2",filter,offset,expected);
   const catalogue=()=>rpc(db,"get_issuance_work_catalog_v1");
   const newer=await page(filter);
   assert.equal(newer.total,90);
   assert.equal(newer.rows.length,50);
   assert.equal(newer.part_units,current.part_units);
   assert.equal(newer.service_count,current.service_count);
   assert.equal(newer.rows[1].requirement_history[1].parts[0].quantity,2);
   assert.deepEqual((await exportPage(filter,0,newer.snapshot)).rows[1],newer.rows[1]);
   assert.deepEqual((await readReport(filter)).rows,newer.rows);
   assert.equal((await exportReport(filter,newer.snapshot)).rows.length,90);
   assert.equal((await catalogue()).catalogue.batches.length,2);
   const empty=await page({invoice:"NONEXISTENT"});
   assert.deepEqual(empty.part_summary,[]);
   assert.deepEqual(empty.service_summary,[]);
   await db.exec(`
     update jobs set device_id=fixture_id(3,87) where id=fixture_id(4,88);
     update initial_qc_inspections set device_id=fixture_id(3,87) where id=fixture_id(5,88);
     update greenloop_private.qc_saved_issuance set device_id=fixture_id(3,87) where job_id=fixture_id(4,88);
     insert into initial_qc_part_requirements values
       (fixture_id(4,87),fixture_id(5,87),'Diagnostic Battery',2,'identified'),
       (fixture_id(4,88),fixture_id(5,88),'Diagnostic Battery',1,'identified'),
       (fixture_id(4,90),fixture_id(5,90),'Glass',1,'requested'),
       (fixture_id(4,100),fixture_id(5,100),'Glass',9,'requested');
   `);
   const summarized=await page(filter);
   assert.deepEqual(summarized.part_summary,[
     {name:"Diagnostic Battery",phones:1,required_qty:3},
     {name:"Glass",phones:1,required_qty:1},
     {name:"Retired part",phones:1,required_qty:1},
     {name:"Screen",phones:88,required_qty:179}
   ]);
   assert.deepEqual(summarized.service_summary,[{name:"Polish",phones:88}]);
   const next=await page(filter,50,summarized.snapshot);
   assert.deepEqual(next.part_summary,summarized.part_summary);
   assert.deepEqual(next.service_summary,summarized.service_summary);
   const summaryExport=await exportPage(filter,0,summarized.snapshot);
   assert.deepEqual(summaryExport.part_summary,summarized.part_summary);
   assert.deepEqual(summaryExport.service_summary,summarized.service_summary);
   await cap(db,["view","report_issuance_work"]);
   await assert.rejects(catalogue(),{code:"42501"});
   assert.equal((await page()).total,120);
   await assert.rejects(exportPage({},0,newer.snapshot),{code:"42501"});
   await cap(db,full);
   await db.exec(`
     with batch as(select * from generate_series(4,33) n)
     insert into receiving_batches select fixture_id(2,n),fixture_id(1,case when n%2=0 then 1 else 2 end),
       'BATCH-'||n,'INV-'||n,250 from batch;
     insert into devices select fixture_id(3,n),lpad((399800000000000+n)::text,15,'0'),
       'iPhone 13',128,'Black',null,null from generate_series(1000,6999)n;
     insert into jobs select fixture_id(4,n),fixture_id(3,n),fixture_id(2,4+n%30),fixture_id(1,1),
       'laboratory_pending',null from generate_series(1000,6999)n;
     insert into initial_qc_inspections select fixture_id(5,n),fixture_id(4,n),fixture_id(3,n),
       '2026-12-17T07:48:28Z'::timestamptz from generate_series(1000,6999)n;
     insert into initial_qc_inspections select fixture_id(6,n),fixture_id(4,n),fixture_id(3,n),
       '2026-12-16T07:00Z'::timestamptz from generate_series(1000,6999)n;
     insert into greenloop_private.qc_saved_issuance select fixture_id(4,n),fixture_id(3,n),fixture_id(5,n),'issued',
       '2026-12-17T07:48:28Z'::timestamptz+n*interval '1 second' from generate_series(1000,6999)n;
     insert into initial_qc_part_requirements select fixture_id(4,n),fixture_id(5,n),
       part,1,'requested' from generate_series(1000,6999)n cross join unnest(array['Screen','Battery','Housing (4G)']) part;
     insert into initial_qc_part_requirements select fixture_id(4,n),fixture_id(6,n),
       part,1,'not_required' from generate_series(1000,6999)n cross join unnest(array['Battery','Glass']) part;
     insert into initial_qc_findings select fixture_id(5,n),item,true from generate_series(1000,6999)n
       cross join unnest(array['Cleaning','Polish','Diagnosis','Screen','Glass','Battery','Housing (4G)']) item;
     insert into initial_qc_findings select fixture_id(6,n),'Testing',true from generate_series(1000,6999)n;
     create index fixture_findings_inspection on initial_qc_findings(inspection_id);
     create index fixture_parts_job on initial_qc_part_requirements(job_id);
     analyze;
     set statement_timeout='3s';
   `);
   const timed=async(label,read)=>{
     const start=performance.now(),data=await read();
     console.log(windows?"CRLF":"LF",label,Math.round(performance.now()-start)+" ms");
     return data;
   };
   assert.equal((await timed("stock filter options",catalogue)).catalogue.batches.length,32);
   const big=await timed("6,120 saved phones / 50 displayed",()=>page());
   assert.equal(big.total,6120);
   assert.equal(big.rows.length,50);
   const first=await timed("first 500 download rows",()=>exportPage({},0,big.snapshot));
   const end=await timed("final download page",()=>exportPage({},6000,big.snapshot));
   assert.equal(first.rows.length,500);
   assert.equal(end.rows.length,120);
   assert.deepEqual(big.part_summary.find(row=>row.name==="Housing (4G)"),{name:"Housing (4G)",phones:6000,required_qty:6000});
   assert.deepEqual(big.service_summary.find(row=>row.name==="Cleaning"),{name:"Cleaning",phones:6000});
   assert.deepEqual(first.part_summary,big.part_summary);
   assert.deepEqual(end.service_summary,big.service_summary);
   assert.equal(first.rows[0].requirement_history[0].parts.length,2);
   await db.exec("update initial_qc_part_requirements set quantity_required=2 where inspection_id=fixture_id(6,1000) and part_name='Glass'");
   await assert.rejects(exportPage({},500,big.snapshot),{code:"40001"});
   console.log("PASS",windows?"CRLF":"LF","history, permissions, full filtered summaries, large report, bounded pages, and off-page change detection");
  }finally{await db.close();}
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
