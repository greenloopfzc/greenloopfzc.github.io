-- Add verified stock intake and Parts hold/release history to Handover Reports.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog;

do $preflight$
declare old_marker regprocedure := to_regprocedure('public.get_stock_intake_parts_version()');
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.stock_intake_parts.438',0));
  if public.get_stock_movements_version() is distinct from '20261221-stock-movements-1'
    or public.get_lab_parts_hold_version() is distinct from '20261217-lab-parts-hold-1' then
    raise exception 'Verify the existing Stock Movements and Pending for Parts installations first.';
  end if;
  if (select hash from greenloop_private.page_capability_installation where identity='rules') is distinct from
    (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r) then
    raise exception 'Existing RPC permission rules could not be verified.';
  end if;
  if old_marker is not null then
    if to_regclass('greenloop_private.stock_intake_parts_installation') is null then
      raise exception 'Existing Stock Intake and Parts installation is incomplete.';
    end if;
    if exists(select 1 from greenloop_private.stock_intake_parts_installation
      where to_regprocedure(identity) is null or hash is distinct from md5(pg_get_functiondef(to_regprocedure(identity))))
      or (select count(*) from greenloop_private.stock_intake_parts_installation)<>3 then
      raise exception 'Existing Stock Intake and Parts installation differs.';
    end if;
    if public.get_stock_intake_parts_version() is distinct from '20261221-stock-intake-parts-1' then
      raise exception 'Existing Stock Intake and Parts permissions/integrity differ.';
    end if;
  elsif to_regprocedure('public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)') is not null
    or to_regprocedure('greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)') is not null
    or to_regclass('greenloop_private.stock_intake_parts_installation') is not null then
    raise exception 'Unexpected partial Stock Intake and Parts installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name='get_stock_movements_v2'
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Stock Intake and Parts permission mapping differs.';
  end if;
end;
$preflight$;

create or replace function greenloop_private.stock_intake_parts_facts(
  p_from timestamptz, p_until timestamptz, p_as_of timestamptz
) returns table(id text,device_id uuid,occurred_at timestamptz,kind text,actor_id uuid,
  reference text,saved_imei text,prior_imei text,stage_device uuid,stage_at timestamptz,stage_side text)
language sql stable set search_path=pg_catalog as $facts$
  with intake_jobs as (
    select e.job_id,e.device_id from public.device_events e
    where e.event_type='stock_batch_imei_received' and e.created_at>=p_from and e.created_at<p_until
    union
    select h.job_id,h.device_id from public.device_location_history h
    join public.locations dst on dst.id=h.to_location_id and dst.location_code in ('RECEIVING','INITIAL-QC')
    where h.movement_reason in ('Stock batch IMEI received','Stock batch IMEI received as new job')
      and h.moved_at>=p_from and h.moved_at<p_until
  ), received as (
    select j.id,j.device_id,b.batch_number,b.planned_quantity,
      coalesce(e.created_at,m.moved_at) received_at,
      case when e.created_at is not null then e.actor_id else m.moved_by end receiver
    from intake_jobs i
    join public.jobs j on j.id=i.job_id and j.device_id=i.device_id
    join public.receiving_batches b on b.id=j.receiving_batch_id
    left join lateral (
      select e.created_at,e.actor_id from public.device_events e
      where e.job_id=j.id and e.device_id=j.device_id and e.event_type='stock_batch_imei_received'
        and e.created_at<=p_as_of
      order by e.created_at,e.id limit 1
    ) e on true
    left join lateral (
      select h.moved_at,h.moved_by from public.device_location_history h
      join public.locations dst on dst.id=h.to_location_id and dst.location_code in ('RECEIVING','INITIAL-QC')
      where e.created_at is null and h.job_id=j.id and h.device_id=j.device_id and h.moved_at<=p_as_of
        and h.movement_reason in ('Stock batch IMEI received','Stock batch IMEI received as new job')
      order by h.moved_at,h.id limit 1
    ) m on true
    where j.ownership_type='company_owned' and j.job_type='company_refurbishment'
      and not exists(select 1 from greenloop_private.srp_phone_links l where l.replacement_job_id=j.id)
      and not exists(select 1 from greenloop_private.srp_receipts r where r.replacement_batch_id=b.id)
      and not exists(select 1 from public.device_events classified
        where classified.job_id=j.id and classified.device_id=j.device_id and classified.created_at<=p_as_of
          and classified.event_type in ('replacement_received','customer_rma_received','opening_stock_marked_rma'))
  )
  select 'intake:'||r.id,r.device_id,r.received_at,'new_stock_initial',r.receiver,
    case when r.batch_number is not null and r.planned_quantity is not null
      then r.batch_number||'-('||r.planned_quantity||')' end,
    null::text,null::text,null::uuid,r.received_at,'recorded'
  from received r where r.received_at>=p_from and r.received_at<p_until
  union all
  -- The hold and its confirmed release are two facts on the same saved visit.
  -- Their device event mirrors and idempotent retries never count twice.
  select 'parts:'||h.id,h.device_id,v.occurred_at,v.kind,v.actor_id,
    null::text,null::text,null::text,null::uuid,v.occurred_at,'recorded'
  from greenloop_private.lab_parts_holds h
  join public.jobs j on j.id=h.job_id and j.device_id=h.device_id
  cross join lateral (values
    ('parts_hold',h.held_at,h.held_by),
    (case when h.release_request_id is not null and h.released_by is not null then 'parts_released' end,h.released_at,h.released_by)
  ) v(kind,occurred_at,actor_id)
  where v.kind is not null and v.occurred_at>=p_from and v.occurred_at<p_until;
$facts$;
revoke all on function greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz) from public,anon,authenticated;

-- Extend a copy of the sealed v1 reader. The v1 endpoint and its saved
-- installation receipt stay available to browsers which still have v1 open.
do $reader$
declare
  ddl text := replace(pg_get_functiondef(
    'public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure),
    chr(13)||chr(10),chr(10));
  patch record;
  hits integer;
begin
  for patch in select * from (values
    ('function name', $old$FUNCTION\s+public\s*\.\s*get_stock_movements_v1\s*\($old$,
      $new$FUNCTION public.get_stock_movements_v2($new$),
    ('response version', $old$'20261221-stock-movements-1'$old$,
      $new$'20261221-stock-movements-2'$new$),
    ('stock scopes', $old$'return_cancelled'\s*,\s*'replacement_received'\s*\];$old$,
      $new$'return_cancelled','replacement_received','new_stock_initial','parts_hold','parts_released'];$new$),
    ('reason scopes', $old$'parts_hold'\s*,\s*'parts_released'\s*,\s*'rework'\s*,\s*'transfer'\s*,\s*'other'\s*,\s*'multiple_changes'\s*\];$old$,
      $new$'rework','transfer','other','multiple_changes'];$new$),
    ('saved facts', $old$select\s+\*\s+from\s+return_facts\s+union\s+all\s+select\s+\*\s+from\s+replacement_facts$old$,
      $new$select * from return_facts union all select * from replacement_facts
    union all select * from greenloop_private.stock_intake_parts_facts(from_at,until_at,snapshot_at)$new$),
    ('source stage', $old$case\s+when\s+f\.kind\s*=\s*'return_cancelled'\s+then\s+'supplier_return'$old$,
      $new$case when f.kind='new_stock_initial' then 'new_stock'
        when f.kind='parts_hold' then 'laboratory'
        when f.kind='parts_released' then 'pending_for_parts'
        when f.kind='return_cancelled' then 'supplier_return'$new$),
    ('destination stage', $old$case\s+when\s+f\.stage_side\s*=\s*'pair'\s+then\s+received_stage\.department$old$,
      $new$case when f.kind='new_stock_initial' then 'initial_qc'
        when f.kind='parts_hold' then 'pending_for_parts'
        when f.kind='parts_released' then 'laboratory'
        when f.stage_side='pair' then received_stage.department$new$),
    ('balance causes', $old$\),\s*flow_sources\s+as\s*\(.*?\),\s*causes\s+as\s*\($old$,
      $new$), flow_sources as (
    select device_id,occurred_at,kind,reference,actor_id,from_stage,to_stage,
      case when kind in ('export_recheck','chaman_received','chaman_removed','return_cancelled',
        'replacement_received','new_stock_initial','parts_released') then 'in' else 'out' end direction
    from facts where kind in ('exported','reexported','export_recheck','stock_out','chaman_sent','chaman_received',
      'chaman_receive_undone','chaman_removed','return_requested','return_cancelled','replacement_received',
      'new_stock_initial','parts_hold','parts_released')
  ), causes as ($new$),
    ('intake balance scope', $old$and\s*\(c\.kind\s+not\s+in\s*\(\s*'parts_hold'\s*,\s*'parts_released'\s*\)\s+or\s+e\.department\s*=\s*'laboratory'\s*\)$old$,
      $new$and (c.kind not in ('parts_hold','parts_released') or e.department='laboratory')
      and (c.kind<>'new_stock_initial' or e.department='initial_qc')$new$)
  ) v(label,pattern,replacement)
  loop
    select count(*) into hits from regexp_matches(ddl,patch.pattern,'g');
    if hits<>1 then raise exception 'Reviewed Stock Movements boundary differs: % (% matches).',patch.label,hits; end if;
    ddl := regexp_replace(ddl,patch.pattern,patch.replacement);
    if strpos(ddl,patch.replacement)=0 then raise exception 'Could not verify Stock Movements fragment: %.',patch.label; end if;
  end loop;
  execute ddl;
end;
$reader$;

revoke all on function public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) from public,anon,authenticated;
grant execute on function public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_stock_movements_v2','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create table if not exists greenloop_private.stock_intake_parts_installation(identity text primary key,hash text not null);
alter table greenloop_private.stock_intake_parts_installation enable row level security;
revoke all on greenloop_private.stock_intake_parts_installation from public,anon,authenticated;

create or replace function public.get_stock_intake_parts_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    public.get_stock_movements_version()='20261221-stock-movements-1'
    and public.get_lab_parts_hold_version()='20261217-lab-parts-hold-1'
    and not has_function_privilege('anon','greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)','EXECUTE')
    and not has_function_privilege('authenticated','greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)','EXECUTE')
    and (select count(*) from greenloop_private.stock_intake_parts_installation)=3
    and not exists(select 1 from greenloop_private.stock_intake_parts_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
    and exists(select 1 from greenloop_private.stock_intake_parts_installation
      where identity='public.get_stock_movements_v2(timestamp without time zone,timestamp without time zone,text,integer,timestamp with time zone,text,text,text,text)')
    and exists(select 1 from greenloop_private.stock_intake_parts_installation where identity='public.get_stock_intake_parts_version()')
    and exists(select 1 from greenloop_private.stock_intake_parts_installation
      where identity='greenloop_private.stock_intake_parts_facts(timestamp with time zone,timestamp with time zone,timestamp with time zone)')
    and exists(select 1 from pg_class where oid='greenloop_private.stock_intake_parts_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.stock_intake_parts_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.stock_intake_parts_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_function_privilege('anon','public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)','EXECUTE')
    and has_function_privilege('authenticated','public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)','EXECUTE')
    and not exists(select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid in ('public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,
        'public.get_stock_intake_parts_version()'::regprocedure,
        'greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)'::regprocedure) and a.grantee=0 and a.privilege_type='EXECUTE')
    and has_function_privilege('anon','public.get_stock_intake_parts_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_stock_intake_parts_version()','EXECUTE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_stock_movements_v2'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-stock-intake-parts-1' end;
$fn$;
revoke all on function public.get_stock_intake_parts_version() from public,anon,authenticated;
grant execute on function public.get_stock_intake_parts_version() to anon,authenticated;
insert into greenloop_private.stock_intake_parts_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_stock_movements_v2(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,
  'public.get_stock_intake_parts_version()'::regprocedure,
  'greenloop_private.stock_intake_parts_facts(timestamptz,timestamptz,timestamptz)'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;
do $verify$
begin
  if public.get_stock_intake_parts_version() is distinct from '20261221-stock-intake-parts-1' then
    raise exception 'Stock Intake and Parts installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_stock_intake_parts_version() as installed_stock_intake_parts_version;
