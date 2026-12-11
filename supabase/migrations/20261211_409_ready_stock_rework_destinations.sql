-- Reopen existing Ready Stock workflow in Initial QC, Issuance or Final QC.
begin;
set local lock_timeout = '5s';

-- Record Initial QC as the actual destination of a failed Ready Stock recheck.
alter type public.work_department add value if not exists 'initial_qc';

create or replace function greenloop_private.rsrw_scope(p_job public.jobs)
returns jsonb language plpgsql stable set search_path=pg_catalog,public as $$
declare
  phone public.devices%rowtype;
  work_order public.job_work_orders%rowtype;
begin
  select d.* into phone from public.devices d where d.id=p_job.device_id and d.deleted_at is null;
  if phone.id is null or p_job.deleted_at is not null or p_job.closed_at is not null or
     p_job.current_status is distinct from phone.current_status or p_job.id is distinct from (
       select j.id from public.jobs j where j.device_id=p_job.device_id and j.deleted_at is null
       order by j.received_at desc nulls last,j.created_at desc,j.id desc limit 1
     ) then
    raise exception 'This phone is not currently available for rework. Reload its current stage.' using errcode='22023';
  end if;
  if not greenloop_private.company_job_available(p_job.id) then
    raise exception 'This phone is with Chaman or in transit. Confirm Greenloop receiving first.' using errcode='22023';
  end if;
  -- An earlier exported job is history. Block the current job's box and any
  -- other box still holding this physical phone in the active shipping workflow.
  if exists(select 1 from public.export_box_items i
    left join greenloop_private.box_workflow b on b.box_id=i.box_id
    where i.device_id=p_job.device_id and (i.job_id=p_job.id or b.state in ('draft','accounts','recheck'))) then
    raise exception 'This phone is in a box. Use the box workflow first.' using errcode='22023';
  end if;
  if exists(select 1 from public.supplier_returns r where r.archived_at is null
    and r.status in ('requested','approved','returned')
    and (r.job_id=p_job.id or (r.job_id is null and r.device_id=p_job.device_id))) then
    raise exception 'This phone has a supplier return. Resolve the return first.' using errcode='22023';
  end if;
  if exists(select 1 from public.job_part_requests r where r.job_id=p_job.id and r.status in ('requested','partially_issued'))
     or exists(select 1 from greenloop_private.parts_flow_returns r
      join greenloop_private.parts_flow_orders o on o.id=r.order_id where o.job_id=p_job.id and r.status='pending')
     or exists(select 1 from public.lab_part_return_requests r where r.job_id=p_job.id and r.status='pending') then
    raise exception 'Complete the pending Parts or part return review before rework.' using errcode='22023';
  end if;

  select w.* into work_order from public.job_work_orders w where w.job_id=p_job.id;
  return jsonb_build_object('job',to_jsonb(p_job),'device',to_jsonb(phone),'work_order',to_jsonb(work_order),
    'steps',(select coalesce(jsonb_agg(s order by s.id),'[]') from public.job_work_order_steps s where s.work_order_id=work_order.id),
    'issuance',(select to_jsonb(s) from greenloop_private.qc_saved_issuance s where s.job_id=p_job.id),
    'inspections',(select coalesce(jsonb_agg(i order by i.id),'[]') from public.initial_qc_inspections i where i.job_id=p_job.id),
    'requirements',(select coalesce(jsonb_agg(r order by r.id),'[]') from public.initial_qc_part_requirements r where r.job_id=p_job.id),
    'findings',(select coalesce(jsonb_agg(f order by f.id),'[]') from public.initial_qc_findings f
      join public.initial_qc_inspections i on i.id=f.inspection_id where i.job_id=p_job.id));
end;
$$;

create or replace function greenloop_private.rsrw_reopen_qc(
  p_job public.jobs, p_order uuid, p_inspection uuid, p_destination text, p_request uuid,
  p_reason text, p_before jsonb, p_source text
) returns uuid
language plpgsql set search_path=pg_catalog,public as $$
declare
  target uuid;
begin
  select id into strict target from public.locations where location_code='INITIAL-QC' and is_active;

  insert into greenloop_private.stage_change_audit(
    request_id,job_id,device_id,actor,from_stage,to_stage,reason,command,before_data,response)
  values(p_request,p_job.id,p_job.device_id,auth.uid(),p_source,p_destination,
    coalesce(p_reason,'Ready Stock rework'),jsonb_build_object('source','ready_stock_rework'),
    p_before,jsonb_build_object('saved',true,'to_stage',p_destination));

  delete from greenloop_private.qc_saved_issuance where job_id=p_job.id;
  if p_order is not null then
    update public.job_work_orders set initial_qc_inspection_id=p_inspection
      where id=p_order and job_id=p_job.id and initial_qc_inspection_id is null and p_inspection is not null;
    insert into greenloop_private.stage_qc_leases(job_id,work_order_id,request_id)
    values(p_job.id,p_order,p_request)
    on conflict(job_id) do update set work_order_id=excluded.work_order_id,
      request_id=excluded.request_id,finished_at=null;
  end if;

  if p_destination='issuance' then
    insert into greenloop_private.qc_saved_issuance(
      job_id,device_id,inspection_id,request_id,payload_hash,saved_by,saved_by_name)
    values(p_job.id,p_job.device_id,p_inspection,p_request,md5(p_request::text),auth.uid(),
      coalesce((select full_name from public.user_profiles where id=auth.uid()),'Staff'));
  elsif p_inspection is not null then
    insert into greenloop_private.workflow_reopened_qc(
      request_id,job_id,device_id,inspection_id,original_data)
    values(p_request,p_job.id,p_job.device_id,p_inspection,p_before);
  end if;

  update public.jobs set current_status='initial_qc_pending',current_location_id=target where id=p_job.id;
  update public.devices set current_status='initial_qc_pending',current_location_id=target where id=p_job.device_id;
  return target;
end;
$$;

create or replace function public.send_ready_stock_for_rework_atomic_v3(
  p_imei text, p_department text, p_customer_reason text default null, p_technician_id uuid default null
) returns table(job_id uuid,destination text,rework_cycle integer)
language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $$
declare
  actor uuid := auth.uid();
  imei text := btrim(coalesce(p_imei,''));
  dest text := lower(btrim(coalesce(p_department,'')));
  reason text := nullif(btrim(p_customer_reason),'');
  job public.jobs%rowtype;
  phone public.devices%rowtype;
  work_order public.job_work_orders%rowtype;
  snapshot jsonb;
  inspection uuid;
  target uuid;
  step uuid;
  cycle integer;
  request uuid := gen_random_uuid();
begin
  perform greenloop_private.require_office_network();
  if actor is null or greenloop_private.damage_tv_only(actor)
    or not coalesce(public.has_page_edit_access('ready_stock'),false)
    or not coalesce(public.has_page_capability_v1('ready_stock','rework'),false)
    or not public.has_role(array['super_admin','owner','manager','production','final_qc']::public.app_role_key[]) then
    raise exception 'Ready Stock rework permission is required.' using errcode='42501';
  end if;
  if dest in ('laboratory','frame') then
    return query select r.job_id,r.destination,r.rework_cycle
      from public.send_ready_stock_for_rework_atomic_v2(p_imei,p_department,p_customer_reason,p_technician_id) r;
    return;
  end if;
  if dest not in ('initial_qc','issuance','final_qc') or p_technician_id is not null then
    raise exception 'Choose a valid QC destination. A technician is selected only for Lab & Glass.' using errcode='22023';
  end if;
  if imei !~ '^\d{15}$' or length(reason)>2000 then
    raise exception 'Enter a 15-digit IMEI and keep the rework notes within 2000 characters.' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  perform pg_advisory_xact_lock(16320261010);
  perform pg_advisory_xact_lock(hashtextextended('chaman-imei:'||imei,0));
  select d.* into phone from public.devices d where d.imei_1=imei and d.deleted_at is null;
  if phone.id is null then
    raise exception 'This phone is not currently available in Ready Stock.' using errcode='22023';
  end if;
  perform 1 from public.jobs j where j.device_id=phone.id order by j.id for update;
  perform 1 from public.devices d where d.id=phone.id for update;
  select j.* into job from public.jobs j where j.device_id=phone.id and j.deleted_at is null
    order by j.received_at desc nulls last,j.created_at desc,j.id desc limit 1;
  if job.id is null or greenloop_private.scp_stage(job.id)<>'ready_stock' then
    raise exception 'This phone is not currently available in Ready Stock.' using errcode='22023';
  end if;
  snapshot:=greenloop_private.rsrw_scope(job);
  if exists(select 1 from greenloop_private.workflow_reopened_qc r where r.job_id=job.id and r.resaved_at is null)
    or exists(select 1 from greenloop_private.bdept_qc_returns r where r.job_id=job.id and r.finished_at is null) then
    raise exception 'This phone already has an open QC review.' using errcode='22023';
  end if;

  select w.* into work_order from public.job_work_orders w where w.job_id=job.id for update;
  select i.id into inspection from public.initial_qc_inspections i where i.job_id=job.id
    order by (i.id=work_order.initial_qc_inspection_id) desc nulls last,i.inspected_at desc,i.id desc limit 1;
  if dest in ('issuance','final_qc') and inspection is null then
    raise exception 'Send this phone to Initial QC first. A saved inspection is required.' using errcode='22023';
  end if;
  if dest='issuance' and nullif(btrim(snapshot->'device'->>'gc_grade'),'') is null then
    raise exception 'Send this phone to Initial QC first to save its GL Grade.' using errcode='22023';
  end if;

  perform greenloop_private.begin_capability('send_ready_stock_for_rework_atomic_v3',jsonb_build_object('p_imei',imei));
  perform public.greenloop_require_entry(array['ready_stock']::text[]);
  perform greenloop_private.pf_context(true);

  -- A direct-release phone can have an inspection without a work order. Link it
  -- before reopening so the reinspection path preserves that original inspection.
  if work_order.id is null and inspection is not null and dest<>'issuance' then
    insert into public.job_work_orders(work_order_number,job_id,device_id,initial_qc_inspection_id,
      work_required,created_by,status)
    values('WO-'||to_char(current_date,'YYYY')||'-'||lpad(nextval('public.work_order_number_sequence')::text,5,'0'),
      job.id,job.device_id,inspection,true,actor,'completed') returning * into work_order;
  end if;
  update public.technician_job_timers t set stopped_at=now(),stopped_by=actor,
    elapsed_seconds=greatest(0,extract(epoch from now()-t.started_at)::integer)
    where t.job_id=job.id and t.stopped_at is null;
  update public.job_work_order_steps s set step_status='skipped',returned_at=now()
    where s.work_order_id=work_order.id and s.step_status='in_progress';
  select coalesce(max(s.rework_count),0)+1 into cycle
    from public.job_work_order_steps s where s.work_order_id=work_order.id;

  if dest='final_qc' then
    select id into strict target from public.locations where location_code='FINAL-QC' and is_active;
    select s.id into step from public.job_work_order_steps s
      where s.work_order_id=work_order.id and s.department='final_qc' for update;
    if step is null then
      insert into public.job_work_order_steps(work_order_id,step_order,department,step_status,rework_count,assigned_at)
      values(work_order.id,(select coalesce(max(s.step_order),0)+10 from public.job_work_order_steps s where s.work_order_id=work_order.id),
        'final_qc','in_progress',cycle,now()) returning id into step;
    else
      update public.job_work_order_steps s set step_status='in_progress',rework_count=cycle,assigned_at=now(),
        returned_at=null,assigned_technician_id=null,assigned_technician_roster_id=null,assigned_technician_name=null
        where s.id=step;
    end if;
    update public.job_work_orders set status='open' where id=work_order.id;
    update public.jobs set current_status='final_qc_pending',current_location_id=target where id=job.id;
    update public.devices set current_status='final_qc_pending',current_location_id=target where id=job.device_id;
  else
    target:=greenloop_private.rsrw_reopen_qc(job,work_order.id,inspection,dest,request,reason,snapshot,'ready_stock');
  end if;

  insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,moved_by)
  values(job.device_id,job.id,job.current_location_id,target,
    'Ready Stock rework to '||greenloop_private.scp_label(dest),actor);
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
  values(job.device_id,job.id,'ready_stock_rework_started','Ready Stock sent for rework',
    jsonb_build_object('department',dest,'destination',dest,'customer_reason',reason,'work_order_step_id',step,
      'source','ready_stock','rework_cycle',cycle),actor);

  perform greenloop_private.pf_context(false);
  perform greenloop_private.end_capability();
  return query select job.id,dest,cycle;
end;
$$;

-- Distinguish the latest Ready Stock movement from historical workshop visits.
do $visit$
declare
  fn constant regprocedure := 'greenloop_private.bdqc_visit(uuid)'::regprocedure;
  ddl text := pg_get_functiondef(fn);
  source_anchor constant text := $anchor$'source',case when movement.from_code='FRAME' then 'b_dept'$anchor$;
  movement_anchor constant text := 'select h.id,l.location_code from_code from public.device_location_history h';
begin
  if position('ready_stock' in ddl)>0 then return; end if;
  if cardinality(string_to_array(ddl,source_anchor))<>2 or cardinality(string_to_array(ddl,movement_anchor))<>2 then
    raise exception 'The installed Final QC visit reader differs.';
  end if;
  ddl:=replace(ddl,source_anchor,
    $updated$'source',case when movement.movement_reason='Ready Stock rework to Final QC' then 'ready_stock'
      when movement.from_code='FRAME' then 'b_dept'$updated$);
  execute replace(ddl,movement_anchor,'select h.id,h.movement_reason,l.location_code from_code from public.device_location_history h');
end;
$visit$;

create or replace function public.fail_ready_stock_final_qc_recheck_v1(
  p_step_id uuid,p_token text,p_bh smallint,p_bh_unavailable boolean,p_reason_id uuid
) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $$
declare
  visit jsonb;
  job public.jobs%rowtype;
  work_order public.job_work_orders%rowtype;
  phone public.devices%rowtype;
  snapshot jsonb;
  reason text;
  target uuid;
  initial_inspection uuid;
  inspection_id uuid;
  attempt integer;
begin
  perform greenloop_private.pf_cap('final_qc','entry');
  if not public.has_role(array['super_admin','owner','manager','final_qc']::public.app_role_key[]) then
    raise exception 'Final QC permission is required.' using errcode='42501';
  end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select w.* into work_order from public.job_work_orders w join public.job_work_order_steps s
    on s.work_order_id=w.id where s.id=p_step_id for update of w,s;
  select j.* into job from public.jobs j where j.id=work_order.job_id for update;
  select d.* into phone from public.devices d where d.id=job.device_id for update;
  visit:=greenloop_private.bdqc_visit(p_step_id);
  if visit->>'source' is distinct from 'ready_stock' or visit->>'token' is distinct from p_token then
    raise exception 'This Ready Stock Final QC visit changed. Scan the phone again.' using errcode='40001';
  end if;
  snapshot:=greenloop_private.rsrw_scope(job);

  select r.label into reason from greenloop_private.final_qc_failure_reasons r where r.id=p_reason_id and r.is_active;
  if reason is null then raise exception 'Select a current failure reason.' using errcode='22023'; end if;
  if coalesce((public.get_final_qc_battery_defaults_v1(array[p_step_id])->0->>'diagnostic_battery_installed')::boolean,false) then
    p_bh:=100;p_bh_unavailable:=false;
  end if;
  perform greenloop_private.validate_mobile_battery(phone.device_platform,p_bh,p_bh_unavailable,false);
  initial_inspection:=work_order.initial_qc_inspection_id;
  if initial_inspection is null then
    select i.id into initial_inspection from public.initial_qc_inspections i where i.job_id=job.id
      order by i.inspected_at desc,i.id desc limit 1;
  end if;

  perform greenloop_private.begin_capability('fail_ready_stock_final_qc_recheck_v1','{}');
  perform public.greenloop_require_entry(array['final_qc']::text[]);
  perform greenloop_private.pf_context(true);
  select coalesce(max(i.attempt_number),0)+1 into attempt from public.final_qc_inspections i where i.job_id=job.id;
  insert into public.final_qc_inspections(job_id,device_id,work_order_step_id,attempt_number,result,notes,inspected_by,
    final_battery_health,final_battery_health_unavailable,failure_department,failure_reason)
  values(job.id,job.device_id,p_step_id,attempt,'fail','Final QC recheck failed and sent to Initial QC',
    auth.uid(),p_bh,p_bh_unavailable,'initial_qc',reason) returning id into inspection_id;
  update public.job_work_order_steps set step_status='completed' where id=p_step_id;
  target:=greenloop_private.rsrw_reopen_qc(job,work_order.id,initial_inspection,'initial_qc',gen_random_uuid(),reason,snapshot,'final_qc');
  insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,moved_by)
  values(job.device_id,job.id,job.current_location_id,target,'Final QC recheck failed and sent to Initial QC',auth.uid());
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
  values(job.device_id,job.id,'final_qc_failed_returned_to_initial_qc','Final QC recheck failed and sent to Initial QC',
    jsonb_build_object('inspection_id',inspection_id,'attempt_number',attempt,'result','fail',
      'source','ready_stock','destination','initial_qc','failure_reason',reason),auth.uid());

  perform greenloop_private.pf_context(false);
  perform greenloop_private.end_capability();
  return jsonb_build_object('saved',true,'next_status','initial_qc_pending','destination','initial_qc',
    'attempt_number',attempt,'failure_reason',reason);
end;
$$;

revoke all on function greenloop_private.rsrw_scope(public.jobs),
  greenloop_private.rsrw_reopen_qc(public.jobs,uuid,uuid,text,uuid,text,jsonb,text) from public,anon,authenticated;
revoke all on function public.send_ready_stock_for_rework_atomic_v3(text,text,text,uuid),
  public.fail_ready_stock_final_qc_recheck_v1(uuid,text,smallint,boolean,uuid) from public,anon,authenticated;
grant execute on function public.send_ready_stock_for_rework_atomic_v3(text,text,text,uuid),
  public.fail_ready_stock_final_qc_recheck_v1(uuid,text,smallint,boolean,uuid) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('send_ready_stock_for_rework_atomic_v3','{"page":"ready_stock","capability":"rework"}'),
  ('fail_ready_stock_final_qc_recheck_v1','{"page":"final_qc","capability":"entry"}')
on conflict(rpc_name) do update set rule=excluded.rule;

create or replace function public.get_ready_stock_rework_destinations_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $$
  select case when position('Ready Stock rework to Final QC' in pg_get_functiondef(
    'greenloop_private.bdqc_visit(uuid)'::regprocedure))>0
  and (select count(*)=2 from greenloop_private.capability_rpc_rules where
    (rpc_name='send_ready_stock_for_rework_atomic_v3' and rule='{"page":"ready_stock","capability":"rework"}')
    or (rpc_name='fail_ready_stock_final_qc_recheck_v1' and rule='{"page":"final_qc","capability":"entry"}'))
  and not has_function_privilege('authenticated','greenloop_private.rsrw_reopen_qc(public.jobs,uuid,uuid,text,uuid,text,jsonb,text)','execute')
  then '20261211-ready-stock-rework-destinations-1' end;
$$;
revoke all on function public.get_ready_stock_rework_destinations_version() from public,anon,authenticated;
grant execute on function public.get_ready_stock_rework_destinations_version() to anon,authenticated;
do $verify$
begin
  if public.get_ready_stock_rework_destinations_version() is distinct from '20261211-ready-stock-rework-destinations-1' then
    raise exception 'Could not verify Ready Stock rework routes.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_ready_stock_rework_destinations_version() as installed_ready_stock_rework_destinations_version;
