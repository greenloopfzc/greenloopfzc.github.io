"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const {PGlite}=require(process.env.PGLITE_MODULE||"@electric-sql/pglite");
const root=path.resolve(__dirname,".."),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=(name,base=source)=>fs.readFileSync(path.join(base,name),"utf8");
const sql=name=>read("supabase/migrations/"+name);
const correction=read("supabase/migrations/20261223_442_rma_correction.sql",root);
const uuid=id=>"00000000-0000-0000-0000-"+String(id).padStart(12,"0");
const crlf=value=>value.replace(/\r?\n/g,"\r\n");
const query=async(db,name,...args)=>(await db.query("select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") result",args)).rows[0].result;

async function fixture(db,windows=false) {
  const convert=windows?crlf:x=>x;
  const base=sql("20261128_386_customer_rma.sql");
  await db.exec(read("tools/fixtures/rma-correction-base.sql",root));
  await db.exec(convert(base.slice(base.indexOf("create table if not exists greenloop_private.customer_rma_cases"),
    base.indexOf("create or replace function greenloop_private.rma_require_intake"))));
  await db.exec(convert(base.slice(base.indexOf("create or replace function public.receive_customer_rma_v1"),
    base.indexOf("create or replace function greenloop_private.rma_ready_after_qc"))));
  await db.exec("revoke all on function public.receive_customer_rma_v1(text,boolean,text,text,text,uuid) from public,anon; "+
    "grant execute on function public.receive_customer_rma_v1(text,boolean,text,text,text,uuid) to authenticated; "+
    "insert into greenloop_private.customer_rma_installation select s,md5(pg_get_functiondef(s::regprocedure)) from unnest(array['public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)']) s;");
  const reports=sql("20261104_244_report_section_access.sql");
  await db.exec(convert(reports.slice(reports.indexOf("create or replace function greenloop_private.rp_cap_allowed("),
    reports.indexOf("-- Add section dependencies"))));
  await db.exec(convert(reports.slice(reports.indexOf("create or replace function greenloop_private.rp_require("),
    reports.indexOf("create or replace function greenloop_private.rp_dates("))));
  for(const signature of ["greenloop_private.rp_require(text,text)","greenloop_private.rp_cap_allowed(text,jsonb)"]){
    await db.exec("revoke all on function "+signature+" from public,anon,authenticated");
    await db.query("insert into greenloop_private.report_access_installation select $1::text,md5(pg_get_functiondef(to_regprocedure($1::text)))",[signature]);
  }
  await db.exec(convert(sql("20261128_391_rma_receipts.sql")));
}

(async()=>{
 for (const windows of [false,true]) {
  const db=new PGlite();
  try {
    await fixture(db,windows);
    await assert.rejects(query(db,"get_report_section_access_version"),{code:"57014"});
    const install=windows?crlf(correction):correction;
    const prove=async(kind,breakProof,restore)=>{
      await db.exec(breakProof);
      await assert.rejects(db.exec(install),/Reports permission guards or configuration seal could not be verified/);
      await db.exec("rollback");
      const partial=(await db.query("select to_regclass('greenloop_private.rma_correction_audit') is not null r,"+
        "to_regprocedure('greenloop_private.rmac_reports_ready()') is not null c")).rows[0];
      assert.deepEqual(partial,{r:false,c:false},kind);
      await db.exec(restore);
    };
    await prove("guard hash","update greenloop_private.report_access_installation set hash='invalid' where identity like '%rp_require%'",
       "update greenloop_private.report_access_installation set hash=md5(pg_get_functiondef(to_regprocedure(identity)))");
    await prove("config seal","update greenloop_private.report_access_config_seal set sections_hash='invalid'",
       "update greenloop_private.report_access_config_seal set sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s)");
    await db.exec(install);
    const marker=()=>query(db,"get_rma_correction_version");
    assert.equal(await marker(),"20261223-rma-correction-2");
    await db.exec(windows?crlf(correction):correction);
    assert.equal(await marker(),"20261223-rma-correction-2");
    await db.query("insert into customers values($1,'CUS-1','Protected A',true),($2,'CUS-2','Protected B',true)",[uuid(2),uuid(3)]);
    await db.query("insert into locations values($1,'INITIAL-QC',true)",[uuid(4)]);
    const sourceArgs=[uuid(2),"2026-01-05",2,uuid(10)];
    const receipt=await query(db,"create_rma_receipt_v1",...sourceArgs);
    const target=await query(db,"create_rma_receipt_v1",uuid(2),"2026-01-05",3,uuid(11));
    const allowedFields={platform:"ios",brand:"Apple",model:"iPhone 13",storage_gb:"128",color:"Black",battery_health:"90"};
    const imei="399900000000001";
    const phone=await query(db,"preview_rma_receipt_phone_v1",receipt.id,imei);
    const savedArgs=[receipt.id,imei,phone.context_token,"Return note","OLD-REF",true,allowedFields,uuid(12)];
    const saved=await query(db,"save_rma_receipt_phone_v1",...savedArgs);
    assert.equal(saved.receipt.entered,1);
    const preview=async(action,id,caseId,patch)=>query(db,"preview_rma_correction_v1",action,id,caseId,patch,"Fixture audit reason");
    const apply=async(action,id,caseId,patch,review,request)=>query(db,"apply_rma_correction_v1",
      action,id,caseId,patch,"Fixture audit reason",review.snapshot,request);
    const readView=(view,id=null,term=null,offset=0,snapshot=null)=>query(db,"get_rma_correction_v1",view,id,term,offset,snapshot);
    assert.equal((await readView("receipts",null,"Protected")).total,0);
    assert.equal((await readView("receipts",null,imei)).total,1);
    await db.exec("set fixture.denied='rma_correct_customer'");
    await assert.rejects(preview("customer",receipt.id,null,{customer_id:uuid(3)}),{code:"42501"});
    await db.exec("reset fixture.denied");

    const receiptPatch={received_on:"2026-02-05",quantity:4};
    const edit=await preview("receipt",receipt.id,null,receiptPatch);
    assert.equal(edit.before.quantity,2);
    assert.equal(edit.after.remaining,3);
    await assert.rejects(preview("receipt",receipt.id,null,{received_on:"2026-02-05",quantity:0}),{code:"22023"});
    const changed=await apply("receipt",receipt.id,null,receiptPatch,edit,uuid(20));
    assert.equal(changed.replayed,false);
    assert.equal((await apply("receipt",receipt.id,null,receiptPatch,edit,uuid(20))).replayed,true);
    assert.equal((await query(db,"create_rma_receipt_v1",...sourceArgs)).quantity,4);
    await db.exec("set fixture.actor='00000000-0000-0000-0000-000000000099'");
    await db.query("insert into user_page_permissions values($1,'reports','edit')",[uuid(99)]);
    await assert.rejects(apply("receipt",receipt.id,null,receiptPatch,edit,uuid(20)),{code:"22023"});
    await db.exec("reset fixture.actor");
    const move={reason:"Corrected reason",previous_reference:"NEW",destination_id:target.id};
    const ph=await preview("phone",receipt.id,saved.id,move);
    assert.equal(ph.after.destination_entered,1);
    await apply("phone",receipt.id,saved.id,move,ph,uuid(21));
    assert.equal((await query(db,"save_rma_receipt_phone_v1",...savedArgs)).replayed,true);
    await assert.rejects(query(db,"receive_customer_rma_v1",imei,false,phone.context_token,"Return note","OLD-REF",uuid(12)),{code:"22023"});
    assert.equal((await readView("receipts",null,imei)).rows[0].id,target.id);
    assert.equal((await readView("phones",target.id)).rows[0].reason,"Corrected reason");
    assert.equal((await readView("phones",receipt.id)).total,0);
    assert.equal((await readView("history",receipt.id)).total,2);
    assert.equal((await readView("history",target.id)).total,1);
    const transferCustomer={customer_id:uuid(3)};
    const changeCustomer=await preview("customer",target.id,null,transferCustomer);
    assert.equal(changeCustomer.after.customer_code,"CUS-2");
    await apply("customer",target.id,null,transferCustomer,changeCustomer,uuid(22));
    const links=(await db.query("select c.customer_id,j.customer_id job_customer,d.current_owner_customer_id device_customer,c.reason "+
      "from greenloop_private.customer_rma_cases c join jobs j on j.id=c.job_id join devices d on d.id=c.device_id where c.id=$1",[saved.id])).rows[0];
    assert.equal(links.customer_id,uuid(3));assert.equal(links.job_customer,uuid(3));assert.equal(links.device_customer,uuid(3));
    assert.equal(links.reason,"Corrected reason");
    await db.exec("insert into initial_qc_inspections select id from jobs");
    await assert.rejects(preview("customer",target.id,null,{customer_id:uuid(2)}),{code:"22023"});
    const metadata={reason:"Audited explanation after QC",previous_reference:"NEW",destination_id:null};
    const review=await preview("phone",target.id,saved.id,metadata);
    await db.exec("update jobs set current_status='final_qc_pending'");
    await assert.rejects(apply("phone",target.id,saved.id,metadata,review,uuid(24)),{code:"40001"});
    await db.exec("set fixture.office='off'");
    await assert.rejects(readView("history",target.id),{code:"42501"});
    await db.exec("reset fixture.office; set fixture.tv='on'");
    await assert.rejects(readView("history",target.id),{code:"42501"});
    await db.exec("reset fixture.tv");
    await assert.rejects(db.exec("delete from greenloop_private.rma_correction_audit"),{code:"55000"});
    assert.equal((await readView("history",target.id)).total,2);
    await db.exec("set role anon");
    assert.equal(await marker(),"20261223-rma-correction-2");
    await assert.rejects(readView("history",target.id),{code:"42501"});
    await db.exec("reset role");

    await db.exec("insert into initial_qc_inspections select id from jobs where current_status='final_qc_pending'");
    const finalReview=await preview("phone",target.id,saved.id,metadata);
    await db.exec("create function fixture_reject_audit() returns trigger language plpgsql as $$begin raise exception 'fixture late audit failure';end$$; "+
      "create trigger fixture_late_audit before insert on greenloop_private.rma_correction_audit for each row execute function fixture_reject_audit()");
    await assert.rejects(apply("phone",target.id,saved.id,metadata,finalReview,uuid(25)),/fixture late audit failure/);
    assert.equal((await readView("phones",target.id)).rows[0].reason,"Corrected reason");
    assert.equal((await readView("history",target.id)).total,2);
    console.log("PASS",windows?"CRLF":"LF","existing receipt APIs, all three corrections, audited replay, immutable history, late rollback, QC freeze and permissions");
  }finally{await db.close();}
 }
})().catch(e=>{console.error(e.message,e.code,e.where,e.detail);process.exitCode=1;});
