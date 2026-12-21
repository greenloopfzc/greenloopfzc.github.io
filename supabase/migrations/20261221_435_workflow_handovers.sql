-- Read-only Last QC -> Workflow Handover Reports. No workflow/stock/history backfill.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog;

do $preflight$
declare old_marker regprocedure := to_regprocedure('public.get_workflow_handovers_version()');
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.workflow_handovers.435',0));
  if public.get_department_handover_breakdown_version() is distinct from '20261217-handover-department-breakdown-1'
    or public.get_department_balance_version() is distinct from '20261217-department-balance-1' then
    raise exception 'Install and verify the existing Handover Reports and Department Balance first.';
  end if;
  if (select hash from greenloop_private.page_capability_installation where identity='rules') is distinct from
    (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r) then
    raise exception 'Existing RPC permission rules could not be verified.';
  end if;
  if old_marker is not null then
    if to_regclass('greenloop_private.workflow_handovers_installation') is null then
      raise exception 'Existing Workflow Handover Reports installation is incomplete.';
    end if;
    if exists(select 1 from greenloop_private.workflow_handovers_installation
      where to_regprocedure(identity) is null or hash is distinct from md5(pg_get_functiondef(to_regprocedure(identity))))
      or (select count(*) from greenloop_private.workflow_handovers_installation)<>2 then
      raise exception 'Existing Workflow Handover Reports installation differs.';
    end if;
    if public.get_workflow_handovers_version() is distinct from '20261221-workflow-handovers-1' then
      raise exception 'Existing Workflow Handover Reports permissions/integrity differ.';
    end if;
  elsif to_regprocedure('public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)') is not null
    or to_regclass('greenloop_private.workflow_handovers_installation') is not null then
    raise exception 'Unexpected partial Workflow Handover Reports installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name='get_workflow_handovers_v1'
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Workflow Handover Reports permission mapping differs.';
  end if;
end;
$preflight$;

create or replace function public.get_workflow_handovers_v1(
  p_from timestamp default null, p_to timestamp default null,
  p_scope text default null, p_offset integer default 0,
  p_as_of timestamptz default null, p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $fn$
declare
  today date := (statement_timestamp() at time zone 'Asia/Dubai')::date;
  snapshot_at timestamptz := coalesce(p_as_of,statement_timestamp());
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
  scope_pattern constant text := '^(initial(:(issuance|laboratory|b_dept|ready_stock))?|issuance(:(laboratory|b_dept|ready_stock))?|to_qc(:(laboratory|b_dept))?|from_qc(:(laboratory|b_dept))?|qc_ready|rework(:(initial_qc|issuance|final_qc|laboratory|b_dept))?)$';
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if (p_from is null) <> (p_to is null)
    or (p_from is not null and (not isfinite(p_from) or not isfinite(p_to) or p_from>p_to or p_to::date>today))
    or not isfinite(snapshot_at) or snapshot_at>statement_timestamp()
    or (p_scope is not null and p_scope !~ scope_pattern)
    or p_offset is null or p_offset<0 or p_offset%50<>0
    or (p_offset<>0 and (p_scope is null or p_snapshot is null))
    or (p_as_of is null) <> (p_snapshot is null)
    or (p_snapshot is not null and p_snapshot !~ '^[0-9a-f]{32}$') then
    raise exception 'Choose a valid UAE date/time range and transfer page.' using errcode='22023';
  end if;
  if p_from is not null then perform greenloop_private.rp_require('lab_qc_handover','search'); end if;
  -- Anchor the default UAE day to the original read through midnight.
  today := (snapshot_at at time zone 'Asia/Dubai')::date;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := coalesce(date_trunc('minute',p_to)+interval '1 minute',(today+1)::timestamp) at time zone 'Asia/Dubai';

  with supported_routes(route) as (
    values ('initial:issuance'),('initial:laboratory'),('initial:b_dept'),('initial:ready_stock'),
      ('issuance:laboratory'),('issuance:b_dept'),('issuance:ready_stock'),
      ('to_qc:laboratory'),('to_qc:b_dept'),('from_qc:laboratory'),('from_qc:b_dept'),
      ('qc_ready'),('rework:initial_qc'),('rework:issuance'),('rework:final_qc'),('rework:laboratory'),('rework:b_dept')
  ), relevant_events as materialized (
    select e.id,e.job_id,e.device_id,e.created_at,e.actor_id,e.event_type,e.event_data
    from public.device_events e
    where e.created_at>=from_at and e.created_at<until_at and e.created_at<=snapshot_at
      and e.event_type in ('initial_qc_saved','initial_qc_resaved','initial_qc_issued',
        'initial_qc_direct_ready','initial_qc_direct_to_frame','ready_stock_rework_started')
  ), context as (
    select job_id,device_id,created_at,
      bool_or(event_type='initial_qc_direct_ready') initial_ready,
      bool_or(event_type='initial_qc_direct_to_frame') initial_frame,
      bool_or(event_type='initial_qc_issued' and event_data->>'destination'='lab_glass') issued_lab,
      bool_or(event_type='initial_qc_issued' and event_data->>'destination'='b_dept') issued_frame,
      bool_or(event_type='initial_qc_issued' and event_data->>'destination'='ready_stock') issued_ready,
      case when count(distinct destination)=1 then min(destination) end rework_destination
    from relevant_events
    cross join lateral (values (case when event_type='ready_stock_rework_started'
      then coalesce(event_data->>'destination',event_data->>'department') end)) r(destination)
    group by job_id,device_id,created_at
  ), locations as (
    select id, case
      when location_code in ('LAB','LABORATORY','GLASS') then 'laboratory'
      when location_code='FRAME' then 'b_dept'
      when location_code='FINAL-QC' then 'final_qc'
      when location_code in ('PRODUCTION','READY','READY-STOCK') then 'ready_stock'
      when location_code in ('INITIAL-QC','RECEIVING') then 'initial_qc'
      when location_code in ('ISSUANCE','QC-ISSUANCE') then 'issuance'
    end stage from public.locations
  ), movements as (
    select 'movement:'||m.id id,m.job_id,m.device_id,m.moved_at sent_at,m.moved_by sent_by_id,
      m.movement_reason,
      case
        when dst.stage='laboratory' and c.issued_lab then 'issuance:laboratory'
        when dst.stage='b_dept' and c.issued_frame then 'issuance:b_dept'
        when dst.stage='ready_stock' and c.issued_ready then 'issuance:ready_stock'
        when dst.stage='b_dept' and c.initial_frame then 'initial:b_dept'
        when dst.stage='ready_stock' and c.initial_ready then 'initial:ready_stock'
        when src.stage='initial_qc' and dst.stage in ('laboratory','b_dept','issuance') then 'initial:'||dst.stage
        when src.stage='issuance' and dst.stage in ('laboratory','b_dept','ready_stock') then 'issuance:'||dst.stage
        when m.movement_reason='Reports stage correction: Initial QC to Lab & Glass Issuance' then 'initial:issuance'
        when src.stage in ('laboratory','b_dept') and dst.stage='final_qc' then 'to_qc:'||src.stage
        when src.stage='final_qc' and dst.stage in ('laboratory','b_dept') then 'from_qc:'||dst.stage
        when src.stage='final_qc' and dst.stage='ready_stock' then 'qc_ready'
        when src.stage='ready_stock' and dst.stage in ('laboratory','b_dept','final_qc','issuance') then 'rework:'||dst.stage
        when src.stage='ready_stock' and dst.stage='initial_qc' then
          case
            when c.rework_destination='issuance' or m.movement_reason in
              ('Ready Stock rework to Lab & Glass Issuance','Reports stage correction: Ready Stock to Lab & Glass Issuance')
              then 'rework:issuance'
            when c.rework_destination='initial_qc' or m.movement_reason in
              ('Ready Stock rework to Initial QC','Reports stage correction: Ready Stock to Initial QC')
              then 'rework:initial_qc'
          end
      end route
    from public.device_location_history m
    left join locations src on src.id=m.from_location_id
    join locations dst on dst.id=m.to_location_id and dst.stage is not null
    left join context c on c.job_id=m.job_id and c.device_id=m.device_id and c.created_at=m.moved_at
    where m.moved_at>=from_at and m.moved_at<until_at and m.moved_at<=snapshot_at
  ), candidates as (
    select id,job_id,device_id,sent_at,sent_by_id,route,movement_reason from movements where route is not null
    union all
    -- The normal Initial QC save opens Issuance without a location move. A
    -- direct release saves an inspection in the same transaction, but skips Issuance.
    select 'event:'||e.id,e.job_id,e.device_id,e.created_at,e.actor_id,'initial:issuance',null
    from relevant_events e
    join context c using(job_id,device_id,created_at)
    where e.event_type in ('initial_qc_saved','initial_qc_resaved') and not c.initial_ready
      and not exists(select 1 from movements m where m.job_id=e.job_id and m.device_id=e.device_id
        and m.sent_at=e.created_at and m.route='initial:issuance')
  ), transfers as materialized (
    select c.*,d.imei_1::text imei_1,d.imei_2::text imei_2,d.serial_number,d.model,d.storage_gb,
      u.full_name sent_by,q.final_grade,q.final_battery_health,q.final_battery_health_unavailable,q.result qc_result,q.failure_reason
    from candidates c
    join public.jobs j on j.id=c.job_id and j.device_id=c.device_id and j.deleted_at is null
    join public.devices d on d.id=c.device_id and d.deleted_at is null
    left join public.user_profiles u on u.id=c.sent_by_id
    left join lateral (
      select f.final_grade,f.final_battery_health,coalesce(f.final_battery_health_unavailable,false) final_battery_health_unavailable,f.result::text,f.failure_reason
      from public.final_qc_inspections f
      where (c.route='qc_ready' or c.route like 'from_qc:%') and f.job_id=c.job_id
        and f.device_id=c.device_id and f.inspected_at=c.sent_at
        and (c.route<>'qc_ready' or (f.result='pass' and not coalesce(f.routed_to_frame,false)))
      order by f.attempt_number desc,f.id desc limit 1
    ) q on true
  ), totals as (
    select route,count(*) quantity from transfers group by route
  ), details as materialized (
    select * from transfers where route=p_scope or split_part(route,':',1)=p_scope
  ), page as (
    select id,route,coalesce(imei_1,imei_2) imei,serial_number,model,storage_gb,sent_at,sent_by_id,sent_by,
      final_grade,final_battery_health,coalesce(final_battery_health_unavailable,false) final_battery_health_unavailable,qc_result,
      case when split_part(route,':',1) in ('to_qc','from_qc') then movement_reason end movement_reason,
      failure_reason
    from details order by sent_at desc,id desc limit 50 offset p_offset
  )
  select jsonb_build_object('version','20261221-workflow-handovers-1','as_of',snapshot_at,'scope',p_scope,'offset',p_offset,
    'snapshot',md5(jsonb_build_array(from_at,until_at,
      (select string_agg(md5(to_jsonb(t)::text),',' order by t.sent_at desc,t.id desc) from transfers t))::text),
    'totals',(select jsonb_object_agg(r.route,coalesce(t.quantity,0))
      from supported_routes r left join totals t using(route)),
    'total',(select count(*) from details),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by sent_at desc,id desc),'[]'::jsonb) from page p))
  into result;
  if p_snapshot is not null and p_snapshot is distinct from result->>'snapshot' then
    raise exception 'Transfers changed. Select Refresh to open the updated list.' using errcode='40001';
  end if;
  return result;
end;
$fn$;
revoke all on function public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text) from public,anon,authenticated;
grant execute on function public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_workflow_handovers_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create table if not exists greenloop_private.workflow_handovers_installation(identity text primary key,hash text not null);
alter table greenloop_private.workflow_handovers_installation enable row level security;
revoke all on greenloop_private.workflow_handovers_installation from public,anon,authenticated;

create or replace function public.get_workflow_handovers_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    public.get_department_handover_breakdown_version()='20261217-handover-department-breakdown-1'
    and public.get_department_balance_version()='20261217-department-balance-1'
    and (select count(*) from greenloop_private.workflow_handovers_installation)=2
    and not exists(select 1 from greenloop_private.workflow_handovers_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
    and exists(select 1 from greenloop_private.workflow_handovers_installation
      where identity='public.get_workflow_handovers_v1(timestamp without time zone,timestamp without time zone,text,integer,timestamp with time zone,text)')
    and exists(select 1 from greenloop_private.workflow_handovers_installation where identity='public.get_workflow_handovers_version()')
    and exists(select 1 from pg_class where oid='greenloop_private.workflow_handovers_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.workflow_handovers_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.workflow_handovers_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_function_privilege('anon','public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)','EXECUTE')
    and has_function_privilege('authenticated','public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)','EXECUTE')
    and not exists(select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid in ('public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,
        'public.get_workflow_handovers_version()'::regprocedure) and a.grantee=0 and a.privilege_type='EXECUTE')
    and has_function_privilege('anon','public.get_workflow_handovers_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_workflow_handovers_version()','EXECUTE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_workflow_handovers_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-workflow-handovers-1' end;
$fn$;
revoke all on function public.get_workflow_handovers_version() from public,anon,authenticated;
grant execute on function public.get_workflow_handovers_version() to anon,authenticated;
insert into greenloop_private.workflow_handovers_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,
  'public.get_workflow_handovers_version()'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;
do $verify$
begin
  if public.get_workflow_handovers_version() is distinct from '20261221-workflow-handovers-1' then
    raise exception 'Workflow Handover Reports installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_workflow_handovers_version() as installed_workflow_handovers_version;
