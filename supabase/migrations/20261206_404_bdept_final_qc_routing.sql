-- Separate workshop completion from Final QC decisions.
begin;
set local lock_timeout='5s';
set local statement_timeout='120s';

do $prerequisites$
begin
  if to_regprocedure('public.receive_final_qc_fast_rows_v1(text[])') is null
    or to_regprocedure('public.return_final_qc_with_parts_v1(uuid,uuid,uuid,text,smallint,boolean,jsonb)') is null
    or to_regprocedure('public.get_b_dept_rows_v1()') is null then
    raise exception 'Install the existing Final QC fast trays, rework parts and B-DEPT queue before this update.';
  end if;
end;
$prerequisites$;

create table if not exists greenloop_private.bdept_completion_receipts (
  request_id uuid primary key,
  actor_id uuid not null,
  items jsonb not null,
  response jsonb not null
);
alter table greenloop_private.bdept_completion_receipts enable row level security;
revoke all on greenloop_private.bdept_completion_receipts from public,anon,authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
 ('get_b_dept_completion_rows_v1','{"page":"frame_department","capability":"view","read":true}'),
 ('complete_b_dept_to_final_qc_v1','{"page":"frame_department","capability":"entry"}'),
 ('receive_final_qc_routing_rows_v1','{"page":"final_qc","capability":"entry"}'),
 ('save_final_qc_route_v1','{"page":"final_qc","capability":"entry"}'),
 ('get_bdept_final_qc_routing_version','{"read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create or replace function public.get_b_dept_completion_rows_v1()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
begin
  perform greenloop_private.pf_cap('frame_department','view');
  return coalesce((select jsonb_agg(row_data || jsonb_build_object('completion_revision',s.xmin::text) order by seq)
    from jsonb_array_elements(public.get_b_dept_rows_v1()) with ordinality x(row_data,seq)
    join public.job_work_order_steps s on s.id=(row_data->>'step_id')::uuid),'[]'::jsonb);
end;
$$;

create or replace function public.complete_b_dept_to_final_qc_v1(p_items jsonb,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $$
declare
  prior greenloop_private.bdept_completion_receipts%rowtype;
  phone record;
  qc_step uuid;
  qc_location uuid;
  completed jsonb := '[]';
  response jsonb;
begin
  perform greenloop_private.pf_cap('frame_department','entry');
  if not public.is_active_staff() then raise exception 'Active staff access is required.' using errcode='42501'; end if;
  if p_request_id is null or jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Select phones to complete.' using errcode='22023';
  end if;
  if jsonb_array_length(p_items) not between 1 and 500 or
    exists(select 1 from jsonb_array_elements(p_items) i where jsonb_typeof(i) <> 'object'
      or i->>'step_id' is null or coalesce(i->>'revision','') !~ '^[0-9]+$')
    or (select count(distinct (i->>'step_id')::uuid) from jsonb_array_elements(p_items)i)<>jsonb_array_length(p_items) then
    raise exception 'Select 1 to 500 different current B-DEPT phones.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select * into prior from greenloop_private.bdept_completion_receipts where request_id=p_request_id;
  if found then
    if prior.actor_id is distinct from auth.uid() or prior.items is distinct from p_items then
      raise exception 'This completion request belongs to a different selection.' using errcode='22023';
    end if;
    return prior.response;
  end if;
  perform greenloop_private.begin_capability('complete_b_dept_to_final_qc_v1','{}');
  select id into strict qc_location from public.locations where location_code='FINAL-QC' and is_active;
  for phone in
    select (i->>'step_id')::uuid step_id,i->>'revision' revision
    from jsonb_array_elements(p_items) i order by 1
  loop
    declare
      current_phone record;
    begin
      select s.id,w.id order_id,j.id job_id,d.id device_id,d.imei_1,j.current_location_id
      into current_phone
      from public.job_work_order_steps s join public.job_work_orders w on w.id=s.work_order_id
      join public.jobs j on j.id=w.job_id and j.deleted_at is null and j.closed_at is null
      join public.devices d on d.id=w.device_id and d.id=j.device_id and d.deleted_at is null
      join public.locations loc on loc.id=j.current_location_id and loc.location_code='FRAME'
      where s.id=phone.step_id and s.department='frame' and s.step_status='in_progress'
        and s.xmin::text=phone.revision and j.current_status in ('frame_pending','frame_in_progress')
        and d.current_status=j.current_status and d.current_location_id=j.current_location_id
      for update of j,d,w,s;
      if not found or not greenloop_private.company_job_available(current_phone.job_id) then
        raise exception 'A selected phone changed or left B-DEPT. Refresh and review the selection. Nothing transferred.' using errcode='40001';
      end if;
      select id into strict qc_step from public.job_work_order_steps
      where work_order_id=current_phone.order_id and department='final_qc' and step_status='pending' for update;
      update public.job_work_order_steps set step_status='completed',returned_at=now() where id=phone.step_id;
      update public.job_work_order_steps set step_status='in_progress',assigned_at=now(),returned_at=null where id=qc_step;
      update public.job_work_orders set status='open' where id=current_phone.order_id;
      update public.technician_job_timers set stopped_at=now(),stopped_by=auth.uid(),
        elapsed_seconds=greatest(0,extract(epoch from now()-started_at)::integer)
        where job_id=current_phone.job_id and stopped_at is null;
      update public.jobs set current_status='final_qc_pending',current_location_id=qc_location where id=current_phone.job_id;
      update public.devices set current_status='final_qc_pending',current_location_id=qc_location where id=current_phone.device_id;
      insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,moved_by)
      values(current_phone.device_id,current_phone.job_id,current_phone.current_location_id,qc_location,'B-DEPT completed and sent to Final QC',auth.uid());
      insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
      values(current_phone.device_id,current_phone.job_id,'b_dept_work_completed','B-DEPT completed and sent to Final QC',
        jsonb_build_object('department','frame','destination','final_qc','frame_step_id',phone.step_id,
          'final_qc_step_id',qc_step,'request_id',p_request_id),auth.uid());
      completed:=completed||jsonb_build_array(jsonb_build_object('step_id',phone.step_id,'imei',current_phone.imei_1));
    exception when no_data_found or too_many_rows then
      raise exception 'Final QC step could not be verified for %. Nothing transferred.',current_phone.imei_1 using errcode='22023';
    end;
  end loop;
  response:=jsonb_build_object('completed',completed,'count',jsonb_array_length(completed));
  insert into greenloop_private.bdept_completion_receipts values(p_request_id,auth.uid(),p_items,response);
  perform greenloop_private.end_capability();
  return response;
end;
$$;

create or replace function greenloop_private.bdqc_visit(p_step uuid)
returns jsonb language sql stable set search_path=pg_catalog,public as $$
  select jsonb_build_object(
    'source',case when movement.from_code='FRAME' then 'b_dept'
      when movement.from_code in ('LAB','LABORATORY','GLASS') then 'lab_glass'
      when movement.from_code is null and greenloop_private.fqf_context(s.id) is not null then 'lab_glass'
      else 'other' end,
    'token',md5(jsonb_build_array(s.id,s.xmin::text,j.xmin::text,movement.id)::text))
  from public.job_work_order_steps s
  join public.job_work_orders w on w.id=s.work_order_id
  join public.jobs j on j.id=w.job_id and j.deleted_at is null and j.closed_at is null
  join public.devices d on d.id=w.device_id and d.id=j.device_id and d.deleted_at is null
  left join lateral (
    select h.id,l.location_code from_code from public.device_location_history h
    join public.locations dest on dest.id=h.to_location_id and dest.location_code='FINAL-QC'
    left join public.locations l on l.id=h.from_location_id
    where h.job_id=j.id and h.device_id=d.id and h.from_location_id is distinct from h.to_location_id
    order by h.moved_at desc,h.id desc limit 1
  ) movement on true
  where s.id=p_step and s.department='final_qc' and s.step_status='in_progress'
    and j.current_status='final_qc_pending' and d.current_status=j.current_status
    and greenloop_private.company_job_available(j.id);
$$;

create or replace function public.receive_final_qc_routing_rows_v1(p_imeis text[])
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare rows jsonb;
begin
  perform greenloop_private.pf_cap('final_qc','entry');
  rows:=public.receive_final_qc_fast_rows_v1(p_imeis);
  return coalesce((select jsonb_agg(case when (item->>'ok')::boolean then
      jsonb_set(item,'{item,qcVisit}',coalesce(greenloop_private.bdqc_visit((item#>>'{item,id}')::uuid),'null'))
      else item end order by seq)
    from jsonb_array_elements(rows) with ordinality x(item,seq)),'[]');
end;
$$;

create or replace function public.save_final_qc_route_v1(
  p_step_id uuid,p_token text,p_route text,p_grade text,p_bh smallint,p_bh_unavailable boolean,
  p_reason_id uuid,p_technician_id uuid,p_parts jsonb,p_lab_context text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public set lock_timeout='5s' as $$
declare
  phone record;
  visit jsonb;
  saved record;
  technician public.technician_roster%rowtype;
  inspection_id uuid;
  destination_step uuid;
  destination_location uuid;
  target_department public.work_department;
  next_status public.job_status;
  outcome public.final_qc_result;
  battery_default jsonb;
  attempt integer;
  label text;
  reason text;
begin
  perform greenloop_private.pf_cap('final_qc','entry');
  if not public.has_role(array['super_admin','owner','manager','final_qc']::public.app_role_key[]) then
    raise exception 'Final QC permission is required.' using errcode='42501';
  end if;
  if p_route is null or p_route not in ('ready_stock','b_dept','lab_glass','fail')
    or jsonb_typeof(p_parts) is distinct from 'array' or p_bh_unavailable is null then
    raise exception 'Select a valid Final QC result.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select w.id order_id,w.initial_qc_inspection_id,j.id job_id,j.current_location_id,d.id device_id,d.device_platform
  into phone
  from public.job_work_order_steps s join public.job_work_orders w on w.id=s.work_order_id
  join public.jobs j on j.id=w.job_id join public.devices d on d.id=j.device_id
  where s.id=p_step_id for update of j,d,w,s;
  visit:=greenloop_private.bdqc_visit(p_step_id);
  if visit is null or p_token is distinct from visit->>'token' then
    raise exception 'This Final QC visit changed. Clear this row and scan again before saving.' using errcode='40001';
  end if;
  if p_route='ready_stock' then
    select * into strict saved from public.complete_final_qc_with_final_grade_v2(
      phone.job_id,'pass',p_grade,p_bh,'Final QC passed',null,null,'[]',p_bh_unavailable);
    return to_jsonb(saved);
  elsif p_route='b_dept' and visit->>'source'<>'b_dept' then
    select * into strict saved from public.route_final_qc_pass_to_frame_v3(
      phone.job_id,null,p_bh,'Final QC passed and sent to B-DEPT',p_bh_unavailable);
    return to_jsonb(saved);
  elsif p_route='fail' and visit->>'source'='lab_glass' then
    if jsonb_array_length(p_parts)>0 then
      return public.return_final_qc_with_parts_v1(p_step_id,p_reason_id,p_technician_id,p_lab_context,p_bh,p_bh_unavailable,p_parts);
    end if;
    return public.return_final_qc_with_technician_v1(p_step_id,p_reason_id,p_technician_id,p_lab_context,p_bh,p_bh_unavailable);
  elsif visit->>'source'<>'b_dept' or p_route not in ('fail','lab_glass') or jsonb_array_length(p_parts)>0 then
    raise exception 'This route does not match the source of this Final QC visit.' using errcode='22023';
  end if;

  outcome:=case when p_route='fail' then 'fail'::public.final_qc_result else 'pass'::public.final_qc_result end;
  battery_default:=public.get_final_qc_battery_defaults_v1(array[p_step_id])->0;
  if coalesce((battery_default->>'diagnostic_battery_installed')::boolean,false) then
    p_bh:=100;
    p_bh_unavailable:=false;
  end if;
  perform greenloop_private.validate_mobile_battery(phone.device_platform,p_bh,p_bh_unavailable,outcome='pass');
  if p_route='fail' then
    select r.label into reason from greenloop_private.final_qc_failure_reasons r where r.id=p_reason_id and r.is_active;
    if not found then raise exception 'Select a current failure reason.' using errcode='22023'; end if;
    target_department:='frame'; next_status:='frame_pending'; label:='Final QC failed and returned to B-DEPT';
    select id into strict destination_step from public.job_work_order_steps
      where work_order_id=phone.order_id and department='frame' and step_status='completed' for update;
    select id into strict destination_location from public.locations where location_code='FRAME' and is_active;
  else
    select * into technician from public.technician_roster where id=p_technician_id and is_active;
    if not found then raise exception 'Select an active Lab & Glass technician.' using errcode='22023'; end if;
    target_department:='laboratory'; next_status:='laboratory_pending'; label:='Final QC passed and sent to Lab & Glass';
    select s.id into destination_step from public.job_work_order_steps s
      where s.work_order_id=phone.order_id and s.department='laboratory' for update;
    select id into strict destination_location from public.locations where location_code='LAB' and is_active;
  end if;
  perform greenloop_private.begin_capability('save_final_qc_route_v1','{}');
  select coalesce(max(attempt_number),0)+1 into attempt from public.final_qc_inspections where job_id=phone.job_id;
  insert into public.final_qc_inspections(job_id,device_id,work_order_step_id,attempt_number,result,notes,inspected_by,
    final_battery_health,final_battery_health_unavailable,failure_department,failure_reason)
  values(phone.job_id,phone.device_id,p_step_id,attempt,outcome,label,auth.uid(),p_bh,p_bh_unavailable,
    case when outcome='fail' then target_department end,reason) returning id into inspection_id;
  update public.job_work_order_steps set step_status='pending' where id=p_step_id;
  if destination_step is null then
    insert into public.job_work_order_steps(work_order_id,step_order,department,step_status,
      assigned_technician_roster_id,assigned_technician_name,assigned_at)
    values(phone.order_id,(select max(step_order)+10 from public.job_work_order_steps where work_order_id=phone.order_id),
      target_department,'in_progress',technician.id,technician.full_name,now()) returning id into destination_step;
  else
    update public.job_work_order_steps set step_status='in_progress',returned_at=null,
      assigned_at=now(),rework_count=rework_count+1,
      assigned_technician_roster_id=case when p_route='lab_glass' then technician.id else assigned_technician_roster_id end,
      assigned_technician_name=case when p_route='lab_glass' then technician.full_name else assigned_technician_name end,
      assigned_technician_id=case when p_route='lab_glass' then null else assigned_technician_id end
    where id=destination_step;
  end if;
  update public.job_work_orders set status='open',work_required=true where id=phone.order_id;
  update public.jobs set current_status=next_status,current_location_id=destination_location where id=phone.job_id;
  update public.devices set current_status=next_status,current_location_id=destination_location where id=phone.device_id;
  insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,moved_by)
    values(phone.device_id,phone.job_id,phone.current_location_id,destination_location,label,auth.uid());
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
    values(phone.device_id,phone.job_id,case when outcome='fail' then 'final_qc_failed_returned_to_b_dept' else 'final_qc_passed_to_lab' end,
      label,jsonb_build_object('inspection_id',inspection_id,'attempt_number',attempt,'result',outcome,
        'source','b_dept','destination',target_department,'failure_reason',reason,'technician',technician.full_name,
        'step_id',destination_step),auth.uid());
  if p_route='lab_glass' then
    perform greenloop_private.handover_technician_timer(phone.job_id,phone.device_id,technician.id,'B-DEPT to Lab');
    perform greenloop_private.qdp_publish(phone.job_id,phone.initial_qc_inspection_id);
    perform greenloop_private.wp_seed_services(phone.job_id);
  end if;
  perform greenloop_private.end_capability();
  return jsonb_build_object('inspection_id',inspection_id,'attempt_number',attempt,'result',outcome,
    'next_status',next_status,'failure_reason',reason,'technician_name',technician.full_name);
end;
$$;

revoke all on function greenloop_private.bdqc_visit(uuid) from public,anon,authenticated;
revoke all on function public.get_b_dept_completion_rows_v1(),
  public.complete_b_dept_to_final_qc_v1(jsonb,uuid),public.receive_final_qc_routing_rows_v1(text[]),
  public.save_final_qc_route_v1(uuid,text,text,text,smallint,boolean,uuid,uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.get_b_dept_completion_rows_v1(),
  public.complete_b_dept_to_final_qc_v1(jsonb,uuid),public.receive_final_qc_routing_rows_v1(text[]),
  public.save_final_qc_route_v1(uuid,text,text,text,smallint,boolean,uuid,uuid,jsonb,text) to authenticated;


-- Use immutable handovers for technician reporting. A B-DEPT completion is not a Pass.
create index if not exists bdept_completion_event_time
  on public.device_events(created_at,job_id)
  where event_type='b_dept_work_completed';
create or replace view greenloop_private.bdept_work_completions as
  select b.job_id,b.work_order_step_id,b.reviewed_at
  from public.frame_department_results b where b.result='pass'
  union all
  select e.job_id,(e.event_data->>'frame_step_id')::uuid,e.created_at
  from public.device_events e where e.event_type='b_dept_work_completed';
revoke all on greenloop_private.bdept_work_completions from public,anon,authenticated;

do $reports$
declare
  target regprocedure;
  changed regprocedure[] := '{}';
  ddl text;
  source text;
  seal record;
begin
  for target in
    select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in (
      'get_technician_work_report_v1','get_technician_work_report_v2','get_technician_work_report_v3',
      'get_technician_work_report_v4','get_technician_grade_report_v1',
      'get_technician_grade_report_v2','get_technician_grade_report_v3'
    )
  loop
    ddl:=pg_get_functiondef(target);
    if position('greenloop_private.bdept_work_completions b' in ddl)>0 then continue; end if;
    source:=$pattern$public\.frame_department_results\s+b\s+where\s+b\.result\s*=\s*'pass'\s+and\s+b\.reviewed_at$pattern$;
    if (select count(*) from regexp_matches(ddl,source,'g'))<>1 then
      raise exception 'B-DEPT completion reporting source changed in %.',target;
    end if;
    execute regexp_replace(ddl,source,'greenloop_private.bdept_work_completions b where b.reviewed_at');
    changed:=array_append(changed,target);
  end loop;

  target:='greenloop_private.bdr_rows()'::regprocedure;
  ddl:=replace(pg_get_functiondef(target),chr(13),'');
  if position('bdept_completion_activity_404' in ddl)=0 then
    source:='from public.frame_department_results r join candidates';
    if cardinality(string_to_array(ddl,source))<>2 then
      raise exception 'B-DEPT Performance Report activity source changed.';
    end if;
    ddl:=replace(ddl,source,$change$from (
      select id,job_id,result::text result,reviewed_by,reviewed_at,notes,final_battery_health
      from public.frame_department_results
      union all /* bdept_completion_activity_404 */
      select id,job_id,'completed',actor_id,created_at,event_title,null::smallint
      from public.device_events where event_type='b_dept_work_completed'
    ) r join candidates$change$);
    source:=$pattern$when\s+r\.passed_at\s+is\s+not\s+null\s+and\s+r\.passed_at\s*=\s*r\.last_reviewed_at\s+then\s+'Passed'$pattern$;
    if (select count(*) from regexp_matches(ddl,source,'g'))<>1 then
      raise exception 'B-DEPT Performance Report status source changed.';
    end if;
    execute regexp_replace(ddl,source,$change$when r.passed_at=r.last_reviewed_at then 'Passed'
      when (r.history->-1->>'result')='completed' then 'Completed'$change$);
    changed:=array_append(changed,target);
  end if;

  target:='public.get_b_dept_report_v1(jsonb,text,boolean,integer,integer,boolean)'::regprocedure;
  select coalesce((select to_regprocedure(implementation) from greenloop_private.office_routines
    where to_regprocedure(identity)=target),target) into target;
  ddl:=pg_get_functiondef(target);
  if position($note$'completed',count(*) filter$note$ in ddl)=0 then
    if position($note$'Pending','Passed','Supplier Return','Transferred','Has Fail'$note$ in ddl)=0
      or position($note$'passed',count(*)filter(where status='Passed')$note$ in ddl)=0 then
      raise exception 'B-DEPT Performance Report filter/summary source changed.';
    end if;
    ddl:=replace(ddl,$note$'Pending','Passed','Supplier Return','Transferred','Has Fail'$note$,
      $note$'Pending','Passed','Completed','Supplier Return','Transferred','Has Fail'$note$);
    ddl:=replace(ddl,$note$'passed',count(*)filter(where status='Passed')$note$,
      $note$'passed',count(*)filter(where status='Passed'),'completed',count(*) filter(where status in ('Passed','Completed'))$note$);
    ddl:=replace(ddl,$note$avg(elapsed_seconds)filter(where status='Passed')$note$,
      $note$avg(elapsed_seconds)filter(where status in ('Passed','Completed'))$note$);
    ddl:=replace(ddl,$note$count(elapsed_seconds)filter(where status='Passed')$note$,
      $note$count(elapsed_seconds)filter(where status in ('Passed','Completed'))$note$);
    execute ddl;
    changed:=array_append(changed,target);
  end if;

  update greenloop_private.office_routines set original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)))
    where to_regprocedure(implementation)=any(changed);
  update greenloop_private.capability_routines
    set original_hash=md5(pg_get_functiondef(to_regprocedure(implementation))),
        wrapped_hash=md5(pg_get_functiondef(to_regprocedure(identity)))
    where to_regprocedure(implementation)=any(changed) or to_regprocedure(identity)=any(changed);

  for seal in select c.table_name,c.column_name hash_col,i.column_name id_col
    from information_schema.columns c join information_schema.columns i
    on c.table_schema=i.table_schema and c.table_name=i.table_name
    where c.table_schema='greenloop_private' and c.table_name like '%installation'
      and c.column_name in ('hash','definition_hash') and i.column_name in ('identity','object_identity','function_identity')
  loop
    execute format('update greenloop_private.%I set %I=md5(pg_get_functiondef(to_regprocedure(%I))) where to_regprocedure(%I)=any($1)',
      seal.table_name,seal.hash_col,seal.id_col,seal.id_col) using changed;
  end loop;
end;
$reports$;

-- Retain old results for history, while old clients cannot record a new result or release B-DEPT stock.
do $$
declare routine regprocedure;
begin
  for routine in select oid::regprocedure from pg_proc where pronamespace='public'::regnamespace
    and proname in ('record_b_dept_result_v1','record_b_dept_result_v2','record_frame_department_result',
      'record_frame_department_result_v2','record_frame_department_result_v3','complete_frame_to_ready_stock',
      'complete_frame_to_ready_stock_with_grade','complete_frame_to_ready_stock_with_grade_v2')
  loop
    execute format('revoke execute on function %s from public,anon,authenticated',routine);
  end loop;
end;
$$;

create or replace function public.get_bdept_final_qc_routing_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $$
  select case when (select count(*)=4 and bool_and(
    has_function_privilege('authenticated',api,'execute') and not has_function_privilege('anon',api,'execute'))
    from unnest(array['public.get_b_dept_completion_rows_v1()','public.complete_b_dept_to_final_qc_v1(jsonb,uuid)',
      'public.receive_final_qc_routing_rows_v1(text[])',
      'public.save_final_qc_route_v1(uuid,text,text,text,smallint,boolean,uuid,uuid,jsonb,text)']) x(api))
    and exists(select 1 from pg_class where oid='greenloop_private.bdept_completion_receipts'::regclass and relrowsecurity)
    and not has_table_privilege('authenticated','greenloop_private.bdept_completion_receipts','SELECT,INSERT,UPDATE,DELETE')
    and not exists (select 1 from pg_proc p where p.pronamespace='public'::regnamespace
      and p.proname in ('record_b_dept_result_v1','record_b_dept_result_v2','record_frame_department_result',
        'record_frame_department_result_v2','record_frame_department_result_v3','complete_frame_to_ready_stock',
        'complete_frame_to_ready_stock_with_grade','complete_frame_to_ready_stock_with_grade_v2')
      and has_function_privilege('authenticated',p.oid,'execute'))
    then '20261206-bdept-final-qc-routing-1' end;
$$;
revoke all on function public.get_bdept_final_qc_routing_version() from public,anon,authenticated;
grant execute on function public.get_bdept_final_qc_routing_version() to anon,authenticated;
do $verify$
begin
  if public.get_bdept_final_qc_routing_version() is distinct from '20261206-bdept-final-qc-routing-1' then
    raise exception 'B-DEPT and Final QC routing verification failed. No changes installed.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_bdept_final_qc_routing_version() as installed_bdept_final_qc_routing_version;
