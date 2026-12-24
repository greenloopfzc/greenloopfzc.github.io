-- Stock-level summaries from the full, authorized, filtered Issuance scope.
begin;
set local search_path=pg_catalog;
set local lock_timeout='5s';

do $install$
declare
  reader constant regprocedure := 'greenloop_private.iwr_page(jsonb,integer,text,boolean,integer)'::regprocedure;
  count_boundary constant text := $pattern$\),[[:space:]]*counts[[:space:]]+as[[:space:]]*\($pattern$;
  response_boundary constant text := $pattern$'offset'[[:space:]]*,[[:space:]]*p_offset[[:space:]]*,[[:space:]]*'snapshot'[[:space:]]*,[[:space:]]*c\.snapshot[[:space:]]*,[[:space:]]*'names_allowed'[[:space:]]*,[[:space:]]*show_names[[:space:]]*,$pattern$;
  aggregates constant text := $report$
  ), part_summary as (
    select p.part_name name,count(distinct s.device_id) phones,sum(p.quantity) required_qty
    from part_facts p join scoped s using(inspection_id)
    where p.same_inspection and p.status not in ('not_required','cancelled')
    group by p.part_name
  ), service_summary as (
    select f.name,count(distinct s.device_id) phones
    from service_facts f join scoped s using(inspection_id)
    where f.same_inspection
    group by f.name
  ), counts as (
$report$;
  response constant text := $report$'offset',p_offset,'snapshot',c.snapshot,'names_allowed',show_names,
    'part_summary',coalesce((select jsonb_agg(to_jsonb(p) order by lower(p.name),p.name) from part_summary p),'[]'::jsonb),
    'service_summary',coalesce((select jsonb_agg(to_jsonb(s) order by lower(s.name),s.name) from service_summary s),'[]'::jsonb),$report$;
  ddl text;
  before_hash text;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.issuance_work_summary.448',0));
  if public.get_issuance_work_page_reads_version() is distinct from '20261224-issuance-page-reads-1' then
    raise exception 'Verify the Issuance Report Speed update before installing the summaries.';
  end if;
  if to_regprocedure('public.get_issuance_work_summary_version()') is not null then
    if public.get_issuance_work_summary_version() is distinct from '20261224-issuance-work-summary-1' then
      raise exception 'The installed Issuance summaries could not be verified.';
    end if;
    return;
  end if;

  ddl:=pg_get_functiondef(reader);
  before_hash:=md5(ddl);
  if (select count(*) from regexp_matches(ddl,count_boundary,'g'))<>1
    or (select count(*) from regexp_matches(ddl,response_boundary,'g'))<>1 then
    raise exception 'The existing Issuance reader could not be verified.';
  end if;
  ddl:=regexp_replace(ddl,count_boundary,aggregates);
  ddl:=regexp_replace(ddl,response_boundary,response);
  if strpos(ddl,aggregates)=0 or strpos(ddl,response)=0 then
    raise exception 'The Issuance summary update could not be verified.';
  end if;
  execute ddl;
  update greenloop_private.issuance_page_reads_installation set hash=md5(pg_get_functiondef(reader))
    where to_regprocedure(identity)=reader and hash=before_hash;
  if not found then raise exception 'The original Issuance reader integrity receipt changed.'; end if;

  execute $ddl$
    create or replace function public.get_issuance_work_summary_version()
    returns text language sql stable security definer set search_path=pg_catalog as $version$
      select case when public.get_issuance_work_page_reads_version()='20261224-issuance-page-reads-1'
        and strpos(pg_get_functiondef('greenloop_private.iwr_page(jsonb,integer,text,boolean,integer)'::regprocedure),
          'from part_summary p)')>0
        and strpos(pg_get_functiondef('greenloop_private.iwr_page(jsonb,integer,text,boolean,integer)'::regprocedure),
          'from service_summary s)')>0
      then '20261224-issuance-work-summary-1' end
    $version$;
    revoke all on function public.get_issuance_work_summary_version() from public,anon,authenticated;
    grant execute on function public.get_issuance_work_summary_version() to anon,authenticated;
  $ddl$;
  if public.get_issuance_work_summary_version() is distinct from '20261224-issuance-work-summary-1' then
    raise exception 'Issuance summaries installation could not be verified.';
  end if;
end;
$install$;

notify pgrst,'reload schema';
commit;
select public.get_issuance_work_summary_version() as installed_issuance_work_summary_version;
