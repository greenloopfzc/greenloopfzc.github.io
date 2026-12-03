-- Add current saved GL grade counts to the existing active technician stock view.
begin;

do $preflight$
begin
  if public.get_lab_technician_stock_summary_version() is distinct from '20261125-lab-technician-stock-1' then
    raise exception 'Verified Lab Technician Stock is required.';
  end if;
end;
$preflight$;

create or replace function public.get_lab_technician_stock_summary_v1(p_offset integer default 0)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog
as $body$
declare
  summary jsonb;
begin
  perform greenloop_private.pf_cap('lab_glass', 'view');
  if p_offset is null or p_offset < 0 or p_offset % 50 <> 0 then
    raise exception 'Choose a valid technician stock page.' using errcode = '22023';
  end if;

  with pending_steps as materialized (
    select j.device_id, s.assigned_technician_roster_id, s.assigned_technician_name
    from public.job_work_order_steps s
    join public.job_work_orders w on w.id = s.work_order_id
    join public.jobs j on j.id = w.job_id
    where s.department in ('laboratory', 'glass') and s.step_status = 'in_progress'
      and j.current_status in ('laboratory_pending', 'laboratory_in_progress', 'glass_pending', 'glass_in_progress')
      and j.deleted_at is null and greenloop_private.company_job_available(j.id)
  ), grade_groups as materialized (
    select coalesce(t.id, '00000000-0000-0000-0000-000000000000'::uuid) as technician_id,
      coalesce(t.full_name, 'Unassigned') as technician,
      lower(nullif(btrim(d.model), '')) as model_key,
      min(nullif(btrim(d.model), '')) as model, d.storage_gb,
      nullif(btrim(regexp_replace(upper(btrim(d.gc_grade)), '^GRADE(\s+|$)', '')), '') as grade,
      count(distinct d.id) as quantity
    from pending_steps p
    join public.devices d on d.id = p.device_id and d.deleted_at is null
    left join public.technician_roster t on t.is_active
      and greenloop_private.ed_matches(p.assigned_technician_roster_id, p.assigned_technician_name, t.id, t.full_name)
    group by t.id, t.full_name, model_key, d.storage_gb, grade
  ), model_groups as materialized (
    select technician_id, technician, model_key, min(model) as model, storage_gb,
      sum(quantity) as quantity,
      jsonb_agg(jsonb_build_object('grade', grade, 'quantity', quantity) order by grade nulls last) as grade_breakdown
    from grade_groups
    group by technician_id, technician, model_key, storage_gb
  ), technician_grades as (
    select technician_id, grade, sum(quantity) as quantity
    from grade_groups group by technician_id, grade
  ), technician_totals as (
    select technician_id, sum(quantity) as technician_total,
      jsonb_agg(jsonb_build_object('grade', grade, 'quantity', quantity) order by grade nulls last) as technician_grade_breakdown
    from technician_grades group by technician_id
  ), summary_totals as (
    select count(*) as group_count, coalesce(sum(quantity), 0) as total,
      md5(coalesce(jsonb_agg(to_jsonb(m) order by technician_id, model_key nulls last, storage_gb nulls last)::text, '[]')) as snapshot
    from model_groups m
  )
  select jsonb_build_object(
    'stage', 'lab_technician_stock',
    'offset', p_offset,
    'group_count', totals.group_count,
    'total', totals.total,
    'snapshot', totals.snapshot,
    'rows', coalesce((
      select jsonb_agg(to_jsonb(p) order by lower(technician), technician_id, lower(model) nulls last, storage_gb nulls last)
      from (
        select m.technician_id, m.technician, m.model, m.storage_gb, m.quantity, m.grade_breakdown,
          t.technician_total, t.technician_grade_breakdown
        from model_groups m join technician_totals t using (technician_id)
        order by lower(m.technician), m.technician_id, m.model_key nulls last, m.storage_gb nulls last
        limit 50 offset p_offset
      ) p
    ), '[]'::jsonb)
  ) into summary
  from summary_totals totals;

  return summary;
end;
$body$;

revoke all on function public.get_lab_technician_stock_summary_v1(integer) from public, anon, authenticated;
grant execute on function public.get_lab_technician_stock_summary_v1(integer) to authenticated;

create or replace function public.get_lab_technician_stock_grades_version()
returns text
language sql stable security definer set search_path = pg_catalog
as $body$
  select case when public.get_lab_technician_stock_summary_version() = '20261125-lab-technician-stock-1'
    and position('d.gc_grade' in pg_get_functiondef('public.get_lab_technician_stock_summary_v1(integer)'::regprocedure)) > 0
    and position('technician_grade_breakdown' in pg_get_functiondef('public.get_lab_technician_stock_summary_v1(integer)'::regprocedure)) > 0
  then '20261203-lab-technician-grades-1' end;
$body$;
revoke all on function public.get_lab_technician_stock_grades_version() from public, anon, authenticated;
grant execute on function public.get_lab_technician_stock_grades_version() to anon, authenticated;

do $verify$
begin
  if public.get_lab_technician_stock_grades_version() is distinct from '20261203-lab-technician-grades-1' then
    raise exception 'Lab Technician Stock grades installation failed verification.';
  end if;
end;
$verify$;

notify pgrst, 'reload schema';
commit;
select public.get_lab_technician_stock_grades_version() as installed_lab_technician_stock_grades_version;
