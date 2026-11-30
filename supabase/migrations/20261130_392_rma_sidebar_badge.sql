-- Add the current RMA phone count to the shared sidebar response.
begin;
set local lock_timeout='5s';

do $preflight$
begin
  if public.get_customer_rma_version() is distinct from '20261128-customer-rma-1' then
    raise exception 'Install the Customer RMA update before adding its sidebar count.';
  end if;
end;
$preflight$;

create or replace function greenloop_private.rma_sidebar_badge()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare phones bigint;
begin
  if not greenloop_private.sbn_can('stock_received') then return '{}'::jsonb; end if;
  begin
    perform greenloop_private.rma_require_intake(false,'view');
  exception when insufficient_privilege then
    return '{}'::jsonb;
  end;

  select count(*) into phones
  from (select distinct device_id from greenloop_private.customer_rma_cases) marked
  join public.devices d on d.id=marked.device_id and d.deleted_at is null
  join lateral (
    select j.id,j.current_status from public.jobs j
    where j.device_id=d.id and j.deleted_at is null
    order by j.received_at desc nulls last,j.created_at desc,j.id limit 1
  ) current_job on true
  join greenloop_private.customer_rma_cases r on r.job_id=current_job.id and r.device_id=d.id
  where current_job.current_status not in ('shipped','returned_to_customer','returned_to_supplier','rma_completed','scrap')
    and greenloop_private.company_job_available(current_job.id)
    and not exists (
      select 1 from public.export_box_items i join greenloop_private.box_workflow w on w.box_id=i.box_id
      where i.job_id=current_job.id and i.device_id=d.id and w.state in ('exported','legacy')
    )
    and not exists (
      select 1 from public.supplier_returns s where s.archived_at is null and s.status='returned'
        and (s.job_id=current_job.id or (s.job_id is null and s.device_id=d.id))
    );
  return jsonb_build_object('rma',phones);
end;
$body$;
revoke all on function greenloop_private.rma_sidebar_badge() from public,anon,authenticated;

do $sidebar$
declare
  reader constant regprocedure := 'public.get_sidebar_notification_counts_v1()'::regprocedure;
  needle constant text := 'return greenloop_private.sbn_counts();';
  next_return constant text := 'return greenloop_private.sbn_counts() || greenloop_private.rma_sidebar_badge();';
  definition text:=pg_get_functiondef(reader);
  before_hash text:=md5(definition);
  after_hash text;
  stamp record;
begin
  if not exists(select 1 from greenloop_private.office_routines o
      where to_regprocedure(o.identity)=reader and o.wrapped_hash=before_hash) then
    raise exception 'The current sidebar wrapper could not be verified.';
  end if;
  if strpos(definition,next_return)>0 then return; end if;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then
    raise exception 'The existing sidebar wrapper has a different return boundary.';
  end if;
  execute replace(definition,needle,next_return);
  after_hash:=md5(pg_get_functiondef(reader));
  update greenloop_private.office_routines set wrapped_hash=after_hash
    where to_regprocedure(identity)=reader and wrapped_hash=before_hash;
  update greenloop_private.capability_routines set wrapped_hash=after_hash
    where to_regprocedure(identity)=reader and wrapped_hash=before_hash;
  for stamp in
    select c.table_name,c.column_name hash_column,i.column_name identity_column
    from information_schema.columns c join information_schema.columns i using(table_schema,table_name)
    where c.table_schema='greenloop_private' and c.table_name like '%installation'
      and c.column_name in ('hash','definition_hash') and c.data_type='text'
      and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
  loop
    execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
      stamp.table_name,stamp.hash_column,stamp.identity_column,stamp.hash_column)
      using after_hash,reader,before_hash;
  end loop;
end;
$sidebar$;

-- Opening Stock marking can add an RMA without changing its device or job.
drop trigger if exists rma_sidebar_signal on greenloop_private.customer_rma_cases;
create constraint trigger rma_sidebar_signal
after insert or delete on greenloop_private.customer_rma_cases deferrable initially deferred
for each row execute function greenloop_private.signal_workflow_change();

create or replace function public.get_rma_sidebar_badge_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when public.get_customer_rma_version()='20261128-customer-rma-1'
    and exists (select 1 from greenloop_private.office_routines o join pg_proc p on p.oid=to_regprocedure(o.identity)
      where p.oid='public.get_sidebar_notification_counts_v1()'::regprocedure
        and o.wrapped_hash=md5(pg_get_functiondef(p.oid)) and strpos(p.prosrc,
          'return greenloop_private.sbn_counts() || greenloop_private.rma_sidebar_badge();')>0)
    and not has_function_privilege('anon','greenloop_private.rma_sidebar_badge()','EXECUTE')
    and not has_function_privilege('authenticated','greenloop_private.rma_sidebar_badge()','EXECUTE')
    and exists (select 1 from pg_trigger where tgname='rma_sidebar_signal' and tgenabled='O'
      and tgrelid='greenloop_private.customer_rma_cases'::regclass
      and tgfoid='greenloop_private.signal_workflow_change()'::regprocedure)
  then '20261130-rma-sidebar-badge-1' end;
$version$;
revoke all on function public.get_rma_sidebar_badge_version() from public,anon,authenticated;
grant execute on function public.get_rma_sidebar_badge_version() to anon,authenticated;

do $verify$
begin
  if public.get_rma_sidebar_badge_version() is distinct from '20261130-rma-sidebar-badge-1' then
    raise exception 'The RMA sidebar badge update did not verify.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_sidebar_badge_version() as installed_rma_sidebar_badge_version;
