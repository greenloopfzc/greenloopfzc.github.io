-- Compare saved department transfers and explicit receive confirmations.
begin;
set local lock_timeout = '5s';

do $prerequisites$
begin
  if to_regclass('greenloop_private.lab_rework_receipts') is null
    or to_regprocedure('public.receive_lab_rework_v1(uuid,uuid)') is null
    or not exists (select 1 from greenloop_private.report_access_sections
      where report_key='lab_qc_handover' and config->>'view'='report_lab_qc_handover') then
    raise exception 'Install the existing handover report and Laboratory receipt update first.';
  end if;
end;
$prerequisites$;

create table if not exists greenloop_private.department_handover_receipts (
  movement_id text primary key,
  received_at timestamptz not null,
  received_by uuid not null
);
alter table greenloop_private.department_handover_receipts enable row level security;
revoke all on greenloop_private.department_handover_receipts from public,anon,authenticated;

create or replace function greenloop_private.department_handover_route(
  p_from text,p_to text,p_issued text
) returns text language sql immutable set search_path=pg_catalog as $fn$
  select case
    when (p_to in ('LAB','LABORATORY','GLASS') and p_issued='lab_glass')
      or (p_to='FRAME' and p_issued='b_dept') then 'issuance'
    when p_to='FINAL-QC' and p_from in ('LAB','LABORATORY','GLASS','FRAME') then 'to_qc'
    when p_from='FINAL-QC' and p_to in ('LAB','LABORATORY','GLASS','FRAME') then 'from_qc'
  end;
$fn$;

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
    or (p_route is not null and (p_route not in ('to_qc','from_qc','issuance') or p_metric not in ('sent','received','awaiting')))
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
    select m.*,departure.left_at,receipt.received_at,receipt.received_by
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
    select route,count(*) sent,count(received_at) received,count(*)-count(received_at) awaiting
    from visits group by route
  ), filtered as materialized (
    select * from visits
    where route=p_route and case p_metric when 'received' then received_at is not null
      when 'awaiting' then received_at is null else true end
  ), page as (
    select p.id,p.from_code,p.to_code,p.route,p.movement_reason,p.sent_at,p.received_at,p.left_at,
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
    'totals',(select jsonb_object_agg(r.key,jsonb_build_object('sent',coalesce(t.sent,0),
      'received',coalesce(t.received,0),'awaiting',coalesce(t.awaiting,0)))
      from unnest(array['to_qc','from_qc','issuance']) r(key) left join totals t on t.route=r.key),
    'total',(select count(*) from filtered),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by p.sent_at desc,p.id desc),'[]'::jsonb) from page p)
  ) into result;
  return result;
end;
$fn$;

-- A scan at Laboratory or B-DEPT confirms just the current saved handover.
create or replace function public.receive_department_handover_v1(p_imei text,p_desk text)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $fn$
declare
  device uuid;
  phone record;
  outgoing record;
  prior greenloop_private.department_handover_receipts%rowtype;
  rework greenloop_private.lab_rework_receipts%rowtype;
  actor uuid := auth.uid();
  stamp timestamptz;
  sender_route text;
  issued_destination text;
begin
  if p_desk is null or p_desk not in ('lab_glass','frame_department')
    or p_imei is null or p_imei !~ '^[0-9]{15}$' then
    raise exception 'Scan a valid IMEI and choose the receiving department.' using errcode='22023';
  end if;
  perform greenloop_private.pf_cap(p_desk,'entry');
  if actor is null then raise exception 'Sign in before confirming receipt.' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select d.id into strict device from public.devices d where d.deleted_at is null and p_imei in (d.imei_1,d.imei_2);
  select j.id,j.current_status,j.current_location_id,d.imei_1
  into strict phone from public.jobs j join public.devices d on d.id=j.device_id
  where j.device_id=device and j.deleted_at is null
  order by j.received_at desc nulls last,j.created_at desc,j.id desc limit 1 for update of j,d;
  if not greenloop_private.company_job_available(phone.id) or not exists (
    select 1 from public.job_work_order_steps s join public.job_work_orders w on w.id=s.work_order_id
    where w.job_id=phone.id and w.device_id=device and s.step_status='in_progress'
      and ((p_desk='lab_glass' and phone.current_status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress')
         and s.department in ('laboratory','glass'))
       or (p_desk='frame_department' and phone.current_status in ('frame_pending','frame_in_progress') and s.department='frame'))
  ) then
    raise exception 'This phone is outside the current queue for this department.' using errcode='40001';
  end if;
  select h.id,h.moved_at,h.to_location_id,src.location_code from_code,dst.location_code to_code
  into strict outgoing from public.device_location_history h
  left join public.locations src on src.id=h.from_location_id
  join public.locations dst on dst.id=h.to_location_id
  where h.job_id=phone.id and h.device_id=device and h.from_location_id is distinct from h.to_location_id
  order by h.moved_at desc,h.id desc limit 1;
  if outgoing.to_location_id<>phone.current_location_id
    or (p_desk='lab_glass' and outgoing.to_code not in ('LAB','LABORATORY','GLASS'))
    or (p_desk='frame_department' and outgoing.to_code<>'FRAME') then
    raise exception 'Refresh and verify the current handover before receiving this phone.' using errcode='40001';
  end if;
  select e.event_data->>'destination' into issued_destination from public.device_events e
  where e.event_type='initial_qc_issued' and e.job_id=phone.id and e.device_id=device
    and e.created_at=outgoing.moved_at
    and e.event_data->>'destination'=case p_desk when 'lab_glass' then 'lab_glass' else 'b_dept' end limit 1;
  sender_route := greenloop_private.department_handover_route(outgoing.from_code,outgoing.to_code,issued_destination);
  if sender_route is null or sender_route not in ('issuance','from_qc') then
    raise exception 'No saved handover from Issuance or Last QC was found for this visit.' using errcode='22023';
  end if;

  select * into prior from greenloop_private.department_handover_receipts where movement_id=outgoing.id::text;
  if found then
    return jsonb_build_object('imei',phone.imei_1,'received_at',prior.received_at,'already_received',true);
  end if;
  if sender_route='from_qc' and p_desk='lab_glass' then
    select * into rework from greenloop_private.lab_rework_receipts
    where job_id=phone.id and device_id=device and returned_at=outgoing.moved_at
    order by inspection_id limit 1;
    if found then
      if rework.received_at is null then
        perform public.receive_lab_rework_v1(rework.step_id,rework.inspection_id);
        select * into strict rework from greenloop_private.lab_rework_receipts where inspection_id=rework.inspection_id;
        if rework.received_at is null then raise exception 'Receipt could not be verified.' using errcode='40001'; end if;
        return jsonb_build_object('imei',phone.imei_1,'received_at',rework.received_at,'already_received',false);
      end if;
      return jsonb_build_object('imei',phone.imei_1,'received_at',rework.received_at,'already_received',true);
    end if;
  end if;
  stamp := clock_timestamp();
  insert into greenloop_private.department_handover_receipts values(outgoing.id::text,stamp,actor);
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id,created_at)
  values(device,phone.id,'department_handover_received','Received handover in '||
    case p_desk when 'lab_glass' then 'Laboratory' else 'B-DEPT' end,
    jsonb_build_object('movement_id',outgoing.id,'route',sender_route,'destination',p_desk),actor,stamp);
  return jsonb_build_object('imei',phone.imei_1,'received_at',stamp,'already_received',false);
exception when no_data_found or too_many_rows then
  raise exception 'A single current phone and transfer could not be verified for that IMEI.' using errcode='22023';
end;
$fn$;

revoke all on function greenloop_private.department_handover_route(text,text,text) from public,anon,authenticated;
revoke all on function public.get_department_handovers_v1(timestamp,timestamp,text,text,integer,timestamptz),
  public.receive_department_handover_v1(text,text) from public,anon,authenticated;
grant execute on function public.get_department_handovers_v1(timestamp,timestamp,text,text,integer,timestamptz),
  public.receive_department_handover_v1(text,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_department_handovers_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}'),
  ('receive_department_handover_v1','{"any":[{"page":"lab_glass","capability":"entry"},{"page":"frame_department","capability":"entry"}]}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.report_access_sections
  set config=jsonb_set(config,'{label}','"Handover Reports"')
  where report_key='lab_qc_handover';
update greenloop_private.page_capability_catalog c
set capabilities=(select jsonb_agg(case when item->>'key'='report_lab_qc_handover'
  then jsonb_set(item,'{label}','"View Handover Reports"') else item end order by position)
  from jsonb_array_elements(c.capabilities) with ordinality p(item,position))
where page_key='reports' and capabilities @> '[{"key":"report_lab_qc_handover"}]';
update greenloop_private.report_access_config_seal set
  sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s)
where singleton;
update greenloop_private.page_capability_installation set hash=case identity
  when 'catalog' then (select md5(jsonb_agg(to_jsonb(c) order by page_key)::text) from greenloop_private.page_capability_catalog c)
  when 'rules' then (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  end where identity in ('catalog','rules');

create or replace function public.get_department_handovers_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    exists (select 1 from pg_class where oid='greenloop_private.department_handover_receipts'::regclass and relrowsecurity)
    and not has_table_privilege('authenticated','greenloop_private.department_handover_receipts','SELECT')
    and exists (select 1 from greenloop_private.report_access_sections where report_key='lab_qc_handover' and config->>'label'='Handover Reports')
    and not exists (select 1 from unnest(array[
      'public.get_department_handovers_v1(timestamp,timestamp,text,text,integer,timestamptz)',
      'public.receive_department_handover_v1(text,text)']) f(sig)
      where has_function_privilege('anon',sig,'EXECUTE') or not has_function_privilege('authenticated',sig,'EXECUTE'))
  then '20261217-department-handovers-1' end;
$fn$;
revoke all on function public.get_department_handovers_version() from public,anon,authenticated;
grant execute on function public.get_department_handovers_version() to anon,authenticated;
do $verify$
begin
  if public.get_department_handovers_version() is distinct from '20261217-department-handovers-1' then
    raise exception 'Handover Reports installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_department_handovers_version() as installed_handover_reports_version;
