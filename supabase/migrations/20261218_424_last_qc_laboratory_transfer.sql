-- Transfer a B-DEPT phone from Last QC to Laboratory without recording an inspection.
begin;

create table if not exists greenloop_private.last_qc_lab_transfers (
  step_id uuid not null,
  visit_token text not null,
  actor_id uuid not null,
  command jsonb not null,
  response jsonb not null,
  primary key(step_id,visit_token)
);
alter table greenloop_private.last_qc_lab_transfers enable row level security;
revoke all on greenloop_private.last_qc_lab_transfers from public,anon,authenticated;

create or replace function public.transfer_last_qc_to_laboratory_v1(
  p_step_id uuid,p_token text,p_transfer_reason text,p_technician_id uuid,p_parts jsonb
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $fn$
declare
  actor uuid := auth.uid();
  reason text := btrim(p_transfer_reason);
  submitted jsonb := jsonb_build_object('reason',reason,'technician',p_technician_id,'parts',p_parts);
  prior greenloop_private.last_qc_lab_transfers%rowtype;
  phone record;
  visit jsonb;
  technician public.technician_roster%rowtype;
  lab_step uuid;
  lab_location uuid;
  lab_cycle integer;
  parts_order uuid;
  part_request uuid;
  part jsonb;
  part_name text;
  quantity integer;
  part_keys text[] := '{}';
  selected_parts jsonb := '[]';
  result jsonb;
  label constant text := 'Last QC transferred to Laboratory';
begin
  perform greenloop_private.pf_cap('final_qc','entry');
  if actor is null or not public.has_role(array['super_admin','owner','manager','final_qc']::public.app_role_key[]) then
    raise exception 'Last QC permission is required.' using errcode='42501';
  end if;
  if p_step_id is null or p_token is null or p_token !~ '^[0-9a-f]{32}$' then
    raise exception 'Scan a current Last QC phone before transferring it.' using errcode='22023';
  end if;
  if reason is null or reason !~ '[^[:space:]]' or char_length(reason)>500 then
    raise exception 'Enter a transfer reason of up to 500 characters.' using errcode='22023';
  end if;
  if jsonb_typeof(p_parts) is distinct from 'array' then
    raise exception 'Choose a valid list of required parts.' using errcode='22023';
  end if;
  if jsonb_array_length(p_parts)>100 then
    raise exception 'Choose up to 100 required parts.' using errcode='22023';
  end if;

  -- Use the same lock order as Last QC routing and Parts.
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select * into prior from greenloop_private.last_qc_lab_transfers
    where step_id=p_step_id and visit_token=p_token;
  if found then
    if prior.actor_id=actor and prior.command=submitted then return prior.response; end if;
    raise exception 'This Last QC visit has already been transferred. Scan the phone again.' using errcode='40001';
  end if;
  select w.id order_id,w.initial_qc_inspection_id,j.id job_id,j.current_location_id,d.id device_id
    into phone
    from public.job_work_order_steps s
    join public.job_work_orders w on w.id=s.work_order_id
    join public.jobs j on j.id=w.job_id
    join public.devices d on d.id=j.device_id and d.id=w.device_id
    join public.locations l on l.id=j.current_location_id and l.location_code='FINAL-QC'
    where s.id=p_step_id and d.current_location_id=j.current_location_id
    for update of j,d,w,s;
  if not found then
    raise exception 'This phone is no longer at Last QC. Scan it again before transferring.' using errcode='40001';
  end if;
  visit:=greenloop_private.bdqc_visit(p_step_id);
  if visit is null or p_token is distinct from visit->>'token' then
    raise exception 'This Last QC visit changed. Scan it again before transferring.' using errcode='40001';
  end if;
  if visit->>'source' is distinct from 'b_dept' then
    raise exception 'Transfer to Laboratory is available for phones that came from B-DEPT.' using errcode='22023';
  end if;

  select * into technician from public.technician_roster where id=p_technician_id and is_active for share;
  if not found then
    raise exception 'Select an active Laboratory technician.' using errcode='22023';
  end if;
  select id into strict lab_location from public.locations where location_code='LAB' and is_active;
  if exists (select from public.job_work_order_steps
    where work_order_id=phone.order_id and department in ('laboratory','glass') and step_status='in_progress') then
    raise exception 'This phone already has an open Laboratory step. Refresh and review its work order.' using errcode='40001';
  end if;
  lab_step := (select id from public.job_work_order_steps
    where work_order_id=phone.order_id and department='laboratory' for update);

  for part in select value from jsonb_array_elements(p_parts) loop
    if jsonb_typeof(part) is distinct from 'object' or coalesce(part->>'quantity','') !~ '^[0-9]{1,5}$' then
      raise exception 'Each required part needs a positive whole quantity.' using errcode='22023';
    end if;
    quantity := (part->>'quantity')::integer;
    select option_value into part_name
      from public.entry_options
      where option_group='part_name' and is_active
        and greenloop_private.pp_key(option_value)=greenloop_private.pp_key(part->>'name')
      order by created_at,id limit 1 for share;
    if part_name is null or quantity not between 1 and 10000 or greenloop_private.pp_key(part_name)=any(part_keys) then
      raise exception 'Choose each active part once and enter a whole quantity from 1 to 10000.' using errcode='22023';
    end if;
    part_keys:=array_append(part_keys,greenloop_private.pp_key(part_name));
    selected_parts:=selected_parts||jsonb_build_array(jsonb_build_object('name',part_name,'quantity',quantity));
  end loop;

  perform greenloop_private.begin_capability('transfer_last_qc_to_laboratory_v1','{}');
  update public.job_work_order_steps set step_status='pending' where id=p_step_id;
  if lab_step is null then
    insert into public.job_work_order_steps(work_order_id,step_order,department,step_status,
      assigned_technician_roster_id,assigned_technician_name,assigned_at)
    values(phone.order_id,(select max(step_order)+10 from public.job_work_order_steps where work_order_id=phone.order_id),
      'laboratory','in_progress',technician.id,technician.full_name,now()) returning id into lab_step;
  else
    update public.job_work_order_steps set step_status='in_progress',returned_at=null,assigned_at=now(),
      assigned_technician_roster_id=technician.id,assigned_technician_name=technician.full_name,assigned_technician_id=null
      where id=lab_step;
  end if;
  update public.job_work_orders set status='open',work_required=true where id=phone.order_id;
  update public.jobs set current_status='laboratory_pending',current_location_id=lab_location where id=phone.job_id;
  update public.devices set current_status='laboratory_pending',current_location_id=lab_location where id=phone.device_id;
  insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,notes,moved_by)
    values(phone.device_id,phone.job_id,phone.current_location_id,lab_location,label,reason,actor);
  perform greenloop_private.handover_technician_timer(phone.job_id,phone.device_id,technician.id,'B-DEPT to Lab');
  if phone.initial_qc_inspection_id is not null then
    perform greenloop_private.qdp_publish(phone.job_id,phone.initial_qc_inspection_id);
  end if;
  perform greenloop_private.wp_seed_services(phone.job_id);

  if cardinality(part_keys)>0 then
    lab_cycle:=greenloop_private.pf_cycle(phone.job_id);
    if lab_cycle<1 or greenloop_private.pf_step(lab_step) is distinct from phone.job_id then
      raise exception 'The new Laboratory visit could not be verified. Scan the phone again.' using errcode='40001';
    end if;
    if exists (
      select from public.job_part_requests r
      where r.job_id=phone.job_id and r.status<>'cancelled' and greenloop_private.pp_key(r.part_name)=any(part_keys)
        and (r.quantity_issued<r.quantity_requested or r.quantity_issued-r.quantity_returned-r.quantity_installed>0)
    ) then
      raise exception 'A selected part already has a pending order or an uninstalled issue for this phone.' using errcode='22023';
    end if;
    select o.id into parts_order from greenloop_private.parts_flow_orders o
      where o.job_id=phone.job_id and o.cycle=lab_cycle and o.step_id=lab_step
        and o.device_id=phone.device_id and o.completed_at is null for update;

    perform greenloop_private.pf_context(true);
    if parts_order is null then
      insert into greenloop_private.parts_flow_orders(job_id,device_id,step_id,cycle,submitted_by)
        values(phone.job_id,phone.device_id,lab_step,lab_cycle,actor) returning id into parts_order;
    end if;
    for part in select value from jsonb_array_elements(selected_parts) loop
      insert into public.job_part_requests(job_id,device_id,part_name,quantity_requested,
        request_source,requested_by,requested_for_technician)
      values(phone.job_id,phone.device_id,part->>'name',(part->>'quantity')::integer,
        'technician_additional',actor,technician.full_name)
      returning id into part_request;
      insert into greenloop_private.parts_flow_requests(request_id,order_id) values(part_request,parts_order);
    end loop;
    perform greenloop_private.pf_context(false);
    insert into greenloop_private.parts_flow_audit(order_id,action,actor,details)
    values(parts_order,'last_qc_transfer_parts_ordered',actor,
      jsonb_build_object('last_qc_step_id',p_step_id,'parts',selected_parts,'reason',reason));
  end if;

  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
  values(phone.device_id,phone.job_id,'final_qc_transferred_to_lab',label,
    jsonb_build_object('reason',reason,'source','b_dept','destination','laboratory','technician',technician.full_name,
      'technician_id',technician.id,'step_id',lab_step,'last_qc_step_id',p_step_id,'parts',selected_parts,'order_id',parts_order),actor);
  perform greenloop_private.end_capability();
  result:=jsonb_build_object('transferred',true,'destination','laboratory','technician_name',technician.full_name,
    'parts_order_id',parts_order);
  insert into greenloop_private.last_qc_lab_transfers(step_id,visit_token,actor_id,command,response)
    values(p_step_id,p_token,actor,submitted,result);
  return result;
end;
$fn$;

revoke all on function public.transfer_last_qc_to_laboratory_v1(uuid,text,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.transfer_last_qc_to_laboratory_v1(uuid,text,text,uuid,jsonb) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('transfer_last_qc_to_laboratory_v1','{"page":"final_qc","capability":"entry"}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_last_qc_laboratory_transfer_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    to_regprocedure('greenloop_private.bdqc_visit(uuid)') is not null
    and to_regprocedure('greenloop_private.handover_technician_timer(uuid,uuid,uuid,text)') is not null
    and to_regprocedure('greenloop_private.qdp_publish(uuid,uuid)') is not null
    and to_regprocedure('greenloop_private.wp_seed_services(uuid)') is not null
    and exists(select 1 from pg_class where oid='greenloop_private.last_qc_lab_transfers'::regclass and relrowsecurity)
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='transfer_last_qc_to_laboratory_v1'
      and rule='{"page":"final_qc","capability":"entry"}'::jsonb)
    and has_function_privilege('authenticated','public.transfer_last_qc_to_laboratory_v1(uuid,text,text,uuid,jsonb)','EXECUTE')
    and not has_function_privilege('anon','public.transfer_last_qc_to_laboratory_v1(uuid,text,text,uuid,jsonb)','EXECUTE')
  then '20261218-last-qc-laboratory-transfer-1' end;
$fn$;
revoke all on function public.get_last_qc_laboratory_transfer_version() from public,anon,authenticated;
grant execute on function public.get_last_qc_laboratory_transfer_version() to anon,authenticated;
do $verify$
begin
  if public.get_last_qc_laboratory_transfer_version() is distinct from '20261218-last-qc-laboratory-transfer-1' then
    raise exception 'The Last QC Laboratory transfer could not be verified. Check the routing and Parts prerequisites.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_last_qc_laboratory_transfer_version() as installed_last_qc_laboratory_transfer_version;
