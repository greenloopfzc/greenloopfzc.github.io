-- Open filters independently, read 50 phone details, and download in bounded pages.
begin;
set local search_path=pg_catalog;
set local lock_timeout='5s';

do $install$
declare
  old_reader constant regprocedure := 'greenloop_private.issuance_work_report(jsonb,integer,text,boolean)'::regprocedure;
  before_hash text;
  history_probe text;
  old_history_reader constant text := $old$'greenloop_private.issuance_work_report(jsonb,integer,text,boolean)'::regprocedure$old$;
  new_history_reader constant text := $new$'greenloop_private.iwr_page(jsonb,integer,text,boolean,integer)'::regprocedure$new$;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.issuance_work_page_reads.447',0));
  if public.get_issuance_work_history_version() is distinct from '20261224-issuance-work-history-1' then
    raise exception 'Verify the Issuance requirements history update before installing the page reader.';
  end if;
  if to_regprocedure('public.get_issuance_work_page_reads_version()') is not null then
    if public.get_issuance_work_page_reads_version() is distinct from '20261224-issuance-page-reads-1' then
      raise exception 'The existing Issuance page reader could not be verified.';
    end if;
    return;
  end if;
  before_hash:=md5(pg_get_functiondef(old_reader));

  execute $ddl$

create or replace function greenloop_private.iwr_saved(p_names boolean)
returns table(job_id uuid,inspection_id uuid,device_id uuid,state text,saved_at timestamptz,
  imei text,serial_number text,model text,storage_gb integer,color text,batch_id uuid,batch_number text,invoice_number text,
  receipt_quantity integer,supplier_id uuid,supplier_code text,supplier_name text)
language plpgsql stable security definer set search_path=pg_catalog,public as $saved$
begin
  if exists(select 1 from greenloop_private.srp_receipts x group by x.replacement_batch_id
    having count(distinct x.original_batch_id)>1) then
    raise exception 'An original replacement stock receipt could not be verified.' using errcode='22023';
  end if;
  return query
  select s.job_id,s.inspection_id,s.device_id,s.state::text,s.saved_at,d.imei_1::text,d.serial_number::text,d.model::text,
    d.storage_gb::integer,d.color::text,b.id,b.batch_number::text,b.invoice_number::text,b.planned_quantity::integer,
    sp.id,sp.supplier_code::text,case when p_names then sp.company_name::text end
  from greenloop_private.qc_saved_issuance s
  join public.initial_qc_inspections i on i.id=s.inspection_id and i.job_id=s.job_id
  join public.jobs j on j.id=s.job_id and j.device_id=s.device_id and j.deleted_at is null
  join public.devices d on d.id=s.device_id and d.deleted_at is null
  left join (select distinct x.replacement_batch_id,x.original_batch_id from greenloop_private.srp_receipts x) allocation
    on allocation.replacement_batch_id=j.receiving_batch_id
  left join public.receiving_batches b on b.id=coalesce(allocation.original_batch_id,j.receiving_batch_id)
  left join public.suppliers sp on sp.id=coalesce(b.supplier_id,j.supplier_id)
  where s.state='issued' or (s.state='awaiting_issuance' and j.current_status='initial_qc_pending');
end;
$saved$;

create or replace function greenloop_private.iwr_catalogue(p_names boolean)
returns jsonb language sql stable security definer set search_path=pg_catalog as $catalog$
  with saved as materialized (select * from greenloop_private.iwr_saved(p_names))
  select jsonb_build_object(
    'suppliers',coalesce((select jsonb_agg(to_jsonb(s) order by supplier_code,supplier_id)
      from (select distinct supplier_id,supplier_code,supplier_name from saved where supplier_id is not null and supplier_code is not null) s),'[]'),
    'batches',coalesce((select jsonb_agg(to_jsonb(b) order by batch_number,batch_id)
      from (select distinct batch_id,supplier_id,batch_number,invoice_number,receipt_quantity
        from saved where batch_id is not null and batch_number is not null) b),'[]'),
    'invoices',coalesce((select jsonb_agg(invoice_number order by invoice_number)
      from (select distinct invoice_number from saved where nullif(invoice_number,'') is not null) i),'[]'),
    'models',coalesce((select jsonb_agg(model order by model) from (select distinct model from saved where nullif(model,'') is not null) m),'[]'))
$catalog$;

create or replace function greenloop_private.iwr_page(p_filters jsonb,p_offset integer,p_expected text,p_export boolean,p_limit integer)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $page$
declare
  result jsonb;
  show_names boolean;
  supplier_filter uuid;
  batch_filter uuid;
  invoice_filter text;
  model_filter text;
  state_filter text;
begin
  perform greenloop_private.rp_require('issuance_work');
  if jsonb_typeof(p_filters) is distinct from 'object' or pg_column_size(p_filters)>1500
    or exists(select 1 from jsonb_each(p_filters) f
      where f.key not in ('supplier_id','batch_id','invoice','model','state')
        or jsonb_typeof(f.value)<>'string' or length(f.value#>>'{}') not between 1 and 200)
    or p_offset is null or p_offset<0
    or (not p_export and (p_limit is distinct from 50 or p_offset%50<>0))
    or (p_export and p_limit is not null and p_limit<>500)
    or (p_export and p_limit is null and p_offset<>0)
    or p_expected is not null and p_expected !~ '^[0-9a-f]{32}$'
    or (p_offset>0 or p_export) and p_expected is null then
    raise exception 'Choose valid Issuance report filters.' using errcode='22023';
  end if;
  if p_filters<>'{}'::jsonb then perform greenloop_private.rp_require('issuance_work','search'); end if;
  if p_export then perform greenloop_private.rp_require('issuance_work','download'); end if;

  supplier_filter:=(p_filters->>'supplier_id')::uuid;
  batch_filter:=(p_filters->>'batch_id')::uuid;
  invoice_filter:=p_filters->>'invoice';
  model_filter:=p_filters->>'model';
  state_filter:=p_filters->>'state';
  if state_filter is not null and state_filter not in ('awaiting_issuance','issued') then
    raise exception 'Choose a valid Issuance status.' using errcode='22023';
  end if;
  show_names:=coalesce(public.get_my_partner_name_access(),false);

  with scoped as materialized (
    select s.* from greenloop_private.iwr_saved(show_names) s
    where (supplier_filter is null or s.supplier_id=supplier_filter)
      and (batch_filter is null or s.batch_id=batch_filter)
      and (invoice_filter is null or s.invoice_number=invoice_filter)
      and (model_filter is null or s.model=model_filter)
      and (state_filter is null or s.state=state_filter)
  ), selected as materialized (
    select * from scoped order by saved_at desc,job_id offset p_offset limit p_limit
  ), inspections as materialized (
    select s.job_id,i.id inspection_id,i.inspected_at,(i.id=s.inspection_id) same_inspection
    from scoped s join public.initial_qc_inspections i on i.job_id=s.job_id and i.device_id=s.device_id
  ), part_facts as materialized (
    select i.inspection_id,i.same_inspection,p.part_name,p.status::text status,p.quantity_required quantity
    from inspections i join public.initial_qc_part_requirements p on p.inspection_id=i.inspection_id
    where p.quantity_required>0
  ), findings as materialized (
    select distinct i.inspection_id,i.same_inspection,f.check_item name
    from inspections i join public.initial_qc_findings f on f.inspection_id=i.inspection_id and f.issue_found
  ), service_names as materialized (
    select n.name from (select distinct name from findings) n where public.is_initial_qc_service(n.name)
  ), service_facts as materialized (
    select f.* from findings f join service_names n using(name)
  ), counts as (
    select
      (select count(*) from scoped) total,
      (select coalesce(sum(quantity),0) from part_facts where same_inspection and status not in ('not_required','cancelled')) part_units,
      (select count(*) from service_facts where same_inspection) service_count,
      md5(jsonb_build_array(p_filters,show_names,
        (select string_agg(md5(to_jsonb(s)::text),'' order by s.job_id) from scoped s),
        (select string_agg(md5(jsonb_build_array(i.inspection_id,i.job_id,i.inspected_at,i.same_inspection)::text),''
          order by i.inspection_id) from inspections i),
        (select string_agg(md5(jsonb_build_array(p.inspection_id,p.part_name,p.status,p.quantity)::text),''
          order by p.inspection_id,p.part_name,p.status,p.quantity) from part_facts p),
        (select string_agg(md5(jsonb_build_array(f.inspection_id,f.name)::text),''
          order by f.inspection_id,f.name) from service_facts f)
      )::text) snapshot
  ), page_inspections as materialized (
    select i.* from selected s join inspections i using(job_id)
  ), page_parts as materialized (
    select p.inspection_id,p.part_name,p.status,sum(p.quantity) quantity
    from part_facts p join page_inspections i using(inspection_id)
    group by p.inspection_id,p.part_name,p.status
  ), current_part_lists as (
    select p.inspection_id,jsonb_agg(jsonb_build_object('name',p.part_name,'quantity',p.quantity)
      order by lower(p.part_name),p.part_name) items
    from (
      select p.inspection_id,p.part_name,sum(p.quantity) quantity
      from page_parts p join page_inspections i using(inspection_id)
      where i.same_inspection and p.status not in ('not_required','cancelled')
      group by p.inspection_id,p.part_name
    ) p group by p.inspection_id
  ), historical_part_lists as (
    select p.inspection_id,jsonb_agg(jsonb_build_object('name',p.part_name,'quantity',p.quantity,'status',p.status)
      order by lower(p.part_name),p.part_name,p.status) items
    from page_parts p join page_inspections i using(inspection_id)
    where not i.same_inspection or p.status in ('not_required','cancelled') or p.status is null
    group by p.inspection_id
  ), page_services as materialized (
    select f.inspection_id,jsonb_agg(f.name order by lower(f.name),f.name) services
    from service_facts f join page_inspections i using(inspection_id) group by f.inspection_id
  ), job_history as (
    select i.job_id,jsonb_agg(jsonb_build_object('inspected_at',i.inspected_at,
      'same_inspection',i.same_inspection,'parts',coalesce(p.items,'[]'::jsonb),
      'services',coalesce(f.services,'[]'::jsonb)) order by i.inspected_at desc nulls last,i.inspection_id) items
    from page_inspections i
    left join historical_part_lists p using(inspection_id)
    left join page_services f on f.inspection_id=i.inspection_id and not i.same_inspection
    where p.items is not null or f.services is not null
    group by i.job_id
  ), page as (
    select s.*,coalesce(p.items,'[]'::jsonb) parts,coalesce(f.services,'[]'::jsonb) services,
      coalesce(h.items,'[]'::jsonb) requirement_history
    from selected s left join current_part_lists p using(inspection_id)
    left join page_services f using(inspection_id)
    left join job_history h using(job_id)
  )
  select jsonb_build_object('filters',p_filters,'total',c.total,'part_units',c.part_units,'service_count',c.service_count,
    'offset',p_offset,'snapshot',c.snapshot,'names_allowed',show_names,
    'rows',coalesce((select jsonb_agg(to_jsonb(p)-array['job_id','inspection_id','device_id','supplier_id','batch_id']
      order by saved_at desc,job_id) from page p),'[]'::jsonb))
  into result from counts c;
  if p_expected is not null and p_expected is distinct from result->>'snapshot' then
    raise exception 'Saved Issuance requirements changed. Refresh the report before continuing.' using errcode='40001';
  end if;
  return result;
end;
$page$;

-- Keep the previous API working for sessions opened during deployment.
create or replace function greenloop_private.issuance_work_report(p_filters jsonb,p_offset integer,p_expected text,p_export boolean)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $work$
declare result jsonb;
begin
  result:=greenloop_private.iwr_page(p_filters,p_offset,p_expected,p_export,case when not p_export then 50 end);
  if not p_export and p_offset=0 then
    result:=result||jsonb_build_object('catalogue',greenloop_private.iwr_catalogue((result->>'names_allowed')::boolean));
  end if;
  return result;
end;
$work$;

create or replace function public.get_issuance_work_catalog_v1()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $catalogue$
declare names boolean;
begin
  perform greenloop_private.rp_require('issuance_work');
  perform greenloop_private.rp_require('issuance_work','search');
  names:=coalesce(public.get_my_partner_name_access(),false);
  return jsonb_build_object('names_allowed',names,'catalogue',greenloop_private.iwr_catalogue(names));
end;
$catalogue$;

create or replace function public.get_issuance_work_page_v2(p_filters jsonb,p_offset integer,p_expected text)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select greenloop_private.iwr_page(p_filters,p_offset,p_expected,false,50)
$$;
create or replace function public.export_issuance_work_page_v2(p_filters jsonb,p_offset integer,p_expected text)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select greenloop_private.iwr_page(p_filters,p_offset,p_expected,true,500)
$$;

revoke all on function greenloop_private.iwr_saved(boolean),greenloop_private.iwr_catalogue(boolean),
  greenloop_private.iwr_page(jsonb,integer,text,boolean,integer),public.get_issuance_work_catalog_v1(),
  public.get_issuance_work_page_v2(jsonb,integer,text),public.export_issuance_work_page_v2(jsonb,integer,text)
  from public,anon,authenticated;
grant execute on function public.get_issuance_work_catalog_v1(),public.get_issuance_work_page_v2(jsonb,integer,text),
  public.export_issuance_work_page_v2(jsonb,integer,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_issuance_work_catalog_v1','{"page":"reports","capability":"issuance_work_search","read":true}'),
  ('get_issuance_work_page_v2','{"page":"reports","capability":"report_issuance_work","read":true}'),
  ('export_issuance_work_page_v2','{"page":"reports","capability":"issuance_work_download","read":true}');
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create table greenloop_private.issuance_page_reads_installation(identity text primary key,hash text not null);
alter table greenloop_private.issuance_page_reads_installation enable row level security;
revoke all on greenloop_private.issuance_page_reads_installation from public,anon,authenticated;
insert into greenloop_private.issuance_page_reads_installation
select signature,md5(pg_get_functiondef(signature::regprocedure)) from unnest(array[
  'greenloop_private.iwr_saved(boolean)','greenloop_private.iwr_catalogue(boolean)',
  'greenloop_private.iwr_page(jsonb,integer,text,boolean,integer)',
  'public.get_issuance_work_catalog_v1()','public.get_issuance_work_page_v2(jsonb,integer,text)',
  'public.export_issuance_work_page_v2(jsonb,integer,text)'
]) signature;

create or replace function public.get_issuance_work_page_reads_version()
returns text language sql stable security definer set search_path=pg_catalog as $$
  select case when public.get_issuance_work_history_version()='20261224-issuance-work-history-1'
    and (select count(*)=6 and bool_and(coalesce(hash=md5(pg_get_functiondef(to_regprocedure(identity))),false)
      and not has_function_privilege('anon',to_regprocedure(identity),'execute')
      and has_function_privilege('authenticated',to_regprocedure(identity),'execute')=(identity like 'public.%'))
      from greenloop_private.issuance_page_reads_installation)
  then '20261224-issuance-page-reads-1' end
$$;
revoke all on function public.get_issuance_work_page_reads_version() from public,anon,authenticated;
grant execute on function public.get_issuance_work_page_reads_version() to anon,authenticated;

  $ddl$;

  update greenloop_private.issuance_work_report_installation set hash=md5(pg_get_functiondef(old_reader))
    where to_regprocedure(identity)=old_reader and hash=before_hash;
  if not found then raise exception 'The original Issuance report integrity receipt changed.'; end if;
  history_probe:=pg_get_functiondef('public.get_issuance_work_history_version()'::regprocedure);
  if (length(history_probe)-length(replace(history_probe,old_history_reader,'')))<>length(old_history_reader) then
    raise exception 'The Issuance requirements history verification boundary changed.';
  end if;
  execute replace(history_probe,old_history_reader,new_history_reader);

  if public.get_issuance_work_page_reads_version() is distinct from '20261224-issuance-page-reads-1' then
    raise exception 'Issuance page-reader verification failed.';
  end if;
end;
$install$;

notify pgrst,'reload schema';
commit;
select public.get_issuance_work_page_reads_version() as installed_issuance_work_page_reads_version;
