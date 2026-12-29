"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,"..");
const source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(name,base=source)=>fs.readFileSync(path.join(base,name),"utf8");
const fixture=read("tools/test-universal-imei-search-sql.cjs");
const fixtureHelpers=fixture.slice(fixture.indexOf("const migration="),fixture.indexOf("const baseCaps=")).replace(/^const (?:prerequisite|fast|installer)=.*$/gm,"");
const {setup,definition,migration,rpc}=new Function("read","assert",fixtureHelpers+";return {setup,definition,migration,rpc};")(read,assert);
const prior=migration("20261229_454_rma_ready_stock_details.sql");
const installer=read("supabase/migrations/20261229_455_rma_ready_stock_batch.sql",root);
const currentVersion="20261229-rma-ready-stock-details-2";

async function test(windows) {
 const db=new PGlite();
 try{
  await setup(db);
  for(const role of ["super_admin","production","final_qc","shop_staff"]){
   await db.exec("alter type public.app_role_key add value if not exists '"+role+"'");
  }
  await db.exec(definition(migration("20261128_386_customer_rma.sql"),"public.get_rma_ready_report_v1("));
  await db.exec(`
   insert into greenloop_private.capability_rpc_rules values
     ('get_rma_ready_report_v1','{"page":"ready_stock","capability":"view","read":true}');
   grant execute on function public.get_rma_ready_report_v1(date,date,integer) to authenticated;
   insert into public.devices(id,imei_1,serial_number,model,storage_gb,color,current_status)
     select fixture_search_id('c',n),case when n=402 then null else (398000000000000+n)::text end,
       case when n=402 then 'RMA-SERIAL-402' end,case when n<407 then '15 Pro' else 'Model '||n end,
       case when n%2=0 then 128 else 256 end,case when n%2=0 then 'Blue' else 'Silver' end,'production_pending'
     from generate_series(131,458)n;
   insert into public.jobs(id,device_id,current_status)
     select fixture_search_id('d',n),fixture_search_id('c',n),'production_pending' from generate_series(131,458)n;
   insert into greenloop_private.customer_rma_cases(id,request_id,device_id,job_id,customer_id,opening_stock,
     reason,previous_reference,recorded_by,reviewed_token,recorded_at,original_box_number)
     select fixture_search_id('7',n),fixture_search_id('f',n),fixture_search_id('c',n),fixture_search_id('d',n),
       case when n=131 then null else fixture_search_id('a',2) end,true,'Fixture RMA reason','PRIVATE reference',
       auth.uid(),'fixture','2026-12-01T10:00Z','BOX-2026-0070'
     from generate_series(131,457)n;
   insert into greenloop_private.rma_receipt_entries(receipt_id,device_id,case_id,request_id,command,entered_by)
     values(fixture_search_id('6',1),fixture_search_id('c',131),fixture_search_id('7',131),fixture_search_id('6',100),'{}',auth.uid());
   insert into public.final_qc_inspections
     select fixture_search_id('d',n),case when n%3=0 then 'B' else 'A' end,
       case when n=403 then '2026-12-29T19:59:59Z'::timestamptz else '2026-12-29T20:00Z' end,'pass'
     from generate_series(131,458)n;
   update public.final_qc_inspections set inspected_at='2026-12-29T17:00Z' where job_id=fixture_search_id('d',2);
   insert into public.export_box_items values (fixture_search_id('8',455),fixture_search_id('d',455),
       fixture_search_id('c',455),fixture_search_id('5',1));
   insert into greenloop_private.chaman_lines values(fixture_search_id('c',456),'shop',null);
   insert into public.supplier_returns(job_id,device_id,status) values
     (fixture_search_id('d',457),fixture_search_id('c',457),'returned');
   insert into public.receiving_batches(id,supplier_id,batch_number,invoice_number,planned_quantity,received_at)
     values(fixture_search_id('b',3),fixture_search_id('a',1),'ALLOCATION-2','ALLOC-2',2,now()),
       (fixture_search_id('b',4),fixture_search_id('a',1),'BATCH-2026-0098','INV-2026-098',80,now()),
       (fixture_search_id('b',5),fixture_search_id('a',1),'ALLOCATION-AMBIGUOUS','ALLOC-AMB',3,now()),
       (fixture_search_id('b',6),fixture_search_id('a',1),'BATCH-2026-0099','INV-2026-099',null,now());
   insert into greenloop_private.srp_receipts values
     (fixture_search_id('b',2),fixture_search_id('b',3),2),
     (fixture_search_id('b',1),fixture_search_id('b',5),1),
     (fixture_search_id('b',4),fixture_search_id('b',5),2);
   update greenloop_private.customer_rma_cases set original_batch_id=fixture_search_id('b',3)
     where job_id=fixture_search_id('d',131);
   update greenloop_private.customer_rma_cases set original_batch_id=fixture_search_id('b',4)
     where job_id=fixture_search_id('d',137);
   update public.jobs set receiving_batch_id=fixture_search_id('b',4) where id=fixture_search_id('d',139);
   insert into public.jobs(id,device_id,current_status,receiving_batch_id)
     values(fixture_search_id('d',459),fixture_search_id('c',143),'shipped',fixture_search_id('b',4));
   insert into public.export_box_items values(fixture_search_id('8',143),fixture_search_id('d',459),
     fixture_search_id('c',143),fixture_search_id('5',1));
   update greenloop_private.customer_rma_cases set opening_stock=false,original_item_id=fixture_search_id('8',143)
     where job_id=fixture_search_id('d',143);
   update greenloop_private.customer_rma_cases set original_batch_id=fixture_search_id('b',5)
     where job_id=fixture_search_id('d',145);
   update greenloop_private.customer_rma_cases set original_batch_id=fixture_search_id('b',6)
     where job_id=fixture_search_id('d',147);
   set fixture.caps='{"ready_stock":["view"]}';
  `);
  await db.exec(prior);
  const sql=windows?installer.replace(/\n/g,"\r\n"):installer;
  await assert.rejects(db.exec(sql.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'late fixture failure';end$$;")),
    error=>{if(!/late fixture failure/.test(error.message))throw error;return true;});
  await db.exec("rollback");
  assert.equal(await rpc(db,"get_rma_ready_stock_details_version"),"20261229-rma-ready-stock-details-1");
  await db.exec(sql);
  await db.exec(windows?installer:installer.replace(/\n/g,"\r\n"));
  assert.equal(await rpc(db,"get_rma_ready_stock_details_version"),currentVersion);
  await db.exec("set role authenticated");
  const find=(view,opts={})=>rpc(db,"get_rma_ready_report_v1",opts.from||null,opts.to||null,
    opts.offset||0,view,Boolean(opts.color),opts.filter||null,opts.token||null);
  const original=await rpc(db,"get_rma_ready_report_v1",null,null,0);
  const rootPage=await find("groups");
  assert.equal(rootPage.phone_total,325);
  assert.equal(rootPage.phone_total,original.phones);
  assert.equal(rootPage.rows.length,50);
  assert(rootPage.rows.every(row=>row.customer_name===null && !row.previous_reference));
  const batches=rootPage.rows.filter(row=>row.model==="15 Pro"&&row.storage_gb===256&&row.final_grade==="A");
  assert(batches.some(row=>row.batch_number==="BATCH-2026-0028"&&row.receipt_quantity===1000));
  assert(batches.some(row=>row.batch_number==="BATCH-2026-0098"&&row.receipt_quantity===80));
  assert.equal(batches.filter(row=>row.batch_number).length,2);
  assert(!rootPage.rows.some(row=>row.batch_number?.startsWith("ALLOCATION")));
  const specific=batches.find(row=>row.batch_number==="BATCH-2026-0028");
  const specificPhones=await find("phones",{filter:{group:specific.group_key},token:rootPage.snapshot});
  assert.equal(specificPhones.total,1);
  assert.equal(specificPhones.rows[0].imei,"398000000000131");
  const second=await find("groups",{offset:50,token:rootPage.snapshot});
  assert(second.rows.length>0);
  assert(second.rows.every(row=>!rootPage.rows.some(prior=>prior.group_key===row.group_key)));
  const color=await find("groups",{color:true});
  assert(color.rows.some(row=>row.color==="Blue"));
  const models=await find("models",{token:rootPage.snapshot});
  const model=models.rows.find(row=>row.model==="15 Pro");
  assert.equal(model.quantity,276);
  const matrix=await find("matrix",{filter:{model:model.model_key},token:models.snapshot});
  assert.equal(matrix.selected_total,276);
  assert.deepEqual(matrix.grades,["A","B"]);
  assert.equal(matrix.rows.reduce((sum,row)=>sum+row.quantity,0),model.quantity);
  const cell=matrix.rows.find(row=>row.storage_gb===128);
  const phones=await find("phones",{filter:{model:model.model_key,gb:128,grade:"B"},token:models.snapshot});
  assert.equal(phones.total,cell.grades.B);
  assert(phones.rows.every(row=>row.storage_gb===128&&row.final_grade==="B"&&row.model==="15 Pro"));
  const group=rootPage.rows.find(row=>row.model==="15 Pro");
  const groupPhones=await find("phones",{filter:{group:group.group_key},token:rootPage.snapshot});
  assert.equal(groupPhones.total,group.quantity);
  assert(groupPhones.rows.every(row=>row.model===group.model&&row.final_grade===group.final_grade&&row.ready_date===group.ready_date));
  const date=await find("groups",{from:"2026-12-30",to:"2026-12-30"});
  assert.equal(date.phone_total,323);
  const first=await find("download",{token:date.snapshot,from:"2026-12-30",to:"2026-12-30"});
  const rest=await find("download",{token:date.snapshot,from:"2026-12-30",to:"2026-12-30",offset:250});
  const all=[...first.rows,...rest.rows];
  assert.equal(all.length,date.phone_total);
  assert.equal(new Set(all.map(row=>row.imei||row.serial_number)).size,date.phone_total);
  assert(all.every(row=>row.ready_date==="2026-12-30"&&row.customer_code==="CUS-01"&&row.customer_name===null));
  assert(all.some(row=>row.imei===null&&row.serial_number==="RMA-SERIAL-402"));
  const byImei=n=>all.find(row=>row.imei===String(398000000000000+n));
  for(const [phone,batch,qty] of [[131,"BATCH-2026-0028",1000],[137,"BATCH-2026-0098",80],
   [139,"BATCH-2026-0098",80],[143,"BATCH-2026-0098",80],[145,null,null],[147,"BATCH-2026-0099",null]]){
   assert.equal(byImei(phone).batch_number,batch);
   assert.equal(byImei(phone).receipt_quantity,qty);
  }
  assert(!all.some(row=>[455,456,457,458].map(n=>String(398000000000000+n)).includes(row.imei)));
  await db.exec("set fixture.names='on'");
  const named=await find("groups");
  assert(named.rows.some(row=>row.customer_name==="Secret customer"));
  await assert.rejects(find("download",{token:rootPage.snapshot}),{code:"40001"});
  await db.exec("reset fixture.names;reset role;update public.receiving_batches set planned_quantity=999 where id=fixture_search_id('b',1);set role authenticated");
  await assert.rejects(find("download",{token:rootPage.snapshot}),{code:"40001"});
  await assert.rejects(find("groups",{offset:50}),{code:"22023"});
  await assert.rejects(find("phones",{filter:{group:"bad"},token:rootPage.snapshot}),{code:"22023"});
  await db.exec("set fixture.roles='denied'");
  await assert.rejects(find("groups"),{code:"42501"});
  await db.exec("reset fixture.roles; set fixture.office='off'");
  await assert.rejects(find("groups"),{code:"42501"});
  await db.exec("reset fixture.office; set fixture.tv='on'");
  await assert.rejects(find("groups"),{code:"42501"});
  await db.exec("reset fixture.tv; set fixture.caps='{}'");
  await assert.rejects(find("groups"),{code:"42501"});
  await db.exec("reset role;set role anon");
  await assert.rejects(find("groups"),{code:"42501"});
  console.log("PASS",windows?"CRLF":"LF","atomic install/replay, original report parity, canonical original batches, same-count batch snapshot, exact RMA membership, matrix, UAE dates, 50-row drilldowns, complete snapshot-checked export and access gates");
 }finally{await db.close();}
}
(async()=>{await test(false);await test(true);})().catch(error=>{console.error(error);process.exitCode=1;});
