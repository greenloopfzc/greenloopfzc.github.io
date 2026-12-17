-- Preview and receive a scanned set using the existing Pending for Parts action.
begin;
set local lock_timeout = '5s';

do $check$
begin
  if public.get_lab_parts_hold_version() is distinct from '20261217-lab-parts-hold-1' then
    raise exception 'Install and verify Pending for Parts first.';
  end if;
end;
$check$;

create or replace function public.lookup_lab_bulk_destinations_v1(p_imei text)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog as $fn$
declare
  phone jsonb;
  v_step uuid;
  hold_order uuid;
  assignment jsonb;
begin
  perform greenloop_private.pf_cap('lab_glass','entry');
  phone := public.lookup_lab_bulk_phone_v1(p_imei);
  v_step := (phone->>'step_id')::uuid;
  if v_step is not null and not (phone->>'ready')::boolean
    and greenloop_private.company_job_available((phone->>'job_id')::uuid) then
    select o.id into hold_order
    from greenloop_private.parts_flow_orders o
    where o.step_id=v_step and o.job_id=(phone->>'job_id')::uuid
      and o.device_id=(phone->>'device_id')::uuid
      and o.revision=(phone->>'revision')::integer and o.completed_at is null
      and o.cycle=greenloop_private.pf_cycle(o.job_id)
      and not exists (select 1 from greenloop_private.lab_parts_holds h
        where h.device_id=o.device_id and h.released_at is null);
    if hold_order is not null then
      assignment := greenloop_private.lab_assignment_clock(v_step,statement_timestamp());
      if assignment->>'running'='true' and assignment->>'receipt_id' is null
        and greenloop_private.lab_parts_hold_missing(hold_order)<>'[]'::jsonb then
        return phone||jsonb_build_object('parts_hold_ready',true);
      end if;
    end if;
  end if;
  return phone||jsonb_build_object('parts_hold_ready',false);
end;
$fn$;

create or replace function public.receive_lab_parts_holds_bulk_v1(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog
set lock_timeout = '5s' set statement_timeout = '120s' as $fn$
declare
  item record;
  received jsonb;
  received_ids uuid[] := array[]::uuid[];
begin
  perform greenloop_private.pf_cap('lab_glass','entry');
  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Select phones to receive for Pending for Parts.' using errcode='22023';
  end if;
  if jsonb_array_length(p_items) not between 1 and 500 then
    raise exception 'Receive 1 to 500 phones at a time.' using errcode='22023';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_items) x(step_id uuid, revision integer, request_id uuid)
    where x.step_id is null or x.revision is null or x.request_id is null)
    or (select count(distinct x.step_id)=count(*) and count(distinct x.request_id)=count(*)
        from jsonb_to_recordset(p_items) x(step_id uuid, request_id uuid)) is not true then
    raise exception 'Refresh the list and remove duplicate phones before receiving.' using errcode='22023';
  end if;
  for item in select * from jsonb_to_recordset(p_items) x(step_id uuid, revision integer, request_id uuid) loop
    received := public.receive_lab_parts_hold_v1(item.step_id,item.revision,item.request_id);
    if received->>'held' is distinct from 'true' or (received->>'hold_id')::uuid is distinct from item.request_id then
      raise exception 'Pending for Parts receipt could not be verified.' using errcode='40001';
    end if;
    received_ids := array_append(received_ids,item.request_id);
  end loop;
  return jsonb_build_object('hold_ids',received_ids);
end;
$fn$;

revoke all on function public.lookup_lab_bulk_destinations_v1(text),public.receive_lab_parts_holds_bulk_v1(jsonb) from public,anon,authenticated;
grant execute on function public.lookup_lab_bulk_destinations_v1(text),public.receive_lab_parts_holds_bulk_v1(jsonb) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('lookup_lab_bulk_destinations_v1','{"page":"lab_glass","capability":"entry","read":true}'),
  ('receive_lab_parts_holds_bulk_v1','{"page":"lab_glass","capability":"entry"}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_lab_bulk_parts_version()
returns text language sql stable security definer set search_path = pg_catalog as $fn$
  select case when not exists (
    select 1 from unnest(array['public.lookup_lab_bulk_destinations_v1(text)',
      'public.receive_lab_parts_holds_bulk_v1(jsonb)']) signature
    where has_function_privilege('anon',signature,'EXECUTE') or not has_function_privilege('authenticated',signature,'EXECUTE')
  ) and public.get_lab_parts_hold_version()='20261217-lab-parts-hold-1'
  then '20261217-lab-bulk-parts-1' end;
$fn$;
revoke all on function public.get_lab_bulk_parts_version() from public,anon,authenticated;
grant execute on function public.get_lab_bulk_parts_version() to anon,authenticated;
notify pgrst,'reload schema';
commit;
select public.get_lab_bulk_parts_version() as installed_lab_bulk_parts_version;
