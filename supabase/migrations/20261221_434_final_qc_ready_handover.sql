-- Read-only Last QC -> Ready Stock report. No workflow/stock/history backfill.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog;

do $preflight$
declare old_marker regprocedure := to_regprocedure('public.get_final_qc_ready_handover_version()');
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.final_qc_ready_handover.434',0));
  if public.get_department_handover_breakdown_version() is distinct from '20261217-handover-department-breakdown-1'
    or public.get_department_balance_version() is distinct from '20261217-department-balance-1' then
    raise exception 'Install and verify the existing Handover Reports and Department Balance first.';
  end if;
  if (select hash from greenloop_private.page_capability_installation where identity='rules') is distinct from
    (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r) then
    raise exception 'Existing RPC permission rules could not be verified.';
  end if;
  if old_marker is not null then
    if to_regclass('greenloop_private.final_qc_ready_handover_installation') is null then
      raise exception 'Existing Ready Stock report installation is incomplete.';
    end if;
    if exists(select 1 from greenloop_private.final_qc_ready_handover_installation
      where to_regprocedure(identity) is null or hash is distinct from md5(pg_get_functiondef(to_regprocedure(identity))))
      or (select count(*) from greenloop_private.final_qc_ready_handover_installation)<>2 then
      raise exception 'Existing Ready Stock report installation differs.';
    end if;
    if public.get_final_qc_ready_handover_version() is distinct from '20261221-final-qc-ready-handover-1' then
      raise exception 'Existing Ready Stock report permissions/integrity differ.';
    end if;
  elsif to_regprocedure('public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)') is not null
    or to_regclass('greenloop_private.final_qc_ready_handover_installation') is not null then
    raise exception 'Unexpected partial Ready Stock report installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name='get_final_qc_ready_handovers_v1'
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Ready Stock report permission mapping differs.';
  end if;
end;
$preflight$;

create or replace function public.get_final_qc_ready_handovers_v1(
  p_from timestamp default null, p_to timestamp default null,
  p_details boolean default false, p_offset integer default 0,
  p_as_of timestamptz default null, p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $fn$
declare
  today date := (statement_timestamp() at time zone 'Asia/Dubai')::date;
  snapshot_at timestamptz := coalesce(p_as_of,statement_timestamp());
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
begin
  -- Same independent report view, Office/TV and search boundaries as the other cards.
  perform greenloop_private.rp_require('lab_qc_handover');
  if (p_from is null) <> (p_to is null)
    or (p_from is not null and (not isfinite(p_from) or not isfinite(p_to) or p_from>p_to or p_to::date>today))
    or not isfinite(snapshot_at) or snapshot_at>statement_timestamp()
    or p_details is null or p_offset is null or p_offset<0 or p_offset%50<>0
    or (not p_details and p_offset<>0)
    or (p_as_of is null) <> (p_snapshot is null)
    or (p_details and p_as_of is null and p_offset<>0)
    or (p_snapshot is not null and p_snapshot !~ '^[0-9a-f]{32}$') then
    raise exception 'Choose a valid UAE date/time range and report page. Refresh the report first.' using errcode='22023';
  end if;
  if p_from is not null then perform greenloop_private.rp_require('lab_qc_handover','search'); end if;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := coalesce(date_trunc('minute',p_to)+interval '1 minute',(today+1)::timestamp) at time zone 'Asia/Dubai';

  with transfers as materialized (
    -- A ledger movement is counted once. Event/inspection mirrors never add rows.
    -- Historical transfers survive later rework/export/custody changes.
    select m.id,coalesce(d.imei_1,d.imei_2)::text imei,d.serial_number,d.model,d.storage_gb,
      m.moved_at sent_at,m.moved_by sent_by_id,u.full_name sent_by,
      f.final_grade,f.final_battery_health,
      coalesce(f.final_battery_health_unavailable,false) final_battery_health_unavailable
    from public.device_location_history m
    join public.locations src on src.id=m.from_location_id and src.location_code='FINAL-QC'
    join public.locations dst on dst.id=m.to_location_id and dst.location_code='PRODUCTION'
    join public.jobs j on j.id=m.job_id and j.device_id=m.device_id and j.deleted_at is null
    join public.devices d on d.id=m.device_id and d.deleted_at is null
    left join public.user_profiles u on u.id=m.moved_by
    left join lateral (
      -- Only the saved inspection at this transfer; never a later pass or Initial QC value.
      select q.final_grade,q.final_battery_health,q.final_battery_health_unavailable
      from public.final_qc_inspections q
      where q.job_id=m.job_id and q.device_id=m.device_id and q.inspected_at=m.moved_at
        and q.result='pass' and not coalesce(q.routed_to_frame,false)
      order by q.attempt_number desc,q.id desc limit 1
    ) f on true
    where m.moved_at>=from_at and m.moved_at<until_at and m.moved_at<=snapshot_at
      and not exists(select 1 from public.device_events e
        where e.device_id=m.device_id and e.job_id=m.job_id and e.created_at=m.moved_at
          and e.event_type in ('initial_qc_direct_ready','initial_qc_direct_to_frame'))
  ), summary as (
    select count(*) total,md5(coalesce(string_agg(md5(to_jsonb(t)::text),',' order by t.sent_at desc,t.id desc),'')) snapshot
    from transfers t
  ), page as (
    select * from transfers where p_details order by sent_at desc,id desc limit 50 offset p_offset
  )
  select jsonb_build_object('version','20261221-final-qc-ready-handover-1','as_of',snapshot_at,
    'snapshot',s.snapshot,'details',p_details,'offset',p_offset,'total',s.total,
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by sent_at desc,id desc),'[]'::jsonb) from page p))
  into result from summary s;
  if p_snapshot is not null and p_snapshot is distinct from result->>'snapshot' then
    raise exception 'Ready Stock handovers changed. Select Refresh before opening this list.' using errcode='40001';
  end if;
  return result;
end;
$fn$;
revoke all on function public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text) from public,anon,authenticated;
grant execute on function public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_final_qc_ready_handovers_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create table if not exists greenloop_private.final_qc_ready_handover_installation(identity text primary key,hash text not null);
alter table greenloop_private.final_qc_ready_handover_installation enable row level security;
revoke all on greenloop_private.final_qc_ready_handover_installation from public,anon,authenticated;

create or replace function public.get_final_qc_ready_handover_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    public.get_department_handover_breakdown_version()='20261217-handover-department-breakdown-1'
    and public.get_department_balance_version()='20261217-department-balance-1'
    and (select count(*) from greenloop_private.final_qc_ready_handover_installation)=2
    and not exists(select 1 from greenloop_private.final_qc_ready_handover_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
    and exists(select 1 from greenloop_private.final_qc_ready_handover_installation
      where identity='public.get_final_qc_ready_handovers_v1(timestamp without time zone,timestamp without time zone,boolean,integer,timestamp with time zone,text)')
    and exists(select 1 from greenloop_private.final_qc_ready_handover_installation where identity='public.get_final_qc_ready_handover_version()')
    and exists(select 1 from pg_class where oid='greenloop_private.final_qc_ready_handover_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.final_qc_ready_handover_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.final_qc_ready_handover_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_function_privilege('anon','public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)','EXECUTE')
    and has_function_privilege('authenticated','public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)','EXECUTE')
    and not exists(select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid in ('public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)'::regprocedure,
        'public.get_final_qc_ready_handover_version()'::regprocedure) and a.grantee=0 and a.privilege_type='EXECUTE')
    and has_function_privilege('anon','public.get_final_qc_ready_handover_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_final_qc_ready_handover_version()','EXECUTE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_final_qc_ready_handovers_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-final-qc-ready-handover-1' end;
$fn$;
revoke all on function public.get_final_qc_ready_handover_version() from public,anon,authenticated;
grant execute on function public.get_final_qc_ready_handover_version() to anon,authenticated;
insert into greenloop_private.final_qc_ready_handover_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_final_qc_ready_handovers_v1(timestamp,timestamp,boolean,integer,timestamptz,text)'::regprocedure,
  'public.get_final_qc_ready_handover_version()'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;
do $verify$
begin
  if public.get_final_qc_ready_handover_version() is distinct from '20261221-final-qc-ready-handover-1' then
    raise exception 'Last QC to Ready Stock installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_final_qc_ready_handover_version() as installed_final_qc_ready_handover_version;
