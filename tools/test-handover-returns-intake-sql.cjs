"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {PGlite} = require(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const root = path.resolve(__dirname,".."), source = process.env.GREENLOOP_TEST_SOURCE || root;
const read = (name, base = source) => fs.readFileSync(path.join(base,name),"utf8");
const {fixture} = require("./test-handover-current-exports-sql.cjs");
const migration = read("supabase/migrations/20261221_441_handover_returns_intake.sql",root);
const expectedVersion = "20261221-handover-returns-intake-1";
const dates = ["2026-09-01T00:00","2026-11-30T23:59"];
const postgres = async (db,sql,args=[]) => (await db.query(sql,args)).rows[0].v;
const marker = db => postgres(db,"select public.get_handover_returns_intake_version() v");
const get = (db,scope,range=[],key=null,offset=null,snapshot=null) => postgres(db,
  "select public.get_handover_returns_intake_v1($1,$2,$3,$4,$5,$6) v",
  [scope,range[0]??null,range[1]??null,key,offset,snapshot]);
const convert = (sql,crlf) => crlf ? sql.replace(/\r?\n/g,"\r\n") : sql;

(async()=>{
  for (const crlf of [false,true]) {
    const db=new PGlite();
    try {
      await fixture(db,crlf);
      for (const name of [
        "20261221_440_handover_current_exports.sql"
      ]) await db.exec(convert(read("supabase/migrations/"+name),crlf));
      await db.exec(convert(read("tools/fixtures/handover-returns-intake.sql",root),crlf));
      await db.exec("create or replace function public.has_page_capability_v1(p text,c text) returns boolean language sql as $$"+
        "select c='view' and current_setting('fixture.'||p,true) is distinct from 'off'$$");
      const input = convert(migration,crlf);
      await db.exec(input);
      assert.equal(await marker(db),expectedVersion);
      await db.exec(input);
      assert.equal(await marker(db),expectedVersion);

      const returns=await get(db,"returns",dates);
      assert.deepEqual(returns.counts,{actual:1,archived:96,other_return:1});
      assert.deepEqual(returns.rows,[]);
      const archived=await get(db,"returns",dates,"archived",0,returns.snapshot);
      assert.equal(archived.rows.length,50);
      const rest=await get(db,"returns",dates,"archived",50,returns.snapshot);
      assert.equal(rest.rows.length,46);
      assert.equal(new Set([...archived.rows,...rest.rows].map(row=>row.return_number)).size,96);
      assert.equal((await get(db,"returns",dates,"actual",0,returns.snapshot)).rows[0].return_number,"RET-LATEST");
      assert.equal((await get(db,"returns",["2026-10-12T00:00","2026-10-14T23:59"])).counts.archived,0);

      const intake=await get(db,"intake");
      assert.deepEqual(intake.counts,{stock_received:10,new_intake:1,pending:5,difference:4,returned_before_imei:2,
        rma:1,outside_intake:1,reserved_before_imei:0,other_stock:0});
      const batch=await get(db,"intake",[],"difference",0,intake.snapshot);
      assert.equal(batch.row_count,1);
      assert.equal(batch.rows[0].batch,"BATCH-2026-0199-(10)");
      assert.equal(batch.rows[0].difference,4);

      await db.exec("update receiving_batches set planned_quantity=11");
      await assert.rejects(get(db,"intake",[],"difference",0,intake.snapshot),{code:"40001"});
      await assert.rejects(get(db,"intake",dates),{code:"22023"});
      await assert.rejects(get(db,"returns",dates,"archived",1,returns.snapshot),{code:"22023"});
      await db.exec("set role authenticated; set fixture.imei_entry='off'");
      await assert.rejects(get(db,"intake"),{code:"42501"});
      assert.equal((await get(db,"returns",dates)).counts.archived,96);
      await db.exec("reset fixture.imei_entry; set fixture.stock_received='off'");
      await assert.rejects(get(db,"intake"),{code:"42501"});
      await db.exec("reset fixture.stock_received; set fixture.report_lab_qc_handover_search='off'");
      await assert.rejects(get(db,"returns",dates),{code:"42501"});
      assert.equal((await get(db,"intake")).counts.pending,6);
      await db.exec("reset fixture.report_lab_qc_handover_search; set fixture.office='off'");
      await assert.rejects(get(db,"returns",dates),{code:"42501"});
      await assert.rejects(get(db,"intake"),{code:"42501"});
      await db.exec("reset fixture.office; reset role; set role anon");
      assert.equal(await marker(db),expectedVersion);
      await assert.rejects(get(db,"intake"),{code:"42501"});
      await db.exec("reset role");
      await db.exec("update greenloop_private.handover_returns_intake_installation set hash='invalid'");
      assert.equal(await marker(db),null);
      await assert.rejects(db.exec(input),/Existing Handover Returns and Intake installation needs review/);
      await db.exec("rollback");
      console.log("PASS",crlf?"CRLF":"LF","previous installers, actual/archive/other returns, range, 50-row pages, batch arithmetic, role guards, snapshot and repeat");
    } finally {await db.close();}
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
