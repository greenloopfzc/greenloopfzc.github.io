-- Show the current hold during a Laboratory lookup without changing the saved job stage.
begin;
set local lock_timeout = '2s';

do $install$
declare
  workbench constant regprocedure := 'public.get_lab_assignment_workbench_v1(uuid,text,jsonb,integer)';
  ddl text := pg_get_functiondef(workbench);
  anchor text := 'result := public.get_lab_damage_workbench_v1(p_employee_id, p_imei);';
begin
  if public.get_lab_parts_hold_version() is distinct from '20261217-lab-parts-hold-1'
    or public.get_lab_assignment_clock_version() is distinct from '20261216-lab-assignment-clock-1'
    or strpos(ddl,$guard$perform greenloop_private.pf_cap('lab_glass', 'view');$guard$)=0 then
    raise exception 'The Laboratory workbench and Pending for Parts could not be verified.';
  end if;

  if strpos(ddl,'-- lab-parts-hold-lookup-stage-432')>0 then
    return;
  end if;

  if cardinality(string_to_array(ddl,anchor))<>2 then
    raise exception 'The Laboratory lookup boundary has changed.';
  end if;

  execute replace(ddl,anchor,anchor || $held$
    -- lab-parts-hold-lookup-stage-432
    if p_imei is not null and result->'identity'->>'found'='true' and exists (
      select 1
      from public.devices d
      join greenloop_private.lab_parts_holds h on h.device_id=d.id and h.released_at is null
      join public.jobs j on j.id=h.job_id and j.device_id=d.id and j.deleted_at is null
      where d.imei_1=result->'identity'->>'primary_imei' and d.deleted_at is null
        and h.job_id=(
          select latest.id from public.jobs latest
          where latest.device_id=d.id and latest.deleted_at is null
          order by coalesce(latest.received_at,'-infinity') desc, latest.created_at desc,latest.id desc
          limit 1
        )
    ) then
      return jsonb_set(result,'{identity,current_stage}',to_jsonb('Pending for Parts'::text))
        || jsonb_build_object('rows','[]'::jsonb,'step_id',null);
    end if;$held$);

  if public.get_lab_assignment_clock_version() is distinct from '20261216-lab-assignment-clock-1'
    or strpos(pg_get_functiondef(workbench),'-- lab-parts-hold-lookup-stage-432')=0 then
    raise exception 'The current Pending for Parts lookup could not be verified.';
  end if;
end;
$install$;

commit;
select strpos(pg_get_functiondef('public.get_lab_assignment_workbench_v1(uuid,text,jsonb,integer)'::regprocedure),
  '-- lab-parts-hold-lookup-stage-432')>0 as pending_for_parts_lookup_verified;
