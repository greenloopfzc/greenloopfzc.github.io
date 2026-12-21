-- Date-independent, read-only companion to the Handover export activity.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog;

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.handover_current_exports.440',0));
  if public.get_compact_handover_reads_version() is distinct from '20261221-compact-handover-reads-1' then
    raise exception 'Verify the Compact Handover Reports installation first.';
  end if;
  if to_regprocedure('public.get_handover_current_exports_version()') is not null then
    if public.get_handover_current_exports_version() is distinct from '20261221-handover-current-exports-2' then
      raise exception 'Existing Currently Exported installation needs review.';
    end if;
  elsif to_regclass('greenloop_private.handover_current_exports_installation') is not null
    or to_regprocedure('public.get_handover_current_exports_v1(integer,text)') is not null
    or exists(select 1 from greenloop_private.capability_rpc_rules
      where rpc_name='get_handover_current_exports_v1') then
    raise exception 'Unexpected partial Currently Exported installation.';
  end if;
end;
$preflight$;

create or replace function public.get_handover_current_exports_v1(
  p_offset integer default null,p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $read$
declare
  result jsonb;
  phone_count bigint;
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if greenloop_private.sbn_can('stock_exported') is distinct from true then
    raise exception 'Stock Exported access is required.' using errcode='42501';
  end if;
  if (p_offset is null)<>(p_snapshot is null)
    or (p_offset is not null and (p_offset<0 or p_offset%50<>0 or p_snapshot !~ '^[0-9a-f]{32}$')) then
    raise exception 'Choose a valid Currently Exported page.' using errcode='22023';
  end if;

  -- Match the current Stock Exported sidebar membership. Duplicate boxes or jobs
  -- for one physical device still yield just one phone.
  with exported as materialized (
    select distinct i.device_id,d.imei_1::text imei,d.serial_number,d.model,d.storage_gb,d.color
    from public.export_box_items i
    join greenloop_private.box_workflow w on w.box_id=i.box_id and w.state='exported'
    join public.jobs j on j.id=i.job_id and j.deleted_at is null
      and greenloop_private.company_job_available(j.id)
    join public.devices d on d.id=i.device_id and d.deleted_at is null
    where j.current_status='shipped'
  ), summary as (
    select count(*) total,
      md5(coalesce(jsonb_agg(to_jsonb(e) order by e.device_id)::text,'[]')) snapshot
    from exported e
  ), page as (
    select e.device_id,e.imei,e.serial_number,e.model,e.storage_gb,e.color
    from exported e cross join summary s
    where p_offset is not null and p_snapshot=s.snapshot
    order by e.device_id
    limit 50 offset coalesce(p_offset,0)
  )
  select jsonb_build_object('total',s.total,'snapshot',s.snapshot,'offset',p_offset,
    'rows',coalesce((select jsonb_agg(to_jsonb(p)-'device_id' order by p.device_id) from page p),'[]'::jsonb)),
    s.total
  into result,phone_count from summary s;

  if p_offset is not null and result->>'snapshot' is distinct from p_snapshot then
    raise exception 'Currently Exported changed. Select Refresh report and open the list again.' using errcode='40001';
  end if;
  if p_offset>0 and p_offset>=phone_count then
    raise exception 'Choose a valid Currently Exported page.' using errcode='22023';
  end if;
  return result;
end;
$read$;
revoke all on function public.get_handover_current_exports_v1(integer,text) from public,anon,authenticated;
grant execute on function public.get_handover_current_exports_v1(integer,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values ('get_handover_current_exports_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create table if not exists greenloop_private.handover_current_exports_installation(identity text primary key,hash text not null);
alter table greenloop_private.handover_current_exports_installation enable row level security;
revoke all on greenloop_private.handover_current_exports_installation from public,anon,authenticated;

create or replace function public.get_handover_current_exports_version()
returns text language sql stable security definer set search_path=pg_catalog as $marker$
  with expected(signature,version_reader) as (values
    ('public.get_handover_current_exports_v1(integer,text)'::regprocedure,false),
    ('public.get_handover_current_exports_version()'::regprocedure,true)
  )
  select case when public.get_compact_handover_reads_version()='20261221-compact-handover-reads-1'
    and exists(
      select 1 from pg_proc where oid='greenloop_private.sbn_counts()'::regprocedure
        and strpos(regexp_replace(lower(prosrc),'[[:space:]]+','','g'),
          regexp_replace($sidebar$
            if greenloop_private.sbn_can('stock_exported') then
              select count(distinct i.device_id) into n from public.export_box_items i
              join greenloop_private.box_workflow w on w.box_id=i.box_id and w.state='exported'
              join public.jobs j on j.id=i.job_id and j.deleted_at is null
                and greenloop_private.company_job_available(j.id)
              join public.devices d on d.id=i.device_id and d.deleted_at is null
              where j.current_status='shipped';
              result:=result||jsonb_build_object('stock_exported',n);
            end if;
          $sidebar$,'[[:space:]]+','','g'))>0
    )
    and (select count(*) from greenloop_private.handover_current_exports_installation)=2
    and not exists (
      select 1 from expected e
      left join greenloop_private.handover_current_exports_installation i on i.identity=e.signature::text
      join pg_proc p on p.oid=e.signature
      where i.hash is distinct from md5(pg_get_functiondef(e.signature))
        or not has_function_privilege('authenticated',e.signature,'EXECUTE')
        or has_function_privilege('anon',e.signature,'EXECUTE') is distinct from e.version_reader
        or exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE')
    )
    and exists(select 1 from pg_class where oid='greenloop_private.handover_current_exports_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.handover_current_exports_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and not has_table_privilege('authenticated','greenloop_private.handover_current_exports_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_handover_current_exports_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-handover-current-exports-2' end;
$marker$;
revoke all on function public.get_handover_current_exports_version() from public,anon,authenticated;
grant execute on function public.get_handover_current_exports_version() to anon,authenticated;

insert into greenloop_private.handover_current_exports_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_handover_current_exports_v1(integer,text)'::regprocedure,
  'public.get_handover_current_exports_version()'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;

do $verify$
begin
  if public.get_handover_current_exports_version() is distinct from '20261221-handover-current-exports-2' then
    raise exception 'Currently Exported installation could not be verified against the sidebar.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_handover_current_exports_version() as installed_handover_current_exports_version;
