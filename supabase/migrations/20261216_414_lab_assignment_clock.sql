begin;
set local lock_timeout = '5s';

-- Final QC records its decision and proposed return together. Lab confirms
-- physical receipt separately, with one receipt for each failed inspection.
create table if not exists greenloop_private.lab_rework_receipts (
  inspection_id uuid primary key,
  job_id uuid not null,
  device_id uuid not null,
  step_id uuid not null,
  returned_at timestamptz not null,
  received_at timestamptz,
  received_by uuid,
  check ((received_at is null) = (received_by is null)),
  check (received_at >= returned_at)
);
alter table greenloop_private.lab_rework_receipts enable row level security;
revoke all on greenloop_private.lab_rework_receipts from public, anon, authenticated;
create index if not exists lab_rework_receipts_job_idx
  on greenloop_private.lab_rework_receipts(job_id, device_id, returned_at);

create or replace function greenloop_private.queue_lab_rework_receipt()
returns trigger language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into greenloop_private.lab_rework_receipts
    (inspection_id, job_id, device_id, step_id, returned_at)
  values (new.inspection_id, new.job_id, new.device_id, new.return_step_id, new.recorded_at);
  return new;
end;
$$;
revoke all on function greenloop_private.queue_lab_rework_receipt() from public, anon, authenticated;
drop trigger if exists queue_lab_rework_receipt on greenloop_private.final_qc_failure_returns;
create trigger queue_lab_rework_receipt
after insert on greenloop_private.final_qc_failure_returns
for each row execute function greenloop_private.queue_lab_rework_receipt();

create or replace function greenloop_private.lab_assignment_clock(p_step uuid, p_at timestamptz)
returns jsonb language sql stable set search_path = pg_catalog, public as $$
  with assignment as (
    select s.assigned_at, w.job_id, w.device_id
    from public.job_work_order_steps s
    join public.job_work_orders w on w.id = s.work_order_id
    where s.id = p_step and s.assigned_at <= p_at
      and (s.assigned_technician_roster_id is not null or s.assigned_technician_id is not null
           or nullif(btrim(s.assigned_technician_name), '') is not null)
  ), movements as materialized (
    select h.moved_at,
           coalesce(f.location_code in ('LAB', 'GLASS'), false) as from_lab,
           t.location_code in ('LAB', 'GLASS') as to_lab,
           t.location_code = 'FINAL-QC' as to_qc
    from assignment a
    join public.device_location_history h on h.job_id = a.job_id and h.device_id = a.device_id
    join public.locations t on t.id = h.to_location_id
    left join public.locations f on f.id = h.from_location_id
    where h.moved_at <= p_at
  ), qc_scans as materialized (
    select e.created_at, e.event_data->>'final_qc_step_id' as final_step
    from assignment a
    join public.device_events e on e.job_id = a.job_id and e.device_id = a.device_id
    where e.event_type = 'final_qc_received' and e.created_at <= p_at
  ), recorded_receipts as materialized (
    select r.*, f.final_step_id
    from assignment a
    join greenloop_private.lab_rework_receipts r on r.job_id = a.job_id and r.device_id = a.device_id
    join greenloop_private.final_qc_failure_returns f on f.inspection_id = r.inspection_id
    where r.returned_at <= p_at
  ), arrivals as (
    select moved_at as at_time from movements where to_lab and not from_lab
    union all
    select received_at from recorded_receipts where received_at <= p_at
  ), departures as (
    select m.moved_at, m.to_qc,
           (select min(r.at_time) from arrivals r where r.at_time > m.moved_at) as back_at
    from movements m where m.from_lab and not m.to_lab
  ), receipts as (
    select r.*,
           (select min(m.moved_at) from movements m
            where m.from_lab and not m.to_lab and m.moved_at > r.returned_at) as next_departure
    from recorded_receipts r
  ), pauses as (
    -- Historical departures can use the recorded return. For QC, start at
    -- its actual receive scan when available, even if the handover was earlier.
    select case when d.to_qc then coalesce(
             (select min(q.created_at) from qc_scans q
              where q.created_at >= d.moved_at and q.created_at <= coalesce(d.back_at, p_at)),
             case when d.back_at is not null then d.moved_at end) else d.moved_at end as from_at,
           d.back_at as until_at
    from departures d
    union all
    select q.created_at, (
      select min(r.at_time) from arrivals r where r.at_time >= q.created_at
    )
    from qc_scans q
    union all
    select coalesce(
             (select max(q.created_at) from qc_scans q
              where q.final_step = r.final_step_id::text and q.created_at <= r.returned_at),
             r.returned_at),
           coalesce(r.received_at, r.next_departure)
    from receipts r
  ), pending as (
    select inspection_id from receipts
    where step_id = p_step and received_at is null and next_departure is null
    order by returned_at desc, inspection_id limit 1
  ), clock as (
    select p_at as as_of,
           not exists (select 1 from pauses p where p.from_at <= p_at
                       and (p.until_at is null or p.until_at > p_at)) as running,
           tstzmultirange(tstzrange(a.assigned_at, p_at, '[)')) -
             coalesce((select range_agg(tstzrange(greatest(p.from_at, a.assigned_at),
                                                  least(p.until_at, p_at), '[)'))
                       from pauses p
                       where p.from_at is not null
                         and greatest(p.from_at, a.assigned_at) < least(p.until_at, p_at)),
                      '{}'::tstzmultirange) as held
    from assignment a
  ), held_dates as (
    select daterange((lower(h) at time zone 'Asia/Dubai')::date,
                     ((upper(h) - interval '1 microsecond') at time zone 'Asia/Dubai')::date, '[]') as dates
    from clock c cross join lateral unnest(c.held) h
    union all
    select daterange((as_of at time zone 'Asia/Dubai')::date,
                     (as_of at time zone 'Asia/Dubai')::date, '[]')
    from clock where running
  )
  select jsonb_build_object(
    'as_of', c.as_of, 'running', c.running, 'receipt_id', (select inspection_id from pending),
    'seconds', coalesce((select floor(sum(extract(epoch from upper(h) - lower(h))))
                         from unnest(c.held) h), 0),
    'days', coalesce((select sum(upper(d) - lower(d))
                      from unnest((select range_agg(dates) from held_dates)) d), 0)
  )
  from clock c;
$$;
revoke all on function greenloop_private.lab_assignment_clock(uuid, timestamptz) from public, anon, authenticated;

create or replace function public.get_lab_assignment_workbench_v1(
  p_employee_id uuid default null, p_imei text default null,
  p_filters jsonb default null, p_page integer default null
)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  result jsonb;
  rows jsonb;
begin
  perform greenloop_private.pf_cap('lab_glass', 'view');
  if p_page is null and p_filters is null then
    result := public.get_lab_damage_workbench_v1(p_employee_id, p_imei);
  elsif p_page is not null and p_employee_id is null and p_imei is null then
    result := public.get_lab_stock_workbench_v1(p_filters, p_page);
  else
    raise exception 'Choose one Lab & Glass view.' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(r.value || jsonb_build_object('assignment_clock',
           greenloop_private.lab_assignment_clock((r.value->>'step_id')::uuid, now()))
         order by r.ordinality), '[]'::jsonb)
  into rows
  from jsonb_array_elements(result->'rows') with ordinality r;
  return result || jsonb_build_object('rows', rows);
end;
$$;

create or replace function public.receive_lab_rework_v1(p_step_id uuid, p_inspection_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  job uuid;
  receipt greenloop_private.lab_rework_receipts%rowtype;
  clock jsonb;
begin
  perform greenloop_private.pf_cap('lab_glass', 'entry');
  perform pg_advisory_xact_lock(20420261026);
  job := greenloop_private.pf_step(p_step_id);
  if not greenloop_private.company_job_available(job) then
    raise exception 'This phone is no longer available in Lab & Glass.' using errcode = '40001';
  end if;
  select r.* into receipt from greenloop_private.lab_rework_receipts r
  join public.jobs j on j.id = r.job_id and j.device_id = r.device_id
  where r.inspection_id = p_inspection_id and r.job_id = job and r.step_id = p_step_id
  for update of r;
  if not found then
    raise exception 'This Final QC return changed. Refresh the phone before receiving it.' using errcode = '40001';
  end if;
  clock := greenloop_private.lab_assignment_clock(p_step_id, now());
  if receipt.received_at is not null then
    if clock->>'receipt_id' is null then return clock; end if;
  elsif clock->>'receipt_id' = p_inspection_id::text then
    update greenloop_private.lab_rework_receipts
      set received_at = now(), received_by = auth.uid()
    where inspection_id = p_inspection_id;
    insert into public.device_events(device_id, job_id, event_type, event_title, event_data, actor_id)
    values (receipt.device_id, job, 'lab_rework_received', 'Lab & Glass received Final QC return',
            jsonb_build_object('step_id', p_step_id, 'inspection_id', p_inspection_id), auth.uid());
    clock := greenloop_private.lab_assignment_clock(p_step_id, now());
    if clock->>'running' is distinct from 'true' or clock->>'receipt_id' is not null then
      raise exception 'The phone clock could not be resumed. Refresh the phone.' using errcode = '40001';
    end if;
    return clock;
  end if;
  raise exception 'This Final QC return changed. Refresh the phone before receiving it.' using errcode = '40001';
end;
$$;

revoke all on function public.get_lab_assignment_workbench_v1(uuid, text, jsonb, integer),
  public.receive_lab_rework_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_lab_assignment_workbench_v1(uuid, text, jsonb, integer),
  public.receive_lab_rework_v1(uuid, uuid) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name, rule) values
  ('get_lab_assignment_workbench_v1', '{"page":"lab_glass","capability":"view","read":true}'),
  ('receive_lab_rework_v1', '{"page":"lab_glass","capability":"entry"}')
on conflict (rpc_name) do update set rule = excluded.rule;
update greenloop_private.page_capability_installation
set hash = (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
            from greenloop_private.capability_rpc_rules r)
where identity = 'rules';

create or replace function public.get_lab_assignment_clock_version()
returns text language sql stable security definer set search_path = pg_catalog, public as $$
  select case when exists (
    select 1 from pg_trigger
    where tgrelid = 'greenloop_private.final_qc_failure_returns'::regclass
      and tgname = 'queue_lab_rework_receipt' and tgenabled = 'O'
      and tgfoid = 'greenloop_private.queue_lab_rework_receipt()'::regprocedure
  ) and exists (
    select 1 from pg_class
    where oid = 'greenloop_private.lab_rework_receipts'::regclass and relrowsecurity
  ) and not has_table_privilege('authenticated', 'greenloop_private.lab_rework_receipts', 'SELECT')
    and not has_function_privilege('anon', 'public.receive_lab_rework_v1(uuid,uuid)', 'EXECUTE')
    and has_function_privilege('authenticated', 'public.receive_lab_rework_v1(uuid,uuid)', 'EXECUTE')
    and not has_function_privilege('anon', 'public.get_lab_assignment_workbench_v1(uuid,text,jsonb,integer)', 'EXECUTE')
    and has_function_privilege('authenticated', 'public.get_lab_assignment_workbench_v1(uuid,text,jsonb,integer)', 'EXECUTE')
  then '20261216-lab-assignment-clock-1' end;
$$;
revoke all on function public.get_lab_assignment_clock_version() from public, anon, authenticated;
grant execute on function public.get_lab_assignment_clock_version() to anon, authenticated;
do $$
begin
  if public.get_lab_assignment_clock_version() is distinct from '20261216-lab-assignment-clock-1' then
    raise exception 'Lab assignment clock installation could not be verified.';
  end if;
end;
$$;

notify pgrst, 'reload schema';
commit;

select public.get_lab_assignment_clock_version() as installed_lab_assignment_clock_version;
