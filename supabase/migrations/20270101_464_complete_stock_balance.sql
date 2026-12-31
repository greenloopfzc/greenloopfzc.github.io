begin;

-- Summarize the same receipt units as Stock Overview, then add the RMA
-- workflow's own receipts and current phones exactly once.
create or replace function greenloop_private.csb_read(p_offset integer,p_intake jsonb)
returns jsonb language sql stable set search_path=pg_catalog,public as $report$
with receipts as materialized (
  select * from greenloop_private.sc_receipts()
), roots as materialized (
  select * from receipts where parent_batch_id is null
), outside as materialized (
  select distinct on (l.device_id) l.device_id,l.phase,
    coalesce(l.details->>'batch_id',j.receiving_batch_id::text) batch_key
  from greenloop_private.chaman_lines l left join public.jobs j on j.id=l.job_id
  where l.voided_at is null and l.phase in ('out_pending','shop','return_pending')
  order by l.device_id,l.custody_order desc,l.id
), units as materialized (
  select r.batch_id,(u->>'device_id')::uuid device_id,(u->>'job_id')::uuid job_id,
     u->>'category' category,u->>'current_status' status,u->>'stage' stage,
     coalesce((u->>'return_pending')::boolean,false) return_pending
  from greenloop_private.isu_units('{}'::jsonb) u join roots r on r.batch_id=(u->>'batch_id')::uuid
), ready as materialized (
  select job_id,device_id from greenloop_private.rsbe_current(null,null)
), boxed as materialized (
  select distinct on (i.job_id) i.job_id,w.state from public.export_box_items i
  join greenloop_private.box_workflow w on w.box_id=i.box_id and w.state in ('draft','recheck','accounts')
  order by i.job_id,(w.state='accounts') desc,w.box_id
), rma_cases as materialized (
  select c.id,c.device_id,c.job_id,c.opening_stock,j.current_status::text status,
    j.deleted_at job_deleted,d.deleted_at device_deleted,
    exists(select 1 from public.export_box_items i join greenloop_private.box_workflow w on w.box_id=i.box_id
      where i.job_id=c.job_id and i.device_id=c.device_id and w.state in ('exported','legacy')) exported,
    exists(select 1 from public.supplier_returns s where s.archived_at is null and s.status='returned'
      and (s.job_id=c.job_id or (s.job_id is null and s.device_id=c.device_id))) handed_back,
    coalesce(j.id=(
      select latest.id from public.jobs latest where latest.device_id=c.device_id and latest.deleted_at is null
      order by latest.received_at desc nulls last,latest.created_at desc,latest.id limit 1
    ),false) latest,
    exists(select 1 from greenloop_private.rma_receipt_entries e where e.case_id=c.id) on_rma_receipt
  from greenloop_private.customer_rma_cases c
  left join public.jobs j on j.id=c.job_id and j.device_id=c.device_id
  left join public.devices d on d.id=c.device_id
), current_rma as materialized (
  select r.* from rma_cases r
  where r.latest and r.job_deleted is null and r.device_deleted is null
    and r.status not in ('shipped','returned_to_customer','returned_to_supplier','rma_completed','scrap')
    and not r.exported and not r.handed_back
    and not exists(select 1 from outside o where o.device_id=r.device_id)
), supplier_company as materialized (
  select u.*,exists(select 1 from current_rma r where r.job_id=u.job_id and r.device_id=u.device_id) is_rma
  from units u where u.device_id is not null and u.category not in ('returned','exported','chaman')
    and not exists(select 1 from outside o where o.device_id=u.device_id)
), eligible as materialized (
  select b.id,b.batch_number,b.planned_quantity,
    coalesce(nullif(btrim(c.channel_name),''),nullif(btrim(b.receiving_source),''),'Not recorded') channel,
    s.supplier_code,(r.parent_batch_id is not null) replacement
  from public.receiving_batches b
  join public.stock_channels c on c.id=b.stock_channel_id and c.is_active
  join public.suppliers s on s.id=b.supplier_id and s.is_active and s.deleted_at is null
  join receipts r on r.batch_id=b.id
  where b.planned_quantity is not null
), entered_lines as (
  select b.id batch_id from eligible b join public.jobs j on j.receiving_batch_id=b.id and j.deleted_at is null
  where not exists(select 1 from greenloop_private.srp_phone_links l where l.replacement_job_id=j.id)
  union all
  select b.id from eligible b join greenloop_private.srp_phone_links l on l.replacement_batch_id=b.id
  join public.jobs j on j.id=l.replacement_job_id and j.deleted_at is null
), entered as (
  select batch_id,count(*) quantity from entered_lines group by batch_id
), before_imei_returns as (
  select s.batch_id,count(*) quantity,count(*) filter(where s.status in ('requested','approved') and s.archived_at is null) reserved
  from public.supplier_returns s join eligible b on b.id=s.batch_id
  where s.device_id is null and s.status in ('requested','approved','returned')
  group by s.batch_id
), pending as materialized (
  select b.*,greatest(b.planned_quantity-coalesce(e.quantity,0)-coalesce(s.quantity,0),0) quantity,
    coalesce(s.reserved,0) reserved
  from eligible b left join entered e on e.batch_id=b.id left join before_imei_returns s on s.batch_id=b.id
), rma_intake as (
  select coalesce(sum(r.quantity),0)::bigint received,coalesce(sum(r.quantity-r.entered_quantity),0)::bigint pending
  from greenloop_private.rma_receipts r
), extra_rma as materialized (
  select r.* from current_rma r
  where not r.opening_stock and not exists(select 1 from supplier_company s where s.device_id=r.device_id)
), staged_phones as (
  select device_id,job_id,status,stage,return_pending,is_rma from supplier_company
  union all
  select device_id,job_id,status,null::text,false,true from extra_rma
), staged as (
  select case
    when p.return_pending or p.status in ('supplier_return_requested','return_pending') then 'supplier_return_hold'
    when b.state='accounts' then 'accounts'
    when b.state in ('draft','recheck') then 'box'
    when exists(select 1 from ready rd where rd.job_id=p.job_id and rd.device_id=p.device_id) then 'ready'
    when p.status='initial_qc_pending' and exists(select 1 from greenloop_private.qc_saved_issuance s
      where s.job_id=p.job_id and s.state='awaiting_issuance') then 'issuance'
    when p.status='received' and coalesce(p.stage,'Receiving')='Receiving' and not p.is_rma then 'receiving'
    when p.status in ('received','initial_qc_pending','initial_qc_completed','no_work_required') then 'initial_qc'
    when p.status in ('frame_pending','frame_in_progress') then 'b_dept'
    when p.status='parts_pending' then 'parts'
    when p.status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress','work_required','rework') then 'lab'
    when p.status in ('final_qc_pending','qc_failed') then 'final_qc'
    else 'other'
  end stage,p.is_rma,count(*) quantity
  from staged_phones p left join boxed b on b.job_id=p.job_id group by 1,2
  union all select 'pending_imei',false,coalesce(sum(quantity),0)::bigint from pending
  union all select 'pending_imei',true,pending from rma_intake
  union all select 'supplier_return_hold',false,coalesce(sum(reserved),0)::bigint from pending
), stage_totals as materialized (
  select stage,coalesce(sum(quantity) filter(where not is_rma),0)::bigint regular,
    coalesce(sum(quantity) filter(where is_rma),0)::bigint rma
  from staged group by stage
), rollup as (
  select
    (select coalesce(sum(received_quantity),0) from roots) original_received,
    (select coalesce(sum(replacement_quantity),0) from roots) replacement_received,
    (select coalesce(sum(returned_quantity),0) from roots) supplier_returned,
    (select coalesce(sum(return_pending),0) from roots) supplier_return_pending,
    (select count(*) from units u where u.category='exported'
      and not exists(select 1 from outside o where o.device_id=u.device_id)) exported,
    (select count(*) from outside o where exists(select 1 from receipts r where r.batch_id::text=o.batch_key)) chaman_stock_outside,
    (select count(*) from rma_cases r where not r.opening_stock and not r.on_rma_receipt
      and not exists(select 1 from units u where u.job_id=r.job_id)) legacy_rma_received,
    (select count(*) from rma_cases r where r.opening_stock and r.on_rma_receipt) rma_receipt_overlap,
    (select count(*) from rma_cases r where not r.opening_stock and r.exported
      and not exists(select 1 from units u where u.job_id=r.job_id and u.category='exported')) rma_reexported,
    (select count(*) from rma_cases r where not r.opening_stock and not r.exported
      and (r.handed_back or r.status in ('returned_to_customer','returned_to_supplier','rma_completed','scrap'))
      and not exists(select 1 from units u where u.job_id=r.job_id and u.category='returned')) rma_closed_out,
    (select count(*) from outside o where not exists(select 1 from receipts r where r.batch_id::text=o.batch_key)
      and exists(select 1 from rma_cases r where r.device_id=o.device_id and r.latest and not r.opening_stock)) chaman_rma_outside,
    (select count(*) from current_rma where opening_stock) opening_stock_rma,
    (select count(*) from current_rma) active_rma,
    (select count(*) from extra_rma) extra_active_rma,
    (select count(*) from pending where quantity>0) pending_batches,
    (select coalesce(sum(quantity) filter(where replacement),0) from pending) pending_replacement_imei,
    (select coalesce(sum(regular),0) from stage_totals) regular_balance,
    (select coalesce(sum(rma),0) from stage_totals) rma_balance
), totals as (
  select r.*,i.received rma_receipt_quantity,i.pending rma_pending_imei,
    i.received-r.rma_receipt_overlap+r.legacy_rma_received separate_rma_received,
    r.chaman_stock_outside+r.chaman_rma_outside chaman_outside
  from rollup r cross join rma_intake i
), movement as (
  select t.*,original_received+replacement_received+separate_rma_received total_in,
    supplier_returned+exported+rma_reexported+rma_closed_out+chaman_outside total_out,
    regular_balance+rma_balance company_balance
  from totals t
), channels as (
  select coalesce(c.channel_name,b.receiving_source,'Not recorded') channel,
    count(*) filter(where f.received_quantity>0) receipts,
    coalesce(sum(f.received_quantity),0) received
  from roots f join public.receiving_batches b on b.id=f.batch_id
  left join public.stock_channels c on c.id=b.stock_channel_id group by 1
)
select jsonb_build_object(
  'version','20270101-complete-stock-balance-1','as_of',statement_timestamp(),
  'totals',to_jsonb(m)||jsonb_build_object('movement_balance',m.total_in-m.total_out),
  'stages',coalesce((select jsonb_object_agg(s.stage,jsonb_build_object('regular',s.regular,'rma',s.rma)) from stage_totals s),'{}'::jsonb),
  'intake',p_intake,'chaman',greenloop_private.chaman_counts(null,null,null),
  'channels',coalesce((select jsonb_agg(to_jsonb(c) order by c.channel) from channels c),'[]'::jsonb),
  'pending_page',jsonb_build_object('offset',p_offset,'limit',50,'total',m.pending_batches,
    'rows',coalesce((
      select jsonb_agg(to_jsonb(p)-array['id','reserved'] order by p.batch_number,p.id)
      from (select * from pending where quantity>0 order by batch_number,id limit 50 offset p_offset) p
    ),'[]'::jsonb))
) from movement m
$report$;
revoke all on function greenloop_private.csb_read(integer,jsonb) from public,anon,authenticated;

create or replace function public.get_complete_stock_balance_v1(p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $api$
declare intake jsonb;
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if not (greenloop_private.sbn_can('stock_received') and greenloop_private.sbn_can('imei_entry')
    and greenloop_private.sbn_can('stock_exported')) then
    raise exception 'Stock Received, IMEI Entry and Stock Exported view access is required.' using errcode='42501';
  end if;
  perform greenloop_private.rma_require_intake(false,'view');
  if p_offset is null or p_offset<0 or mod(p_offset,50)<>0 then
    raise exception 'Choose a valid 50-row page.' using errcode='22023';
  end if;
  intake:=public.get_handover_returns_intake_v1('intake')->'counts';
  if jsonb_typeof(intake) is distinct from 'object' then
    raise exception 'Stock intake totals could not be verified.';
  end if;
  return greenloop_private.csb_read(p_offset,intake);
end;
$api$;
revoke all on function public.get_complete_stock_balance_v1(integer) from public,anon,authenticated;
grant execute on function public.get_complete_stock_balance_v1(integer) to authenticated;

do $verify$
begin
  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1' then
    raise exception 'Existing page capabilities could not be verified.';
  end if;
  insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
  values ('get_complete_stock_balance_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
  on conflict(rpc_name) do update set rule=excluded.rule;
  update greenloop_private.page_capability_installation set hash=(
    select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
  ) where identity='rules';
  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1' then
    raise exception 'Complete Stock Balance capability verification failed.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
