"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(file,base=source)=>fs.readFileSync(path.join(base,file),"utf8");
const migration=name=>read("supabase/migrations/"+name);
const prerequisite=migration("20261224_451_universal_imei_search.sql");
const fast=migration("20261226_452_universal_imei_search_fast.sql");
const installer=read("supabase/migrations/20261226_453_universal_imei_search_sources.sql",root);
const rpc=async(db,name,...args)=>(await db.query("select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") data",args)).rows[0].data;
const uid=(family,n)=>family+"0000000-0000-0000-0000-"+String(n).padStart(12,"0");
function definition(sql,signature){
 const start=sql.indexOf("create or replace function "+signature);
 assert(start>=0,signature);
 const body=sql.slice(start),tag=/\bas\s+(\$\w*\$)/i.exec(body);
 assert(tag,signature);
 return body.slice(0,body.indexOf(tag[1],tag.index+tag[0].length)+tag[1].length)+";";
}
async function setup(db){
 await db.exec(read("tools/fixtures/rma-correction-base.sql"));
 await db.exec(`
   create type public.app_role_key as enum ('owner','super_admin','manager','receiving','rma');
   create function public.has_role(public.app_role_key[]) returns boolean language sql stable as
     $$select current_setting('fixture.roles',true) is distinct from 'denied'$$;
   create function public.has_page_capability_v1(p_page text,p_cap text) returns boolean language sql stable as
     $$select coalesce(current_setting('fixture.caps',true)::jsonb->p_page?p_cap,false)$$;
   create function public.get_my_page_capabilities_v1() returns jsonb language sql stable as
     $$select current_setting('fixture.caps',true)::jsonb$$;
   alter table public.devices add column device_number text;
   alter table public.jobs add column job_number text;
   alter table public.receiving_batches add column batch_number text,add column invoice_number text,
     add column planned_quantity integer,add column received_at timestamptz;
   alter table public.suppliers add column supplier_code text;
   alter table public.supplier_returns add column batch_id uuid,add column imei_1 text,add column id uuid;
   alter table greenloop_private.box_workflow add column customer_code text,add column customer_name text,
     add column first_verified_at timestamptz,add column saved_at timestamptz;
   create table public.export_boxes(id uuid primary key,box_number text);
   create table greenloop_private.srp_receipts(original_batch_id uuid,replacement_batch_id uuid,quantity int);
   create table greenloop_private.chaman_lines(device_id uuid,phase text,voided_at timestamptz);
   create table public.final_qc_inspections(job_id uuid,final_grade text,inspected_at timestamptz,result text);
   create view greenloop_private.qdr_ready_outcomes as select * from public.final_qc_inspections;
   alter table public.initial_qc_inspections add column id uuid,add column device_id uuid;
   alter table public.job_work_orders add column id uuid,add column device_id uuid;
   create table public.job_work_order_steps(id uuid,work_order_id uuid,assigned_technician_name text,assigned_technician_roster_id uuid);
   create table public.technician_roster(id uuid,full_name text);
   create table public.technician_job_timers(job_id uuid,device_id uuid,technician_name text);
   create table greenloop_private.technician_timer_handovers(job_id uuid,device_id uuid,previous_timer jsonb);
   create table public.initial_qc_part_requirements(job_id uuid,inspection_id uuid,part_name text);
   create table public.initial_qc_findings(inspection_id uuid,check_item text,issue_found boolean);
   create table greenloop_private.qc_service_options(name text,initial_qc boolean);
   create table public.job_part_requests(job_id uuid,device_id uuid,part_name text);
   create table public.lab_manual_part_installations(job_id uuid,device_id uuid,part_name text);
   create table public.lab_service_reviews(job_id uuid,service_name text,is_required boolean);
   create table greenloop_private.lab_only_services(job_id uuid,names jsonb);
   create table greenloop_private.parts_flow_orders(job_id uuid,device_id uuid,services jsonb);
   create function public.get_imei_box_steps_version() returns text language sql stable as $$select '20261211-imei-box-steps-1'::text$$;
   create function public.get_rma_report_downloads_version() returns text language sql stable as $$select '20261224-rma-report-downloads-1'::text$$;
   create function fixture_search_id(family text,n integer) returns uuid language sql immutable as
     $$select (family||'0000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid$$;
   insert into public.user_page_permissions values(auth.uid(),'imei_search','view');
   create index on public.export_box_items(job_id,device_id);
   create index on public.final_qc_inspections(job_id);
 `);
 const rma=migration("20261128_386_customer_rma.sql");
 const cases=rma.indexOf("create table if not exists greenloop_private.customer_rma_cases");
 await db.exec(rma.slice(cases,rma.indexOf("create or replace function greenloop_private.rma_require_intake",cases)));
 const receipt=migration("20261128_391_rma_receipts.sql");
 const receiptStart=receipt.indexOf("create table if not exists greenloop_private.rma_receipts");
 await db.exec(receipt.slice(receiptStart,receipt.indexOf("create or replace function greenloop_private.rma_receipt_display",receiptStart)));
 await db.exec("drop function greenloop_private.pf_cap(text,text)");
 const input=[
  ["20261003_148_record_search.sql","greenloop_private.require_record_search_access("],
  ["20261026_199_parts_flow.sql","greenloop_private.pf_cap("],
  ["20261105_246_stock_consistency.sql","greenloop_private.sc_receipts("],
  ["20261026_202_parts_simple.sql","greenloop_private.pp_key("],
  ["20261028_213_qc_work_options.sql","public.is_initial_qc_service("],
  ["20261120_335_ready_stock_until_export.sql","greenloop_private.rsbe_current("],
  ["20261128_386_customer_rma.sql","greenloop_private.rma_ready_after_qc("],
  ["20261211_410_imei_box_history.sql","greenloop_private.imei_box_visible("]
 ];
 for(const [file,sig] of input)await db.exec(definition(migration(file),sig));
 await db.exec(`
   insert into public.suppliers(id,supplier_code,company_name) values(fixture_search_id('a',1),'SUP-01','Secret supplier');
   insert into public.customers values(fixture_search_id('a',2),'CUS-01','Secret customer',true);
   insert into public.receiving_batches(id,supplier_id,batch_number,invoice_number,planned_quantity,received_at)
     values(fixture_search_id('b',1),fixture_search_id('a',1),'BATCH-2026-0028','INV-2026-028',1000,'2026-12-23T19:00Z'),
           (fixture_search_id('b',2),fixture_search_id('a',1),'ALLOCATION-1','ALLOC-1',7,now());
   insert into greenloop_private.srp_receipts values(fixture_search_id('b',1),fixture_search_id('b',2),7);
   insert into public.devices(id,imei_1,imei_2,brand,model,storage_gb,color,current_status,serial_number,device_number)
     select fixture_search_id('c',n),case when n=9 then null else (399400000000000+n)::text end,
       case when n=1 then '399500000000001' end,'Apple',case when n=1 then '15 Pro' else 'iPhone 13' end,
       case when n=1 then 256 else 128 end,'Blue',case when n=1 then 'parts_pending' else 'laboratory_pending' end,
       case when n=9 then 'WIFI-AZ987' end,'DEV-'||lpad(n::text,4,'0') from generate_series(1,130)n;
   insert into public.jobs(id,device_id,receiving_batch_id,customer_id,current_status,job_number)
     select fixture_search_id('d',n),fixture_search_id('c',n),fixture_search_id('b',case when n=1 then 2 else 1 end),
       fixture_search_id('a',2),case when n=2 then 'production_pending' else 'laboratory_pending' end,'JOB-'||n
     from generate_series(1,130)n;
   insert into public.technician_roster values(fixture_search_id('a',3),'Amanuel Sol');
   insert into public.job_work_orders(id,job_id,device_id) select fixture_search_id('e',n),fixture_search_id('d',n),fixture_search_id('c',n)
     from generate_series(1,76)n;
   insert into public.job_work_order_steps select fixture_search_id('9',n),fixture_search_id('e',n),'Amanuel Sol',fixture_search_id('a',3)
     from generate_series(1,76)n;
   insert into public.technician_job_timers values(fixture_search_id('d',1),fixture_search_id('c',1),'Amanuel Sol');
   insert into greenloop_private.technician_timer_handovers values(fixture_search_id('d',2),fixture_search_id('c',2),
     '{"technician_name":"Old Technician"}');
   insert into public.initial_qc_inspections select fixture_search_id('d',n),fixture_search_id('8',n),fixture_search_id('c',n)
     from generate_series(1,20)n;
   insert into public.initial_qc_part_requirements values (fixture_search_id('d',1),fixture_search_id('8',1),'Diagnostic Battery');
   insert into public.job_part_requests values (fixture_search_id('d',1),fixture_search_id('c',1),'diagnostic battery'),
     (fixture_search_id('d',2),fixture_search_id('c',2),'Glass');
   insert into public.lab_manual_part_installations values(fixture_search_id('d',1),fixture_search_id('c',1),'Diagnostic Battery');
   insert into public.initial_qc_findings values (fixture_search_id('8',1),'Polish',true),(fixture_search_id('8',2),'Glass',true);
   insert into greenloop_private.lab_only_services values(fixture_search_id('d',1),'["Polish","Cleaning"]');
   insert into greenloop_private.parts_flow_orders values(fixture_search_id('d',1),fixture_search_id('c',1),'[{"name":"Polish"}]');
   insert into public.lab_service_reviews values (fixture_search_id('d',1),'Polish',true);
   insert into greenloop_private.customer_rma_cases(id,request_id,device_id,job_id,customer_id,opening_stock,reason,recorded_by,reviewed_token)
     values(fixture_search_id('7',1),fixture_search_id('7',2),fixture_search_id('c',2),fixture_search_id('d',2),
      fixture_search_id('a',2),true,'Display flicker',auth.uid(),'fixture');
   insert into greenloop_private.rma_receipts(id,request_id,customer_id,received_on,quantity,entered_quantity,created_by)
     values(fixture_search_id('6',1),fixture_search_id('6',2),fixture_search_id('a',2),'2026-12-24',41,1,auth.uid()),
       (fixture_search_id('6',3),fixture_search_id('6',4),fixture_search_id('a',2),'2026-12-24',4,0,auth.uid());
   insert into greenloop_private.rma_receipt_entries(receipt_id,device_id,case_id,request_id,command,entered_by)
     values(fixture_search_id('6',1),fixture_search_id('c',2),fixture_search_id('7',1),fixture_search_id('6',5),'{}',auth.uid());
   insert into public.final_qc_inspections values(fixture_search_id('d',2),'A',now(),'pass');
   insert into public.export_boxes values (fixture_search_id('5',1),'BOX-2026-0028'),(fixture_search_id('5',2),'BOX-PRIVATE-0028');
   insert into greenloop_private.box_workflow(box_id,state,customer_code,customer_name,first_verified_at)
     values (fixture_search_id('5',1),'exported','CUS-01','Secret customer',now()),
       (fixture_search_id('5',2),'draft','CUS-01','Secret customer',null);
 `);
}
const baseCaps={imei_search:["view","search"]};
const full={...baseCaps,stock_exported:["view"],rma:["view"],reports:["view","report_technician_work","report_technician_work_search",
 "report_issuance_work","issuance_work_search"]};
const caps=(db,value)=>db.query("select set_config('fixture.caps',$1,false)",[JSON.stringify(value)]);
async function test(windows){
 const db=new PGlite();
 try{
  await setup(db);
  await db.exec(prerequisite);
  await db.exec(fast);
  const source=windows?installer.replace(/\n/g,"\r\n"):installer;
  const broken=source.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'fixture late failure'; end$$;");
  await assert.rejects(db.exec(broken),/fixture late failure/);
  await db.exec("rollback");
  assert.equal(await rpc(db,"get_universal_imei_search_version"),"20261226-universal-imei-search-2");
  assert.equal((await db.query("select to_regprocedure('greenloop_private.uis_source(text,boolean,text[])') is null absent")).rows[0].absent,true);
  await db.exec(source);
  await db.exec(windows?installer:installer.replace(/\n/g,"\r\n"));
  assert.equal(await rpc(db,"get_universal_imei_search_version"),"20261226-universal-imei-search-3");
  await db.exec(`
    create or replace function greenloop_private.rsbe_current(p_from date,p_to date)
    returns table(job_id uuid,device_id uuid,final_grade text,passed_at timestamptz)
    language plpgsql stable security definer as $$begin raise exception 'Whole Ready Stock was loaded'; end$$;
    create or replace function greenloop_private.sc_receipts()
    returns table(batch_id uuid,parent_batch_id uuid,supplier_id uuid,supplier_code text,supplier_name text,batch_number text,
      invoice_number text,received_at timestamptz,received_quantity bigint,returned_quantity bigint,replacement_quantity bigint,
      balance_quantity bigint,return_pending bigint,descendant_ids uuid[])
    language plpgsql stable security definer as $$begin raise exception 'Whole stock balance was loaded'; end$$;
  `);
  const find=(q,o=0)=>rpc(db,"search_greenloop_universal_v1",q,o);
  const findSource=(source,q,o=0)=>rpc(db,"search_greenloop_universal_v1",q,o,source);
  const related=(kind,key,offset=0,expected=null)=>rpc(db,"get_universal_imei_matches_v1",kind,key,offset,expected);
  await caps(db,full);
  await db.exec("set role authenticated");
  const mixed=await find("0028");
  const sourceKinds={box:["box"],phone:["device"],stock:["receipt"],work:["technician","part","service"],rma:["rma_case","rma_receipt"]};
  for(const [source,term,kind] of [["box","box","box"],["box","2026-0028","box"],["phone","400000000001","device"],
    ["phone","500000000001","device"],["stock","inv-2026-028","receipt"],["work","aman","technician"],
    ["work","diag batt","part"],["work","pol","service"],["rma","RMA Ready","rma_case"],["rma","RMA-2026","rma_receipt"]]){
    const page=await findSource(source,term);
    assert.equal(page.source,source);
    assert(page.items.some(row=>row.kind===kind),term);
    assert(page.items.every(row=>sourceKinds[source].includes(row.kind)&&row.title!=="BOX-PRIVATE-0028"&&Number.isInteger(row.match_rank)));
    if(page.has_more){
      const more=await findSource(source,term,page.next_offset);
      assert(more.items.every(row=>!page.items.some(prior=>prior.id===row.id&&prior.kind===row.kind)));
    }
  }
  await assert.rejects(findSource("unknown","box"),{code:"22023"});
  assert(mixed.items.some(row=>row.kind==="box"&&row.box_number==="BOX-2026-0028"));
  assert(mixed.items.some(row=>row.kind==="receipt"&&row.title==="BATCH-2026-0028-(1000)"));
  assert(mixed.items.every(row=>row.title!=="BOX-PRIVATE-0028"));
  assert((await find("400000000001")).items.some(row=>row.matched_field==="IMEI"&&row.imei_1==="399400000000001"));
  assert((await find("500000000001")).items.some(row=>row.matched_field==="IMEI 2"&&row.imei_1==="399400000000001"));
  const exact=await find("BOX 2026 0028");
  assert.equal(exact.items[0].kind,"box");
  assert.equal(exact.items[0].matched_field,"Box number");
  assert(mixed.has_more);
  assert((await find("0028",mixed.next_offset)).items.every(row=>!mixed.items.some(p=>p.kind===row.kind&&p.id===row.id)));
  assert((await find("15 Pro 256")).items.some(row=>row.kind==="device"&&row.imei_1==="399400000000001"));
  assert((await find("399500000000001")).items[0].imei_1==="399400000000001");
  assert.equal((await find("AZ987")).items[0].serial_number,"WIFI-AZ987");
  assert.equal((await find("inv-2026-028")).items[0].kind,"receipt");
  assert((await find("Pending for Parts")).items.some(row=>row.imei_1==="399400000000001"));
  const badge=(await find("RMA Ready")).items.find(row=>row.kind==="rma_case");
  assert.equal(badge.imei_1,"399400000000002");
  assert.match(badge.detail,/RMA Ready/);
  const receipt=(await find("rma-2026-0001")).items.find(row=>row.kind==="rma_receipt");
  assert.equal((await related(receipt.kind,receipt.id)).rows[0].imei,"399400000000002");
  const empty=await related("rma_receipt",uid("6",3));
  assert.equal(empty.total,0);
  assert.match(empty.detail,/0 of 4 entered/);
  const tech=(await find("aman")).items.find(row=>row.kind==="technician");
  const techPage=await related(tech.kind,tech.id);
  assert.equal(techPage.total,76);
  assert.equal(techPage.rows.length,50);
  const techRest=await related(tech.kind,tech.id,50,techPage.snapshot);
  assert.equal(techRest.rows.length,26);
  assert.equal(new Set([...techPage.rows,...techRest.rows].map(row=>row.id)).size,76);
  assert.equal((await related("technician","old technician")).rows[0].imei,"399400000000002");
  const part=(await find("diag batt")).items.find(row=>row.kind==="part");
  assert.equal((await related(part.kind,part.id)).total,1);
  assert.equal((await related("service","polish")).total,1);
  assert.equal((await related("part","glass")).total,1);
  assert.equal((await find("secret")).items.length,0);
  for(const source of Object.keys(sourceKinds))assert.equal((await findSource(source,"secret")).items.length,0);
  assert.equal((await findSource("box","BOX-PRIVATE")).items.length,0);
  await db.exec("set fixture.names='on'");
  assert((await find("secret customer")).items.length>0);
  assert((await findSource("box","secret customer")).items.length>0);
  assert((await findSource("phone","secret customer")).items.length>0);
  await assert.rejects(related(tech.kind,tech.id,50,techPage.snapshot),{code:"40001"});
  await db.exec("reset fixture.names");
  await caps(db,baseCaps);
  assert((await find("0028")).items.every(row=>!["box","technician","part","service","rma_case","rma_receipt"].includes(row.kind)));
  assert.equal((await find("aman")).items.length,0);
  for(const [source,term] of [["box","box"],["work","aman"],["rma","RMA"]]){
    assert.equal((await findSource(source,term)).items.length,0);
  }
  assert.equal((await find("polish")).items.length,0);
  assert.equal((await find("RMA Ready")).items.length,0);
  await assert.rejects(related("technician","amanuel sol"),{code:"42501"});
  await assert.rejects(related("rma_receipt",receipt.id),{code:"42501"});
  await caps(db,full);
  await db.exec("set fixture.roles='denied'");
  assert.equal((await find("RMA Ready")).items.length,0);
  await db.exec("reset fixture.roles; set fixture.tv='on'");
  await assert.rejects(find("box"),{code:"42501"});
  await assert.rejects(findSource("box","box"),{code:"42501"});
  await db.exec("reset fixture.tv;set fixture.office='off'");
  await assert.rejects(find("box"),{code:"42501"});
  await assert.rejects(findSource("box","box"),{code:"42501"});
  await assert.rejects(related("part","glass"),{code:"42501"});
  await db.exec("reset fixture.office");
  await caps(db,{imei_search:["view"]});
  await assert.rejects(find("box"),{code:"42501"});
  await assert.rejects(findSource("box","box"),{code:"42501"});
  await caps(db,full);
  await db.exec("reset role;set role anon");
  await assert.rejects(find("box"),{code:"42501"});
  await assert.rejects(findSource("box","box"),{code:"42501"});
  await db.exec("reset role");
  if(!windows){
    await db.exec(`
      insert into public.devices(id,imei_1,model,storage_gb,color,current_status)
        select fixture_search_id('c',n),(399400000000000+n)::text,'iPhone 13',128,'Black','laboratory_pending'
        from generate_series(131,10000)n;
      insert into public.jobs(id,device_id,receiving_batch_id,current_status)
        select fixture_search_id('d',n),fixture_search_id('c',n),fixture_search_id('b',1),'laboratory_pending' from generate_series(131,10000)n;
      insert into public.initial_qc_inspections(job_id,id,device_id)
        select fixture_search_id('d',n),fixture_search_id('8',n),fixture_search_id('c',n) from generate_series(131,10000)n;
      insert into public.initial_qc_part_requirements(job_id,inspection_id,part_name)
        select fixture_search_id('d',n),fixture_search_id('8',n),p from generate_series(131,10000)n
        cross join unnest(array['Glass','Battery','Housing (4G)']) p;
      insert into public.initial_qc_findings select fixture_search_id('8',n),p,true from generate_series(131,10000)n
        cross join unnest(array['Polish','Glass','Cleaning']) p;
      insert into public.final_qc_inspections
        select fixture_search_id('d',n),'A',now(),'pass' from generate_series(131,10000)n;
      update public.jobs set current_status='production_pending' where id>fixture_search_id('d',130);
      insert into public.receiving_batches(id,supplier_id,batch_number,invoice_number,planned_quantity,received_at)
        select fixture_search_id('b',n),fixture_search_id('a',1),'BATCH-2026-'||n,'INV-2026-'||n,30,now()
        from generate_series(3,302)n;
      update public.jobs set receiving_batch_id=fixture_search_id('b',3+(right(id::text,5)::int%300))
        where id>fixture_search_id('d',130);
      insert into public.technician_job_timers
        select fixture_search_id('d',n),fixture_search_id('c',n),case when n=10000 then 'Zulfiqar Test' else 'Other technician' end
        from generate_series(131,10000)n;
      insert into public.export_boxes
        select fixture_search_id('5',n),'BOX-2026-'||lpad(n::text,4,'0') from generate_series(100,2099)n;
      insert into greenloop_private.box_workflow(box_id,state,customer_code,first_verified_at)
        select fixture_search_id('5',n),'exported','CUS-01',now() from generate_series(100,2099)n;
      analyze;
      set statement_timeout='3s';
    `);
    await db.exec("set role authenticated");
    for(const [source,term,kind] of [["box","box","box"],["box","2026-0028","box"],["work","zulfiqar","technician"],
      ["phone","400000000001","device"],["phone","13 128","device"],["work","polish","service"],["phone","not found example",""]]){
      const start=performance.now(),result=await findSource(source,term);
      assert(result.items.length<=12);
      if(kind)assert(result.items.some(row=>row.kind===kind),term);
      else assert.equal(result.items.length,0);
      console.log("PASS 10,000 phones and 302 batches:",term,Math.round(performance.now()-start),"ms");
    }
    await db.exec("reset role");
  }
  // Model a production-only slow branch. An unrelated source must neither
  // execute it nor inherit its timeout.
  await db.exec(`
    create or replace function greenloop_private.uis_work_filtered(p_kind text,p_patterns text[])
    returns table(kind text,work_key text,label text,device_id uuid)
    language plpgsql stable as $$begin raise exception 'Simulated workflow statement timeout' using errcode='57014'; end$$;
    set statement_timeout='350ms';
    set role authenticated;
  `);
  await assert.rejects(findSource("work","box"),{code:"57014"});
  assert((await findSource("box","box")).items.some(row=>row.box_number==="BOX-2026-0028"));
  assert.equal((await findSource("phone","400000000001")).items[0].imei_1,"399400000000001");
  console.log("PASS a workflow timeout does not delay box and partial IMEI suggestions");
  console.log("PASS",windows?"CRLF":"LF","ranked matches, all record types, exact links, related paging, permission gates, privacy and atomic install");
 }finally{await db.close();}
}
(async()=>{for(const windows of [false,true])await test(windows);})().catch(error=>{
 console.error(error.message,error.code,error.where||error.stack);process.exitCode=1;
});
