"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {performance} = require("node:perf_hooks");
const {PGlite} = require(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const root = path.resolve(__dirname, "..");
const source = process.env.GREENLOOP_TEST_SOURCE || root;
const read = file => fs.readFileSync(path.join(source, file), "utf8");
const migration = fs.readFileSync(path.join(root, "supabase/migrations/20261221_439_compact_handover_reads.sql"), "utf8");
const versions = [
  "20261217_422_handover_department_breakdown.sql", "20261217_423_department_balance.sql",
  "20261221_435_workflow_handovers.sql", "20261221_436_stage_balances.sql",
  "20261221_437_stock_movements.sql", "20261221_438_stock_intake_parts.sql"
];
const cut = (file, start, end) => {
  const s = read(file);
  return s.slice(s.indexOf(start), s.indexOf(end));
};
const crlf = value => value.replace(/\r?\n/g, "\r\n");
async function create(windows = false) {
  const db = new PGlite();
  await db.exec(read("tools/fixtures/intake-parts-handovers-base.sql"));
  await db.exec(cut("supabase/migrations/20261104_244_report_section_access.sql",
    "create or replace function greenloop_private.rp_require(", "create or replace function greenloop_private.rp_dates("));
  await db.exec(cut("supabase/migrations/20261217_421_department_handovers.sql",
    "create or replace function greenloop_private.department_handover_route(", "create or replace function public.get_department_handovers_v1("));
  for (const file of versions) {
    const sql = read("supabase/migrations/" + file);
    await db.exec(windows ? crlf(sql) : sql);
  }
  await db.exec(`
    create function fixture_uuid(n bigint) returns uuid language sql immutable as $$
      select ('00000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid
    $$;
    insert into locations select fixture_uuid(n),code from (values
      (1,'RECEIVING'),(2,'INITIAL-QC'),(3,'LAB'),(4,'FRAME'),(5,'FINAL-QC'),(6,'PRODUCTION'),(7,'BOX-ENTRY'),(8,'OUTBOUND')
    ) l(n,code);
    insert into user_profiles values(fixture_uuid(9),'Saved Action User');
    insert into receiving_batches values(fixture_uuid(2),'BATCH-2026-0199',15000);
  `);
  return db;
}
async function seed(db, n) {
  await db.exec(`
    create table fixture_phones as
    select i,fixture_uuid(100000+i) d,fixture_uuid(200000+i) j,
      timestamptz '2026-09-15 03:00Z' + (i%92)*interval '1 day' + (i%700)*interval '1 minute' t
    from generate_series(1,${n}) i;
    insert into devices select d,'3999'||lpad(i::text,11,'0'),null,null,'Fixture '||(i%20),128,'Black',null from fixture_phones;
    insert into jobs(id,device_id,created_at,received_at,received_by,receiving_batch_id,ownership_type,job_type)
    select j,d,t,t,fixture_uuid(9),fixture_uuid(2),'company_owned','company_refurbishment' from fixture_phones;
    insert into device_location_history
    select fixture_uuid(1000000+i*20+k),d,j,fixture_uuid(src),fixture_uuid(dst),t+lag,fixture_uuid(9),reason
    from fixture_phones cross join lateral (values
      (1,null::integer,1,interval '0 hours','Stock batch IMEI received'),
      (2,1,case when i%5=0 then 4 else 3 end,interval '8 hours','Issued saved inspection'),
      (3,case when i%5=0 then 4 else 3 end,5,interval '2 days','Submitted to Last QC'),
      (4,5,6,interval '3 days','Passed Last QC'),
      (5,6,7,interval '5 days','Box draft'),
      (6,7,8,interval '6 days','Accounts verified box')
    ) m(k,src,dst,lag,reason) where k<5 or i%3=0;
    insert into device_events(id,device_id,job_id,created_at,event_type,event_data,actor_id,event_title)
    select fixture_uuid(8000000+i*20+k),d,j,t+lag,event_type,payload,fixture_uuid(9),event_type from fixture_phones
    cross join lateral (values
      (1,'stock_batch_imei_received',interval '0 hours','{}'::jsonb),
      (2,'initial_qc_saved',interval '6 hours','{}'::jsonb),
      (3,'initial_qc_issued',interval '8 hours',jsonb_build_object('destination',case when i%5=0 then 'b_dept' else 'lab_glass' end)),
      (4,'box_accounts_verified',interval '6 days',jsonb_build_object('box_number','BOX-'||(i/20)))
    ) e(k,event_type,lag,payload) where k<4 or i%3=0;
    insert into final_qc_inspections
    select fixture_uuid(4000000+i),d,j,t+interval '3 days','pass',false,1,'A',95,false,null from fixture_phones;
    insert into greenloop_private.lab_parts_holds(device_id,job_id,id,held_at,held_by,released_at,released_by,release_request_id)
    select d,j,fixture_uuid(500000+i),t+interval '12 hours',fixture_uuid(9),t+interval '20 hours',fixture_uuid(9),fixture_uuid(510000+i)
    from fixture_phones where i%7=0 and i%5<>0;
    insert into greenloop_private.chaman_lines values(fixture_uuid(600001),fixture_uuid(100001),null);
    insert into greenloop_private.chaman_documents values(fixture_uuid(610001),'CH-1');
    insert into greenloop_private.chaman_events(line_id,device_id,occurred_at,event_order,action,id,job_id,document_id,actor,details)
    select fixture_uuid(600001),d,t+interval '4 days',1,'send',fixture_uuid(620001),j,fixture_uuid(610001),fixture_uuid(9),'{}'
    from fixture_phones where i=1;
    insert into supplier_returns(id,device_id,job_id,requested_at,status,requested_by,return_number,handed_over_at,handed_over_by)
    select fixture_uuid(700000+i),d,j,t+interval '4 days','returned',fixture_uuid(9),'SR-'||i,t+interval '6 days',fixture_uuid(9)
    from fixture_phones where i%17=0 and i%3<>0;
    -- Existing date/device indexes used by production readers, plus
    -- representative primary keys and lookup statistics.
    create index fixture_move_time on device_location_history(moved_at,to_location_id,device_id);
    create index fixture_move_job on device_location_history(job_id,device_id,moved_at);
    create index fixture_event_time on device_events(created_at,id);
    create index fixture_event_job on device_events(job_id,device_id,created_at)
      where event_type in ('stock_batch_imei_received','replacement_received');
    create index fixture_inspection_job on final_qc_inspections(job_id,device_id,inspected_at);
    analyze;
  `);
}
const signature = async (db,name,args) => (await db.query(
  "select public."+name+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") v",args)).rows[0].v;
const marker = async db => (await db.query("select public.get_compact_handover_reads_version() v")).rows[0].v;
const report = { from:"2026-11-01T00:00", to:"2026-12-21T23:59" };
const stock = (db,v,selection={}) => signature(db,"get_stock_movements_v"+v,
  [selection.from||report.from,selection.to||report.to,selection.department??null,selection.offset||0,
   selection.asOf??null,selection.snapshot??null,selection.metric??null,selection.reason??null,selection.kind??null]);
const workflow = (db,v,selection={}) => signature(db,"get_workflow_handovers_v"+v,
  [selection.from||report.from,selection.to||report.to,selection.scope??null,selection.offset||0,
   selection.asOf??null,selection.snapshot??null]);
const pinned = p => ({asOf:p.as_of,snapshot:p.snapshot});

(async()=>{
  for(const windows of [false,true]){
    const db=await create(windows);
    try{
      await seed(db,300);
      const before=await db.query("select count(*)::int as phones from devices");
      const oldStock=await stock(db,2),oldTransfers=await workflow(db,1);
      const sql=windows?crlf(migration):migration;
      await db.exec(sql);assert.equal(await marker(db),"20261221-compact-handover-reads-1");
      await db.exec(sql);assert.equal(await marker(db),"20261221-compact-handover-reads-1");
      const s=await stock(db,3),w=await workflow(db,2);
      assert.equal(s.version,"20261221-stock-movements-3");
      assert.equal(w.version,"20261221-workflow-handovers-2");
      assert.deepEqual(s.totals,oldStock.totals);
      assert.deepEqual(s.stock_totals,oldStock.stock_totals);
      assert.deepEqual(w.totals,oldTransfers.totals);
      for(const [department,metric] of [["initial_qc","in"],["laboratory","out"],["ready_stock","out"],["ready_stock","closing"]]){
        const args={department,metric};
        const old=await stock(db,2,{...args,...pinned(oldStock)});
        const next=await stock(db,3,{...args,...pinned(s)});
        assert.deepEqual(next.breakdown,old.breakdown);
        assert.deepEqual(next.rows,old.rows);
        assert.equal(next.total,s.totals[department][metric]);
      }
      for(const scope of ["initial","to_qc","qc_ready","from_qc"]){
        const old=await workflow(db,1,{scope,...pinned(oldTransfers)});
        const next=await workflow(db,2,{scope,...pinned(w)});
        assert.deepEqual(next.rows,old.rows);
        assert.equal(next.rows.length,Math.min(50,next.total));
      }
      const page=await workflow(db,2,{scope:"qc_ready",offset:50,...pinned(w)});
      assert.equal(page.rows.length,Math.min(50,page.total-50));
      assert(page.rows.every(row=>row.final_grade==="A"&&row.final_battery_health===95));
      const kind=await stock(db,3,{kind:"new_stock_initial",offset:50,...pinned(s)});
      assert.equal(kind.total,s.stock_totals.new_stock_initial);
      assert(kind.rows.every(row=>row.kind==="new_stock_initial"));
      await db.exec("update final_qc_inspections set final_grade='B' where inspected_at>='2026-11-01'");
      await assert.rejects(()=>workflow(db,2,{scope:"qc_ready",...pinned(w)}),/Transfers changed/);
      await db.exec("set role authenticated; select set_config('fixture.office','off',false);");
      await assert.rejects(()=>workflow(db,2),/denied/);
      await assert.rejects(()=>stock(db,3),/denied/);
      await db.exec("reset role;set role anon");
      assert.equal(await marker(db),"20261221-compact-handover-reads-1");
      await assert.rejects(()=>stock(db,3),/permission denied/);
      await db.exec("reset role");
      assert.deepEqual(await db.query("select count(*)::int as phones from devices"),before);
      await db.exec("begin; alter table greenloop_private.compact_handover_reads_installation disable row level security");
      assert.equal(await marker(db),null);
      await assert.rejects(()=>db.exec(migration),/differ/);await db.exec("rollback");
      console.log("PASS",windows?"CRLF":"LF","exact prior totals, reasons, 50-row IMEI lists, saved QC, snapshot changes, authorization and repeat");
    } finally{await db.close();}
  }
  const db=await create();
  try {
    const fail=migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Injected final validation failure';end;$$;");
    await assert.rejects(()=>db.exec(fail),/Injected final/);await db.exec("rollback");
    assert.equal((await db.query("select to_regprocedure('public.get_compact_handover_reads_version()') v")).rows[0].v,null);
    await seed(db,12000);
    await db.exec(migration);
    // Match the screenshot's range. Keep the timeout fixed while exercising
    // both summary and page calls on a full disposable history.
    await db.exec("set statement_timeout='5s'");
    const ms=async(name,call)=>{
      const start=performance.now();const data=await call();
      console.log(`${name}: ${Math.round(performance.now()-start)} ms`);
      assert(performance.now()-start<5000, name+" exceeded the 5-second fixture budget");
      return data;
    };
    const s=await ms("51-day balances and stock movements",()=>stock(db,3));
    const w=await ms("51-day workflow transfers",()=>workflow(db,2));
    const b=await ms("51-day balance Out IMEI page",()=>stock(db,3,{department:"ready_stock",metric:"out",offset:50,...pinned(s)}));
    const t=await ms("51-day Last QC → Ready Stock IMEI page",()=>workflow(db,2,{scope:"qc_ready",offset:50,...pinned(w)}));
    assert.equal(b.rows.length,50);assert.equal(t.rows.length,50);
    assert(s.stock_totals.new_stock_initial>5000);assert(w.totals.qc_ready>5000);
    for(const row of Object.values(s.totals))assert.equal(row.opening+row.in-row.out,row.closing);
    console.log("PASS 12,000 phones, six saved movements per exported phone, 51 days, same 5-second fixture timeout, no live database writes");
  } finally{await db.close();}
})().catch(e=>{console.error(e.stack,e.where||"");process.exitCode=1;});
