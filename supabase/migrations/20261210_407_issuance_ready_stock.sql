-- Transfer a saved no-work inspection to the existing direct Ready Stock ledger.
begin;
set local lock_timeout = '5s';

create or replace function greenloop_private.issue_saved_qc_to_ready(
  p_job_id uuid, p_revision text, p_technician_roster_id uuid, p_request_id uuid
) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
as $ready$
declare
  actor uuid := auth.uid();
  fingerprint text := md5(jsonb_build_array('issuance_ready_stock',p_job_id,p_revision)::text);
  prior greenloop_private.qc_direct_ready%rowtype;
  saved greenloop_private.qc_saved_issuance%rowtype;
  job public.jobs%rowtype;
  phone public.devices%rowtype;
  grade text;
  target_location uuid;
  result jsonb;
begin
  -- The protected Issuance API supplies the same entry permission and workflow locks.
  if p_job_id is null or p_revision is null or p_request_id is null or p_technician_roster_id is not null then
    raise exception 'Load a saved inspection and transfer to Ready Stock without a technician.' using errcode='22023';
  end if;
  select * into prior from greenloop_private.qc_direct_ready
    where job_id=p_job_id or request_id=p_request_id for update;
  if found then
    if prior.job_id=p_job_id and prior.request_id=p_request_id
       and prior.payload_hash=fingerprint and prior.actor_id=actor then
      return prior.response||jsonb_build_object('replayed',true);
    end if;
    raise exception 'This phone or transfer request is already recorded. Reload its current stage.' using errcode='22023';
  end if;

  select * into saved from greenloop_private.qc_saved_issuance where job_id=p_job_id for update;
  select * into job from public.jobs where id=p_job_id and deleted_at is null for update;
  select * into phone from public.devices where id=job.device_id and deleted_at is null for update;
  if job.id is null or phone.id is null or job.current_status<>'initial_qc_pending'
     or saved.state is distinct from 'awaiting_issuance' or saved.device_id is distinct from phone.id then
    raise exception 'This phone is no longer awaiting Issuance.' using errcode='22023';
  end if;
  if job.id is distinct from (
    select j.id from public.jobs j where j.device_id=phone.id and j.deleted_at is null
    order by j.received_at desc nulls last,j.created_at desc,j.id limit 1
  ) then
    raise exception 'This phone has a newer workflow. Reload its current stage.' using errcode='22023';
  end if;
  if not greenloop_private.company_job_available(job.id) or exists (
    select 1 from public.supplier_returns r where r.archived_at is null
      and r.status in ('requested','approved','returned')
      and (r.job_id=job.id or (r.job_id is null and r.device_id=phone.id))
  ) then
    raise exception 'This phone is outside company stock or has an active supplier return.' using errcode='22023';
  end if;
  if job.ownership_type is distinct from 'company_owned' then
    raise exception 'Direct Ready Stock is available for company-owned stock. Use the normal repair workflow for this phone.' using errcode='22023';
  end if;

  perform 1 from public.initial_qc_inspections where id=saved.inspection_id and job_id=job.id for update;
  if not found then raise exception 'Reload the saved Initial QC inspection.' using errcode='22023'; end if;
  perform 1 from public.initial_qc_part_requirements where inspection_id=saved.inspection_id for update;
  perform 1 from public.initial_qc_findings where inspection_id=saved.inspection_id for update;
  if p_revision is distinct from greenloop_private.qcis_revision(job.id) then
    raise exception 'The saved inspection changed. Reload this phone before transferring it.' using errcode='40001';
  end if;
  if exists(select 1 from public.initial_qc_part_requirements
        where inspection_id=saved.inspection_id and status not in ('not_required','cancelled'))
     or exists(select 1 from public.initial_qc_findings where inspection_id=saved.inspection_id and issue_found) then
    raise exception 'Direct Ready Stock requires a saved inspection with no parts or services needed. Review this phone first.' using errcode='22023';
  end if;
  if exists(select 1 from public.job_work_orders w where w.job_id=job.id
       and w.id is distinct from greenloop_private.bdept_return_order(job.id))
     or exists(select 1 from public.job_work_orders w join public.job_work_order_steps s on s.work_order_id=w.id
       where w.job_id=job.id and s.step_status='in_progress') then
    raise exception 'This phone already has active or incompatible workshop history. Review its current workflow.' using errcode='22023';
  end if;
  grade := nullif(upper(btrim(phone.gc_grade)),'');
  if grade is null or grade='D' or not greenloop_private.qc_grade_allowed('gc_grade',grade) then
    raise exception 'Choose a saved, non-D GL Grade before sending directly to Ready Stock.' using errcode='22023';
  end if;
  if not coalesce(phone.battery_health_unavailable,false)
     and (phone.battery_health is null or phone.battery_health not between 1 and 100) then
    raise exception 'Battery Health must be recorded before Direct Ready Stock.' using errcode='22023';
  end if;
  select id into target_location from public.locations where location_code='PRODUCTION' and is_active;
  if target_location is null then raise exception 'Ready Stock location is not configured.'; end if;

  result := jsonb_build_object('issued',true,'destination','ready_stock','job_id',job.id,
    'inspection_id',saved.inspection_id,'final_grade',grade,'battery_health',phone.battery_health);
  perform greenloop_private.begin_capability('issue_initial_qc_inspection_v1',jsonb_build_object('p_job_id',job.id));
  begin
    perform public.greenloop_require_entry(array['qc_issuance']::text[]);
    insert into greenloop_private.qc_direct_ready(job_id,device_id,inspection_id,request_id,payload_hash,
      final_grade,battery_health,battery_health_unavailable,actor_id,response)
    values(job.id,phone.id,saved.inspection_id,p_request_id,fingerprint,grade,phone.battery_health,
      coalesce(phone.battery_health_unavailable,false),actor,result);
    update public.jobs set current_status='production_pending',current_location_id=target_location where id=job.id;
    update public.devices set current_status='production_pending',current_location_id=target_location where id=phone.id;
    update greenloop_private.qc_saved_issuance
      set state='issued',issued_at=now(),issued_by=actor,destination='ready_stock',issue_request_id=p_request_id
      where job_id=job.id;
    update greenloop_private.bdept_qc_returns set finished_at=now() where job_id=job.id and finished_at is null;
    -- Keep the canonical movement that the production report matches to the outcome timestamp.
    insert into public.device_location_history(device_id,job_id,from_location_id,to_location_id,movement_reason,moved_by)
    values(phone.id,job.id,job.current_location_id,target_location,'Initial QC - no work required - directly to Ready Stock',actor);
    insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
    values(phone.id,job.id,'initial_qc_issued','Lab & Glass Issuance - transferred to Ready Stock',
      result||jsonb_build_object('source','Lab & Glass Issuance','next_status','production_pending',
        'final_battery_health',phone.battery_health,'no_work',true),actor);
  exception when others then
    perform greenloop_private.end_capability();
    raise;
  end;
  perform greenloop_private.end_capability();
  return result;
end;
$ready$;
revoke all on function greenloop_private.issue_saved_qc_to_ready(uuid,text,uuid,uuid)
  from public,anon,authenticated;

do $patch$
declare
  api constant regprocedure := 'public.issue_initial_qc_inspection_v1(uuid,text,text,uuid,uuid)'::regprocedure;
  needle constant text := 'if dest not in(''lab_glass'',''b_dept'')then';
  branch constant text := 'if dest=''ready_stock'' then return greenloop_private.issue_saved_qc_to_ready(p_job_id,p_revision,p_technician_roster_id,p_request_id); end if;';
  saved greenloop_private.office_routines%rowtype;
  impl regprocedure;
  body text;
  before_hash text;
  after_hash text;
  stamp record;
begin
  select * into strict saved from greenloop_private.office_routines where to_regprocedure(identity)=api;
  impl:=to_regprocedure(saved.implementation);
  body:=pg_get_functiondef(impl);
  before_hash:=md5(body);
  if before_hash is null or saved.original_hash is distinct from before_hash
     or saved.wrapped_hash is distinct from md5(pg_get_functiondef(api))
     or position('greenloop_private.qcia_require(true)' in body)=0
     or position('pg_advisory_xact_lock(19920261026)' in body)=0 then
    raise exception 'The current Issuance route failed integrity verification.';
  end if;
  if position(branch in body)>0 then return; end if;
  if (length(body)-length(replace(body,needle,'')))<>length(needle) then
    raise exception 'The current Issuance destination boundary differs.';
  end if;
  execute replace(body,needle,branch||chr(10)||' '||needle);
  after_hash:=md5(pg_get_functiondef(impl));
  update greenloop_private.office_routines set original_hash=after_hash
    where to_regprocedure(implementation)=impl and original_hash=before_hash;
  update greenloop_private.capability_routines set original_hash=after_hash
    where to_regprocedure(implementation)=impl and original_hash=before_hash;
  for stamp in
    select c.table_name,c.column_name hash_column,i.column_name identity_column
    from information_schema.columns c join information_schema.columns i using(table_schema,table_name)
    where c.table_schema='greenloop_private' and c.table_name like '%installation'
      and c.column_name in ('hash','definition_hash') and c.data_type='text'
      and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
  loop
    execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
      stamp.table_name,stamp.hash_column,stamp.identity_column,stamp.hash_column)
      using after_hash,impl,before_hash;
  end loop;
end;
$patch$;

create or replace function public.get_issuance_ready_stock_version()
returns text language sql stable security definer set search_path=pg_catalog,public
as $version$
  select case when exists (
    select 1 from greenloop_private.office_routines o
    where to_regprocedure(o.identity)='public.issue_initial_qc_inspection_v1(uuid,text,text,uuid,uuid)'::regprocedure
      and o.wrapped_hash=md5(pg_get_functiondef(to_regprocedure(o.identity)))
      and o.original_hash=md5(pg_get_functiondef(to_regprocedure(o.implementation)))
      and position('return greenloop_private.issue_saved_qc_to_ready('
        in pg_get_functiondef(to_regprocedure(o.implementation)))>0
  )
  and not has_function_privilege('anon','greenloop_private.issue_saved_qc_to_ready(uuid,text,uuid,uuid)','execute')
  and not has_function_privilege('authenticated','greenloop_private.issue_saved_qc_to_ready(uuid,text,uuid,uuid)','execute')
  then '20261210-issuance-ready-stock-1' end;
$version$;
revoke all on function public.get_issuance_ready_stock_version() from public,anon,authenticated;
grant execute on function public.get_issuance_ready_stock_version() to anon,authenticated;

do $verify$
begin
  if public.get_issuance_ready_stock_version() is distinct from '20261210-issuance-ready-stock-1' then
    raise exception 'Issuance Ready Stock failed installation verification.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_issuance_ready_stock_version() as installed_issuance_ready_stock_version;
