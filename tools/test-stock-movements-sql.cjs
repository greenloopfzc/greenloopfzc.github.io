'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {PGlite}=require(process.env.PGLITE_MODULE||'@electric-sql/pglite');
const root=path.resolve(__dirname,'..'),source=process.env.GREENLOOP_TEST_SOURCE||root;
const read=p=>fs.readFileSync(path.join(root,p),'utf8'),prior=p=>fs.readFileSync(path.join(source,p),'utf8');
const migration=read('supabase/migrations/20261221_437_stock_movements.sql');
const version='20261221-stock-movements-1',uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
async function setup(){
 const db=new PGlite();await db.exec(read('tools/fixtures/stock-movements-base.sql'));
 const rp=prior('supabase/migrations/20261104_244_report_section_access.sql');
 await db.exec(rp.slice(rp.indexOf('create or replace function greenloop_private.rp_require('),rp.indexOf('create or replace function greenloop_private.rp_dates(')));
 const hand=prior('supabase/migrations/20261217_421_department_handovers.sql');
 await db.exec(hand.slice(hand.indexOf('create or replace function greenloop_private.department_handover_route('),hand.indexOf('create or replace function public.get_department_handovers_v1(')));
 await db.exec(prior('supabase/migrations/20261217_422_handover_department_breakdown.sql'));
 await db.exec(prior('supabase/migrations/20261217_423_department_balance.sql'));
 await db.exec(prior('supabase/migrations/20261221_436_stage_balances.sql'));
 for(const [n,code]of [[1,'FINAL-QC'],[2,'PRODUCTION'],[3,'INITIAL-QC'],[4,'LAB'],[5,'FRAME'],[7,'GLASS'],[8,'RECEIVING'],[9,'BOX-ENTRY'],[10,'OUTBOUND'],[11,'PACKING']])await db.query('insert into locations values($1,$2)',[uuid(n),code]);
 let id=8000;
 const d=n=>uuid(1000+n),j=n=>uuid(2000+n);
 async function phone(n){
  await db.query('insert into devices values($1,$2,null,null,$3,128,$4,null)',[d(n),'3999'+String(n).padStart(11,'0'),'Synthetic Model','Black']);
  await db.query("insert into jobs values($1,$2,'2026-11-01',null)",[j(n),d(n)]);
 }
 async function move(n,from,to,time,reason='Saved transfer'){
  await db.query('insert into device_location_history values($1,$2,$3,$4,$5,$6,null,$7)',[uuid(++id),d(n),j(n),from?uuid(from):null,uuid(to),time,reason]);
 }
 async function event(n,type,time,destination=null,title=type){
  await db.query('insert into device_events values($1,$2,$3,$4,$5,$6,null,$7)',[uuid(++id),d(n),j(n),time,type,{destination},title]);
 }
 const oldTime='2026-11-30T19:59:59.999999Z';
 const at=hour=>'2026-12-01T'+String(hour).padStart(2,'0')+':00:00Z';
 for(let n=1;n<=13;n++)await phone(n);
 await move(1,0,8,oldTime);await event(1,'stock_batch_imei_received',oldTime);
 await event(1,'initial_qc_saved',at(1));await move(1,8,4,at(2));
 await move(2,0,8,'2026-11-30T20:00:00Z');await event(2,'replacement_received','2026-11-30T20:00:00Z');
 await move(3,0,8,oldTime);await event(3,'initial_qc_saved',at(2));
 await event(3,'initial_qc_direct_ready',at(2));await move(3,8,2,at(2));
 await move(4,0,8,'2026-11-30T18:00:00Z');await event(4,'initial_qc_saved',oldTime);
 await move(4,8,2,at(3));await move(4,2,11,at(4));await move(4,11,9,at(5));
 await move(4,9,10,at(6),'Accounts verified box');await event(4,'box_accounts_verified',at(6));
 await move(5,0,2,oldTime);
 const line=uuid(9005);
 await db.query("insert into greenloop_private.chaman_lines values($1,$2,null)",[line,d(5)]);
 await db.query("insert into greenloop_private.chaman_events(line_id,device_id,occurred_at,event_order,action) values($1,$2,$3,1,'send'),($1,$2,$4,2,'company_receive')",[line,d(5),at(1),at(2)]);
 await move(5,2,3,at(6),'Ready Stock rework to Lab & Glass Issuance');await event(5,'ready_stock_rework_started',at(6),'issuance');
 await move(6,0,2,oldTime);await move(6,2,10,at(3));await event(6,'box_accounts_verified',at(3));
 await move(6,10,9,at(4),'Exported box returned for Recheck');await event(6,'box_returned_for_recheck',at(4),null,'Exported box returned for Recheck');
 await db.query("insert into stock_out_records values($1,$2,'00000000-0000-0000-0000-000000009006')",[j(6),at(5)]);await event(6,'stock_out_completed',at(5));
 await move(7,0,3,'2026-11-30T18:00:00Z');await event(7,'initial_qc_saved',oldTime);
 await db.query('insert into greenloop_private.workflow_reopened_qc values($1,$2,$3,$4)',[d(7),j(7),at(1),{receipt:{}}]);
 await event(7,'initial_qc_resaved',at(5));
 await move(8,0,4,oldTime);
 await db.query('insert into greenloop_private.lab_parts_holds(device_id,held_at,released_at,job_id) values($1,$2,$3,$4)',[d(8),at(1),at(2),j(8)]);
 await move(8,4,1,at(3));
 await move(9,0,5,oldTime);await move(9,5,1,at(3));await move(9,1,2,at(4));
 await move(10,0,2,oldTime);
 await db.query("insert into supplier_returns(device_id,job_id,requested_at,status,closed_at,archived_at) values($1,$2,$3,'cancelled',$4,null)",[d(10),j(10),at(1),at(3)]);
 await move(11,0,3,oldTime);await move(11,3,1,at(8));await move(11,1,5,at(8)); // automatic routing is one effective transfer
 await move(12,0,2,oldTime);await move(12,2,9,at(3)); // still in stock waiting for Accounts
 await move(13,0,2,oldTime);
 await db.query('insert into export_boxes values($1,$2)',[uuid(9013),at(5)]);
 await db.query("insert into greenloop_private.box_workflow values($1,'legacy')",[uuid(9013)]);
 await db.query('insert into export_box_items values($1,$2,$3,$4)',[uuid(9013),j(13),d(13),at(4)]);
 for(let n=20;n<143;n++){
  await phone(n);await move(n,0,2,oldTime);
 }
 await db.query('insert into user_profiles values($1,$2)',[uuid(6),'Saved Action User']);
 await db.query("update supplier_returns set id=$1,return_number='SR-0001',requested_by=$2,closed_by=$2 where device_id=$3",[uuid(9010),uuid(6),d(10)]);
 await db.query("update greenloop_private.chaman_events set id=case when action='send' then $1::uuid else $2::uuid end,job_id=$3,actor=$4,details=$5",[uuid(9001),uuid(9002),j(5),uuid(6),{imei:'399900000000005'}]);
 await phone(15);await move(15,0,4,oldTime);
 await phone(16);await move(16,0,5,oldTime);
 await phone(17);await move(17,0,3,oldTime);
 const outgoing=uuid(9050),returnDoc=uuid(9051);
 await db.query("insert into greenloop_private.chaman_documents values($1,'CH-OUT'),($2,'CH-RETURN')",[outgoing,returnDoc]);
 const chaman=async(n,order,type,hour,doc)=>db.query(
  "insert into greenloop_private.chaman_events values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
  [uuid(9100+n),d(n),at(hour),order,type,uuid(9200+order),j(n),doc,uuid(6),{imei:'3999'+String(n).padStart(11,'0')}]);
 await chaman(15,10,'send',4,outgoing);
 await chaman(16,11,'send',4,outgoing);
 await chaman(16,12,'shop_receive',5,outgoing);
 await chaman(16,13,'return_send',6,returnDoc);
 await chaman(16,14,'company_receive',10,returnDoc); // after the partial test window
 await chaman(17,15,'send',2,outgoing);
 await chaman(17,16,'shop_receive',3,outgoing);
 await chaman(17,17,'return_send',4,returnDoc);
 await chaman(17,18,'company_receive',5,returnDoc);
 await chaman(17,19,'company_receipt_undone',6,returnDoc);
 await chaman(17,20,'company_receive',7,returnDoc);
 await phone(18);await move(18,0,2,oldTime);
 await db.query("insert into supplier_returns(id,return_number,imei_1,device_id,job_id,requested_at,status,requested_by,handed_over_at,handed_over_by) values($1,'SR-0002',$2,$3,$4,$5,'returned',$6,$7,$6)",
  [uuid(9018),'399900000000018',d(18),j(18),at(1),uuid(6),at(3)]);
 await db.query("insert into supplier_returns(id,return_number,serial_number,requested_at,status,requested_by) values($1,'SR-0003','SERIAL-OLD',$2,'approved',$3)",[uuid(9019),at(1),uuid(6)]);
 await phone(19);await move(19,0,8,at(5),'Replacement received into original stock');
 await db.query('update jobs set received_at=$1,received_by=$2 where id=$3',[at(5),uuid(6),j(19)]);
 await db.query('insert into greenloop_private.srp_phone_links values($1,$2,$3)',[uuid(9018),j(19),d(19)]);
 await db.query('insert into greenloop_private.srma_pairs values($1,$2)',[uuid(9018),'399900000000018']);
 await event(19,'replacement_received',at(5));
 await phone(143);await move(143,0,8,at(5),'Stock batch IMEI received');
 await db.query('update jobs set received_at=$1,received_by=$2 where id=$3',[at(5),uuid(6),j(143)]);
 await db.query("insert into supplier_returns(id,return_number,serial_number,requested_at,status,requested_by,handed_over_at) values($1,'SR-0004','SERIAL-LEGACY',$2,'returned',$3,$4)",[uuid(9043),oldTime,uuid(6),oldTime]);
 await db.query('insert into greenloop_private.srp_phone_links values($1,$2,$3)',[uuid(9043),j(143),d(143)]);
 // A reserved replacement with no received job must stay outside the count.
 await db.query('insert into greenloop_private.srma_pairs values($1,null)',[uuid(9019)]);
 await phone(144);await move(144,0,2,oldTime);await move(144,2,10,at(2),'Accounts verified box');await event(144,'box_accounts_verified',at(2));
 await move(144,10,9,at(3),'Exported box returned for Recheck');await event(144,'box_returned_for_recheck',at(3),null,'Exported box returned for Recheck');
 await move(144,9,10,at(4),'Accounts verified box');await event(144,'box_accounts_verified',at(4));await event(144,'customer_rma_reexported',at(4));
 return {db,move,at,d};
}
const day='2026-12-01';
async function readReport(db,{department=null,offset=0,snapshot=null,asOf=null,from=day,to=day+'T23:59',metric=null,reason=null,stock=null}={}){
 return (await db.query('select public.get_stock_movements_v1($1,$2,$3,$4,$5,$6,$7,$8,$9)v',
   [from,to,department,offset,asOf,snapshot,metric,reason,stock])).rows[0].v;
}
const pin=p=>({snapshot:p.snapshot,asOf:p.as_of});
const marker=async db=>(await db.query('select public.get_stock_movements_version()v')).rows[0].v;
(async()=>{
 const evidence={};
 for(const crlf of [false,true]){
  const {db,d,at}=await setup();
  try{
   const sql=crlf?migration.replace(/\r?\n/g,'\r\n'):migration;
   await db.exec(sql);assert.equal(await marker(db),version);
   await db.exec(sql);assert.equal(await marker(db),version);
   const p=await readReport(db);
   assert.equal(p.ambiguous,0);assert.equal(p.rows.length,0);
   assert.deepEqual(p.stock_totals,{
    exported:4,reexported:1,export_recheck:2,stock_out:1,
    chaman_sent:4,chaman_shop_received:2,chaman_received:4,chaman_return_sent:2,chaman_out_pending:1,chaman_return_pending:0,
    return_requested:3,return_pending:1,return_handed_over:1,return_cancelled:1,replacement_received:2
   });
   const old=(await db.query("select get_department_balance_v2('2026-12-01','2026-12-01 23:59')v")).rows[0].v;
   assert.deepEqual(p.totals,old.totals);
   evidence.summary=p;evidence.stocks={};evidence.balance={};
   for(const [stock,count] of Object.entries(p.stock_totals)){
    const page=await readReport(db,{...pin(p),stock});
    assert.equal(page.total,count);assert.equal(page.rows.length,count);
    evidence.stocks[stock]=page;
   }
   assert.equal(evidence.stocks.chaman_out_pending.rows[0].from_stage,'laboratory');
   assert.equal(evidence.stocks.chaman_out_pending.rows[0].reference,'CH-OUT');
   const partial=await readReport(db,{to:day+'T13:59',stock:'chaman_return_pending'});
   assert.equal(partial.total,1);assert.equal(partial.rows[0].reference,'CH-RETURN');
   assert(evidence.stocks.chaman_received.rows.some(r=>r.from_stage==='chaman'&&r.to_stage==='b_dept'));
   assert(evidence.stocks.return_pending.rows.some(r=>r.imei==='SERIAL-OLD'&&r.from_stage===null));
   assert(evidence.stocks.replacement_received.rows.some(r=>r.prior_imei==='399900000000018'&&r.imei==='399900000000019'&&r.from_stage==='ready_stock'&&r.to_stage==='initial_qc'));
   assert(evidence.stocks.replacement_received.rows.some(r=>r.prior_imei==='SERIAL-LEGACY'&&r.reference==='SR-0004'));
   for(const [department,totals] of Object.entries(p.totals)){
    for(const metric of ['in','out','closing']){
     const rows=[];
     const first=await readReport(db,{...pin(p),department,metric});
     for(let offset=0;offset<first.total;offset+=50){
      const page=offset===0?first:await readReport(db,{...pin(p),department,metric,offset});
      assert.equal(page.rows.length,Math.min(50,page.total-offset));rows.push(...page.rows);
     }
     assert.equal(rows.length,totals[metric]);assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
     if(metric!=='closing'){
      assert.equal(Object.values(first.breakdown).reduce((a,b)=>a+b,0),first.total);
      for(const [reason,total] of Object.entries(first.breakdown)){
       const page=await readReport(db,{...pin(p),department,metric,reason});assert.equal(page.total,total);
       assert(page.rows.every(r=>r.kind===reason));
      }
     }
     evidence.balance[department+':'+metric]={...first,rows};
    }
   }
   const out=evidence.balance['ready_stock:out'];
   assert.equal(out.breakdown.return_requested,2);
   assert.equal(out.rows.filter(r=>r.imei==='399900000000018').length,1,'Handover does not double count request');
   assert.equal(out.breakdown.reexported,1);
   assert.equal(evidence.balance['initial_qc:in'].breakdown.replacement_received,2);
   evidence.empty=await readReport(db,{from:'2026-11-01',to:'2026-11-01T23:59'});
   assert(Object.values(evidence.empty.stock_totals).every(n=>n===0));
   await db.query("update greenloop_private.chaman_documents set reference='Changed reference' where reference='CH-OUT'");
   await assert.rejects(()=>readReport(db,{...pin(p),stock:'chaman_sent'}),/changed/);
   for(const invalid of [{offset:1},{offset:50,stock:'exported'},{department:'elsewhere'},{stock:'unknown'},
    {department:'ready_stock',metric:'closing',reason:'exported'},{from:'infinity'},{to:null}])
     await assert.rejects(()=>readReport(db,invalid),/valid UAE/);
   await db.exec('set role authenticated');await readReport(db);
   for(const [key,value] of [['office','off'],['tv','on'],['view','off'],['report_lab_qc_handover','off'],['report_lab_qc_handover_search','off']]){
    await db.query('select set_config($1,$2,false)',['fixture.'+key,value]);await assert.rejects(()=>readReport(db),/denied/);
    if(key.endsWith('_search'))await readReport(db,{from:null,to:null});
    await db.query('select set_config($1,$2,false)',['fixture.'+key,key==='tv'?'off':'on']);
   }
   await db.exec('reset role;set role anon');assert.equal(await marker(db),version);await assert.rejects(()=>readReport(db),/permission denied/);
   await db.exec('reset role;begin;alter table greenloop_private.stock_movements_installation disable row level security');
   assert.equal(await marker(db),null);await assert.rejects(()=>db.exec(sql),/differ/);
   await db.exec('rollback');assert.equal(await marker(db),version);
   console.log('PASS',crlf?'CRLF':'LF','four stock cards, Chaman pending and repeated receiving, exact replacements, reconciled six-stage In/Out, filter and 50-row detail, version and access');
  }finally{await db.close();}
 }
 const {db}=await setup();
 try{
  const sql=migration.replace("notify pgrst,'reload schema';",()=>"do $$begin raise exception 'Injected late failure';end;$$;");
  await assert.rejects(()=>db.exec(sql),/Injected late failure/);await db.exec('rollback');
  assert.equal((await db.query("select to_regprocedure('public.get_stock_movements_version()')v")).rows[0].v,null);
 }finally{await db.close();}
 const output=process.env.STOCK_SQL_EVIDENCE||path.join(root,'work/stock-movements/sql-evidence.json');
 fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(evidence));
 console.log('PASS late rollback and test evidence; no live operations');
})().catch(error=>{console.error(error.stack,error.where||'');process.exitCode=1;});
