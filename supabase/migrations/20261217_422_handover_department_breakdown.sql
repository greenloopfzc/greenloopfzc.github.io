-- Add department subtotals and scoped drill-down to the existing handover report.
begin;
set local lock_timeout = '5s';

do $prerequisites$
begin
  if public.get_department_handovers_version() is distinct from '20261217-department-handovers-1' then
    raise exception 'Install and verify Handover Reports first.';
  end if;
end;
$prerequisites$;

create or replace function public.get_department_handovers_v1(
  p_from timestamp default null,p_to timestamp default null,p_route text default null,
  p_metric text default null,p_offset integer default 0,p_as_of timestamptz default null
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
    or (p_route is null) <> (p_metric is null)
    or (p_route is not null and (p_route !~ '^(to_qc|from_qc|issuance)(:(laboratory|b_dept))?$' or p_metric not in ('sent','received','awaiting')))
    or p_offset is null or p_offset<0 or p_offset%50<>0 or (p_route is null and p_offset<>0) then
    raise exception 'Choose a valid UAE date and time range and handover page.' using errcode='22023';
  end if;
  if p_from is not null then
    perform greenloop_private.rp_require('lab_qc_handover','search');
  end if;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := (coalesce(date_trunc('minute',p_to)+interval '1 minute',(today+1)::timestamp)) at time zone 'Asia/Dubai';

  with movements as materialized (
    select m.id,m.job_id,m.device_id,m.to_location_id,m.moved_at sent_at,m.moved_by sent_by,
      m.movement_reason,src.location_code from_code,dst.location_code to_code,
      greenloop_private.department_handover_route(src.location_code,dst.location_code,issued.destination) route
    from public.device_location_history m
    join public.jobs j on j.id=m.job_id and j.device_id=m.device_id and j.deleted_at is null
    join public.devices d on d.id=m.device_id and d.deleted_at is null
    join public.locations src on src.id=m.from_location_id
    join public.locations dst on dst.id=m.to_location_id
    left join lateral (
      select e.event_data->>'destination' destination
      from public.device_events e
      where dst.location_code in ('LAB','LABORATORY','GLASS','FRAME')
        and e.event_type='initial_qc_issued' and e.job_id=m.job_id and e.device_id=m.device_id
        and e.created_at=m.moved_at
        and ((dst.location_code='FRAME' and e.event_data->>'destination'='b_dept')
          or (dst.location_code in ('LAB','LABORATORY','GLASS') and e.event_data->>'destination'='lab_glass'))
      limit 1
    ) issued on true
    where m.moved_at>=from_at and m.moved_at<until_at and m.moved_at<=snapshot_at
      and src.location_code<>dst.location_code
      and dst.location_code in ('FINAL-QC','LAB','LABORATORY','GLASS','FRAME')
  ), visits as materialized (
    select m.*,departure.left_at,receipt.received_at,receipt.received_by,
      case when (case when m.route='to_qc' then m.from_code else m.to_code end)='FRAME'
        then 'b_dept' else 'laboratory' end department
    from movements m
    left join lateral (
      select n.moved_at left_at
      from public.device_location_history n
      where n.job_id=m.job_id and n.device_id=m.device_id
        and n.from_location_id=m.to_location_id and n.from_location_id is distinct from n.to_location_id
        and n.moved_at>m.sent_at and n.moved_at<=snapshot_at
      order by n.moved_at,n.id limit 1
    ) departure on true
    left join lateral (
      select candidate.received_at,candidate.received_by
      from (
        select h.received_at,h.received_by
        from greenloop_private.department_handover_receipts h where h.movement_id=m.id::text
        union all
        select e.created_at,e.actor_id
        from public.device_events e
        join public.job_work_orders w on w.job_id=m.job_id and w.device_id=m.device_id
        join public.job_work_order_steps s on s.work_order_id=w.id and s.department='final_qc'
          and s.id::text=e.event_data->>'final_qc_step_id'
        where m.route='to_qc' and e.event_type='final_qc_received' and e.job_id=m.job_id and e.device_id=m.device_id
          and e.created_at>=m.sent_at and e.created_at<=snapshot_at
          and (departure.left_at is null or e.created_at<departure.left_at)
        union all
        select r.received_at,r.received_by
        from greenloop_private.lab_rework_receipts r
        where m.route='from_qc' and m.to_code in ('LAB','LABORATORY','GLASS')
          and r.job_id=m.job_id and r.device_id=m.device_id and r.returned_at=m.sent_at
      ) candidate
      where candidate.received_at>=m.sent_at and candidate.received_at<=snapshot_at
        and (departure.left_at is null or candidate.received_at<departure.left_at)
      order by candidate.received_at,candidate.received_by limit 1
    ) receipt on true
    where m.route is not null
  ), totals as (
    select concat_ws(':',route,department) scope,count(*) sent,count(received_at) received,
      count(*)-count(received_at) awaiting
    from visits group by grouping sets ((route),(route,department))
  ), filtered as materialized (
    select * from visits
    where route=split_part(p_route,':',1)
      and (split_part(p_route,':',2) in ('',department))
      and case p_metric when 'received' then received_at is not null
      when 'awaiting' then received_at is null else true end
  ), page as (
    select p.id,p.from_code,p.to_code,p.route,p.department,p.movement_reason,p.sent_at,p.received_at,p.left_at,
      p.sent_by sent_by_id,p.received_by received_by_id,
      done.full_name sent_by,received.full_name received_by,
      d.imei_1::text imei,d.serial_number,d.model,d.storage_gb,
      i.result::text qc_result,i.failure_reason,
      floor(extract(epoch from (coalesce(p.received_at,p.left_at,snapshot_at)-p.sent_at)))::bigint elapsed_seconds
    from (select * from filtered order by sent_at desc,id desc limit 50 offset p_offset) p
    join public.devices d on d.id=p.device_id
    left join public.user_profiles done on done.id=p.sent_by
    left join public.user_profiles received on received.id=p.received_by
    left join lateral (
      select f.result,f.failure_reason
      from public.final_qc_inspections f
      where p.route='from_qc' and f.job_id=p.job_id and f.device_id=p.device_id and f.inspected_at=p.sent_at
      order by f.attempt_number desc,f.id desc limit 1
    ) i on true
  )
  select jsonb_build_object('version','20261217-department-handovers-1','as_of',snapshot_at,
    'route',p_route,'metric',p_metric,'offset',p_offset,
    'totals',(select jsonb_object_agg(concat_ws(':',r.key,d.key),jsonb_build_object('sent',coalesce(t.sent,0),
      'received',coalesce(t.received,0),'awaiting',coalesce(t.awaiting,0)))
      from unnest(array['to_qc','from_qc','issuance']) r(key)
      cross join unnest(array[null,'laboratory','b_dept']) d(key)
      left join totals t on t.scope=concat_ws(':',r.key,d.key)),
    'total',(select count(*) from filtered),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by p.sent_at desc,p.id desc),'[]'::jsonb) from page p)
  ) into result;
  return result;
end;
$fn$;

create or replace function public.get_department_handover_breakdown_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when public.get_department_handovers_version()='20261217-department-handovers-1'
    and strpos(pg_get_functiondef('public.get_department_handovers_v1(timestamp,timestamp,text,text,integer,timestamptz)'::regprocedure),
      'group by grouping sets ((route),(route,department))')>0
  then '20261217-handover-department-breakdown-1' end;
$fn$;
revoke all on function public.get_department_handover_breakdown_version() from public,anon,authenticated;
grant execute on function public.get_department_handover_breakdown_version() to anon,authenticated;

do $verify$
begin
  if public.get_department_handover_breakdown_version() is distinct from '20261217-handover-department-breakdown-1' then
    raise exception 'Handover department breakdown installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_department_handover_breakdown_version() as installed_handover_breakdown_version;
