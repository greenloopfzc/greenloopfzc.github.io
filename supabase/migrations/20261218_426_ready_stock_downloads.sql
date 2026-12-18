-- Complete current Ready Stock downloads use the same membership as the cards.
begin;

create or replace function public.get_ready_stock_download_v1(
  p_scope text,p_expected_total integer,p_date_from date default null,p_date_to date default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  names_allowed boolean;
  phones jsonb;
begin
  perform greenloop_private.pf_cap('ready_stock','view');
  if not coalesce(public.has_role(array[
    'super_admin','owner','manager','production','final_qc','shop_staff'
  ]::public.app_role_key[]),false) then
    raise exception 'Ready Stock view permission is required.' using errcode='42501';
  end if;
  if p_scope is null or p_scope not in ('all','A','B','D','BA','BB') or p_expected_total is null or p_expected_total<0
    or (p_date_from is null)<>(p_date_to is null)
    or (p_date_from is not null and (not isfinite(p_date_from) or not isfinite(p_date_to) or p_date_from>p_date_to)) then
    raise exception 'Choose a valid Ready Stock card and date range.' using errcode='22023';
  end if;
  if p_date_from is not null then perform greenloop_private.pf_cap('ready_stock','search'); end if;
  names_allowed:=coalesce(public.get_my_partner_name_access(),false);

  with receipts as materialized (
    select * from greenloop_private.sc_receipts() where parent_batch_id is null
  ), details as (
    select d.id device_id, d.imei_1 imei,
      case when nullif(btrim(d.imei_1),'') is null then d.serial_number end serial_number,
      coalesce(nullif(btrim(d.model),''),'Unknown model') model,d.storage_gb,d.color,r.final_grade,
      greenloop_private.ready_stock_sim_type(d.brand,d.device_platform::text,d.model,d.specification_region) sim_type,
      coalesce(rb.batch_number,b.batch_number) batch_number,coalesce(rb.received_quantity,b.planned_quantity) planned_quantity,
      s.supplier_code,case when names_allowed then s.company_name end supplier_name,r.passed_at ready_at
    from greenloop_private.rsbe_current(p_date_from,p_date_to) r
    join public.jobs j on j.id=r.job_id and j.device_id=r.device_id
    join public.devices d on d.id=r.device_id
    left join public.receiving_batches b on b.id=j.receiving_batch_id
    left join receipts rb on j.receiving_batch_id=any(rb.descendant_ids)
    left join public.suppliers s on s.id=coalesce(rb.supplier_id,j.supplier_id,b.supplier_id)
    where p_scope='all' or upper(btrim(r.final_grade))=p_scope
  )
  select coalesce(jsonb_agg(to_jsonb(f)-'device_id' order by lower(f.model),f.storage_gb,f.final_grade,
    f.imei,f.serial_number,f.device_id),'[]'::jsonb)
    into phones from details f;

  if jsonb_array_length(phones)<>p_expected_total then
    raise exception 'Ready Stock quantities changed. Refresh the list before downloading.' using errcode='40001';
  end if;
  return jsonb_build_object('scope',p_scope,'from',p_date_from,'to',p_date_to,'names_allowed',names_allowed,
    'as_of',statement_timestamp(),'total',jsonb_array_length(phones),'rows',phones);
end;
$fn$;
revoke all on function public.get_ready_stock_download_v1(text,integer,date,date) from public,anon,authenticated;
grant execute on function public.get_ready_stock_download_v1(text,integer,date,date) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_ready_stock_download_v1','{"page":"ready_stock","capability":"view","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_ready_stock_download_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when to_regprocedure('greenloop_private.rsbe_current(date,date)') is not null
    and to_regprocedure('greenloop_private.sc_receipts()') is not null
    and to_regprocedure('greenloop_private.ready_stock_sim_type(text,text,text,text)') is not null
    and exists(select from greenloop_private.capability_rpc_rules where rpc_name='get_ready_stock_download_v1'
      and rule='{"page":"ready_stock","capability":"view","read":true}'::jsonb)
    and has_function_privilege('authenticated','public.get_ready_stock_download_v1(text,integer,date,date)','EXECUTE')
    and not has_function_privilege('anon','public.get_ready_stock_download_v1(text,integer,date,date)','EXECUTE')
  then '20261218-ready-stock-downloads-2' end;
$fn$;
revoke all on function public.get_ready_stock_download_version() from public,anon,authenticated;
grant execute on function public.get_ready_stock_download_version() to anon,authenticated;
do $check$
begin
  if public.get_ready_stock_download_version() is distinct from '20261218-ready-stock-downloads-2' then
    raise exception 'Verified Ready Stock membership, receipt labels and SIM breakdown are required.';
  end if;
end;
$check$;
notify pgrst,'reload schema';
commit;
select public.get_ready_stock_download_version() as installed_ready_stock_download_version;
