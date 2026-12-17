-- Use the saved intake for the first Initial QC visit, including the Receiving location.
begin;
set local lock_timeout = '5s';

create index if not exists initial_qc_pending_intake_event_idx
  on public.device_events(job_id, device_id, created_at)
  where event_type in ('stock_batch_imei_received', 'replacement_received');

create or replace function public.get_stage_pending_age_v1(
  p_stage text, p_bucket text default null, p_offset integer default 0,
  p_as_of timestamptz default null, p_snapshot text default null
)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $body$
declare
  latest_time timestamptz := statement_timestamp();
  age_at timestamptz := coalesce(p_as_of, latest_time);
  stage_location text;
  result jsonb;
begin
  stage_location := case p_stage when 'initial_qc' then 'INITIAL-QC'
    when 'qc_issuance' then 'INITIAL-QC' when 'final_qc' then 'FINAL-QC'
    when 'frame_department' then 'FRAME' end;
  if stage_location is null then
    raise exception 'Choose a valid pending stage.' using errcode = '22023';
  end if;
  perform greenloop_private.require_office_network();
  perform greenloop_private.pf_cap(p_stage, 'view');
  if greenloop_private.damage_tv_only(auth.uid()) then
    raise exception 'This stage requires staff access.' using errcode = '42501';
  end if;
  if p_offset is null or p_offset < 0 or p_offset % 50 <> 0
    or (p_bucket is null and (p_as_of is not null or p_snapshot is not null or p_offset <> 0))
    or (p_bucket is not null and (
      p_bucket not in ('all','under_24','from_24','from_48','unknown')
      or (p_as_of is null and (p_bucket <> 'all' or p_offset <> 0 or p_snapshot is not null))
      or (p_as_of is not null and (not isfinite(p_as_of) or p_as_of > latest_time
        or p_snapshot is null or p_snapshot !~ '^[a-f0-9]{32}$'))
    )) then
    raise exception 'Choose a valid pending phones page.' using errcode = '22023';
  end if;

  with recursive queue as materialized (
    select j.id, j.device_id, j.receiving_batch_id, j.supplier_id, j.current_location_id,
      j.received_at, j.created_at, i.saved_at
    from public.jobs j
    left join greenloop_private.qc_saved_issuance i
      on i.job_id = j.id and i.device_id = j.device_id and i.state = 'awaiting_issuance'
    where j.deleted_at is null and (
      (p_stage = 'initial_qc' and j.current_status = 'initial_qc_pending' and i.job_id is null)
      or (p_stage = 'qc_issuance' and j.current_status = 'initial_qc_pending' and exists (
        select 1 from public.initial_qc_inspections q where q.id = i.inspection_id and q.job_id = j.id
      ))
      or ((p_stage = 'final_qc' and j.current_status in ('final_qc_pending','qc_failed')
        or p_stage = 'frame_department' and j.current_status in ('frame_pending','frame_in_progress'))
        and exists (
          select 1 from public.job_work_orders w
          join public.job_work_order_steps s on s.work_order_id = w.id and s.step_status = 'in_progress'
          where w.job_id = j.id and w.device_id = j.device_id
            and (p_stage = 'final_qc' and s.department = 'final_qc'
              or p_stage = 'frame_department' and s.department = 'frame')
        )
      )
    )
  ), phones as materialized (
    select distinct on (q.device_id) q.*, coalesce(d.imei_1, d.imei_2) imei,
      d.serial_number, d.model, d.storage_gb, d.color, d.battery_health, d.battery_health_unavailable
    from queue q
    join public.devices d on d.id = q.device_id and d.deleted_at is null
    where greenloop_private.company_job_available(q.id)
    order by q.device_id, q.received_at desc nulls last, q.created_at desc nulls last, q.id desc
  ), visits as (
    select p.*, case when p_stage = 'qc_issuance' then p.saved_at
      else greatest(coalesce(intake.at_time, case when arrival.location_code = stage_location
                                                   and arrival.to_location_id = p.current_location_id
                                                then arrival.moved_at end), reopened.at_time) end entered_at
    from phones p
    left join public.locations current_location on current_location.id = p.current_location_id and p_stage = 'initial_qc'
    left join lateral (
      -- Ignore same-location messages and receive scans. The most recent
      -- physical move must actually have arrived in this current stage.
      select h.to_location_id, l.location_code, h.moved_at
      from public.device_location_history h
      join public.locations l on l.id = h.to_location_id
      where p_stage <> 'qc_issuance' and h.job_id = p.id and h.device_id = p.device_id
        and h.from_location_id is distinct from h.to_location_id and h.moved_at <= latest_time
      order by h.moved_at desc, h.id desc limit 1
    ) arrival on true
    left join lateral (
      -- Standard IMEI Entry and supplier replacement intake can put the job
      -- in Initial QC pending while its saved location is still Receiving.
      select recorded.at_time
      from (
        select coalesce((
          select min(e.created_at) from public.device_events e
          where e.job_id = p.id and e.device_id = p.device_id
            and e.event_type in ('stock_batch_imei_received', 'replacement_received')
            and e.created_at <= latest_time
        ), (
          select min(h.moved_at) from public.device_location_history h
          where h.job_id = p.id and h.device_id = p.device_id and h.moved_at <= latest_time
            and h.movement_reason in ('Stock batch IMEI received', 'Stock batch IMEI received as new job',
              'Replacement received into original stock')
        )) at_time
      ) recorded
      where p_stage = 'initial_qc' and current_location.location_code in ('RECEIVING','INITIAL-QC')
        and not exists (
          select 1 from public.device_location_history h
          join public.locations target on target.id = h.to_location_id
          where h.job_id = p.id and h.device_id = p.device_id
            and h.moved_at >= recorded.at_time and h.moved_at <= latest_time
            and h.from_location_id is distinct from h.to_location_id
            and target.location_code not in ('RECEIVING','INITIAL-QC')
        )
    ) intake on true
    left join lateral (
      -- Moving a saved inspection back from Issuance can be a logical visit
      -- change at the same physical Initial QC location.
      select max(r.reopened_at) at_time from greenloop_private.workflow_reopened_qc r
      where p_stage = 'initial_qc' and r.job_id = p.id and r.device_id = p.device_id
        and r.reopened_at <= latest_time
    ) reopened on true
  ), aged as materialized (
    select v.*, case when entered_at is null or entered_at > age_at then 'unknown'
      when age_at - entered_at < interval '24 hours' then 'under_24'
      when age_at - entered_at < interval '48 hours' then 'from_24'
      else 'from_48' end bucket
    from visits v
  ), summary as (
    select count(*) total, count(*) filter (where bucket = 'under_24') under_24,
      count(*) filter (where bucket = 'from_24') from_24,
      count(*) filter (where bucket = 'from_48') from_48,
      count(*) filter (where bucket = 'unknown') unknown,
      md5(coalesce(jsonb_agg(jsonb_build_array(id, device_id, entered_at)
        order by id)::text, '[]')) snapshot
    from aged
  ), page as materialized (
    select a.* from aged a cross join summary s
    where p_bucket is not null and (p_snapshot is null or p_snapshot = s.snapshot)
      and (p_bucket = 'all' or a.bucket = p_bucket)
    order by entered_at nulls last, device_id
    limit 50 offset p_offset
  ), labels as materialized (
    select l.* from jsonb_to_recordset(case
      when exists (select 1 from page where receiving_batch_id is not null)
      then public.get_operational_receipt_labels_v1(p_stage)->'rows' else '[]'::jsonb end)
      l(batch_id uuid, parent_batch_id uuid, supplier_code text, supplier_name text,
        batch_number text, invoice_number text, received_quantity bigint)
  ), receipt_path as (
    select distinct p.receiving_batch_id, l.*, array[l.batch_id] path
      from page p join labels l on l.batch_id = p.receiving_batch_id
    union all
    select r.receiving_batch_id, l.*, r.path || l.batch_id
      from receipt_path r join labels l on l.batch_id = r.parent_batch_id
      where not (l.batch_id = any(r.path))
  )
  select jsonb_build_object(
    'stage', p_stage, 'as_of', age_at, 'offset', p_offset, 'bucket', p_bucket,
    'snapshot', s.snapshot, 'counts', to_jsonb(s) - 'snapshot',
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'imei', p.imei, 'serial_number', case when p.imei is null then p.serial_number end,
        'model', p.model, 'storage_gb', p.storage_gb, 'color', p.color,
        'battery_health', p.battery_health, 'battery_health_unavailable', p.battery_health_unavailable,
        'supplier_code', coalesce(r.supplier_code, supplier.supplier_code),
        'supplier_name', r.supplier_name, 'batch_number', r.batch_number, 'invoice_number', r.invoice_number,
        'received_quantity', r.received_quantity, 'entered_at', p.entered_at,
        'pending_minutes', case when p.bucket <> 'unknown'
          then floor(extract(epoch from age_at - p.entered_at) / 60) end
      ) order by p.entered_at nulls last, p.device_id)
      from page p left join receipt_path r on r.receiving_batch_id = p.receiving_batch_id and r.parent_batch_id is null
      left join public.suppliers supplier on supplier.id = p.supplier_id
    ), '[]'::jsonb)
  ) into result from summary s;

  if p_snapshot is not null and result->>'snapshot' <> p_snapshot then
    raise exception 'Pending phones changed. Select Refresh to update the list.' using errcode = '40001';
  end if;
  return result;
end;
$body$;

revoke all on function public.get_stage_pending_age_v1(text,text,integer,timestamptz,text) from public, anon, authenticated;
grant execute on function public.get_stage_pending_age_v1(text,text,integer,timestamptz,text) to authenticated;

create or replace function public.get_initial_qc_pending_intake_version()
returns text language sql stable security definer set search_path = pg_catalog as $version$
  select case when
    to_regprocedure('greenloop_private.company_job_available(uuid)') is not null
    and to_regprocedure('public.get_operational_receipt_labels_v1(text)') is not null
    and to_regclass('greenloop_private.workflow_reopened_qc') is not null
    and has_function_privilege('authenticated','public.get_stage_pending_age_v1(text,text,integer,timestamptz,text)','EXECUTE')
    and not has_function_privilege('anon','public.get_stage_pending_age_v1(text,text,integer,timestamptz,text)','EXECUTE')
    and to_regclass('public.initial_qc_pending_intake_event_idx') is not null
    and position('stock_batch_imei_received' in pg_get_functiondef(
      'public.get_stage_pending_age_v1(text,text,integer,timestamptz,text)'::regprocedure)) > 0
  then '20261217-initial-qc-pending-intake-1' end;
$version$;
revoke all on function public.get_initial_qc_pending_intake_version() from public, anon, authenticated;
grant execute on function public.get_initial_qc_pending_intake_version() to anon, authenticated;

do $verify$
begin
  if public.get_initial_qc_pending_intake_version() is distinct from '20261217-initial-qc-pending-intake-1' then
    raise exception 'Pending phones installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst, 'reload schema';
commit;
select public.get_initial_qc_pending_intake_version() as installed_initial_qc_pending_intake_version;
