-- Add saved action identities to the already permission-checked one-phone journey.
begin;

create or replace function greenloop_private.imei_phone_history_context(p_device uuid)
returns jsonb language sql stable set search_path=pg_catalog
as $body$
  select coalesce(jsonb_object_agg('event:'||e.id, jsonb_strip_nulls(jsonb_build_object(
    'type',e.event_type,
    'source',case when e.event_type in ('parts_request_damage_changed','technician_timer_handover') then e.event_data->>'source' end,
    'stage',coalesce(nullif(e.event_data->>'department',''),s.department::text),
    'previous_technician',e.event_data->>'previous_technician',
    'technician',coalesce(e.event_data->>'technician_name',e.event_data->>'technician',e.event_data->>'employee'),
    'qc_step',e.event_data->>'final_qc_step_id',
    'inspection',e.event_data->>'inspection_id',
    'previous_stage',case when e.event_type='reports_stage_correction' then e.event_data->'before'->>'stage' end,
    'next_stage',case when e.event_type='reports_stage_correction' then e.event_data->'after'->>'stage' end,
    'audit_id',coalesce(e.event_data->>'audit_id',e.event_data->>'change_id',e.event_data->>'history_id'),
    'damage_mark',case when e.event_type='parts_request_damage_changed' then e.event_data->'after'->'damaged' end
  ))), '{}')
  from public.device_events e
  left join public.jobs j on j.id=e.job_id and j.device_id=p_device and j.deleted_at is null
  left join lateral (
    select s.department
    from public.job_work_order_steps s join public.job_work_orders w on w.id=s.work_order_id
    where w.job_id=j.id and w.device_id=p_device
      and s.id=case when e.event_data->>'step_id' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        then (e.event_data->>'step_id')::uuid end
  ) s on true
  where e.device_id=p_device and (e.job_id is null or j.id is not null);
$body$;
revoke all on function greenloop_private.imei_phone_history_context(uuid) from public,anon,authenticated;

do $install$
declare
  sig constant regprocedure := 'greenloop_private.ia_read(text)'::regprocedure;
  anchor constant text := $key$data:=data||jsonb_build_object('damage_details', greenloop_private.imei_damage_details(d.id));$key$;
  before_ddl text := pg_get_functiondef(sig);
  before_hash text := md5(before_ddl);
  after_hash text;
begin
  if public.get_imei_damage_details_version() is distinct from '20261201-imei-damage-details-1' then
    raise exception 'Verified IMEI History and Damage Details are required.';
  end if;
  if position('greenloop_private.imei_phone_history_context(d.id)' in before_ddl)=0 then
    if (length(before_ddl)-length(replace(before_ddl,anchor,'')))/length(anchor)<>1 then
      raise exception 'The IMEI history boundary changed.';
    end if;
    execute replace(before_ddl,anchor,anchor||$extra$
  data:=data||jsonb_build_object('phone_history_context', greenloop_private.imei_phone_history_context(d.id));$extra$);
    after_hash := md5(pg_get_functiondef(sig));
    update greenloop_private.imei_activity_installation set hash=after_hash
      where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.imei_qc_corrections_installation set hash=after_hash
      where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.chaman_flow_installation set hash=after_hash
      where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.office_routines set original_hash=after_hash
      where to_regprocedure(implementation)=sig and original_hash=before_hash;
    update greenloop_private.capability_routines set original_hash=after_hash
      where to_regprocedure(implementation)=sig and original_hash=before_hash;
  end if;
end;
$install$;

create or replace function public.get_imei_phone_history_version()
returns text language sql stable security definer set search_path=pg_catalog
as $body$
  select case when public.get_imei_damage_details_version()='20261201-imei-damage-details-1'
    and position('greenloop_private.imei_phone_history_context(d.id)' in pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure))>0
    and not has_function_privilege('anon','greenloop_private.imei_phone_history_context(uuid)','EXECUTE')
    and not has_function_privilege('authenticated','greenloop_private.imei_phone_history_context(uuid)','EXECUTE')
  then '20261203-imei-phone-history-1' end;
$body$;
revoke all on function public.get_imei_phone_history_version() from public,anon,authenticated;
grant execute on function public.get_imei_phone_history_version() to anon,authenticated;

do $verify$
begin
  if public.get_imei_phone_history_version() is distinct from '20261203-imei-phone-history-1' then
    raise exception 'IMEI Phone History did not verify.';
  end if;
end;
$verify$;

notify pgrst,'reload schema';
commit;
select public.get_imei_phone_history_version() as installed_imei_phone_history_version;
