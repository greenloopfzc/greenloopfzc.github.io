-- Show damage already recorded for the selected phone in the protected IMEI journey.
begin;

create or replace function greenloop_private.imei_damage_details(p_device uuid)
returns jsonb language plpgsql stable
set search_path=pg_catalog,public
as $body$
declare
  phone public.devices%rowtype;
  matched_serial text;
  manual_rows jsonb := '[]';
  can_view_notes boolean := coalesce(public.get_my_partner_name_access(), false);
begin
  select * into strict phone from public.devices where id=p_device and deleted_at is null;

  if greenloop_private.damage_report_access() then
    matched_serial := nullif(upper(btrim(phone.serial_number)), '');
    if matched_serial ~ '^[0-9]{15}$' or exists (
      select 1 from public.devices other
      where other.deleted_at is null and other.id<>phone.id
        and upper(btrim(other.serial_number))=matched_serial
    ) then
      matched_serial := null;
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
      'source','Live Damage Report','status','Damage reported',
      'detail',r.damage,'quantity',r.quantity,'reason',r.reason,
      'damaged_by',r.damaged_by,'recorded_by',r.reported_by,'occurred_at',r.occurred_at
    )), '[]')
    into manual_rows
    from greenloop_private.manual_damage_effective r
    where btrim(r.identifier) in (phone.imei_1,phone.imei_2)
       or (matched_serial is not null and upper(btrim(r.identifier))=matched_serial);
  end if;

  return (
    with damage_rows as (
      select jsonb_build_object(
        'source',case e.event_data->>'source' when 'lab_glass' then 'Lab & Glass' when 'parts' then 'Parts' else 'Part request' end,
        'status',case e.event_data->'after'->>'damaged' when 'true' then 'Marked Damaged' else 'Damage mark cleared' end,
        'detail',e.event_data->>'part',
        'reason',case when can_view_notes then e.event_data->'after'->>'reason' end,
        'recorded_by',u.full_name,'occurred_at',e.created_at
      ) entry
      from public.device_events e
      join public.jobs j on j.id=e.job_id and j.device_id=phone.id and j.deleted_at is null
      left join public.user_profiles u on u.id=e.actor_id
      where e.device_id=phone.id and e.event_type='parts_request_damage_changed'
        and jsonb_typeof(e.event_data->'after'->'damaged')='boolean'
      union all
      select jsonb_build_object(
        'source','Parts Return','status',case r.return_condition when 'damaged' then 'Returned damaged' else 'Returned faulty' end,
        'detail',r.part_name,'quantity',r.quantity,
        'reason',case when can_view_notes then r.reason end,
        'recorded_by',u.full_name,'occurred_at',r.returned_at
      )
      from public.part_return_audit r
      join public.jobs j on j.id=r.job_id and j.device_id=phone.id and j.deleted_at is null
      left join public.user_profiles u on u.id=r.returned_by
      where r.device_id=phone.id and r.return_condition in ('damaged','faulty')
      union all
      select value from jsonb_array_elements(manual_rows)
    )
    select coalesce(jsonb_agg(entry order by (entry->>'occurred_at')::timestamptz,entry), '[]')
    from damage_rows
  );
end;
$body$;
revoke all on function greenloop_private.imei_damage_details(uuid) from public,anon,authenticated;

do $install$
declare
  sig constant regprocedure := 'greenloop_private.ia_read(text)'::regprocedure;
  boundary constant text := $pattern$if d.id is null then return data;end if;$pattern$;
  before_ddl text := pg_get_functiondef(sig);
  before_hash text := md5(before_ddl);
  after_hash text;
begin
  if public.get_imei_activity_journey_version() is distinct from '20261109-imei-activity-1'
     or public.get_parts_request_damage_version() is distinct from '20261117-parts-request-damage-1'
     or to_regclass('greenloop_private.manual_damage_effective') is null
     or to_regprocedure('greenloop_private.damage_report_access(boolean)') is null then
    raise exception 'Verified IMEI History and Damage support are required.';
  end if;

  if position('greenloop_private.imei_damage_details(d.id)' in before_ddl)=0 then
    if (select count(*) from regexp_matches(before_ddl,boundary,'g'))<>1 then
      raise exception 'The IMEI Journey result boundary changed.';
    end if;
    execute regexp_replace(before_ddl,boundary,
      $replacement$if d.id is null then return data;end if;
  data:=data||jsonb_build_object('damage_details', greenloop_private.imei_damage_details(d.id));$replacement$);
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

create or replace function public.get_imei_damage_details_version()
returns text language sql stable security definer
set search_path=pg_catalog,public
as $body$
  select case when public.get_imei_activity_journey_version()='20261109-imei-activity-1'
    and position('greenloop_private.imei_damage_details(d.id)' in pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure))>0
    and not has_function_privilege('anon','greenloop_private.imei_damage_details(uuid)','EXECUTE')
    and not has_function_privilege('authenticated','greenloop_private.imei_damage_details(uuid)','EXECUTE')
  then '20261201-imei-damage-details-1' end;
$body$;
revoke all on function public.get_imei_damage_details_version() from public,anon,authenticated;
grant execute on function public.get_imei_damage_details_version() to anon,authenticated;

do $verify$
begin
  if public.get_imei_damage_details_version() is distinct from '20261201-imei-damage-details-1' then
    raise exception 'IMEI damage details did not verify.';
  end if;
end;
$verify$;

notify pgrst,'reload schema';
commit;
select public.get_imei_damage_details_version() as installed_imei_damage_details_version;
