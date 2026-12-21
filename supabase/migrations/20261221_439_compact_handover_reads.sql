-- Read paths for compact Handover Reports. Business timeouts and saved data are unchanged.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog;

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.compact_handover_reads.439',0));
  if public.get_workflow_handovers_version() is distinct from '20261221-workflow-handovers-1' then
    raise exception 'Verify the existing Workflow Transfers installation first.';
  end if;
  if public.get_stock_intake_parts_version() is distinct from '20261221-stock-intake-parts-1' then
    raise exception 'Verify the existing Stock Intake and Parts installation first.';
  end if;
  if to_regprocedure('public.get_compact_handover_reads_version()') is not null then
    if to_regclass('greenloop_private.compact_handover_reads_installation') is null then
      raise exception 'Existing compact handover installation is incomplete.';
    end if;
    if (select count(*) from greenloop_private.compact_handover_reads_installation)<>4 or exists(
      select 1 from greenloop_private.compact_handover_reads_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity)))
    ) then raise exception 'Existing compact handover receipts differ.'; end if;
    if public.get_compact_handover_reads_version() is distinct from '20261221-compact-handover-reads-1' then
      raise exception 'Existing compact handover permissions differ.';
    end if;
  elsif to_regclass('greenloop_private.compact_handover_reads_installation') is not null
    or to_regprocedure('greenloop_private.stock_intake_parts_facts_v2(timestamptz,timestamptz,timestamptz)') is not null
    or to_regprocedure('public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text)') is not null
    or to_regprocedure('public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)') is not null then
    raise exception 'Unexpected partial compact handover installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name in ('get_workflow_handovers_v2','get_stock_movements_v3')
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Compact handover permission mapping differs.';
  end if;
end;
$preflight$;

do $readers$
declare
  source record;
  patch record;
  ddl text;
  hits integer;
begin
  for source in select * from (values
    ('workflow','public.get_workflow_handovers_v1(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure),
    ('stock','public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure),
    ('intake','greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)'::regprocedure)
  ) s(reader,signature)
  loop
    ddl:=replace(pg_get_functiondef(source.signature),chr(13)||chr(10),chr(10));
    for patch in select * from (values
      ('workflow','routine name',$old$FUNCTION\s+public\s*\.\s*get_workflow_handovers_v1\s*\($old$,
        $new$FUNCTION public.get_workflow_handovers_v2($new$),
      ('stock','routine name',$old$FUNCTION\s+public\s*\.\s*get_stock_movements_v2\s*\($old$,
        $new$FUNCTION public.get_stock_movements_v3($new$),
      ('workflow','payload version',$old$'20261221-workflow-handovers-1'$old$,$new$'20261221-workflow-handovers-2'$new$),
      ('stock','payload version',$old$'20261221-stock-movements-2'$old$,$new$'20261221-stock-movements-3'$new$),
      ('intake','intake helper name',$old$FUNCTION\s+greenloop_private\s*\.\s*stock_intake_parts_facts\s*\($old$,
        $new$FUNCTION greenloop_private.stock_intake_parts_facts_v2($new$),
      ('intake','exclude non-purchase receipts once',$old$\),\s*received\s+as\s*\($old$,
        $new$), ordinary_intake_jobs as (
    select job_id,device_id from intake_jobs
    except
    (
      select e.job_id,e.device_id from public.device_events e
      where e.created_at<=p_as_of
        and e.event_type in ('replacement_received','customer_rma_received','opening_stock_marked_rma')
      union all
      select l.replacement_job_id,l.replacement_device_id from greenloop_private.srp_phone_links l
      union all
      select j.id,j.device_id from public.jobs j join greenloop_private.srp_receipts r on r.replacement_batch_id=j.receiving_batch_id
    )
  ), received as ($new$),
      ('intake','use ordinary receipt keys',$old$from\s+intake_jobs\s+i$old$,$new$from ordinary_intake_jobs i$new$),
      ('intake','remove repeated anti scans',$old$and\s+not\s+exists\s*\(\s*select\s+1\s+from\s+greenloop_private\.srp_phone_links.*?\)\s*\)\s*select$old$,
        $new$/* replacement and RMA keys excluded before intake lookup */
  )
  select$new$),
      ('stock','use set-based intake helper',$old$greenloop_private\.stock_intake_parts_facts\s*\(from_at\s*,\s*until_at\s*,\s*snapshot_at\s*\)$old$,
        $new$greenloop_private.stock_intake_parts_facts_v2(from_at,until_at,snapshot_at)$new$),
      ('workflow','avoid rescanning unmatched movements',$old$\),\s*candidates\s+as\s*\(.*?\),\s*transfers\s+as\s+materialized\s*\($old$,
        $new$), candidate_sources as (
    select id,job_id,device_id,sent_at,sent_by_id,route,movement_reason,false is_save
    from movements where route is not null
    union all
    select 'event:'||e.id,e.job_id,e.device_id,e.created_at,e.actor_id,'initial:issuance',null,true
    from relevant_events e join context c using(job_id,device_id,created_at)
    where e.event_type in ('initial_qc_saved','initial_qc_resaved') and not c.initial_ready
  ), candidate_matches as (
    select *,bool_or(not is_save and route='initial:issuance') over(partition by job_id,device_id,sent_at) has_issuance_move
    from candidate_sources
  ), candidates as (
    select id,job_id,device_id,sent_at,sent_by_id,route,movement_reason
    from candidate_matches where not is_save or not has_issuance_move
  ), transfers as materialized ($new$),
      ('workflow','workflow join',$old$\),\s*transfers\s+as\s+materialized\s*\(.*?\),\s*totals\s+as\s*\($old$,
        $new$), scoped_transfers as materialized (
    select c.*,d.imei_1::text imei_1,d.imei_2::text imei_2,d.serial_number,d.model,d.storage_gb
    from candidates c
    join public.jobs j on j.id=c.job_id and j.device_id=c.device_id and j.deleted_at is null
    join public.devices d on d.id=c.device_id and d.deleted_at is null
  ), inspection_keys as (
    select distinct job_id,device_id,sent_at,(route='qc_ready') is_ready
    from scoped_transfers where route='qc_ready' or route like 'from_qc:%'
  ), inspections as (
    select distinct on (k.job_id,k.device_id,k.sent_at,k.is_ready)
      k.job_id,k.device_id,k.sent_at,k.is_ready,f.final_grade,f.final_battery_health,
      coalesce(f.final_battery_health_unavailable,false) final_battery_health_unavailable,
      f.result::text qc_result,f.failure_reason
    from inspection_keys k join public.final_qc_inspections f
      on f.job_id=k.job_id and f.device_id=k.device_id and f.inspected_at=k.sent_at
    where f.inspected_at>=from_at and f.inspected_at<until_at and f.inspected_at<=snapshot_at
      and (not k.is_ready or (f.result='pass' and not coalesce(f.routed_to_frame,false)))
    order by k.job_id,k.device_id,k.sent_at,k.is_ready,f.attempt_number desc,f.id desc
  ), transfers as materialized (
    select c.*,u.full_name sent_by,q.final_grade,q.final_battery_health,q.final_battery_health_unavailable,q.qc_result,q.failure_reason
    from scoped_transfers c
    left join public.user_profiles u on u.id=c.sent_by_id
    left join inspections q on q.job_id=c.job_id and q.device_id=c.device_id and q.sent_at=c.sent_at
      and (c.route='qc_ready' or c.route like 'from_qc:%') and q.is_ready=(c.route='qc_ready')
  ), totals as ($new$),
      ('stock','balance edge join',$old$\),\s*workflow_edges\s+as\s+materialized\s*\(.*?\),\s*selected_flow\s+as\s*\($old$,
        $new$), paired_edges as (
    select e.*,
      max(department) filter(where direction='in') over same_boundary entered_department,
      max(department) filter(where direction='out') over same_boundary departed_department
    from edges e
    window same_boundary as(partition by device_id,occurred_at)
  ), action_sources as (
    select h.device_id,h.moved_at occurred_at,h.moved_by actor_id,
      h.movement_reason like 'Ready Stock rework to %' rework
    from public.device_location_history h where h.moved_at>=from_at and h.moved_at<until_at
    union all
    select e.device_id,e.created_at,e.actor_id,false
    from public.device_events e where e.created_at>=from_at and e.created_at<until_at
      and e.event_type in ('initial_qc_saved','initial_qc_resaved','stock_batch_imei_received','initial_qc_issued')
  ), actions_at_time as (
    select device_id,occurred_at,bool_or(rework) rework,
      case when count(distinct actor_id)=1 then min(actor_id::text)::uuid end actor_id
    from action_sources group by device_id,occurred_at
  ), workflow_edges as materialized (
    select e.device_id,e.department,e.direction,e.occurred_at,
      coalesce(c.kind,case when m.rework then 'rework'
        when e.entered_department is not null and e.departed_department is not null then 'transfer' else 'other' end) kind,
      case when c.kind='multiple_changes' then null else coalesce(c.actor_id,m.actor_id) end actor_id,c.reference,
      case when e.direction='out' then e.department else coalesce(c.from_stage,e.departed_department) end from_stage,
      case when e.direction='in' then e.department else coalesce(c.to_stage,e.entered_department) end to_stage
    from paired_edges e
    left join causes c on c.device_id=e.device_id and c.occurred_at=e.occurred_at and c.direction=e.direction
      and (c.kind not in ('parts_hold','parts_released') or e.department='laboratory')
      and (c.kind<>'new_stock_initial' or e.department='initial_qc')
    left join actions_at_time m on m.device_id=e.device_id and m.occurred_at=e.occurred_at
  ), selected_flow as ($new$)
    ) p(reader,label,pattern,replacement) where p.reader=source.reader
    loop
      select count(*) into hits from regexp_matches(ddl,patch.pattern,'g');
      if hits<>1 then raise exception 'Reviewed Handover reader boundary differs: % (% matches).',patch.label,hits; end if;
      ddl:=regexp_replace(ddl,patch.pattern,patch.replacement);
      if strpos(ddl,patch.replacement)=0 then raise exception 'Could not verify Handover reader fragment: %.',patch.label; end if;
    end loop;
    execute ddl;
  end loop;
end;
$readers$;

alter function public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text) set plan_cache_mode=force_custom_plan;
alter function public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) set plan_cache_mode=force_custom_plan;
alter function public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text) set enable_nestloop=off;
revoke all on function greenloop_private.stock_intake_parts_facts_v2(timestamptz,timestamptz,timestamptz) from public,anon,authenticated;
revoke all on function public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text),
  public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) from public,anon,authenticated;
grant execute on function public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text),
  public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values ('get_workflow_handovers_v2','{"page":"reports","capability":"report_lab_qc_handover","read":true}'),
  ('get_stock_movements_v3','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create table if not exists greenloop_private.compact_handover_reads_installation(identity text primary key,hash text not null);
alter table greenloop_private.compact_handover_reads_installation enable row level security;
revoke all on greenloop_private.compact_handover_reads_installation from public,anon,authenticated;

create or replace function public.get_compact_handover_reads_version()
returns text language sql stable security definer set search_path=pg_catalog as $marker$
  with expected(signature,audience) as (values
    ('public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,'report'),
    ('public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,'report'),
    ('public.get_compact_handover_reads_version()'::regprocedure,'version'),
    ('greenloop_private.stock_intake_parts_facts_v2(timestamptz,timestamptz,timestamptz)'::regprocedure,'private')
  )
  select case when public.get_workflow_handovers_version()='20261221-workflow-handovers-1'
    and public.get_stock_intake_parts_version()='20261221-stock-intake-parts-1'
    and (select count(*) from greenloop_private.compact_handover_reads_installation)=4
    and not exists (
      select 1 from expected e
      left join greenloop_private.compact_handover_reads_installation i on i.identity=e.signature::text
      join pg_proc p on p.oid=e.signature
      where i.hash is distinct from md5(pg_get_functiondef(e.signature))
        or has_function_privilege('authenticated',e.signature,'EXECUTE') is distinct from (e.audience<>'private')
        or has_function_privilege('anon',e.signature,'EXECUTE') is distinct from (e.audience='version')
        or exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE')
    )
    and exists(select 1 from pg_class where oid='greenloop_private.compact_handover_reads_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.compact_handover_reads_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.compact_handover_reads_installation','SELECT,INSERT,UPDATE,DELETE')
    and (select count(*) from greenloop_private.capability_rpc_rules
      where rpc_name in ('get_workflow_handovers_v2','get_stock_movements_v3')
        and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)=2
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-compact-handover-reads-1' end;
$marker$;
revoke all on function public.get_compact_handover_reads_version() from public,anon,authenticated;
grant execute on function public.get_compact_handover_reads_version() to anon,authenticated;

insert into greenloop_private.compact_handover_reads_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_workflow_handovers_v2(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,
  'public.get_stock_movements_v3(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,
  'public.get_compact_handover_reads_version()'::regprocedure,
  'greenloop_private.stock_intake_parts_facts_v2(timestamptz,timestamptz,timestamptz)'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;

do $verify$
begin
  if public.get_compact_handover_reads_version() is distinct from '20261221-compact-handover-reads-1' then
    raise exception 'Compact Handover Reports installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_compact_handover_reads_version() as installed_compact_handover_reads_version;
