-- Suspend technician custody while the same saved Parts order remains active.
begin;
set local lock_timeout = '5s';

create table if not exists greenloop_private.lab_parts_holds (
  id uuid primary key,
  step_id uuid not null,
  job_id uuid not null,
  device_id uuid not null,
  order_id uuid not null,
  intake_revision integer not null,
  technician_name text not null,
  roster_id uuid,
  technician_id uuid,
  assigned_at timestamptz not null,
  held_at timestamptz not null,
  held_by uuid not null,
  released_at timestamptz,
  released_by uuid,
  release_request_id uuid unique,
  release_revision integer,
  check ((released_at is null) = (released_by is null)
    and (released_at is null) = (release_request_id is null)
    and (released_at is null) = (release_revision is null)
    and (released_at is null or released_at >= held_at))
);
alter table greenloop_private.lab_parts_holds enable row level security;
revoke all on greenloop_private.lab_parts_holds from public,anon,authenticated;
create unique index if not exists lab_parts_hold_current_job_idx
  on greenloop_private.lab_parts_holds(job_id) where released_at is null;
create unique index if not exists lab_parts_hold_current_device_idx
  on greenloop_private.lab_parts_holds(device_id) where released_at is null;
create index if not exists lab_parts_hold_job_clock_idx
  on greenloop_private.lab_parts_holds(job_id,device_id,held_at);

create or replace function greenloop_private.lab_parts_hold_missing(p_order uuid)
returns jsonb language sql stable set search_path = pg_catalog as $fn$
  select coalesce(jsonb_agg(jsonb_build_object(
    'name',r.part_name,'quantity',r.quantity_requested-r.quantity_issued) order by r.part_name,r.id),'[]'::jsonb)
  from greenloop_private.parts_flow_requests m
  join public.job_part_requests r on r.id=m.request_id
  where m.order_id=p_order and r.status<>'cancelled' and r.quantity_requested>r.quantity_issued;
$fn$;
revoke all on function greenloop_private.lab_parts_hold_missing(uuid) from public,anon,authenticated;

create or replace function public.receive_lab_parts_hold_v1(p_step_id uuid,p_revision integer,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  actor uuid := auth.uid();
  job uuid;
  info record;
  previous greenloop_private.lab_parts_holds%rowtype;
  clock jsonb;
  stamp timestamptz;
begin
  perform greenloop_private.pf_cap('lab_glass','entry');
  if actor is null or p_request_id is null or p_revision is null then
    raise exception 'Refresh the phone before confirming receipt.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select * into previous from greenloop_private.lab_parts_holds where id=p_request_id;
  if found then
    if previous.held_by=actor and previous.step_id=p_step_id and previous.intake_revision=p_revision then
      return jsonb_build_object('held',true,'hold_id',previous.id);
    end if;
    raise exception 'This receipt belongs to a different action.' using errcode='40001';
  end if;
  job := greenloop_private.pf_step(p_step_id);
  select o.id order_id,j.device_id,s.assigned_at,s.assigned_technician_roster_id roster_id,
    s.assigned_technician_id technician_id,
    coalesce(nullif(btrim(s.assigned_technician_name),''),t.full_name) technician_name
  into info
  from public.job_work_order_steps s
  join public.job_work_orders w on w.id=s.work_order_id and w.status<>'cancelled'
  join public.jobs j on j.id=w.job_id and j.id=job and j.device_id=w.device_id
  join public.devices d on d.id=j.device_id and d.deleted_at is null
  join greenloop_private.parts_flow_orders o on o.job_id=j.id and o.device_id=d.id and o.step_id=s.id
    and o.revision=p_revision and o.completed_at is null and o.cycle=greenloop_private.pf_cycle(job)
  left join public.technician_roster t on t.id=s.assigned_technician_roster_id
  where s.id=p_step_id and greenloop_private.company_job_available(job)
    and not exists (select 1 from greenloop_private.lab_parts_holds h where h.device_id=d.id and h.released_at is null)
    and not exists (select 1 from public.jobs newer where newer.device_id=d.id and newer.deleted_at is null
      and newer.id<>j.id and (coalesce(newer.received_at,'-infinity'),newer.created_at,newer.id)>
                             (coalesce(j.received_at,'-infinity'),j.created_at,j.id))
  for update of o;
  stamp := clock_timestamp();
  clock := greenloop_private.lab_assignment_clock(p_step_id,stamp);
  if info.order_id is null or info.assigned_at is null or info.technician_name is null
    or clock->>'running' is distinct from 'true' or clock->>'receipt_id' is not null
    or greenloop_private.lab_parts_hold_missing(info.order_id)='[]'::jsonb then
    raise exception 'Receive a currently assigned phone with unissued parts. Refresh its Parts order first.' using errcode='40001';
  end if;

  -- Pending steps remain linked to Parts. Lab completion requires in_progress.
  update public.job_work_order_steps set step_status='pending' where id=p_step_id;
  insert into greenloop_private.lab_parts_holds(id,step_id,job_id,device_id,order_id,intake_revision,
    technician_name,roster_id,technician_id,assigned_at,held_at,held_by)
  values(p_request_id,p_step_id,job,info.device_id,info.order_id,p_revision,
    info.technician_name,info.roster_id,info.technician_id,info.assigned_at,stamp,actor);
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id,created_at)
  values(info.device_id,job,'lab_parts_hold_received','Received into Pending for Parts',
    jsonb_build_object('hold_id',p_request_id,'technician',info.technician_name,
      'missing_parts',greenloop_private.lab_parts_hold_missing(info.order_id)),actor,stamp);
  return jsonb_build_object('held',true,'hold_id',p_request_id);
end;
$fn$;

create or replace function public.issue_back_lab_parts_hold_v1(p_hold_id uuid,p_revision integer,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $fn$
declare
  actor uuid := auth.uid();
  hold greenloop_private.lab_parts_holds%rowtype;
  stamp timestamptz;
begin
  perform greenloop_private.pf_cap('lab_glass','entry');
  if actor is null or p_request_id is null or p_revision is null then
    raise exception 'Refresh the phone before confirming handover.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(20420261026);
  perform pg_advisory_xact_lock(19920261026);
  select * into hold from greenloop_private.lab_parts_holds where id=p_hold_id for update;
  if hold.id is null then raise exception 'Pending phone not found.' using errcode='40001'; end if;
  if hold.released_at is not null then
    if hold.release_request_id=p_request_id and hold.released_by=actor and hold.release_revision=p_revision then
      return jsonb_build_object('issued',true,'hold_id',hold.id,'technician',hold.technician_name);
    end if;
    raise exception 'This phone was already issued back.' using errcode='40001';
  end if;

  perform 1 from public.job_work_order_steps s
  join public.job_work_orders w on w.id=s.work_order_id and w.job_id=hold.job_id and w.status<>'cancelled'
  join public.jobs j on j.id=w.job_id and j.device_id=hold.device_id and j.deleted_at is null
  join public.devices d on d.id=j.device_id and d.deleted_at is null
  join greenloop_private.parts_flow_orders o on o.id=hold.order_id and o.job_id=j.id and o.step_id=s.id
  where s.id=hold.step_id and s.department in ('laboratory','glass') and s.step_status='pending'
    and j.current_status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress')
    and s.assigned_at=hold.assigned_at and s.assigned_technician_roster_id is not distinct from hold.roster_id
    and s.assigned_technician_id is not distinct from hold.technician_id
    and (nullif(btrim(s.assigned_technician_name),'') is null or btrim(s.assigned_technician_name)=hold.technician_name)
    and o.completed_at is null and o.revision=p_revision and o.cycle=greenloop_private.pf_cycle(j.id)
    and greenloop_private.company_job_available(j.id)
    and (hold.roster_id is null or exists (select 1 from public.technician_roster t where t.id=hold.roster_id and t.is_active))
  for update of s,j,o;
  if not found then
    raise exception 'The Parts order or technician assignment changed. Refresh Pending for Parts.' using errcode='40001';
  end if;
  if greenloop_private.lab_parts_hold_missing(hold.order_id)<>'[]'::jsonb or exists (
    select 1 from greenloop_private.parts_flow_returns r where r.order_id=hold.order_id and r.status='pending'
  ) then
    raise exception 'Issue the missing parts and review any pending part returns before handover.' using errcode='40001';
  end if;

  stamp := clock_timestamp();
  update greenloop_private.lab_parts_holds set released_at=stamp,released_by=actor,
    release_request_id=p_request_id,release_revision=p_revision where id=hold.id;
  update public.job_work_order_steps set step_status='in_progress' where id=hold.step_id;
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id,created_at)
  values(hold.device_id,hold.job_id,'lab_parts_hold_issued','Issued from Pending for Parts to Lab & Glass',
    jsonb_build_object('hold_id',hold.id,'technician',hold.technician_name),actor,stamp);
  return jsonb_build_object('issued',true,'hold_id',hold.id,'technician',hold.technician_name);
end;
$fn$;

create or replace function public.get_lab_parts_holds_v1(p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = pg_catalog as $fn$
declare result jsonb;
begin
  perform greenloop_private.pf_cap('lab_glass','view');
  if p_offset is null or p_offset<0 or p_offset%50<>0 then
    raise exception 'Choose a valid Pending for Parts page.' using errcode='22023';
  end if;
  with active as materialized (
    select h.id,h.held_at,h.technician_name,h.order_id,h.roster_id,d.imei_1 imei,d.model,d.storage_gb,
      j.receiving_batch_id,j.supplier_id,o.revision
    from greenloop_private.lab_parts_holds h
    join public.jobs j on j.id=h.job_id and j.device_id=h.device_id and j.deleted_at is null
    join public.devices d on d.id=h.device_id and d.deleted_at is null
    join greenloop_private.parts_flow_orders o on o.id=h.order_id and o.completed_at is null
    where h.released_at is null
  ), page as materialized (
    select * from active order by held_at,id offset p_offset limit 50
  ), receipts as materialized (
    select * from greenloop_private.sc_receipts() where parent_batch_id is null
  ), details as (
    select p.id,p.imei,p.model,p.storage_gb,p.technician_name,p.held_at,p.revision,
      coalesce(r.supplier_code,s.supplier_code) supplier_code,r.supplier_name,
      r.batch_number,r.received_quantity,missing.parts missing_parts,
      exists(select 1 from greenloop_private.parts_flow_returns x where x.order_id=p.order_id and x.status='pending') return_pending,
      p.roster_id is null or exists(select 1 from public.technician_roster t where t.id=p.roster_id and t.is_active) technician_active
    from page p
    left join lateral (
      select r.* from receipts r where p.receiving_batch_id=any(r.descendant_ids) order by r.batch_id limit 1
    ) r on true
    left join public.suppliers s on s.id=p.supplier_id
    cross join lateral (select greenloop_private.lab_parts_hold_missing(p.order_id) parts) missing
  )
  select jsonb_build_object('offset',p_offset,'total',(select count(*) from active),'as_of',statement_timestamp(),
    'rows',coalesce((select jsonb_agg(to_jsonb(d) order by d.held_at,d.id) from details d),'[]'::jsonb))
  into result;
  return result;
end;
$fn$;

-- Protect a held phone from stale or alternate workflow actions. Parts can
-- still issue quantities, review returns and save order metadata.
create or replace function greenloop_private.guard_lab_parts_hold()
returns trigger language plpgsql security definer set search_path = pg_catalog as $fn$
declare held boolean;
begin
  if tg_table_name='jobs' then
    if tg_op='UPDATE' and new.current_status is not distinct from old.current_status
      and new.current_location_id is not distinct from old.current_location_id
      and new.deleted_at is not distinct from old.deleted_at and new.device_id is not distinct from old.device_id then return new; end if;
    select exists(select 1 from greenloop_private.lab_parts_holds where job_id=old.id and released_at is null) into held;
  elsif tg_table_name='devices' then
    if tg_op='UPDATE' and new.current_status is not distinct from old.current_status
      and new.current_location_id is not distinct from old.current_location_id
      and new.deleted_at is not distinct from old.deleted_at then return new; end if;
    select exists(select 1 from greenloop_private.lab_parts_holds where device_id=old.id and released_at is null) into held;
  elsif tg_table_name='chaman_lines' then
    if new.phase='company' or new.voided_at is not null then return new; end if;
    select exists(select 1 from greenloop_private.lab_parts_holds where device_id=new.device_id and released_at is null) into held;
  else
    if tg_op='UPDATE' and new.step_status is not distinct from old.step_status
      and new.assigned_at is not distinct from old.assigned_at
      and new.assigned_technician_roster_id is not distinct from old.assigned_technician_roster_id
      and new.assigned_technician_id is not distinct from old.assigned_technician_id
      and new.assigned_technician_name is not distinct from old.assigned_technician_name
      and new.work_order_id is not distinct from old.work_order_id
      and new.department is not distinct from old.department then return new; end if;
    select exists(select 1 from greenloop_private.lab_parts_holds where step_id=old.id and released_at is null) into held;
  end if;
  if held then raise exception 'This phone is in Pending for Parts. Issue it back to Lab & Glass first.' using errcode='55000'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$fn$;
revoke all on function greenloop_private.guard_lab_parts_hold() from public,anon,authenticated;

drop trigger if exists lab_parts_hold_job_guard on public.jobs;
create trigger lab_parts_hold_job_guard before update of current_status,current_location_id,deleted_at,device_id or delete
  on public.jobs for each row execute function greenloop_private.guard_lab_parts_hold();
drop trigger if exists lab_parts_hold_device_guard on public.devices;
create trigger lab_parts_hold_device_guard before update of current_status,current_location_id,deleted_at or delete
  on public.devices for each row execute function greenloop_private.guard_lab_parts_hold();
drop trigger if exists lab_parts_hold_step_guard on public.job_work_order_steps;
create trigger lab_parts_hold_step_guard before update of step_status,assigned_at,assigned_technician_roster_id,
  assigned_technician_id,assigned_technician_name,work_order_id,department or delete
  on public.job_work_order_steps for each row execute function greenloop_private.guard_lab_parts_hold();
drop trigger if exists lab_parts_hold_chaman_guard on greenloop_private.chaman_lines;
create trigger lab_parts_hold_chaman_guard before insert or update of phase,voided_at,device_id
  on greenloop_private.chaman_lines for each row execute function greenloop_private.guard_lab_parts_hold();

create or replace function greenloop_private.lab_parts_hold_work_seconds(p_job uuid,p_start timestamptz,p_end timestamptz)
returns numeric language sql stable set search_path = pg_catalog as $fn$
  select coalesce(sum(greenloop_private.tv_work_seconds(greatest(p_start,h.held_at),least(p_end,h.released_at))),0)
  from greenloop_private.lab_parts_holds h
  where h.job_id=p_job and h.held_at<p_end and coalesce(h.released_at,p_end)>p_start;
$fn$;
revoke all on function greenloop_private.lab_parts_hold_work_seconds(uuid,timestamptz,timestamptz) from public,anon,authenticated;

create or replace function greenloop_private.check_parts_hold_order_step(p_order uuid,p_step uuid)
returns void language plpgsql security definer set search_path = pg_catalog as $fn$
begin
  if exists(select 1 from greenloop_private.lab_parts_holds h
    join public.job_work_order_steps s on s.id=h.step_id and s.step_status='pending'
    where h.order_id=p_order and h.step_id=p_step and h.released_at is null
      and greenloop_private.company_job_available(h.job_id)) then
    return;
  end if;
  perform greenloop_private.pf_step(p_step);
end;
$fn$;
revoke all on function greenloop_private.check_parts_hold_order_step(uuid,uuid) from public,anon,authenticated;

do $patch$
declare
  sig constant regprocedure := 'greenloop_private.lab_assignment_clock(uuid,timestamptz)'::regprocedure;
  overdue constant regprocedure := 'greenloop_private.loc_rows()'::regprocedure;
  damage constant regprocedure := 'public.set_parts_request_damage_v1(uuid,integer,uuid,boolean,text,uuid)'::regprocedure;
  body text;
  previous_hash text;
  next_hash text;
begin
  if public.get_lab_assignment_clock_version() is distinct from '20261216-lab-assignment-clock-1' then
    raise exception 'Install the verified Lab Assignment Clock update first.';
  end if;
  body := replace(pg_get_functiondef(sig),chr(13),'');
  if strpos(body,'-- lab-parts-hold-clock')=0 then
    if (select count(*) from regexp_matches(body,$match$\),\s*pending\s+as\s+\($match$,'g'))<>1 then
      raise exception 'The Lab Assignment Clock definition has changed.';
    end if;
    execute regexp_replace(body,$match$\),\s*pending\s+as\s+\($match$,$new$
    union all
    -- lab-parts-hold-clock
    select h.held_at,h.released_at from greenloop_private.lab_parts_holds h
    join assignment a on a.job_id=h.job_id and a.device_id=h.device_id
    where h.step_id=p_step and h.held_at<=p_at
  ), pending as ($new$);
  end if;

  body := replace(pg_get_functiondef(overdue),chr(13),'');
  if strpos(body,'-- lab-parts-hold-overdue')=0 then
    previous_hash := md5(pg_get_functiondef(overdue));
    if not exists(select 1 from greenloop_private.lab_overdue_card_installation
        where to_regprocedure(identity)=overdue and hash=previous_hash)
      and not exists(select 1 from greenloop_private.background_read_installation
        where to_regprocedure(identity)=overdue and hash=previous_hash) then
      raise exception 'The Lab Overdue reader could not be verified.';
    end if;
    if (select count(*) from regexp_matches(body,$match$where\s+st\.ongoing\s+and$match$,'g'))<>1 then
      raise exception 'The Lab Overdue queue definition has changed.';
    end if;
    body := regexp_replace(body,
      $match$greenloop_private\.tv_work_seconds\(\s*st\.entered_at\s*,\s*now\(\)\s*\)$match$,
      $new$(greenloop_private.tv_work_seconds(st.entered_at,now()) -
        greenloop_private.lab_parts_hold_work_seconds(st.job_id,st.entered_at,now()))$new$,'g');
    if strpos(body,'greenloop_private.lab_parts_hold_work_seconds(st.job_id')=0 then
      raise exception 'The Lab Overdue age calculation could not be verified.';
    end if;
    execute regexp_replace(body,$match$where\s+st\.ongoing\s+and$match$,$new$where st.ongoing
      -- lab-parts-hold-overdue
      and not exists(select 1 from greenloop_private.lab_parts_holds h where h.job_id=st.job_id and h.device_id=st.device_id and h.released_at is null)
      and$new$);
    next_hash := md5(pg_get_functiondef(overdue));
    update greenloop_private.lab_overdue_card_installation set hash=next_hash where to_regprocedure(identity)=overdue;
    update greenloop_private.background_read_installation set hash=next_hash where to_regprocedure(identity)=overdue;
  end if;

  body := replace(pg_get_functiondef(damage),chr(13),'');
  if strpos(body,'greenloop_private.check_parts_hold_order_step')=0 then
    previous_hash := md5(pg_get_functiondef(damage));
    if not exists(select 1 from greenloop_private.parts_damage_installation
      where to_regprocedure(identity)=damage and hash=previous_hash)
      or (select count(*) from regexp_matches(body,$match$perform\s+greenloop_private\.pf_step\(\s*o\.step_id\s*\)$match$,'g'))<>1 then
      raise exception 'The Parts damage action could not be verified.';
    end if;
    execute regexp_replace(body,$match$perform\s+greenloop_private\.pf_step\(\s*o\.step_id\s*\)$match$,
      'perform greenloop_private.check_parts_hold_order_step(o.id,o.step_id)');
    update greenloop_private.parts_damage_installation set hash=md5(pg_get_functiondef(damage))
    where to_regprocedure(identity)=damage and hash=previous_hash;
  end if;
end;
$patch$;

revoke all on function public.get_lab_parts_holds_v1(integer), public.receive_lab_parts_hold_v1(uuid,integer,uuid),
  public.issue_back_lab_parts_hold_v1(uuid,integer,uuid) from public,anon,authenticated;
grant execute on function public.get_lab_parts_holds_v1(integer), public.receive_lab_parts_hold_v1(uuid,integer,uuid),
  public.issue_back_lab_parts_hold_v1(uuid,integer,uuid) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_lab_parts_holds_v1','{"page":"lab_glass","capability":"view","read":true}'),
  ('receive_lab_parts_hold_v1','{"page":"lab_glass","capability":"entry"}'),
  ('issue_back_lab_parts_hold_v1','{"page":"lab_glass","capability":"entry"}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_lab_parts_hold_version()
returns text language sql stable security definer set search_path = pg_catalog as $fn$
  select case when
    (select relrowsecurity from pg_class where oid='greenloop_private.lab_parts_holds'::regclass)
    and not has_table_privilege('authenticated','greenloop_private.lab_parts_holds','SELECT')
    and strpos(pg_get_functiondef('greenloop_private.lab_assignment_clock(uuid,timestamptz)'::regprocedure),'-- lab-parts-hold-clock')>0
    and strpos(pg_get_functiondef('greenloop_private.loc_rows()'::regprocedure),'-- lab-parts-hold-overdue')>0
    and (select count(*)=4 from pg_trigger where tgfoid='greenloop_private.guard_lab_parts_hold()'::regprocedure and tgenabled='O')
    and not exists(
      select 1 from unnest(array['public.get_lab_parts_holds_v1(integer)','public.receive_lab_parts_hold_v1(uuid,integer,uuid)',
        'public.issue_back_lab_parts_hold_v1(uuid,integer,uuid)']) signature
      where has_function_privilege('anon',signature,'EXECUTE') or not has_function_privilege('authenticated',signature,'EXECUTE')
    )
  then '20261217-lab-parts-hold-1' end;
$fn$;
revoke all on function public.get_lab_parts_hold_version() from public,anon,authenticated;
grant execute on function public.get_lab_parts_hold_version() to anon,authenticated;
do $verify$
begin
  if public.get_lab_parts_hold_version() is distinct from '20261217-lab-parts-hold-1' then
    raise exception 'Pending for Parts installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_lab_parts_hold_version() as installed_lab_parts_hold_version;
