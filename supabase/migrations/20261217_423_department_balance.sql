-- Department stock as of a UAE date range, based on the recorded movement ledger.
begin;
set local lock_timeout = '5s';

create or replace function public.get_department_balance_v1(
  p_from timestamp default null, p_to timestamp default null,
  p_department text default null, p_offset integer default 0, p_as_of timestamptz default null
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
    or (p_department is not null and p_department not in ('laboratory','b_dept','last_qc'))
    or p_offset is null or p_offset<0 or p_offset%50<>0 or (p_department is null and p_offset<>0) then
    raise exception 'Choose a valid UAE date and time range and department.' using errcode='22023';
  end if;
  if p_from is not null then
    perform greenloop_private.rp_require('lab_qc_handover','search');
  end if;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := least(snapshot_at,(coalesce(date_trunc('minute',p_to)+interval '1 minute',
    (today+1)::timestamp)) at time zone 'Asia/Dubai');
  if from_at>until_at then
    raise exception 'The opening time is later than the closing snapshot.' using errcode='22023';
  end if;

  with desks as materialized (
    select id,case when location_code in ('LAB','LABORATORY','GLASS') then 'laboratory'
      when location_code='FRAME' then 'b_dept' when location_code='FINAL-QC' then 'last_qc' end department
    from public.locations where location_code in ('LAB','LABORATORY','GLASS','FRAME','FINAL-QC')
  ), moves as materialized (
    select h.device_id,h.moved_at,src.department from_desk,dst.department to_desk
    from public.device_location_history h
    left join desks src on src.id=h.from_location_id
    left join desks dst on dst.id=h.to_location_id
    where h.moved_at<until_at and src.department is distinct from dst.department
  ), net as (
    -- A recorded dispatch can have several movements at the same timestamp.
    -- Count the net desk change, including direct issuance routed via Last QC.
    select m.device_id,m.moved_at,edge.department,sum(edge.delta) delta
    from moves m cross join lateral (values(m.from_desk,-1),(m.to_desk,1)) edge(department,delta)
    where edge.department is not null
    group by m.device_id,m.moved_at,edge.department
    having sum(edge.delta)<>0
  ), positions as materialized (
    select device_id,moved_at,
      case when count(*) filter(where delta>0)=1 then min(department) filter(where delta>0) end department,
      count(*) filter(where delta>0)>1 ambiguous
    from net group by device_id,moved_at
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
      select 1 from greenloop_private.chaman_events e where e.line_id=l.id and e.action='transfer_removed')
  ), custody_intervals as (
    select device_id,occurred_at started_at,blocks_desk,
      lead(occurred_at) over(partition by line_id order by occurred_at,event_order) ended_at
    from custody_events
  ), exceptions as (
    select h.device_id,h.held_at started_at,h.released_at ended_at
    from greenloop_private.lab_parts_holds h join tracked t on t.device_id=h.device_id
    where h.held_at<until_at
    union all
    select device_id,started_at,ended_at from custody_intervals where blocks_desk
    union all
    -- Supplier return removes the phone from work; a cancelled request restores it.
    select r.device_id,r.requested_at,
      least(j.next_job_at,case when r.status in ('rejected','cancelled') then r.closed_at end)
    from public.supplier_returns r join receiving_jobs j on j.id=r.job_id and j.device_id=r.device_id
    where r.requested_at<until_at
    union all
    select device_id,deleted_at,next_job_at from receiving_jobs where deleted_at<until_at
    union all
    select d.id,d.deleted_at,null::timestamptz
    from public.devices d join tracked t on t.device_id=d.id where d.deleted_at<until_at
  ), blocked as materialized (
    select device_id,range_agg(tstzrange(started_at,ended_at,'[)')) periods
    from exceptions where ended_at is null or started_at<ended_at
    group by device_id
  ), stock as materialized (
    select i.device_id,i.department,lower(piece) entered_at,upper(piece) departed_at
    from intervals i left join blocked b on b.device_id=i.device_id
    cross join lateral unnest(tstzmultirange(tstzrange(i.entered_at,i.departed_at,'[)'))
      -coalesce(b.periods,'{}'::tstzmultirange)) piece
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
    select device_id,entered_at from stock
    where department=p_department and entered_at<until_at and (departed_at is null or departed_at>=until_at)
  ), page as (
    select p.device_id id,coalesce(d.imei_1,d.imei_2)::text imei,d.serial_number::text serial_number,
      d.model,d.storage_gb,d.color,p.entered_at
    from (select * from closing_phones order by entered_at,device_id limit 50 offset p_offset) p
    join public.devices d on d.id=p.device_id
  )
  select jsonb_build_object('version','20261217-department-balance-1','as_of',snapshot_at,
    'opening_at',from_at,'closing_at',until_at,'department',p_department,'offset',p_offset,
    'totals',(select jsonb_object_agg(c.key,jsonb_build_object('opening',coalesce(t.opening,0),
      'in',coalesce(t.incoming,0),'out',coalesce(t.outgoing,0),'closing',coalesce(t.closing,0)))
      from unnest(array['laboratory','b_dept','last_qc']) c(key) left join counts t on t.department=c.key),
    'total',(select count(*) from closing_phones),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by p.entered_at,p.id),'[]'::jsonb) from page p),
    'ambiguous',(select count(*) from positions where ambiguous and moved_at>=from_at)
      +(select count(*) from opening_positions where ambiguous))
  into result;
  return result;
end;
$fn$;

revoke all on function public.get_department_balance_v1(timestamp,timestamp,text,integer,timestamptz)
from public,anon,authenticated;
grant execute on function public.get_department_balance_v1(timestamp,timestamp,text,integer,timestamptz) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_department_balance_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_department_balance_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    to_regclass('greenloop_private.lab_parts_holds') is not null
    and to_regclass('greenloop_private.chaman_events') is not null
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_department_balance_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and has_function_privilege('authenticated','public.get_department_balance_v1(timestamp,timestamp,text,integer,timestamptz)','EXECUTE')
    and not has_function_privilege('anon','public.get_department_balance_v1(timestamp,timestamp,text,integer,timestamptz)','EXECUTE')
  then '20261217-department-balance-1' end;
$fn$;
revoke all on function public.get_department_balance_version() from public,anon,authenticated;
grant execute on function public.get_department_balance_version() to anon,authenticated;
do $verify$
begin
  if public.get_department_balance_version() is distinct from '20261217-department-balance-1' then
    raise exception 'Department Balance installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_department_balance_version() as installed_department_balance_version;
