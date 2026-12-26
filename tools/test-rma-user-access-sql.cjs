"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const sql=name=>read("supabase/migrations/"+name);
const section=(data,start,end)=>data.slice(data.indexOf(start),data.indexOf(end,data.indexOf(start)));
const body=(data,name)=>{
 const slice=data.slice(data.indexOf("create or replace function "+name));
 const tag=/\bas\s+(\$\w*\$)/i.exec(slice);
 assert(tag,name);
 return slice.slice(0,slice.indexOf(tag[1],tag.index+tag[0].length)+tag[1].length)+";";
};
const uid=n=>"00000000-0000-0000-0000-"+String(n).padStart(12,"0");
const install=read("supabase/migrations/20261223_443_rma_user_access.sql");
const reportInstall=read("supabase/migrations/20261224_450_rma_report_downloads.sql",root);
const referenceInstall=read("supabase/migrations/20261223_444_rma_previous_reference.sql",root);
const rpc=async(db,name,...args)=>(await db.query("select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") result",args)).rows[0].result;
const actor=(db,n)=>db.query("select set_config('fixture.actor',$1,false)",[uid(n)]);

async function setup(db,lineEndings) {
  const run=statement=>db.exec(lineEndings(statement));
  await run(read("tools/fixtures/rma-correction-base.sql"));
  await run(`
    create role service_role;
    alter table public.suppliers add column supplier_code text;
    alter table public.receiving_batches add column batch_number text;
    alter table public.receiving_batches add column planned_quantity integer;
    alter table greenloop_private.box_workflow add column customer_code text;
    alter table greenloop_private.box_workflow add column customer_name text;
    create table public.export_boxes(id uuid primary key,box_number text);
    create table greenloop_private.srp_receipts(replacement_batch_id uuid,original_batch_id uuid);
    set fixture.tv='off';
    create type public.app_role_key as enum ('owner','super_admin','manager','receiving','rma');
    alter table public.user_profiles add column is_active boolean not null default true;
    alter table public.user_profiles add column created_at timestamptz not null default now();
    alter table public.user_page_permissions add column assigned_by uuid;
    alter table public.user_page_permissions add column assigned_at timestamptz default now();
    alter table public.user_page_permissions alter column access_level set default 'edit';
    alter table public.user_page_permissions add primary key(user_id,page_key);
    alter table public.user_page_permissions add constraint user_page_permissions_page_key_check
      check (page_key in ('overview','stock_received','reports','user_access','damage_report','chaman_shop'));
    alter table public.user_roles add column assigned_by uuid;
    alter table public.user_roles add column assigned_at timestamptz default now();
    alter table public.user_roles add primary key(user_id,role_id);
    alter table greenloop_private.user_page_capabilities add column updated_by uuid;
    alter table greenloop_private.user_page_capabilities add column updated_at timestamptz default now();
    insert into public.roles values(2,'super_admin'),(3,'manager'),(4,'receiving'),(5,'rma');
    insert into public.user_roles(user_id,role_id) values(auth.uid(),2);
    insert into public.user_page_permissions(user_id,page_key,access_level) values(auth.uid(),'user_access','edit');
    insert into greenloop_private.page_capability_catalog values
      ('overview','[{"key":"view","write":false}]'),
      ('stock_received','[{"key":"view","write":false},{"key":"entry","write":true}]'),
      ('damage_report','[{"key":"view","write":false},{"key":"parts_details","write":false}]'),
      ('user_access','[{"key":"view","write":false},{"key":"manage_access","write":true},{"key":"create_users","write":true}]');
    update greenloop_private.page_capability_catalog set capabilities='[{"key":"view","write":false},{"key":"report_receipt_correction","write":false}]' where page_key='reports';
    create or replace function auth.uid() returns uuid language sql stable as
      $$select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),
         nullif(current_setting('fixture.actor',true),''),'00000000-0000-0000-0000-000000000001')::uuid$$;
    create function public.has_role(public.app_role_key[]) returns boolean language sql stable as $$
      select exists(select 1 from public.user_roles a join public.roles r on r.id=a.role_id
        where a.user_id=auth.uid() and r.role_key=any($1::text[]))$$;
    create function public.greenloop_require_entry(text[]) returns void language plpgsql as $$
      begin perform greenloop_private.require_office_network();
        if not public.has_role(array['owner','super_admin']::public.app_role_key[]) then
          raise exception 'Entry required' using errcode='42501'; end if;
      end$$;
    create function public.save_user_partner_name_access(uuid,text) returns boolean language sql as $$select true$$;
    create function greenloop_private.set_office_user(uuid,text,text,uuid) returns void language plpgsql as $$begin end$$;
    create function public.get_office_create_context_v1(uuid,text) returns jsonb language sql as $$select '{"can_create":true}'::jsonb$$;
    create function public.get_rma_sidebar_badge_version() returns text language sql as $$select '20261130-rma-sidebar-badge-1'$$;
    create table greenloop_private.capability_routines(identity text primary key,implementation text,original_hash text);
    create table greenloop_private.office_routines(like greenloop_private.capability_routines including all);
  `);
  const catalog=sql("20261016_173_page_capabilities.sql");
  await run(section(catalog,"create or replace function greenloop_private.user_capabilities(","create or replace function greenloop_private.require_capability_rule("));
  await run(section(catalog,"create or replace function public.save_user_access_capabilities_v1(","-- Only refreshed functions"));
  await run(`
    create function greenloop_private.office_admin(text) returns boolean language sql as
      $$select public.has_page_capability_v1('user_access',$1)$$;
    revoke all on function public.initialize_user_capabilities_v1(uuid,uuid,text,text,jsonb,jsonb,text) from public;
    grant execute on function public.initialize_user_capabilities_v1(uuid,uuid,text,text,jsonb,jsonb,text) to service_role;
  `);
  const legacy=sql("20261010_163_box_workflow.sql");
  await run(body(legacy,"public.save_user_page_access(").replace("public.save_user_page_access(","greenloop_private.cap_impl_rma_fixture("));
  await run(`
    create function public.save_user_page_access(uuid,text,text,boolean,text[]) returns boolean language sql as
      $$select greenloop_private.cap_impl_rma_fixture($1,$2,$3,$4,$5)$$;
    insert into greenloop_private.capability_routines select
      'save_user_page_access(uuid,text,text,boolean,text[])','greenloop_private.cap_impl_rma_fixture(uuid,text,text,boolean,text[])',
      md5(pg_get_functiondef('greenloop_private.cap_impl_rma_fixture(uuid,text,text,boolean,text[])'::regprocedure));
  `);
  await run(body(legacy,"public.save_user_page_access_v2(").split("-- Legacy clients")[0]);
  const complete=sql("20260918_138_software_audit_fixes.sql");
  await run(section(complete,"create or replace function public.save_user_access_complete(","-- SECTION: intake-partner-permission-helper.sql"));
  await run(`
    create function public.save_user_access_with_damage_tv_v1(uuid,text,text,boolean,jsonb,text,boolean,boolean,boolean,boolean,text)
    returns boolean language sql as $$select public.save_user_access_complete($1,$2,$3,$4,$5,$6)$$;
    create function public.save_user_access_tv_employees_v1(uuid,text,text,boolean,jsonb,text,boolean,boolean,boolean,boolean,text,jsonb,jsonb)
    returns boolean language sql as $$select public.save_user_access_capabilities_v1($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)$$;
  `);
  const office=sql("20261024_196_office_access.sql");
  await run(body(office,"public.save_user_access_office_v1("));
  await run(body(office,"public.initialize_user_office_access_v1("));
  await db.exec("drop function greenloop_private.pf_cap(text,text)");
  const parts=sql("20261026_199_parts_flow.sql");
  await run(body(parts,"greenloop_private.pf_cap("));
  const base=sql("20261128_386_customer_rma.sql");
  await run(section(base,"create table if not exists greenloop_private.customer_rma_cases","create or replace function greenloop_private.rma_require_intake"));
  await run(body(base,"greenloop_private.rma_require_intake("));
  await run(body(base,"public.receive_customer_rma_v1("));
  await run(`
    revoke all on function public.receive_customer_rma_v1(text,boolean,text,text,text,uuid) from public,anon;
    grant execute on function public.receive_customer_rma_v1(text,boolean,text,text,text,uuid) to authenticated;
    insert into greenloop_private.customer_rma_installation select
      'public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)',
      md5(pg_get_functiondef('public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure));
    create or replace function greenloop_private.rma_intake_context(text,boolean) returns jsonb language sql as $$
      select jsonb_build_object('job_id',j.id,'device_id',d.id,'customer_id',j.customer_id,
        'context_token',repeat('a',32),'original_item_id',i.id,'original_box_number','FIXTURE-EXPORT','original_export_at',j.received_at)
      from public.devices d join public.jobs j on j.device_id=d.id join public.export_box_items i on i.job_id=j.id
      where d.imei_1=$1 and j.current_status='shipped' and not $2 limit 1$$;
  `);
  await run(sql("20261128_391_rma_receipts.sql"));
  const reports=sql("20261104_244_report_section_access.sql");
  await run(body(reports,"greenloop_private.rp_cap_allowed("));
  await run(body(reports,"greenloop_private.rp_require("));
  await run(`
    revoke all on function greenloop_private.rp_cap_allowed(text,jsonb),greenloop_private.rp_require(text,text)
      from public,anon,authenticated;
    insert into greenloop_private.report_access_installation select name,md5(pg_get_functiondef(name::regprocedure))
      from unnest(array['greenloop_private.rp_cap_allowed(text,jsonb)','greenloop_private.rp_require(text,text)']) name;
  `);
  await run(sql("20261223_442_rma_correction.sql"));
  const badge=sql("20261130_392_rma_sidebar_badge.sql");
  await run(body(sql("20261107_262_sidebar_counts.sql"),"greenloop_private.sbn_can("));
  await run(section(badge,"create or replace function greenloop_private.rma_sidebar_badge()","do $sidebar$"));
  await run(`
    insert into greenloop_private.capability_rpc_rules values
      ('get_rma_intake_v1','{"page":"stock_received","capability":"view","read":true}'),
      ('receive_customer_rma_v1','{"page":"stock_received","capability":"entry"}'),
      ('get_rma_cases_v1','{"page":"stock_received","capability":"view","read":true}');
    insert into greenloop_private.customer_rma_installation select
      'greenloop_private.rma_require_intake(boolean,text)',
      md5(pg_get_functiondef('greenloop_private.rma_require_intake(boolean,text)'::regprocedure));
  `);
}

async function testReportDownloads(db,eol,windows){
 const base=sql("20261128_386_customer_rma.sql");
 await db.exec(eol(`
   create table public.final_qc_inspections(job_id uuid,final_grade text,inspected_at timestamptz,result text);
   create view greenloop_private.qdr_ready_outcomes as select * from public.final_qc_inspections;
   create table greenloop_private.chaman_lines(device_id uuid,phase text,voided_at timestamptz);
   create index on public.export_box_items(job_id,device_id);
   create index on public.final_qc_inspections(job_id);
 `));
 await db.exec(eol(body(base,"greenloop_private.rma_ready_after_qc(")));
 await db.exec(eol(body(sql("20261120_335_ready_stock_until_export.sql"),"greenloop_private.rsbe_current(")));
 const makeId=(family,n)=>family+"0000000-0000-0000-0000-"+String(n).padStart(12,"0");
 const customerA=makeId("a",1),customerB=makeId("a",2);
 const receivedFilter=["2026-12-23","2026-12-23",customerA,null];
 const customerFilter=[null,null,customerA,null];
 const allFilter=[null,null,null,null];
 const page=(filter,offset=0,expected=null)=>rpc(db,"get_rma_report_page_v1",...filter,offset,expected);
 const download=(filter,offset,expected)=>rpc(db,"export_rma_report_page_v1",...filter,offset,expected);
 const broken=reportInstall.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Fixture late report failure'; end$$;");
 await assert.rejects(db.exec(eol(broken)),/Fixture late report failure/);
 await db.exec("rollback");
 assert.equal((await db.query("select to_regprocedure('public.get_rma_report_downloads_version()') is null absent")).rows[0].absent,true);
 await db.exec(eol(reportInstall));
 await db.exec(windows?reportInstall:reportInstall.replace(/\n/g,"\r\n"));
 assert.equal(await rpc(db,"get_rma_report_downloads_version"),"20261224-rma-report-downloads-1");
 await db.exec(`
   create function fixture_report_id(family text,n integer) returns uuid language sql immutable as
     $$select (family||'0000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid$$;
   insert into public.customers values(fixture_report_id('a',1),'CUS-A','Private Customer A',true),
     (fixture_report_id('a',2),'CUS-B','Private Customer B',false);
   insert into greenloop_private.rma_receipts(id,request_id,customer_id,received_on,quantity,entered_quantity,created_by)
     values(fixture_report_id('b',1),fixture_report_id('9',1),fixture_report_id('a',1),'2026-12-23',1100,1100,auth.uid()),
           (fixture_report_id('b',2),fixture_report_id('9',2),fixture_report_id('a',2),'2026-12-24',50,50,auth.uid());
   insert into public.devices(id,imei_1,model,storage_gb,deleted_at)
     select fixture_report_id('c',n),(399400000000000+n)::text,'15 Pro',256,case when n=4 then now() end
     from generate_series(1,1205)n;
   insert into public.jobs(id,device_id,current_status)
     select fixture_report_id('d',n),fixture_report_id('c',n),case n when 1 then 'received'
       when 2 then 'production_pending' when 3 then 'shipped' else 'laboratory_pending' end from generate_series(1,1205)n;
   insert into greenloop_private.customer_rma_cases(
     id,request_id,device_id,job_id,customer_id,opening_stock,reason,previous_reference,recorded_at,recorded_by,reviewed_token)
     select fixture_report_id('e',n),fixture_report_id('8',n),fixture_report_id('c',n),fixture_report_id('d',n),
       case when n between 2 and 1100 then fixture_report_id('a',1) when n between 1101 and 1150 then fixture_report_id('a',2) end,
       true,case when n=1 then '' else 'Fixture return reason' end,'Private previous reference',
       case when n=1151 then '2026-12-23T19:59:59Z'::timestamptz else '2026-12-23T20:00Z'::timestamptz end,auth.uid(),'fixture'
     from generate_series(1,1205)n;
   insert into greenloop_private.rma_receipt_entries(receipt_id,device_id,case_id,request_id,command,entered_by)
     select fixture_report_id('b',case when n<=1100 then 1 else 2 end),fixture_report_id('c',n),fixture_report_id('e',n),
       fixture_report_id('7',n),'{}',auth.uid() from generate_series(1,1150)n;
   insert into public.final_qc_inspections values(fixture_report_id('d',2),'A','2026-12-24T07:00Z','pass');
   insert into public.export_boxes values(fixture_report_id('6',1),'EX-OLD'),(fixture_report_id('6',2),'EX-LATEST'),(fixture_report_id('6',3),'DRAFT');
   insert into greenloop_private.box_workflow(box_id,state,verified_at)
     values(fixture_report_id('6',1),'exported','2026-12-24T08:00Z'),
           (fixture_report_id('6',2),'exported','2026-12-24T09:00Z'),(fixture_report_id('6',3),'draft',null);
   insert into public.export_box_items select fixture_report_id('5',n),fixture_report_id('d',3),fixture_report_id('c',3),
     fixture_report_id('6',n) from generate_series(1,3)n;
   analyze;
   set statement_timeout='3s';
   set role authenticated;
 `);
 const start=performance.now();
 const first=await page(receivedFilter);
 assert.equal(first.total,1100);
 assert.equal(first.rows.length,50);
 assert.equal(first.in_repair,1096);
 assert.equal(first.ready,1);
 assert.equal(first.received,1);
 assert.equal(first.reexported,1);
 assert.equal(first.unavailable,1);
 assert.equal(first.customers.find(c=>c.customer_id===customerB).customer_code,"CUS-B");
 assert.equal(first.customers.filter(c=>c.customer_id===null).length,1);
 assert(!JSON.stringify(first).includes("Private "));
 const second=await page(receivedFilter,50,first.snapshot);
 assert(second.rows.every(row=>!first.rows.some(r=>r.id===row.id)));
 const pages=[];
 for(const offset of [0,500,1000]){
  const file=await download(receivedFilter,offset,first.snapshot);
  pages.push(...file.rows);
 }
 assert.equal(pages.length,1100);
 assert.equal(new Set(pages.map(row=>row.id)).size,1100);
 assert.equal(pages[0].customer_code,"CUS-A");
 assert.equal(pages[0].received_on,"2026-12-23");
 assert.match(pages[0].receipt_number,/^RMA-2026-/);
 assert.equal(pages[0].reason,"");
 assert.equal(pages.find(row=>row.imei==="399400000000003").reexport_box,"EX-LATEST");
 const ready=await page([null,null,customerA,"RMA Ready"]);
 assert.equal(ready.total,1);
 assert.equal(ready.rows[0].imei,"399400000000002");
 const unknown=await page(["2026-12-23","2026-12-23","unrecorded",null]);
 assert.equal(unknown.total,1);
 assert.equal(unknown.rows[0].imei,"399400000001151");
 assert.equal(unknown.rows[0].received_on,null);
 assert.equal((await page(["2026-12-24","2026-12-24","unrecorded",null])).total,54);
 assert.equal((await page([null,null,customerB,null])).total,50);
 assert.equal((await page(allFilter)).total,1207);
 await assert.rejects(download(receivedFilter,0,null),{code:"22023"});
 await assert.rejects(page(["2026-12-24","2026-12-23",null,null]),{code:"22023"});
 await assert.rejects(page([null,null,null,"invalid"]),{code:"22023"});
 await db.exec("set fixture.names='on'");
 const named=await page(customerFilter);
 assert.equal(named.rows[0].customer_name,"Private Customer A");
 assert.equal(named.rows[0].previous_reference,"Private previous reference");
 await assert.rejects(download(receivedFilter,0,first.snapshot),{code:"40001"});
 await db.exec("reset fixture.names;set fixture.office='off'");
 await assert.rejects(page(allFilter),{code:"42501"});
 await assert.rejects(download(receivedFilter,0,first.snapshot),{code:"42501"});
 await db.exec("reset fixture.office;set fixture.tv='on'");
 await assert.rejects(page(allFilter),{code:"42501"});
 await db.exec("reset fixture.tv");
 await actor(db,2);
 await assert.rejects(page(allFilter),{code:"42501"});
 await assert.rejects(download(receivedFilter,0,first.snapshot),{code:"42501"});
 await db.exec("reset role;set role anon");
 await assert.rejects(page(allFilter),{code:"42501"});
 await db.exec("reset role");
 await db.query("update greenloop_private.customer_rma_cases set reason='Later correction' where id=$1",[makeId("e",1080)]);
 await actor(db,5);
 await assert.rejects(download(receivedFilter,500,first.snapshot),{code:"40001"});
 console.log("PASS",windows?"CRLF":"LF","1,207 RMA records, customer/status/UAE filters, 1,100 complete export rows, rights and stale reads in",Math.round(performance.now()-start),"ms");
}

(async()=>{
 for (const windows of [false,true]) {
  const db=new PGlite();
  const eol=value=>windows?value.replace(/\r?\n/g,"\r\n"):value;
  try {
   await setup(db,eol);
   const marker=()=>rpc(db,"get_rma_user_access_version");
   const scope=()=>rpc(db,"get_my_page_capabilities_v1");
   const readReceipts=()=>rpc(db,"get_rma_receipts_v1",false,0,null);
   const legacySave=(n,pages)=>rpc(db,"save_user_page_access",uid(n),"RMA Fixture","test-"+n,true,pages);
   const edit=(n,capabilities)=>rpc(db,"save_user_access_office_v1",
    uid(n),"RMA Fixture","test-"+n,true,{},"none",false,false,false,false,"0",capabilities,[],"anywhere","0");
   await db.query("insert into user_profiles(id,full_name,login_username) select unnest($1::uuid[]),'RMA Fixture','seed'",[[2,3,4,5,6].map(uid)]);
   await legacySave(2,["stock_received"]);
   await legacySave(3,["stock_received"]);
   await db.query("update user_page_permissions set access_level='view' where user_id=$1",[uid(3)]);
   await db.query("insert into greenloop_private.user_page_capabilities(user_id,capabilities) values($1,'{\"stock_received\":[\"view\"]}')",[uid(3)]);
   await legacySave(4,["overview"]);
   const brokenSeal=install.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Fixture late failure'; end$$;");
   await assert.rejects(db.exec(eol(brokenSeal)),/Fixture late failure/);
   await db.exec("rollback");
   assert.equal((await db.query("select count(*)::int n from greenloop_private.page_capability_catalog where page_key='rma'")).rows[0].n,0);
   assert.equal((await db.query("select to_regprocedure('public.get_rma_user_access_version()') is null as absent")).rows[0].absent,true);
   await db.exec(eol(install));
   assert.equal(await marker(),"20261223-rma-user-access-1");
   const brokenReference=referenceInstall.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Fixture late reference failure'; end$$;");
   await assert.rejects(db.exec(eol(brokenReference)),/Fixture late reference failure/);
   await db.exec("rollback");
   assert.equal((await db.query("select to_regprocedure('greenloop_private.rma_previous_reference(jsonb)') is null absent")).rows[0].absent,true);
   await db.exec(eol(referenceInstall));
   await db.exec(windows?referenceInstall:referenceInstall.replace(/\n/g,"\r\n"));
   assert.equal(await rpc(db,"get_rma_previous_reference_version"),"20261223-rma-previous-reference-1");

   await actor(db,2);
   assert.deepEqual((await scope()).rma,["view","entry"]);
   assert.equal((await readReceipts()).total,0);
   await actor(db,3);
   assert.deepEqual((await scope()).rma,["view"]);
   assert.equal((await readReceipts()).total,0);
   await assert.rejects(rpc(db,"get_rma_receipt_customers_v1"),{code:"42501"});
   await actor(db,4);
   assert.deepEqual((await scope()).rma,[]);
   await assert.rejects(readReceipts(),{code:"42501"});
   await actor(db,1);
   await assert.rejects(legacySave(4,["unknown_page"]),/selected pages are not valid/);
   await assert.rejects(edit(4,{rma:["entry"]}),/View page must be selected for rma/);
   await edit(4,{rma:["view","entry"]});
   await actor(db,4);
   assert.deepEqual((await scope()).rma,["entry","view"]);
   assert.deepEqual((await scope()).stock_received,[]);
   assert.equal((await readReceipts()).total,0);
   assert.deepEqual(await rpc(db,"get_rma_receipt_customers_v1"),[]);
   await db.query("insert into public.customers values($1,'RMA-FIXTURE','Fixture Customer',true)",[uid(30)]);
   const created=await rpc(db,"create_rma_receipt_v1",uid(30),"2026-01-05",2,uid(31));
   assert.equal(created.remaining,2);
   assert.equal((await readReceipts()).total,1);
   await db.query("insert into locations values($1,'INITIAL-QC',true)",[uid(40)]);
   const legacyImei="399900000000001",exportImei="399900000000002";
   const args={platform:"ios",brand:"Apple",model:"iPhone 13",storage_gb:"128",color:"Black",battery_health:"95"};
   const preview=await rpc(db,"preview_rma_receipt_phone_v1",created.id,legacyImei);
   const save=(imei,token,reason,confirmed,command,id)=>rpc(db,"save_rma_receipt_phone_v1",created.id,imei,token,reason,null,confirmed,command,uid(id));
   await assert.rejects(save(legacyImei,preview.context_token,"A",true,args,41),{code:"22023"});
   await assert.rejects(save(legacyImei,preview.context_token,null,false,args,41),{code:"22023"});
   assert.equal(preview.previous_reference_data,null);
   const legacyPhone=await save(legacyImei,preview.context_token,null,true,args,41);
   assert.equal(legacyPhone.receipt.entered,1);
   assert.equal((await save(legacyImei,preview.context_token,"   ",true,args,41)).replayed,true);
   await db.query("insert into devices(id,imei_1,model,storage_gb,color,current_status) values($1,$2,'iPhone 13',128,'Black','shipped')",[uid(42),exportImei]);
   await db.query("insert into suppliers(id,company_name,supplier_code) values($1,'Supplier Saved Name','SUP-06'),($2,'Allocation Supplier','SUP-11')",[uid(50),uid(51)]);
   await db.query("insert into receiving_batches(id,supplier_id,batch_number,planned_quantity) values($1,$2,'BATCH-2026-0100',342),($3,$4,'BATCH-2026-0200',7)",[uid(52),uid(50),uid(53),uid(51)]);
   await db.query("insert into greenloop_private.srp_receipts values($1,$2)",[uid(53),uid(52)]);
   await db.query("insert into jobs(id,device_id,current_status,customer_id,supplier_id,receiving_batch_id) values($1,$2,'shipped',$3,$4,$5)",[uid(43),uid(42),uid(30),uid(51),uid(53)]);
   await db.query("insert into export_boxes values($1,'FIXTURE-EXPORT')",[uid(54)]);
   await db.query("insert into greenloop_private.box_workflow(box_id,customer_id,state,customer_code,customer_name) values($1,$2,'exported','CUS-01','Customer Saved Name')",[uid(54),uid(30)]);
   await db.query("insert into export_box_items(id,job_id,device_id,box_id) values($1,$2,$3,$4)",[uid(44),uid(43),uid(42),uid(54)]);
   const exported=await rpc(db,"preview_rma_receipt_phone_v1",created.id,exportImei);
   assert.equal(exported.kind,"export");
   const expected={supplier:"SUP-06-(342)",batch:"BATCH-2026-0100-(342)",customer:"CUS-01",export_box:"FIXTURE-EXPORT"};
   assert.deepEqual(exported.previous_reference_data,expected);
   await db.exec("set fixture.names='on'");
   const visible=await rpc(db,"preview_rma_receipt_phone_v1",created.id,exportImei);
   assert.deepEqual(visible.previous_reference_data,{...expected,
     supplier:"SUP-06-(342) Supplier Saved Name",customer:"CUS-01 Customer Saved Name"});
   await db.exec("reset fixture.names");
   await db.exec("set fixture.office='off'");
   await assert.rejects(rpc(db,"preview_rma_receipt_phone_v1",created.id,exportImei),{code:"42501"});
   await db.exec("reset fixture.office");
   const exportPhone=await save(exportImei,exported.context_token,"   ",false,{},45);
   assert.equal(exportPhone.receipt.entered,2);
   assert.deepEqual((await db.query("select reason from greenloop_private.customer_rma_cases order by request_id")).rows,[{reason:""},{reason:""}]);
   assert.equal((await db.query("select greenloop_private.rma_sidebar_badge() as badge")).rows[0].badge.rma,2);
   await db.exec("set fixture.office='off'");
   await assert.rejects(readReceipts(),{code:"42501"});
   await db.exec("reset fixture.office; set fixture.tv='on'");
   await assert.rejects(readReceipts(),{code:"42501"});
   await db.exec("reset fixture.tv;");

   await actor(db,1);
   const patch={reason:"",previous_reference:"Customer paperwork",destination_id:null};
   const reviewed=await rpc(db,"preview_rma_correction_v1","phone",created.id,legacyPhone.id,patch,"Audit fixture correction");
   await rpc(db,"apply_rma_correction_v1","phone",created.id,legacyPhone.id,patch,"Audit fixture correction",reviewed.snapshot,uid(46));
   await edit(2,{stock_received:["view","entry"]});
   await db.exec(eol(install));
   await actor(db,2);
   assert.deepEqual((await scope()).rma,[]);
   await assert.rejects(readReceipts(),{code:"42501"});
   await assert.rejects(rpc(db,"preview_rma_receipt_phone_v1",created.id,exportImei),{code:"42501"});
   assert.deepEqual((await db.query("select greenloop_private.rma_sidebar_badge() as badge")).rows[0].badge,{});
   await actor(db,1);
   await db.exec("set role service_role");
   await rpc(db,"initialize_user_office_access_v1",uid(1),uid(5),"RMA New","new-rma",{}, {rma:["view"]},"none","anywhere",null);
   await db.exec("reset role");
   await actor(db,5);
   assert.deepEqual((await scope()).rma,["view"]);
   assert.deepEqual((await scope()).stock_received,[]);
   assert.equal((await readReceipts()).total,1);
   await assert.rejects(rpc(db,"create_rma_receipt_v1",uid(30),"2026-01-05",2,uid(32)),{code:"42501"});
   assert.equal(await marker(),"20261223-rma-user-access-1");
   await testReportDownloads(db,eol,windows);
   console.log("PASS",windows?"CRLF":"LF","existing grants, independent RMA, User Access saves, account creation, Office/TV denial, blank reasons, original replacement-batch supplier, export customer, name masking, no history, and atomic replay");
  } finally {await db.close();}
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
