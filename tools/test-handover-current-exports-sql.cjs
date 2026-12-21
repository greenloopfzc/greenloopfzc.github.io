"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {PGlite} = require(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const root = path.resolve(__dirname, "..");
const source = process.env.GREENLOOP_TEST_SOURCE || root;
const read = file => fs.readFileSync(path.join(source, file), "utf8");
const migration = fs.readFileSync(path.join(root, "supabase/migrations/20261221_440_handover_current_exports.sql"), "utf8");
const version = "20261221-handover-current-exports-2";
const cut = (file, start, end) => {
  const sql = read(file);
  const a = sql.indexOf(start), b = sql.indexOf(end, a + start.length);
  assert(a >= 0 && b > a);
  return sql.slice(a, b);
};
const sidebarBranch = cut("supabase/migrations/20261111_288_replacement_original_stock.sql",
  " if greenloop_private.sbn_can('stock_exported')then", " if greenloop_private.sbn_can('ready_stock_journey')then");
const sidebar = branch => "create or replace function greenloop_private.sbn_counts() returns jsonb language plpgsql as $$\n" +
  "declare n bigint; result jsonb := '{}'; begin\n" + branch + "\nreturn result; end;$$;";
const windows = sql => sql.replace(/\r?\n/g, "\r\n");

const chamanMigration = "supabase/migrations/20261118_324_chaman_bulk_return.sql";
const sidebarCustodyPatch = cut(chamanMigration,
  "sig:=$patch$greenloop_private.sbn_counts()$patch$;", "sig:=$patch$greenloop_private.chaman_preview(text,jsonb)$patch$;")
  .split("\n").find(line => line.startsWith("updated:=regexp_replace("));
assert(sidebarCustodyPatch?.includes("greenloop_private.company_job_available(j.id)"));

async function installSidebarFixture(db, branch) {
  await db.exec(sidebar(branch));
  await db.exec("do $apply$ declare updated text:=pg_get_functiondef('greenloop_private.sbn_counts()'::regprocedure);" +
    "begin " + sidebarCustodyPatch + " execute updated; end; $apply$;");
}

async function fixture(db, crlf) {
  await db.exec(read("tools/fixtures/intake-parts-handovers-base.sql"));
  await db.exec(cut("supabase/migrations/20261104_244_report_section_access.sql",
    "create or replace function greenloop_private.rp_require(", "create or replace function greenloop_private.rp_dates("));
  await db.exec(cut("supabase/migrations/20261217_421_department_handovers.sql",
    "create or replace function greenloop_private.department_handover_route(", "create or replace function public.get_department_handovers_v1("));
  for (const file of [
    "20261217_422_handover_department_breakdown.sql", "20261217_423_department_balance.sql",
    "20261221_435_workflow_handovers.sql", "20261221_436_stage_balances.sql",
    "20261221_437_stock_movements.sql", "20261221_438_stock_intake_parts.sql",
    "20261221_439_compact_handover_reads.sql"
  ]) {
    const sql = read("supabase/migrations/" + file);
    await db.exec(crlf ? windows(sql) : sql);
  }
  await db.exec(
    "create function public.has_page_capability_v1(p text,c text) returns boolean language sql as $$" +
    "select p='stock_exported' and c='view' and current_setting('fixture.stock_exported',true) is distinct from 'off'$$;" +
    cut("supabase/migrations/20261107_262_sidebar_counts.sql",
      "create or replace function greenloop_private.sbn_can(", "create or replace function greenloop_private.sbn_counts("));
  await db.exec("alter table greenloop_private.chaman_lines add column phase text");
  await db.exec(cut(chamanMigration,
    "create or replace function greenloop_private.company_job_available(", "create or replace function greenloop_private.bct_target("));
  await installSidebarFixture(db,crlf ? windows(sidebarBranch).replaceAll("on w.box_id", "on \t w.box_id") : sidebarBranch);
  await db.exec(`
    create function fixture_uuid(n bigint) returns uuid language sql immutable as $$
      select ('00000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid
    $$;
    alter table public.jobs add column current_status text;
    insert into devices
    select fixture_uuid(i),'3999'||lpad(i::text,11,'0'),null,null,'Fixture '||i,128,'Black',
      case when i=126 then now() end
    from generate_series(1,132) i;
    insert into jobs(id,device_id,current_status,deleted_at)
    select fixture_uuid(200+i),fixture_uuid(i),case when i=128 then 'ready' else 'shipped' end,
      case when i=127 then now() end
    from generate_series(1,132) i;
    insert into greenloop_private.box_workflow
    select fixture_uuid(i),state from (values (1,'exported'),(2,'exported'),(3,'recheck'),(4,'accounts')) b(i,state);
    insert into export_box_items(box_id,job_id,device_id)
    select fixture_uuid(case when i=129 then 3 else 1 end),fixture_uuid(200+i),fixture_uuid(i)
    from generate_series(1,132) i;
    insert into export_box_items(box_id,job_id,device_id) values
      (fixture_uuid(2),fixture_uuid(201),fixture_uuid(1)),
      (fixture_uuid(4),fixture_uuid(325),fixture_uuid(125));
    insert into greenloop_private.chaman_lines(id,device_id,phase,voided_at) values
      (fixture_uuid(3001),fixture_uuid(130),'chaman',null),
      (fixture_uuid(3002),fixture_uuid(131),'return_in_transit',null),
      (fixture_uuid(3003),fixture_uuid(132),'dispatch_in_transit',now());
  `);
}
const value = async (db, sql, args = []) => (await db.query(sql,args)).rows[0].v;
const marker = db => value(db, "select public.get_handover_current_exports_version() v");
const list = (db,offset=null,snapshot=null) => value(db,"select public.get_handover_current_exports_v1($1,$2) v",[offset,snapshot]);
const imei = i => "3999" + String(i).padStart(11,"0");

module.exports = {fixture};

if (require.main === module) (async () => {
  for (const crlf of [false,true]) {
    const db = new PGlite();
    try {
      await fixture(db,crlf);
      const install = crlf ? windows(migration) : migration;
      await db.exec(install);
      assert.equal(await marker(db), version);
      await db.exec(install);
      assert.equal(await marker(db), version);
      const summary = await list(db);
      assert.equal(summary.total, 126);
      assert.deepEqual(summary.rows, []);
      assert.equal(await value(db,"select (greenloop_private.sbn_counts()->>'stock_exported')::int v"), summary.total);
      const pages = [];
      for (const offset of [0,50,100]) {
        const page = await list(db,offset,summary.snapshot);
        assert.equal(page.total,126);
        assert.equal(page.offset,offset);
        assert.equal(page.rows.length,Math.min(50,126-offset));
        pages.push(...page.rows);
      }
      assert.deepEqual(pages.map(phone=>phone.imei),[...Array.from({length:125},(_,i)=>imei(i+1)),imei(132)]);
      assert.deepEqual(Object.keys(pages[0]).sort(),["color","imei","model","serial_number","storage_gb"]);
      for (const args of [[1,summary.snapshot],[150,summary.snapshot],[0,null],[null,summary.snapshot],[0,"broken"]]) {
        await assert.rejects(list(db,...args),{code:"22023"});
      }
      await db.exec("update jobs set current_status=case when id=fixture_uuid(202) then 'ready' else 'shipped' end where id in (fixture_uuid(202),fixture_uuid(328))");
      const refreshed = await list(db);
      assert.equal(refreshed.total,summary.total);
      assert.notEqual(refreshed.snapshot,summary.snapshot);
      await assert.rejects(list(db,50,summary.snapshot),{code:"40001"});
      await db.exec("update greenloop_private.chaman_lines set phase='company' where device_id=fixture_uuid(131)");
      const returned = await list(db);
      assert.equal(returned.total,127);
      assert.equal(await value(db,"select (greenloop_private.sbn_counts()->>'stock_exported')::int v"),returned.total);
      assert((await list(db,100,returned.snapshot)).rows.some(phone=>phone.imei===imei(131)));
      await db.exec("update greenloop_private.box_workflow set state='recheck'");
      const empty = await list(db);
      assert.equal(empty.total,0);
      assert.deepEqual((await list(db,0,empty.snapshot)).rows,[]);
      for (const flag of ["office","view","report_lab_qc_handover","stock_exported","tv"]) {
        await db.exec("set role authenticated; set fixture."+flag+"='"+(flag==="tv"?"on":"off")+"'");
        await assert.rejects(list(db),{code:"42501"});
        await assert.rejects(list(db,0,empty.snapshot),{code:"42501"});
        await db.exec("reset role; reset fixture."+flag);
      }
      await db.exec("set role authenticated; set fixture.report_lab_qc_handover_search='off'");
      assert.equal((await list(db)).total,0);
      await db.exec("reset role; set role anon");
      assert.equal(await marker(db),version);
      await assert.rejects(list(db),{code:"42501"});
      await db.exec("reset role");
      await db.exec("update greenloop_private.handover_current_exports_installation set hash='damaged'");
      assert.equal(await marker(db),null);
      await assert.rejects(db.exec(install),/Existing Currently Exported installation needs review/);
      await db.exec("rollback");
      console.log("PASS",crlf?"CRLF":"LF","actual compact prerequisites, patched sidebar parity, Chaman custody, deduplication, 50-row pages, snapshot changes, zero, permissions and repeat verification");
    } finally { await db.close(); }
  }
  const db = new PGlite();
  try {
    await fixture(db,false);
    const oldWithoutCustody = migration.replace(/\n\s+and greenloop_private\.company_job_available\(j\.id\)/g,"");
    await assert.rejects(db.exec(oldWithoutCustody),/could not be verified against the sidebar/);
    await db.exec("rollback");
    assert.equal(await value(db,"select to_regprocedure('public.get_handover_current_exports_v1(integer,text)') v"),null);
    console.log("PASS reproduced the earlier installer error using the migrated sidebar and verified rollback");
    await installSidebarFixture(db,sidebarBranch.replace("j.current_status='shipped'","j.current_status='ready'"));
    await assert.rejects(db.exec(migration),/could not be verified against the sidebar/);
    await db.exec("rollback");
    assert.equal(await value(db,"select to_regprocedure('public.get_handover_current_exports_v1(integer,text)') v"),null);
    assert.equal(await value(db,"select count(*)::int v from greenloop_private.capability_rpc_rules where rpc_name='get_handover_current_exports_v1'"),0);
    assert.equal(await value(db,"select public.get_compact_handover_reads_version() v"),"20261221-compact-handover-reads-1");
    console.log("PASS sidebar predicate drift causes late atomic rollback");
  } finally { await db.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
