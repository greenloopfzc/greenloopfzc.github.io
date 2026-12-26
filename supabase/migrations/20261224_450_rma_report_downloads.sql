-- Filter and export RMA cases using the existing RMA view and partner-name gates.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.rma_report_downloads.450',0));
  if public.get_rma_previous_reference_version() is distinct from '20261223-rma-previous-reference-1' then
    raise exception 'Verify the existing RMA Previous Reference update first.';
  end if;
  if to_regprocedure('public.get_rma_report_downloads_version()') is not null then
    if public.get_rma_report_downloads_version() is distinct from '20261224-rma-report-downloads-1' then
      raise exception 'The existing RMA Report download update could not be verified.';
    end if;
  end if;
end;
$preflight$;

create or replace function greenloop_private.rma_report_page(
  p_from date,p_to date,p_customer text,p_status text,p_offset integer,p_expected text,p_export boolean)
returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $rma$
declare
  names boolean;
  customer_filter uuid;
  page_size constant integer:=case when p_export then 500 else 50 end;
  result jsonb;
begin
  perform greenloop_private.rma_require_intake(false,'view');
  if p_from>p_to or p_offset is null or p_offset<0 or p_offset%page_size<>0
     or p_status not in ('Received','In Repair','RMA Ready','Re-exported','Record unavailable')
     or (p_offset>0 or p_export) and p_expected is null
     or p_expected is not null and p_expected!~'^[0-9a-f]{32}$' then
    raise exception 'Choose valid RMA filters and refresh the report before paging or downloading.' using errcode='22023';
  end if;
  if p_customer is not null and p_customer<>'unrecorded' then
    customer_filter:=p_customer::uuid;
  end if;
  names:=coalesce(public.get_my_partner_name_access(),false);

  with intake as materialized (
    select r.id,r.job_id,r.device_id,r.opening_stock,r.recorded_at,r.recorded_by,r.original_box_number,
      case when names then r.previous_reference end previous_reference,r.reason,
      c.id customer_id,c.customer_code,case when names then c.company_name end customer_name,
      receipt.received_on,
      case when receipt.id is not null then 'RMA-'||extract(year from receipt.received_on)||'-'
        ||lpad(receipt.receipt_no::text,greatest(4,length(receipt.receipt_no::text)),'0') end receipt_number,
      coalesce(receipt.received_on,(r.recorded_at at time zone 'Asia/Dubai')::date) effective_date
    from greenloop_private.customer_rma_cases r
    left join greenloop_private.rma_receipt_entries e on e.case_id=r.id and e.device_id=r.device_id
    left join greenloop_private.rma_receipts receipt on receipt.id=e.receipt_id
    left join public.customers c on c.id=coalesce(r.customer_id,receipt.customer_id)
  ), chosen as materialized (
    select * from intake r
    where (p_from is null or r.effective_date>=p_from)
      and (p_to is null or r.effective_date<=p_to)
      and (p_customer is null or p_customer='unrecorded' and r.customer_id is null or r.customer_id=customer_filter)
  ), ready as materialized (
    select ready.job_id,ready.device_id from greenloop_private.rsbe_current(null,null) ready
    join chosen r on r.job_id=ready.job_id and r.device_id=ready.device_id
  ), classified as (
    select r.id,r.recorded_at,r.received_on,r.receipt_number,r.effective_date,r.original_box_number,r.previous_reference,
      r.customer_code,r.customer_name,d.imei_1::text imei,d.model,d.storage_gb,actor.full_name received_by,
      exported.box_number reexport_box,exported.verified_at reexported_at,r.reason,
      case when exported.found then 'Re-exported'
        when j.id is null or d.id is null or j.deleted_at is not null or d.deleted_at is not null then 'Record unavailable'
        when ready.job_id is not null and greenloop_private.rma_ready_after_qc(r.job_id,r.opening_stock,r.recorded_at)
          then 'RMA Ready'
        when j.current_status in ('initial_qc_pending','received') then 'Received'
        else 'In Repair' end status
    from chosen r
    left join public.jobs j on j.id=r.job_id and j.device_id=r.device_id
    left join public.devices d on d.id=r.device_id
    left join public.user_profiles actor on actor.id=r.recorded_by
    left join ready on ready.job_id=r.job_id and ready.device_id=r.device_id
    left join lateral (
      select true found,b.box_number,w.verified_at
      from public.export_box_items i
      join greenloop_private.box_workflow w on w.box_id=i.box_id and w.state='exported'
      left join public.export_boxes b on b.id=i.box_id
      where i.job_id=r.job_id and i.device_id=r.device_id
      order by w.verified_at desc nulls last,i.box_id
      limit 1
    ) exported on true
  ), matching as materialized (
    select * from classified c where p_status is null or c.status=p_status
  ), totals as (
    select count(*) total,count(*) filter(where status='Received') received,
      count(*) filter(where status='In Repair') in_repair,count(*) filter(where status='RMA Ready') ready,
      count(*) filter(where status='Re-exported') reexported,
      count(*) filter(where status='Record unavailable') unavailable,
      md5(jsonb_build_array(p_from,p_to,p_customer,p_status,names,
        string_agg(md5(to_jsonb(m)::text),'' order by id))::text) snapshot
    from matching m
  ), page as (
    select * from matching order by effective_date desc,recorded_at desc,id offset p_offset limit page_size
  )
  select to_jsonb(t)||jsonb_build_object('offset',p_offset,'names_allowed',names,
    'filters',jsonb_build_object('p_from',p_from,'p_to',p_to,'p_customer',p_customer,'p_status',p_status),
    'rows',coalesce((select jsonb_agg(to_jsonb(p) order by effective_date desc,recorded_at desc,id) from page p),'[]'),
    'customers',case when not p_export and p_offset=0 then coalesce((
      select jsonb_agg(to_jsonb(c) order by c.customer_id is null,c.customer_code,c.customer_id)
      from (select distinct customer_id,customer_code,customer_name from intake)c
    ),'[]'::jsonb) end)
  into result from totals t;
  if p_expected is not null and result->>'snapshot' is distinct from p_expected then
    raise exception 'RMA records changed. Apply filters again before downloading or paging.' using errcode='40001';
  end if;
  return result;
end;
$rma$;

create or replace function public.get_rma_report_page_v1(
  p_from date,p_to date,p_customer text,p_status text,p_offset integer,p_expected text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $rma$
  select greenloop_private.rma_report_page(p_from,p_to,p_customer,p_status,p_offset,p_expected,false)
$rma$;

create or replace function public.export_rma_report_page_v1(
  p_from date,p_to date,p_customer text,p_status text,p_offset integer,p_expected text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $rma$
  select greenloop_private.rma_report_page(p_from,p_to,p_customer,p_status,p_offset,p_expected,true)
$rma$;

revoke all on function greenloop_private.rma_report_page(date,date,text,text,integer,text,boolean),
  public.get_rma_report_page_v1(date,date,text,text,integer,text),
  public.export_rma_report_page_v1(date,date,text,text,integer,text) from public,anon,authenticated;
grant execute on function public.get_rma_report_page_v1(date,date,text,text,integer,text),
  public.export_rma_report_page_v1(date,date,text,text,integer,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_rma_report_page_v1','{"page":"rma","capability":"view","read":true}'),
  ('export_rma_report_page_v1','{"page":"rma","capability":"view","read":true}')
on conflict(rpc_name) do nothing;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create table if not exists greenloop_private.rma_report_downloads_installation(identity text primary key,hash text not null);
alter table greenloop_private.rma_report_downloads_installation enable row level security;
revoke all on greenloop_private.rma_report_downloads_installation from public,anon,authenticated;
insert into greenloop_private.rma_report_downloads_installation
select sig,md5(replace(pg_get_functiondef(sig::regprocedure),chr(13),'')) from unnest(array[
  'greenloop_private.rma_report_page(date,date,text,text,integer,text,boolean)',
  'public.get_rma_report_page_v1(date,date,text,text,integer,text)',
  'public.export_rma_report_page_v1(date,date,text,text,integer,text)'
]) sig on conflict(identity) do nothing;

create or replace function public.get_rma_report_downloads_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $rma$
  select case when public.get_rma_previous_reference_version()='20261223-rma-previous-reference-1'
    and (select count(*)=3 and bool_and(coalesce(hash=md5(replace(pg_get_functiondef(to_regprocedure(identity)),chr(13),'')),false))
      from greenloop_private.rma_report_downloads_installation)
    and not exists(select 1 from greenloop_private.rma_report_downloads_installation
      where has_function_privilege('anon',to_regprocedure(identity),'EXECUTE')
        or has_function_privilege('authenticated',to_regprocedure(identity),'EXECUTE') is distinct from (identity like 'public.%'))
    and (select count(*)=2 from greenloop_private.capability_rpc_rules
      where rpc_name in ('get_rma_report_page_v1','export_rma_report_page_v1')
        and rule='{"page":"rma","capability":"view","read":true}'::jsonb)
    then '20261224-rma-report-downloads-1' end
$rma$;
revoke all on function public.get_rma_report_downloads_version() from public,anon,authenticated;
grant execute on function public.get_rma_report_downloads_version() to anon,authenticated;

do $verify$
begin
  if public.get_rma_report_downloads_version() is distinct from '20261224-rma-report-downloads-1' then
    raise exception 'RMA Report downloads installation failed verification.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_report_downloads_version() as installed_rma_report_downloads_version;
