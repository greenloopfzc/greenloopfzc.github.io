-- Match IMEI Search's current stage to the active hold for the current job.
begin;
set local lock_timeout = '2s';
set local search_path = pg_catalog,public;

do $install$
declare
  reader constant regprocedure := 'greenloop_private.ia_read(text)';
  api constant regprocedure := 'public.get_imei_activity_journey_v1(text)';
  ddl text := pg_get_functiondef(reader);
  old_hash text := md5(ddl);
  new_hash text;
  anchor constant text := $anchor$(select\s+\*\s*into\s+latest\s+from\s+public\s*\.\s*jobs\s+where\s+device_id\s*=\s*d\s*\.\s*id\s+and\s+deleted_at\s+is\s+null\s+order\s+by\s+received_at\s+desc\s+nulls\s+last\s*,\s*created_at\s+desc\s*,\s*id\s+limit\s+1\s*;)$anchor$;
  hold_guard text := replace($hold$
  -- imei-search-active-parts-hold-433
  if latest.current_status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress')
     and exists (
       select 1 from greenloop_private.lab_parts_holds h
       where h.device_id=d.id and h.job_id=latest.id and h.released_at is null
     ) then
    data:=jsonb_set(data,'{device,current_stage}',to_jsonb('Pending for Parts'::text));
  end if;$hold$,chr(13),'');
  receipt record;
  receipt_differs boolean;
begin
  if public.get_lab_parts_hold_version() is distinct from '20261217-lab-parts-hold-1'
     or public.get_imei_activity_journey_version() is distinct from '20261109-imei-activity-1'
     or not exists (
       select 1 from greenloop_private.office_routines r
       where to_regprocedure(r.identity)=api and to_regprocedure(r.implementation)=reader
         and r.original_hash=old_hash and r.wrapped_hash=md5(pg_get_functiondef(api))
     ) then
    raise exception 'Verified IMEI Search and Pending for Parts are required.';
  end if;

  if (select count(*) from greenloop_private.office_routines r
      where to_regprocedure(r.identity)=api) <> 1 then
    raise exception 'The registered IMEI Search reader is ambiguous.';
  end if;

  if to_regclass('greenloop_private.imei_search_parts_hold_installation') is not null then
    if to_regprocedure('public.get_imei_search_parts_hold_version()') is null then
      raise exception 'Existing IMEI Search hold verification is incomplete.';
    end if;
    if not exists (
      select 1 from greenloop_private.imei_search_parts_hold_installation
      where identity='public.get_imei_search_parts_hold_version()'
        and hash=md5(pg_get_functiondef('public.get_imei_search_parts_hold_version()'::regprocedure))
    ) or public.get_imei_search_parts_hold_version() is distinct from '20261220-imei-search-parts-hold-1' then
      raise exception 'Existing IMEI Search hold verification differs. No changes installed.';
    end if;
  elsif to_regprocedure('public.get_imei_search_parts_hold_version()') is not null then
    raise exception 'Existing IMEI Search hold verifier has no installation receipt.';
  end if;

  ddl := replace(ddl,chr(13),'');
  if strpos(ddl,'-- imei-search-active-parts-hold-433')=0 then
    if (select count(*) from regexp_matches(ddl,anchor,'g'))<>1 then
      raise exception 'IMEI Search current job selection has changed.';
    end if;
    execute regexp_replace(ddl,anchor,$replacement$\1$replacement$ || hold_guard);
  elsif strpos(ddl,hold_guard)=0 then
    raise exception 'Existing IMEI Search hold logic differs. No changes installed.';
  end if;

  new_hash := md5(pg_get_functiondef(reader));
  -- Preserve every existing reviewed module receipt for this shared reader.
  for receipt in
    select c.oid::regclass as relation
    from pg_class c
    where c.relnamespace='greenloop_private'::regnamespace and c.relkind='r'
      and c.relname like '%\_installation' escape '\'
      and exists(select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='identity' and a.atttypid='text'::regtype and not a.attisdropped)
      and exists(select 1 from pg_attribute a where a.attrelid=c.oid and a.attname='hash' and a.atttypid='text'::regtype and not a.attisdropped)
  loop
    execute format('select exists(select 1 from %s where replace(identity,'' '','''')=replace($1,'' '','''') and hash is distinct from $2)',receipt.relation)
      into receipt_differs using reader::text,old_hash;
    if receipt_differs then
      raise exception 'An existing IMEI Search reader installation receipt differs.';
    end if;
    execute format('update %s set hash=$1 where replace(identity,'' '','''')=replace($2,'' '','''') and hash=$3',receipt.relation)
      using new_hash,reader::text,old_hash;
  end loop;
  if exists(select 1 from greenloop_private.capability_routines
      where to_regprocedure(implementation)=reader and original_hash is distinct from old_hash) then
    raise exception 'An existing IMEI Search capability receipt differs.';
  end if;
  update greenloop_private.office_routines set original_hash=new_hash
    where to_regprocedure(implementation)=reader and original_hash=old_hash;
  update greenloop_private.capability_routines set original_hash=new_hash
    where to_regprocedure(implementation)=reader and original_hash=old_hash;

  if public.get_imei_activity_journey_version() is distinct from '20261109-imei-activity-1'
     or strpos(replace(pg_get_functiondef(reader),chr(13),''),hold_guard)=0 then
    raise exception 'IMEI Search stage update could not be verified.';
  end if;
end;
$install$;

create table if not exists greenloop_private.imei_search_parts_hold_installation (
  identity text primary key,
  hash text not null
);
alter table greenloop_private.imei_search_parts_hold_installation enable row level security;
revoke all on greenloop_private.imei_search_parts_hold_installation from public,anon,authenticated;

create or replace function public.get_imei_search_parts_hold_version()
returns text language sql stable security definer set search_path=pg_catalog as $version$
  select case when
    public.get_lab_parts_hold_version()='20261217-lab-parts-hold-1'
    and public.get_imei_activity_journey_version()='20261109-imei-activity-1'
    and strpos(replace(pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure),chr(13),''),replace($hold$
  -- imei-search-active-parts-hold-433
  if latest.current_status in ('laboratory_pending','laboratory_in_progress','glass_pending','glass_in_progress')
     and exists (
       select 1 from greenloop_private.lab_parts_holds h
       where h.device_id=d.id and h.job_id=latest.id and h.released_at is null
     ) then
    data:=jsonb_set(data,'{device,current_stage}',to_jsonb('Pending for Parts'::text));
  end if;$hold$,chr(13),''))>0
    and (select count(*)=3 and count(distinct to_regprocedure(identity))=3
      and bool_and(coalesce(to_regprocedure(identity)=any(array[
        'greenloop_private.ia_read(text)'::regprocedure,
        'public.get_imei_activity_journey_v1(text)'::regprocedure,
        'public.get_imei_search_parts_hold_version()'::regprocedure
      ]) and hash=md5(pg_get_functiondef(to_regprocedure(identity))),false))
      from greenloop_private.imei_search_parts_hold_installation)
    and (select count(*)=1 and bool_and(
      to_regprocedure(implementation)='greenloop_private.ia_read(text)'::regprocedure
      and original_hash=md5(pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure))
      and wrapped_hash=md5(pg_get_functiondef('public.get_imei_activity_journey_v1(text)'::regprocedure)))
      from greenloop_private.office_routines
      where to_regprocedure(identity)='public.get_imei_activity_journey_v1(text)'::regprocedure)
    and exists(select 1 from pg_class where oid='greenloop_private.imei_search_parts_hold_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.imei_search_parts_hold_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    and not has_table_privilege('authenticated','greenloop_private.imei_search_parts_hold_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    and has_function_privilege('anon','public.get_imei_search_parts_hold_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_imei_search_parts_hold_version()','EXECUTE')
    and exists(select 1 from pg_proc p where p.oid='public.get_imei_search_parts_hold_version()'::regprocedure
      and p.prosecdef and p.provolatile='s' and p.proconfig=array['search_path=pg_catalog']
      and not exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        where a.grantee=0 and a.privilege_type='EXECUTE'))
    then '20261220-imei-search-parts-hold-1' end;
$version$;
revoke all on function public.get_imei_search_parts_hold_version() from public,anon,authenticated;
grant execute on function public.get_imei_search_parts_hold_version() to anon,authenticated;
insert into greenloop_private.imei_search_parts_hold_installation
select signature,md5(pg_get_functiondef(signature::regprocedure))
from unnest(array[
  'greenloop_private.ia_read(text)',
  'public.get_imei_activity_journey_v1(text)',
  'public.get_imei_search_parts_hold_version()'
]) signature on conflict(identity) do update set hash=excluded.hash;

do $verify$
begin
  if public.get_imei_search_parts_hold_version() is distinct from '20261220-imei-search-parts-hold-1' then
    raise exception 'IMEI Search Pending for Parts installation failed verification. No changes installed.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_imei_search_parts_hold_version() as installed_imei_search_parts_hold_version;
