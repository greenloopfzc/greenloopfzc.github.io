-- Repair scoped deletion review without deleting RMA or Chaman history.
begin;
set local lock_timeout = '5s';

do $patch$
declare
  fn constant regprocedure := 'greenloop_private.rds_plan(text,jsonb)'::regprocedure;
  anchor constant text := '  -- Explicit allowlist: a newly added dependency must be reviewed, rather than';
  fk_anchor constant text := '      and not((ns.nspname=''greenloop_private'' and child.relname=''box_workflow''';
  guard constant text := $guard$
  -- restricted-scopes-reviewed-custody-408
  -- Keep these histories intact. Existing workflow locks and these table locks
  -- cover review and the fresh-plan check at execution.
  lock table greenloop_private.chaman_events, greenloop_private.chaman_lines,
    greenloop_private.customer_rma_cases, greenloop_private.rma_receipt_entries
    in share row exclusive mode;
  if exists (select 1 from greenloop_private.rma_receipt_entries e where e.device_id=any(v_devices))
     or exists (
       select 1 from greenloop_private.customer_rma_cases r
       where r.device_id=any(v_devices) or r.job_id=any(v_jobs) or r.original_batch_id=any(v_batches)
         or exists(select 1 from public.export_box_items i where i.id=r.original_item_id
           and (i.device_id=any(v_devices) or i.job_id=any(v_jobs)))
     ) then
    raise exception 'This selection contains RMA-linked records. Review the linked RMA before deletion. No records deleted.'
      using errcode='55000';
  end if;
  if exists (select 1 from greenloop_private.chaman_lines c
       where c.device_id=any(v_devices) or c.job_id=any(v_jobs))
     or exists (select 1 from greenloop_private.chaman_events c
       where c.device_id=any(v_devices) or c.job_id=any(v_jobs)) then
    raise exception 'This selection contains Chaman history. Review the linked transfer before deletion. No records deleted.'
      using errcode='55000';
  end if;

$guard$;
  known_fk constant text := $fk$
      -- The exact no-action FKs below are guarded by the selected-record checks above.
      and not (
        ns.nspname='greenloop_private' and c.confdeltype='a' and c.convalidated
        and (
          (child.relname='rma_receipt_entries' and parent.relname='devices')
          or (child.relname in ('chaman_events','chaman_lines') and parent.relname in ('devices','jobs'))
        )
        and c.conkey=array[(select attnum from pg_attribute
          where attrelid=c.conrelid and attname=case parent.relname when 'devices' then 'device_id' else 'job_id' end)]::smallint[]
        and c.confkey=array[(select attnum from pg_attribute where attrelid=c.confrelid and attname='id')]::smallint[]
      )
$fk$;
  definition text := pg_get_functiondef(fn);
  before_hash text := md5(definition);
  after_hash text;
begin
  if not exists (select 1 from greenloop_private.restricted_scopes_installation
    where identity=fn::text and hash=before_hash) then
    raise exception 'The installed Restricted Data planner could not be verified.';
  end if;
  if position('restricted-scopes-reviewed-custody-408' in definition)>0 then return; end if;
  if length(definition)-length(replace(definition,anchor,''))<>length(anchor)
     or length(definition)-length(replace(definition,fk_anchor,''))<>length(fk_anchor) then
    raise exception 'The Restricted Data dependency check differs.';
  end if;
  execute replace(replace(definition,anchor,guard||anchor),fk_anchor,known_fk||fk_anchor);
  after_hash := md5(pg_get_functiondef(fn));
  update greenloop_private.restricted_scopes_installation
    set hash=after_hash where identity=fn::text and hash=before_hash;
end;
$patch$;

create or replace function public.get_restricted_scope_dependency_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when exists (
    select 1 from greenloop_private.restricted_scopes_installation s
    where to_regprocedure(s.identity)='greenloop_private.rds_plan(text,jsonb)'::regprocedure
      and s.hash=md5(pg_get_functiondef(to_regprocedure(s.identity)))
      and position('restricted-scopes-reviewed-custody-408' in pg_get_functiondef(to_regprocedure(s.identity)))>0
  ) then '20261211-restricted-scope-dependencies-1' end;
$version$;
revoke all on function public.get_restricted_scope_dependency_version() from public,anon,authenticated;
grant execute on function public.get_restricted_scope_dependency_version() to anon,authenticated;
do $verify$
begin
  if public.get_restricted_scope_dependency_version() is distinct from '20261211-restricted-scope-dependencies-1' then
    raise exception 'Restricted Data dependencies could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_restricted_scope_dependency_version() as installed_restricted_scope_dependency_version;
