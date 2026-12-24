-- Preserve recorded QC requirements in Issuance reports alongside active requirements.
begin;
set local search_path=pg_catalog;
set local lock_timeout='5s';

do $install$
declare
  reader constant regprocedure := 'greenloop_private.issuance_work_report(jsonb,integer,text,boolean)'::regprocedure;
  job_source constant text := $pattern$s\.job_id[[:space:]]*,[[:space:]]*s\.inspection_id[[:space:]]*,[[:space:]]*s\.state$pattern$;
  work_source constant text := $pattern$\),[[:space:]]*work[[:space:]]+as[[:space:]]+materialized[[:space:]]*\(.*\),[[:space:]]*summary[[:space:]]+as[[:space:]]*\($pattern$;
  private_columns constant text := $pattern$'job_id'[[:space:]]*,[[:space:]]*'inspection_id'[[:space:]]*,[[:space:]]*'supplier_id'[[:space:]]*,[[:space:]]*'batch_id'[[:space:]]*,[[:space:]]*'part_units'$pattern$;
  replacement constant text := $reader$
  ), scoped as materialized (
    select * from saved s
    where (supplier_filter is null or s.supplier_id=supplier_filter)
      and (batch_filter is null or s.batch_id=batch_filter)
      and (invoice_filter is null or s.invoice_number=invoice_filter)
      and (model_filter is null or s.model=model_filter)
      and (state_filter is null or s.state=state_filter)
  ), inspections as materialized (
    select s.job_id,i.id inspection_id,i.inspected_at,(i.id=s.inspection_id) same_inspection
    from scoped s
    join public.initial_qc_inspections i on i.job_id=s.job_id and i.device_id=s.device_id
  ), part_rows as materialized (
    select i.inspection_id,p.part_name,p.status::text status,
      sum(p.quantity_required) quantity
    from inspections i
    join public.initial_qc_part_requirements p on p.inspection_id=i.inspection_id
    where p.quantity_required>0
    group by i.inspection_id,p.part_name,p.status
  ), current_part_lists as (
    select p.inspection_id,
      jsonb_agg(jsonb_build_object('name',p.part_name,'quantity',p.quantity) order by lower(p.part_name),p.part_name) items,
      sum(p.quantity) units
    from (
      select p.inspection_id,p.part_name,sum(p.quantity) quantity
      from part_rows p join inspections i using(inspection_id)
      where i.same_inspection and p.status not in ('not_required','cancelled')
      group by p.inspection_id,p.part_name
    ) p group by p.inspection_id
  ), historical_part_lists as (
    select p.inspection_id,jsonb_agg(jsonb_build_object('name',p.part_name,'quantity',p.quantity,'status',p.status)
      order by lower(p.part_name),p.part_name,p.status) items
    from part_rows p join inspections i using(inspection_id)
    where not i.same_inspection or p.status in ('not_required','cancelled') or p.status is null
    group by p.inspection_id
  ), service_lists as materialized (
    select items.inspection_id,jsonb_agg(items.name order by lower(items.name),items.name) services
    from (
      select distinct i.inspection_id,f.check_item name
      from inspections i join public.initial_qc_findings f on f.inspection_id=i.inspection_id
      where f.issue_found and public.is_initial_qc_service(f.check_item)
    ) items group by items.inspection_id
  ), job_history as (
    select i.job_id,jsonb_agg(jsonb_build_object('inspected_at',i.inspected_at,
      'same_inspection',i.same_inspection,'parts',coalesce(p.items,'[]'::jsonb),
      'services',coalesce(f.services,'[]'::jsonb)) order by i.inspected_at desc nulls last,i.inspection_id) items
    from inspections i
    left join historical_part_lists p using(inspection_id)
    left join service_lists f on f.inspection_id=i.inspection_id and not i.same_inspection
    where p.items is not null or f.services is not null
    group by i.job_id
  ), work as materialized (
    select s.*,coalesce(p.items,'[]'::jsonb) parts,coalesce(p.units,0) part_units,
      coalesce(f.services,'[]'::jsonb) services,coalesce(h.items,'[]'::jsonb) requirement_history
    from scoped s
    left join current_part_lists p using(inspection_id)
    left join service_lists f using(inspection_id)
    left join job_history h using(job_id)
  ), summary as (
$reader$;
  ddl text;
  old_hash text;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.issuance_work_history.446',0));
  if public.get_issuance_work_report_version() is distinct from '20261224-issuance-work-report-1' then
    raise exception 'Verify the Issuance Parts & Services report before applying its history update.';
  end if;
  if to_regprocedure('public.get_issuance_work_history_version()') is not null then
    if public.get_issuance_work_history_version() is distinct from '20261224-issuance-work-history-1' then
      raise exception 'The existing Issuance requirements history could not be verified.';
    end if;
    return;
  end if;

  ddl:=pg_get_functiondef(reader);
  old_hash:=md5(ddl);
  if (select count(*) from regexp_matches(ddl,job_source,'g'))<>1
    or (select count(*) from regexp_matches(ddl,work_source,'g'))<>1
    or (select count(*) from regexp_matches(ddl,private_columns,'g'))<>1 then
    raise exception 'The existing Issuance report reader differs from the reviewed version.';
  end if;
  ddl:=regexp_replace(ddl,job_source,'s.job_id,s.inspection_id,s.device_id,s.state');
  ddl:=regexp_replace(ddl,work_source,replacement);
  ddl:=regexp_replace(ddl,private_columns,$columns$'job_id','inspection_id','device_id','supplier_id','batch_id','part_units'$columns$);
  if strpos(ddl,replacement)=0 or strpos(ddl,$columns$'inspection_id','device_id'$columns$)=0 then
    raise exception 'The Issuance requirements patch could not be verified.';
  end if;
  execute ddl;
  update greenloop_private.issuance_work_report_installation
    set hash=md5(pg_get_functiondef(reader))
    where to_regprocedure(identity)=reader and hash=old_hash;
  if not found then raise exception 'The Issuance report integrity receipt changed.'; end if;

  execute $ddl$
    create or replace function public.get_issuance_work_history_version()
    returns text language sql stable security definer set search_path=pg_catalog as $version$
      select case when public.get_issuance_work_report_version()='20261224-issuance-work-report-1'
        and strpos(pg_get_functiondef('greenloop_private.issuance_work_report(jsonb,integer,text,boolean)'::regprocedure),
          'coalesce(h.items,''[]''::jsonb) requirement_history')>0
      then '20261224-issuance-work-history-1' end
    $version$;
    revoke all on function public.get_issuance_work_history_version() from public,anon,authenticated;
    grant execute on function public.get_issuance_work_history_version() to anon,authenticated;
  $ddl$;
  if public.get_issuance_work_history_version() is distinct from '20261224-issuance-work-history-1' then
    raise exception 'Issuance requirements history verification failed.';
  end if;
end;
$install$;

notify pgrst,'reload schema';
commit;
select public.get_issuance_work_history_version() as installed_issuance_work_history_version;
