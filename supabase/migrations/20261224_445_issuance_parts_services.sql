-- Filtered, read-only report of saved Issuance requirements.
begin;
set local search_path=pg_catalog;
set local lock_timeout='5s';

do $install$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.issuance_work_report.445',0));
  if to_regprocedure('public.get_issuance_work_report_version()') is not null then
    if public.get_issuance_work_report_version() is distinct from '20261224-issuance-work-report-1' then
      raise exception 'The existing Issuance Parts & Services report could not be verified.';
    end if;
    return;
  end if;
  if public.get_rma_previous_reference_version() is distinct from '20261223-rma-previous-reference-1'
    or not greenloop_private.rmac_reports_ready() then
    raise exception 'Verify the installed Reports permissions and RMA Previous Reference update.';
  end if;
  execute $ddl$

create or replace function greenloop_private.issuance_work_report(p_filters jsonb,p_offset integer,p_expected text,p_export boolean)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $report$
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
    or p_offset is null or p_offset<0 or p_offset%50<>0
    or p_expected is not null and p_expected !~ '^[0-9a-f]{32}$'
    or p_offset>0 and p_expected is null
    or p_export and (p_expected is null or p_offset<>0) then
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

  with saved as materialized (
    select s.job_id,s.inspection_id,s.state,s.saved_at,d.imei_1::text imei,d.serial_number,d.model,d.storage_gb,d.color,
      b.id batch_id,b.batch_number,b.invoice_number,b.planned_quantity receipt_quantity,
      sp.id supplier_id,sp.supplier_code,case when show_names then sp.company_name end supplier_name
    from greenloop_private.qc_saved_issuance s
    join public.initial_qc_inspections i on i.id=s.inspection_id and i.job_id=s.job_id
    join public.jobs j on j.id=s.job_id and j.device_id=s.device_id and j.deleted_at is null
    join public.devices d on d.id=s.device_id and d.deleted_at is null
    left join public.receiving_batches b on b.id=coalesce(
      (select distinct original_batch_id from greenloop_private.srp_receipts x where x.replacement_batch_id=j.receiving_batch_id),
      j.receiving_batch_id)
    left join public.suppliers sp on sp.id=coalesce(b.supplier_id,j.supplier_id)
    where s.state='issued' or (s.state='awaiting_issuance' and j.current_status='initial_qc_pending')
  ), work as materialized (
    select s.*,
      coalesce(p.items,'[]'::jsonb) parts,coalesce(p.units,0) part_units,
      coalesce(f.items,'[]'::jsonb) services
    from saved s
    left join lateral (
      select jsonb_agg(jsonb_build_object('name',item.part_name,'quantity',item.units)
        order by lower(item.part_name),item.part_name) items,sum(item.units) units
      from (select p.part_name,sum(p.quantity_required) units
        from public.initial_qc_part_requirements p
        where p.job_id=s.job_id and p.inspection_id=s.inspection_id and p.quantity_required>0 and p.status not in ('not_required','cancelled')
        group by p.part_name) item
    ) p on true
    left join lateral (
      select jsonb_agg(name order by lower(name),name) items
      from (select distinct f.check_item name from public.initial_qc_findings f
        where f.inspection_id=s.inspection_id and f.issue_found and public.is_initial_qc_service(f.check_item)) item
    ) f on true
    where (supplier_filter is null or s.supplier_id=supplier_filter)
      and (batch_filter is null or s.batch_id=batch_filter)
      and (invoice_filter is null or s.invoice_number=invoice_filter)
      and (model_filter is null or s.model=model_filter)
      and (state_filter is null or s.state=state_filter)
  ), summary as (
    select count(*) total,coalesce(sum(part_units),0) part_units,
      coalesce(sum(jsonb_array_length(services)),0) service_count,
      md5(jsonb_build_array(p_filters,show_names,
        coalesce(string_agg(md5(to_jsonb(w)::text),'' order by saved_at desc,job_id),''))::text) snapshot
    from work w
  ), page as (
    select * from work order by saved_at desc,job_id offset p_offset limit case when p_export then null else 50 end
  )
  select jsonb_build_object('filters',p_filters,'total',s.total,'part_units',s.part_units,'service_count',s.service_count,
    'offset',p_offset,'snapshot',s.snapshot,'names_allowed',show_names,
    'rows',coalesce((select jsonb_agg(to_jsonb(p)-array['job_id','inspection_id','supplier_id','batch_id','part_units']
      order by saved_at desc,job_id) from page p),'[]'::jsonb),
    'catalogue',case when not p_export and p_offset=0 then jsonb_build_object(
      'suppliers',coalesce((select jsonb_agg(to_jsonb(s) order by supplier_code,supplier_id)
        from (select distinct supplier_id,supplier_code,supplier_name from saved where supplier_id is not null and supplier_code is not null) s),'[]'),
      'batches',coalesce((select jsonb_agg(to_jsonb(b) order by batch_number,batch_id)
        from (select distinct batch_id,supplier_id,batch_number,invoice_number,receipt_quantity
          from saved where batch_id is not null and batch_number is not null) b),'[]'),
      'invoices',coalesce((select jsonb_agg(invoice_number order by invoice_number)
        from (select distinct invoice_number from saved where nullif(invoice_number,'') is not null) i),'[]'),
      'models',coalesce((select jsonb_agg(model order by model) from (select distinct model from saved where nullif(model,'') is not null) m),'[]'))
    end)
  into result from summary s;
  if p_expected is not null and p_expected is distinct from result->>'snapshot' then
    raise exception 'Saved Issuance requirements changed. Refresh the report before continuing.' using errcode='40001';
  end if;
  return result;
end;
$report$;

create or replace function public.get_issuance_work_report_v1(p_filters jsonb default '{}',p_offset integer default 0,p_expected text default null)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select greenloop_private.issuance_work_report(p_filters,p_offset,p_expected,false)
$$;
create or replace function public.export_issuance_work_report_v1(p_filters jsonb,p_expected text)
returns jsonb language sql stable security definer set search_path=pg_catalog as $$
  select greenloop_private.issuance_work_report(p_filters,0,p_expected,true)
$$;
revoke all on function greenloop_private.issuance_work_report(jsonb,integer,text,boolean),
  public.get_issuance_work_report_v1(jsonb,integer,text),public.export_issuance_work_report_v1(jsonb,text)
  from public,anon,authenticated;
grant execute on function public.get_issuance_work_report_v1(jsonb,integer,text),public.export_issuance_work_report_v1(jsonb,text) to authenticated;

update greenloop_private.page_capability_catalog set capabilities=capabilities||'[
  {"key":"report_issuance_work","label":"View Issuance Parts & Services","write":false},
  {"key":"issuance_work_search","label":"Filter Issuance Parts & Services","write":false},
  {"key":"issuance_work_download","label":"Download Issuance Parts & Services PDF and Excel","write":false}
]'::jsonb where page_key='reports';

insert into greenloop_private.report_access_sections(report_key,config) values
  ('issuance_work','{"label":"Issuance Parts & Services","view":"report_issuance_work",
  "search":"issuance_work_search","download":"issuance_work_download","actions":["issuance_work_search","issuance_work_download"]}');
insert into greenloop_private.report_access_dependencies(capability,required_views) values
  ('issuance_work_search','"report_issuance_work"'),('issuance_work_download','"report_issuance_work"');
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_issuance_work_report_v1','{"page":"reports","capability":"report_issuance_work","read":true}'),
  ('export_issuance_work_report_v1','{"page":"reports","capability":"issuance_work_download","read":true}');

-- Add the new report to active administrators who already have Reports.
with admins as (
  select u.id,greenloop_private.user_capabilities(u.id) caps
  from public.user_profiles u
  where u.is_active and not greenloop_private.damage_tv_only(u.id)
    and exists(select 1 from public.user_roles ur join public.roles r on r.id=ur.role_id
      where ur.user_id=u.id and r.role_key::text in ('owner','super_admin'))
), grants as (
  select id,caps||jsonb_build_object('reports',(
    select jsonb_agg(distinct capability order by capability)
    from jsonb_array_elements_text(caps->'reports'||'["report_issuance_work","issuance_work_search","issuance_work_download"]'::jsonb) capability
  )) caps from admins where caps->'reports'?'view'
)
insert into greenloop_private.user_page_capabilities(user_id,capabilities)
select id,caps from grants
on conflict(user_id) do update set capabilities=jsonb_set(greenloop_private.user_page_capabilities.capabilities,'{reports}',excluded.capabilities->'reports');

update greenloop_private.page_capability_installation set hash=case identity
  when 'catalog' then (select md5(jsonb_agg(to_jsonb(c) order by page_key)::text) from greenloop_private.page_capability_catalog c)
  when 'rules' then (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  end where identity in ('catalog','rules');
update greenloop_private.report_access_config_seal set
  sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s),
  dependencies_hash=(select md5(jsonb_agg(to_jsonb(d) order by capability)::text) from greenloop_private.report_access_dependencies d)
where singleton;

create table greenloop_private.issuance_work_report_installation(identity text primary key,hash text not null);
alter table greenloop_private.issuance_work_report_installation enable row level security;
revoke all on greenloop_private.issuance_work_report_installation from public,anon,authenticated;
insert into greenloop_private.issuance_work_report_installation
select signature,md5(pg_get_functiondef(signature::regprocedure)) from unnest(array[
  'greenloop_private.issuance_work_report(jsonb,integer,text,boolean)',
  'public.get_issuance_work_report_v1(jsonb,integer,text)',
  'public.export_issuance_work_report_v1(jsonb,text)'
]) signature;

create or replace function public.get_issuance_work_report_version()
returns text language sql stable security definer set search_path=pg_catalog as $$
  select case when public.get_rma_previous_reference_version()='20261223-rma-previous-reference-1'
    and (select count(*)=3 and bool_and(coalesce(hash=md5(pg_get_functiondef(to_regprocedure(identity))),false)
      and not has_function_privilege('anon',to_regprocedure(identity),'execute')
      and has_function_privilege('authenticated',to_regprocedure(identity),'execute')=(identity like 'public.%'))
      from greenloop_private.issuance_work_report_installation)
    and exists(select 1 from greenloop_private.report_access_sections where report_key='issuance_work'
      and config->>'view'='report_issuance_work' and config->>'search'='issuance_work_search'
      and config->>'download'='issuance_work_download')
  then '20261224-issuance-work-report-1' end
$$;
revoke all on function public.get_issuance_work_report_version() from public,anon,authenticated;
grant execute on function public.get_issuance_work_report_version() to anon,authenticated;

  $ddl$;
  if public.get_issuance_work_report_version() is distinct from '20261224-issuance-work-report-1' then
    raise exception 'Issuance Parts & Services report verification failed.';
  end if;
end;
$install$;

notify pgrst,'reload schema';
commit;
select public.get_issuance_work_report_version() as installed_issuance_work_report_version;
