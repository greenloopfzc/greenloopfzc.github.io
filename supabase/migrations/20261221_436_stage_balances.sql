-- Read-only Last QC -> Department Balance. No workflow/stock/history backfill.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog;

do $preflight$
declare old_marker regprocedure := to_regprocedure('public.get_stage_balances_version()');
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.stage_balances.436',0));
  if public.get_department_handover_breakdown_version() is distinct from '20261217-handover-department-breakdown-1'
    or public.get_department_balance_version() is distinct from '20261217-department-balance-1' then
    raise exception 'Install and verify the existing Handover Reports and Department Balance first.';
  end if;
  if (select hash from greenloop_private.page_capability_installation where identity='rules') is distinct from
    (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r) then
    raise exception 'Existing RPC permission rules could not be verified.';
  end if;
  if old_marker is not null then
    if to_regclass('greenloop_private.stage_balances_installation') is null then
      raise exception 'Existing Department Balance installation is incomplete.';
    end if;
    if exists(select 1 from greenloop_private.stage_balances_installation
      where to_regprocedure(identity) is null or hash is distinct from md5(pg_get_functiondef(to_regprocedure(identity))))
      or (select count(*) from greenloop_private.stage_balances_installation)<>2 then
      raise exception 'Existing Department Balance installation differs.';
    end if;
    if public.get_stage_balances_version() is distinct from '20261221-stage-balances-1' then
      raise exception 'Existing Department Balance permissions/integrity differ.';
    end if;
  elsif to_regprocedure('public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text)') is not null
    or to_regclass('greenloop_private.stage_balances_installation') is not null then
    raise exception 'Unexpected partial Department Balance installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name='get_department_balance_v2'
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Department Balance permission mapping differs.';
  end if;
end;
$preflight$;

create or replace function public.get_department_balance_v2(
  p_from timestamp default null, p_to timestamp default null,
  p_department text default null, p_offset integer default 0, p_as_of timestamptz default null, p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $fn$
declare
  today date := (statement_timestamp() at time zone 'Asia/Dubai')::date;
  snapshot_at timestamptz := coalesce(p_as_of,statement_timestamp());
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if (p_from is null) <> (p_to is null)
    or (p_from is not null and (not isfinite(p_from) or not isfinite(p_to) or p_from>p_to or p_to::date>today))
    or not isfinite(snapshot_at) or snapshot_at>statement_timestamp()
    or (p_department is not null and p_department not in ('initial_qc','issuance','laboratory','b_dept','last_qc','ready_stock'))
    or p_offset is null or p_offset<0 or p_offset%50<>0 or (p_offset<>0 and (p_department is null or p_snapshot is null))
    or (p_as_of is null) <> (p_snapshot is null)
    or (p_snapshot is not null and p_snapshot !~ '^[a-f0-9]{32}$') then
    raise exception 'Choose a valid UAE date and time range and department.' using errcode='22023';
  end if;
  if p_from is not null then
    perform greenloop_private.rp_require('lab_qc_handover','search');
  end if;
  today := (snapshot_at at time zone 'Asia/Dubai')::date;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := least(snapshot_at,(coalesce(date_trunc('minute',p_to)+interval '1 minute',
    (today+1)::timestamp)) at time zone 'Asia/Dubai');
  if from_at>until_at then
    raise exception 'The opening time is later than the closing snapshot.' using errcode='22023';
  end if;

  with desks as materialized (
    select id,case
      when location_code in ('RECEIVING','INITIAL-QC') then 'initial_qc'
      when location_code in ('ISSUANCE','QC-ISSUANCE') then 'issuance'
      when location_code in ('LAB','LABORATORY','GLASS') then 'laboratory'
      when location_code='FRAME' then 'b_dept'
      when location_code='FINAL-QC' then 'last_qc'
      when location_code in ('PRODUCTION','READY','READY-STOCK','PACKING','BOX-ENTRY') then 'ready_stock'
    end department from public.locations
  ), moves as (
    select h.device_id,h.moved_at,src.department from_desk,
      case
        when dst.department='initial_qc' and (
          h.movement_reason='Ready Stock rework to Lab & Glass Issuance'
          or h.movement_reason like 'Reports stage correction: % to Lab & Glass Issuance'
        ) then 'issuance'
        else dst.department
      end to_desk
    from public.device_location_history h
    left join public.jobs j on j.id=h.job_id and j.device_id=h.device_id
    left join desks src on src.id=h.from_location_id
    left join desks dst on dst.id=h.to_location_id
    where h.moved_at<until_at and (h.job_id is null or j.id is not null)
  ), net as (
    -- Normalize mirrored/intermediate movement edges at the same time. A
    -- draft or Accounts box is still Ready Stock until verified for export.
    select m.device_id,m.moved_at,edge.department,sum(edge.delta) delta
    from moves m cross join lateral (values(m.from_desk,-1),(m.to_desk,1)) edge(department,delta)
    where m.from_desk is distinct from m.to_desk and edge.department is not null
    group by m.device_id,m.moved_at,edge.department
    having sum(edge.delta)<>0
  ), movement_positions as (
    select device_id,moved_at,
      case when count(*) filter(where delta>0)=1 then min(department) filter(where delta>0) end department,
      count(*) filter(where delta>0)>1 ambiguous
    from net group by device_id,moved_at
  ), saved_positions as (
    select e.device_id,e.created_at moved_at,case
      when e.event_type in ('initial_qc_saved','initial_qc_resaved') then 'issuance'
      when e.event_type in ('stock_batch_imei_received','replacement_received','customer_rma_received') then 'initial_qc'
      when e.event_type in ('initial_qc_direct_ready','frame_passed_ready_stock') then 'ready_stock'
      when e.event_type='ready_stock_rework_started' then 'issuance'
      when e.event_type='box_returned_for_recheck' then 'ready_stock'
      else 'outside'
    end department
    from public.device_events e join public.jobs j on j.id=e.job_id and j.device_id=e.device_id
    where e.created_at<until_at and (
      e.event_type in ('initial_qc_saved','initial_qc_resaved','stock_batch_imei_received',
        'replacement_received','customer_rma_received','initial_qc_direct_ready','frame_passed_ready_stock',
        'box_accounts_verified','customer_rma_reexported','stock_out_completed')
      or (e.event_type='box_returned_for_recheck' and e.event_title='Exported box returned for Recheck')
      or (e.event_type='ready_stock_rework_started'
        and coalesce(e.event_data->>'destination',e.event_data->>'department')='issuance')
    )
    union all
    -- Move Back can delete the queue row without changing physical location.
    select r.device_id,r.reopened_at,'initial_qc'
    from greenloop_private.workflow_reopened_qc r
    join public.jobs j on j.id=r.job_id and j.device_id=r.device_id
    where r.reopened_at<until_at and r.original_data ? 'receipt'
    union all
    select j.device_id,s.dispatched_at,'outside'
    from public.stock_out_records s join public.jobs j on j.id=s.job_id
    where s.dispatched_at<until_at
    union all
    -- Historical boxes closed before the Accounts verification workflow.
    select i.device_id,b.closed_at,'outside'
    from greenloop_private.box_workflow w join public.export_boxes b on b.id=w.box_id
    join public.export_box_items i on i.box_id=b.id and i.scanned_at<=b.closed_at
    join public.jobs j on j.id=i.job_id and j.device_id=i.device_id
    where w.state='legacy' and b.closed_at<until_at
  ), saved_at_time as (
    select device_id,moved_at,array_agg(distinct department order by department) departments
    from saved_positions group by device_id,moved_at
  ), positions as materialized (
    select coalesce(m.device_id,s.device_id) device_id,coalesce(m.moved_at,s.moved_at) moved_at,
      case
        -- A saved Initial QC review moves the phone into Issuance even
        -- while the physical location remains the Initial QC workbench.
        when m.department='initial_qc' and s.departments @> array['issuance'] then 'issuance'
        when m.device_id is not null then m.department
        when s.departments @> array['outside'] then null
        when s.departments @> array['ready_stock'] then 'ready_stock'
        when s.departments @> array['issuance'] then 'issuance'
        else 'initial_qc'
      end department,
      coalesce(m.ambiguous,false) or
        (coalesce(s.departments @> array['outside'],false) and
         (m.department is not null or cardinality(s.departments)>1)) ambiguous
    from movement_positions m full join saved_at_time s using(device_id,moved_at)
  ), opening_positions as (
    select distinct on(device_id) device_id,ambiguous from positions
    where moved_at<from_at
    order by device_id,moved_at desc
  ), successive as (
    select p.*,lag(department) over(partition by device_id order by moved_at) previous
    from positions p
  ), intervals as materialized (
    select device_id,department,moved_at entered_at,
      lead(moved_at) over(partition by device_id order by moved_at) departed_at
    from successive where department is distinct from previous
  ), tracked as materialized (
    select distinct device_id from intervals where department is not null
  ), receiving_jobs as (
    select j.id,j.device_id,j.created_at,j.deleted_at,
      lead(j.created_at) over(partition by j.device_id order by j.created_at,j.id) next_job_at
    from public.jobs j join tracked t on t.device_id=j.device_id
  ), custody_events as (
    select e.line_id,e.device_id,e.occurred_at,e.event_order,
      e.action in ('send','company_receipt_undone') blocks_desk
    from greenloop_private.chaman_events e join tracked t on t.device_id=e.device_id
    where e.occurred_at<until_at and e.action in ('send','company_receipt_undone','company_receive','transfer_removed')
    union all
    select l.id,l.device_id,l.voided_at,0::bigint,false
    from greenloop_private.chaman_lines l join tracked t on t.device_id=l.device_id
    where l.voided_at<until_at and not exists (
      select 1 from greenloop_private.chaman_events e where e.line_id=l.id and e.action='transfer_removed' and e.occurred_at<until_at)
  ), custody_intervals as (
    select device_id,occurred_at started_at,blocks_desk,
      lead(occurred_at) over(partition by line_id order by occurred_at,event_order) ended_at
    from custody_events
  ), exceptions as (
    select h.device_id,h.held_at started_at,least(h.released_at,j.next_job_at) ended_at,'laboratory'::text department
    from greenloop_private.lab_parts_holds h join receiving_jobs j on j.id=h.job_id and j.device_id=h.device_id
    where h.held_at<until_at
    union all
    select device_id,started_at,ended_at,null::text from custody_intervals where blocks_desk
    union all
    -- Supplier return removes the phone from work; a cancelled request restores it.
    select r.device_id,r.requested_at,
      least(j.next_job_at,r.archived_at,case when r.status in ('rejected','cancelled') then r.closed_at end),null::text
    from public.supplier_returns r join receiving_jobs j on j.device_id=r.device_id
      and (j.id=r.job_id or (r.job_id is null and r.requested_at>=j.created_at
        and (j.next_job_at is null or r.requested_at<j.next_job_at)))
    where r.requested_at<until_at
    union all
    select device_id,deleted_at,next_job_at,null::text from receiving_jobs where deleted_at<until_at
    union all
    select d.id,d.deleted_at,null::timestamptz,null::text
    from public.devices d join tracked t on t.device_id=d.id where d.deleted_at<until_at
  ), blocked as materialized (
    select device_id,department,range_agg(tstzrange(started_at,ended_at,'[)')) periods
    from exceptions where ended_at is null or started_at<ended_at
    group by device_id,department
  ), stock as materialized (
    select i.device_id,i.department,lower(piece) entered_at,upper(piece) departed_at
    from intervals i
    left join blocked b on b.device_id=i.device_id and b.department is null
    left join blocked h on h.device_id=i.device_id and h.department=i.department
    cross join lateral unnest(tstzmultirange(tstzrange(i.entered_at,i.departed_at,'[)'))
      -coalesce(b.periods,'{}'::tstzmultirange)-coalesce(h.periods,'{}'::tstzmultirange)) piece
    where i.department is not null
      and (i.departed_at is null or i.departed_at>=from_at)
      and (upper(piece) is null or upper(piece)>=from_at)
  ), counts as (
    select department,
      count(*) filter(where entered_at<from_at and (departed_at is null or departed_at>=from_at)) opening,
      count(*) filter(where entered_at>=from_at and entered_at<until_at) incoming,
      count(*) filter(where departed_at>=from_at and departed_at<until_at) outgoing,
      count(*) filter(where entered_at<until_at and (departed_at is null or departed_at>=until_at)) closing
    from stock group by department
  ), closing_phones as materialized (
    select s.department,d.id,coalesce(d.imei_1,d.imei_2)::text imei,d.serial_number::text serial_number,
      d.model,d.storage_gb,d.color,s.entered_at
    from stock s join public.devices d on d.id=s.device_id
    where entered_at<until_at and (departed_at is null or departed_at>=until_at)
  ), page as (
    select id,imei,serial_number,model,storage_gb,color,entered_at from closing_phones
    where department=p_department order by entered_at,id limit 50 offset p_offset
  ), snapshot as (
    select md5(jsonb_build_array(from_at,until_at,
      (select jsonb_agg(to_jsonb(c) order by department) from counts c),
      (select string_agg(md5(to_jsonb(p)::text),',' order by department,entered_at,id) from closing_phones p))::text) fingerprint
  )
  select jsonb_build_object('version','20261221-stage-balances-1','as_of',snapshot_at,
    'snapshot',(select fingerprint from snapshot),
    'opening_at',from_at,'closing_at',until_at,'department',p_department,'offset',p_offset,
    'totals',(select jsonb_object_agg(c.key,jsonb_build_object('opening',coalesce(t.opening,0),
      'in',coalesce(t.incoming,0),'out',coalesce(t.outgoing,0),'closing',coalesce(t.closing,0)))
      from unnest(array['initial_qc','issuance','laboratory','b_dept','last_qc','ready_stock']) c(key) left join counts t on t.department=c.key),
    'total',(select count(*) from closing_phones where department=p_department),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by p.entered_at,p.id),'[]'::jsonb) from page p),
    'ambiguous',(select count(*) from positions where ambiguous and moved_at>=from_at)
      +(select count(*) from opening_positions where ambiguous))
  into result;
  if p_snapshot is not null and p_snapshot is distinct from result->>'snapshot' then
    raise exception 'Department balance changed. Select Refresh to open the updated Closing list.' using errcode='40001';
  end if;
  return result;
end;
$fn$;

revoke all on function public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text) from public,anon,authenticated;
grant execute on function public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_department_balance_v2','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create table if not exists greenloop_private.stage_balances_installation(identity text primary key,hash text not null);
alter table greenloop_private.stage_balances_installation enable row level security;
revoke all on greenloop_private.stage_balances_installation from public,anon,authenticated;

create or replace function public.get_stage_balances_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    public.get_department_handover_breakdown_version()='20261217-handover-department-breakdown-1'
    and public.get_department_balance_version()='20261217-department-balance-1'
    and (select count(*) from greenloop_private.stage_balances_installation)=2
    and not exists(select 1 from greenloop_private.stage_balances_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
    and exists(select 1 from greenloop_private.stage_balances_installation
      where identity='public.get_department_balance_v2(timestamp without time zone,timestamp without time zone,text,integer,timestamp with time zone,text)')
    and exists(select 1 from greenloop_private.stage_balances_installation where identity='public.get_stage_balances_version()')
    and exists(select 1 from pg_class where oid='greenloop_private.stage_balances_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.stage_balances_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.stage_balances_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_function_privilege('anon','public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text)','EXECUTE')
    and has_function_privilege('authenticated','public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text)','EXECUTE')
    and not exists(select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid in ('public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,
        'public.get_stage_balances_version()'::regprocedure) and a.grantee=0 and a.privilege_type='EXECUTE')
    and has_function_privilege('anon','public.get_stage_balances_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_stage_balances_version()','EXECUTE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_department_balance_v2'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-stage-balances-1' end;
$fn$;
revoke all on function public.get_stage_balances_version() from public,anon,authenticated;
grant execute on function public.get_stage_balances_version() to anon,authenticated;
insert into greenloop_private.stage_balances_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_department_balance_v2(timestamp,timestamp,text,integer,timestamptz,text)'::regprocedure,
  'public.get_stage_balances_version()'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;
do $verify$
begin
  if public.get_stage_balances_version() is distinct from '20261221-stage-balances-1' then
    raise exception 'Department Balance installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_stage_balances_version() as installed_stage_balances_version;
