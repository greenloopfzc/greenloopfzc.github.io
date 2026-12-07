-- Group the verified pending queues by model, storage and original supplier receipt.
begin;
set local lock_timeout = '5s';

create or replace function public.get_pending_model_summary_v2(p_stage text, p_offset integer default 0)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $body$
declare
  summary jsonb;
  names_allowed boolean;
begin
  if p_stage is null or p_stage not in ('initial_qc','qc_issuance','lab_glass','frame_department','final_qc') then
    raise exception 'Choose a valid pending queue.' using errcode = '22023';
  end if;
  perform greenloop_private.require_office_network();
  perform greenloop_private.pf_cap(p_stage, 'view');
  names_allowed := coalesce(public.get_my_partner_name_access(), false);
  if p_offset is null or p_offset < 0 or p_offset % 50 <> 0 then
    raise exception 'Choose a valid model summary page.' using errcode = '22023';
  end if;

  with recursive queue_jobs as (
    -- Saved inspections move from the Initial QC tray into Issuance.
    select j.id, j.device_id
    from public.jobs j
    where p_stage = 'initial_qc'
      and j.deleted_at is null and j.current_status = 'initial_qc_pending'
      and not exists (
        select 1 from greenloop_private.qc_saved_issuance s
        where s.job_id = j.id and s.state = 'awaiting_issuance'
      )
    union all
    select j.id, s.device_id
    from greenloop_private.qc_saved_issuance s
    join public.jobs j on j.id = s.job_id
    join public.initial_qc_inspections i on i.id = s.inspection_id and i.job_id = j.id
    where p_stage = 'qc_issuance'
      and s.state = 'awaiting_issuance'
      and j.deleted_at is null and j.current_status = 'initial_qc_pending'
    union all
    select distinct j.id, w.device_id
    from public.job_work_order_steps s
    join public.job_work_orders w on w.id = s.work_order_id
    join public.jobs j on j.id = w.job_id and j.deleted_at is null
    where s.step_status = 'in_progress'
      and (
        (p_stage = 'lab_glass' and s.department in ('laboratory','glass')
          and j.current_status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress'))
        or (p_stage = 'frame_department' and s.department = 'frame')
        or (p_stage = 'final_qc' and s.department = 'final_qc' and j.current_status in ('final_qc_pending','qc_failed'))
      )
  ), phones as materialized (
    -- A physical phone can have more than one eligible step or saved job.
    -- Assign it to the newest eligible job before splitting the summary by receipt.
    select distinct on (d.id)
      j.receiving_batch_id, j.supplier_id, nullif(btrim(d.model), '') model, d.storage_gb
    from queue_jobs q
    join public.jobs j on j.id = q.id
    join public.devices d on d.id = q.device_id and d.deleted_at is null
    where greenloop_private.company_job_available(q.id)
    order by d.id, j.received_at desc nulls last, j.created_at desc nulls last, j.id desc
  ), receipt_labels as materialized (
    select l.*
    from jsonb_to_recordset(case
      when exists (select 1 from phones where receiving_batch_id is not null)
      then public.get_operational_receipt_labels_v1(p_stage)->'rows'
      else '[]'::jsonb
    end) l(batch_id uuid, parent_batch_id uuid, supplier_id uuid, supplier_code text,
      supplier_name text, batch_number text, received_quantity bigint)
  ), receipt_ancestry as (
    select distinct p.receiving_batch_id, l.batch_id, l.parent_batch_id, array[l.batch_id] path
    from phones p join receipt_labels l on l.batch_id = p.receiving_batch_id
    union all
    select a.receiving_batch_id, l.batch_id, l.parent_batch_id, a.path || l.batch_id
    from receipt_ancestry a join receipt_labels l on l.batch_id = a.parent_batch_id
    where not (l.batch_id = any(a.path))
  ), origins as (
    select a.receiving_batch_id, l.*
    from receipt_ancestry a join receipt_labels l on l.batch_id = a.batch_id
    where a.parent_batch_id is null
  ), attributed as (
    select p.model, p.storage_gb, coalesce(r.batch_id, p.receiving_batch_id) receipt_id,
      case when r.batch_id is not null then r.supplier_id else p.supplier_id end supplier_id,
      case when r.batch_id is not null then r.supplier_code else s.supplier_code end supplier_code,
      case when not names_allowed then null
           when r.batch_id is not null then r.supplier_name else s.company_name end supplier_name,
      r.batch_number, r.received_quantity
    from phones p
    left join origins r on r.receiving_batch_id = p.receiving_batch_id
    left join public.suppliers s on r.batch_id is null and s.id = p.supplier_id
  ), groups as materialized (
    select min(model) model, storage_gb, supplier_code, supplier_name, batch_number,
      received_quantity, receipt_id, supplier_id, count(*) quantity
    from attributed
    group by lower(model), storage_gb, supplier_code, supplier_name, batch_number,
      received_quantity, receipt_id, supplier_id
  ), page as (
    select * from groups
    order by lower(model) nulls last, storage_gb nulls last, supplier_code nulls last,
      batch_number nulls last, receipt_id nulls last, supplier_id nulls last
    limit 50 offset p_offset
  )
  select jsonb_build_object(
    'version', '20261207-model-summary-suppliers-1',
    'stage', p_stage,
    'offset', p_offset,
    'group_count', (select count(*) from groups),
    'total', (select coalesce(sum(quantity), 0) from groups),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(p) - array['receipt_id', 'supplier_id']
        order by lower(model) nulls last, storage_gb nulls last, supplier_code nulls last,
          batch_number nulls last, receipt_id nulls last, supplier_id nulls last)
      from page p
    ), '[]'::jsonb)
  ) into summary;

  return summary;
end;
$body$;

revoke all on function public.get_pending_model_summary_v2(text,integer) from public, anon, authenticated;
grant execute on function public.get_pending_model_summary_v2(text,integer) to authenticated;

create or replace function public.get_model_summary_suppliers_version()
returns text language sql stable security definer set search_path = pg_catalog
as $version$
  select case when
    not has_function_privilege('anon','public.get_pending_model_summary_v2(text,integer)','EXECUTE')
    and has_function_privilege('authenticated','public.get_pending_model_summary_v2(text,integer)','EXECUTE')
    and position('20261207-model-summary-suppliers-1' in pg_get_functiondef(
      'public.get_pending_model_summary_v2(text,integer)'::regprocedure)) > 0
    and position('get_operational_receipt_labels_v1(p_stage)' in pg_get_functiondef(
      'public.get_pending_model_summary_v2(text,integer)'::regprocedure)) > 0
  then '20261207-model-summary-suppliers-1' end;
$version$;
revoke all on function public.get_model_summary_suppliers_version() from public, anon, authenticated;
grant execute on function public.get_model_summary_suppliers_version() to anon, authenticated;

do $verify$
begin
  if public.get_model_summary_suppliers_version() is distinct from '20261207-model-summary-suppliers-1' then
    raise exception 'Model Summary suppliers installation failed verification.';
  end if;
end;
$verify$;
notify pgrst, 'reload schema';
commit;
select public.get_model_summary_suppliers_version() as installed_model_summary_suppliers_version;
