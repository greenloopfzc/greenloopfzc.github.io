-- Read-only stock report. Match work by saved job and device before grouping phones.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.stock_parts_services.449',0));
  if public.get_issuance_work_summary_version() is distinct from '20261224-issuance-work-summary-1' then
    raise exception 'Verify the Issuance Parts & Services Summary before installing the stock report.';
  end if;
  if to_regprocedure('public.get_stock_parts_services_version()') is not null then
    if public.get_stock_parts_services_version() is distinct from '20261224-stock-parts-services-1' then
      raise exception 'The existing Stock Parts & Services report could not be verified.';
    end if;
  end if;
end;
$preflight$;

create or replace function public.get_stock_parts_services_catalog_v1()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare names boolean:=coalesce(public.get_my_partner_name_access(),false);
begin
  perform greenloop_private.rp_require('issuance_work','search');
  return (
    with receipts as materialized (
      select r.batch_id,r.supplier_id,r.supplier_code,case when names then r.supplier_name end supplier_name,
        r.batch_number,r.invoice_number,r.received_quantity receipt_quantity
      from greenloop_private.sc_receipts() r where r.parent_batch_id is null
    )
    select jsonb_build_object('names_allowed',names,'catalogue',jsonb_build_object(
      'batches',coalesce((select jsonb_agg(to_jsonb(r) order by r.batch_number,r.batch_id) from receipts r),'[]'),
      'suppliers',coalesce((select jsonb_agg(to_jsonb(s) order by s.supplier_code,s.supplier_id)
        from (select distinct supplier_id,supplier_code,supplier_name from receipts where supplier_code is not null) s),'[]'),
      'invoices',coalesce((select jsonb_agg(invoice_number order by invoice_number)
        from (select distinct invoice_number from receipts where nullif(btrim(invoice_number),'') is not null)i),'[]'),
      'models',coalesce((select jsonb_agg(model order by model)
        from (select distinct btrim(d.model) model from public.devices d
          join public.jobs j on j.device_id=d.id and j.deleted_at is null
          where d.deleted_at is null and j.receiving_batch_id is not null and nullif(btrim(d.model),'') is not null)m),'[]')
    ))
  );
end;
$fn$;

create or replace function greenloop_private.stock_parts_services_read(
  p_filters jsonb,p_offset integer,p_expected text,p_pending boolean,p_export boolean)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  supplier_filter uuid;
  batch_filter uuid;
  invoice_filter text;
  model_filter text;
  names boolean;
  page_size integer:=case when p_export then 500 else 50 end;
  result jsonb;
begin
  perform greenloop_private.rp_require('issuance_work');
  if p_filters is null or jsonb_typeof(p_filters)<>'object' or pg_column_size(p_filters)>2048 then
    raise exception 'Choose valid Stock Parts & Services filters.' using errcode='22023';
  end if;
  if exists(select 1 from jsonb_each(p_filters) f
      where f.key not in ('supplier_id','batch_id','invoice','model')
        or jsonb_typeof(f.value)<>'string' or length(f.value#>>'{}') not between 1 and 200)
    or p_offset is null or p_offset<0 or p_offset%page_size<>0 or p_pending is null
    or (p_offset>0 or p_export or p_pending) and p_expected is null
    or p_expected is not null and p_expected!~'^[0-9a-f]{32}$' then
    raise exception 'Choose valid Stock Parts & Services filters and page.' using errcode='22023';
  end if;
  if p_filters<>'{}' then perform greenloop_private.rp_require('issuance_work','search'); end if;
  if p_export then perform greenloop_private.rp_require('issuance_work','download'); end if;
  supplier_filter:=(p_filters->>'supplier_id')::uuid;
  batch_filter:=(p_filters->>'batch_id')::uuid;
  invoice_filter:=p_filters->>'invoice';
  model_filter:=p_filters->>'model';
  names:=coalesce(public.get_my_partner_name_access(),false);

  with receipts as materialized (
    select r.batch_id,r.supplier_code,case when names then r.supplier_name end supplier_name,
      r.batch_number,r.invoice_number,r.received_quantity receipt_quantity,r.descendant_ids
    from greenloop_private.sc_receipts() r
    where r.parent_batch_id is null and (supplier_filter is null or r.supplier_id=supplier_filter)
      and (batch_filter is null or r.batch_id=batch_filter)
      and (invoice_filter is null or r.invoice_number=invoice_filter)
  ), all_jobs as materialized (
    select j.id job_id,j.device_id,j.receiving_batch_id,j.current_status::text stage,j.received_at,j.created_at,
      nullif(btrim(d.imei_1::text),'') imei,d.serial_number,nullif(btrim(d.model),'') model,d.storage_gb,d.color,
      coalesce(nullif(btrim(d.imei_1::text),''),d.id::text) phone_key,
      r.batch_id,r.supplier_code,r.supplier_name,r.batch_number,r.invoice_number,r.receipt_quantity
    from receipts r cross join lateral unnest(r.descendant_ids) m(batch_id)
    join public.jobs j on j.receiving_batch_id=m.batch_id and j.deleted_at is null
    join public.devices d on d.id=j.device_id and d.deleted_at is null
  ), scoped_jobs as materialized (
    select * from all_jobs where model_filter is null or model=model_filter
  ), phones as materialized (
    select distinct on(phone_key) * from scoped_jobs
    order by phone_key,received_at desc nulls last,created_at desc nulls last,job_id desc,batch_id
  ), jobs as materialized (
    select distinct on(j.job_id) j.job_id,j.device_id,j.phone_key,j.job_id=p.job_id current_job
    from scoped_jobs j join phones p using(phone_key)
    order by j.job_id,j.batch_id
  ), original_entered as (
    select batch_id,count(distinct phone_key) qty from all_jobs
    where batch_id=receiving_batch_id group by batch_id
  ), no_imei_returns as (
    select r.batch_id,count(*) qty,count(*) filter(where r.status='returned') handed_over
    from receipts b join public.supplier_returns r on r.batch_id=b.batch_id
    where r.archived_at is null and r.device_id is null and r.job_id is null
      and r.status in ('returned','requested','approved') group by r.batch_id
  ), receipt_totals as (
    select case when model_filter is null and count(r.receipt_quantity)=count(*)
           then coalesce(sum(r.receipt_quantity),0) end received,
      case when model_filter is null and count(r.receipt_quantity)=count(*)
           then coalesce(sum(greatest(r.receipt_quantity-coalesce(e.qty,0)-coalesce(t.qty,0),0)),0) end imei_pending,
      case when model_filter is null then coalesce(sum(t.handed_over),0) end returned_without_imei,
      case when model_filter is null then coalesce(sum(t.qty-t.handed_over),0) end return_pending_without_imei,
      case when model_filter is null then coalesce(sum(e.qty),0) end original_entered
    from receipts r left join original_entered e using(batch_id) left join no_imei_returns t using(batch_id)
  ), inspections as materialized (
    select j.job_id,j.phone_key,q.id,q.inspected_at,
      row_number() over(partition by j.job_id order by q.inspected_at desc nulls last,q.id desc)=1 latest,
      s.state='issued' released
    from jobs j join public.initial_qc_inspections q on q.job_id=j.job_id and q.device_id=j.device_id
    left join greenloop_private.qc_saved_issuance s
      on s.job_id=j.job_id and s.device_id=j.device_id and s.inspection_id=q.id
  ), qc_part as (
    select i.job_id,greenloop_private.pp_key(q.part_name) name_key,min(btrim(q.part_name)) name,
      coalesce(max(q.quantity_required) filter (where i.latest and q.status not in
        ('cancelled','not_required','manually_installed','unused_returned')),0) required,
      max(q.quantity_required) saved
    from inspections i join public.initial_qc_part_requirements q on q.inspection_id=i.id and q.job_id=i.job_id
    where q.quantity_required>0 and nullif(btrim(q.part_name),'') is not null group by i.job_id,greenloop_private.pp_key(q.part_name)
  ), requests as materialized (
    select r.id,r.job_id,r.device_id,greenloop_private.pp_key(r.part_name) name_key,btrim(r.part_name) name,
      r.status::text status,r.quantity_requested::bigint requested,
      case when exists(select 1 from greenloop_private.parts_flow_audit a
        where a.order_id=m.order_id and a.action='final_qc_rework_ordered') then 'Last QC rework'
        when r.request_source::text='initial_qc' then 'Issuance' else 'Parts request' end stage
    from jobs j join public.job_part_requests r on r.job_id=j.job_id and r.device_id=j.device_id
    left join greenloop_private.parts_flow_requests m on m.request_id=r.id
    where nullif(btrim(r.part_name),'') is not null
  ), transactions as (
    select r.id,sum(t.quantity_issued) issued,sum(coalesce(t.quantity_returned,0)) returned
    from requests r join public.part_issue_transactions t on t.part_request_id=r.id
    group by r.id
  ), ordered_parts as (
    select r.job_id,r.name_key,min(r.name) name,sum(r.requested) saved,
      coalesce(sum(r.requested) filter(where r.status<>'cancelled'),0) required,
      coalesce(sum(greatest(r.requested-coalesce(t.issued,0),0)) filter(where r.status<>'cancelled'),0) pending,
      coalesce(sum(t.issued),0) issued,coalesce(sum(t.returned),0) returned,
      string_agg(distinct r.stage,', ' order by r.stage) stages
    from requests r left join transactions t using(id) group by r.job_id,r.name_key
  ), manual_parts as (
    select j.job_id,greenloop_private.pp_key(m.part_name) name_key,min(btrim(m.part_name)) name,sum(m.quantity) manual
    from jobs j join public.lab_manual_part_installations m on m.job_id=j.job_id and m.device_id=j.device_id
    where m.quantity>0 and nullif(btrim(m.part_name),'') is not null group by j.job_id,greenloop_private.pp_key(m.part_name)
  ), part_keys as (
    select job_id,name_key from qc_part union select job_id,name_key from ordered_parts union select job_id,name_key from manual_parts
  ), parts as materialized (
    select j.phone_key,k.name_key,min(coalesce(o.name,q.name,m.name)) name,
      sum(coalesce(o.required,q.required,0)) required,
      sum(greatest(coalesce(o.saved,0),coalesce(q.saved,0))) saved,
      sum(coalesce(o.issued,0)) issued,sum(coalesce(o.returned,0)) returned,sum(coalesce(m.manual,0)) manual,
      coalesce(sum(coalesce(o.pending,greatest(q.required-coalesce(m.manual,0),0))) filter(where j.current_job),0) pending,
      string_agg(distinct concat_ws(', ',case when q.name is not null then '1st QC' end,o.stages,
        case when m.name is not null then 'Lab manual installation' end),'; ') stages
    from part_keys k join jobs j using(job_id)
    left join qc_part q using(job_id,name_key) left join ordered_parts o using(job_id,name_key)
    left join manual_parts m using(job_id,name_key)
    group by j.phone_key,k.name_key
  ), classified_service_names as materialized (
    select names.name from (
      select distinct f.check_item name from inspections i join public.initial_qc_findings f on f.inspection_id=i.id
      where f.issue_found and nullif(btrim(f.check_item),'') is not null
    ) names where public.is_initial_qc_service(names.name)
  ), service_evidence as materialized (
    select i.job_id,f.check_item name,true required,coalesce(i.released,false) released,false completed,
      i.inspected_at at,1 priority,case when i.released then '1st QC / Issuance' else '1st QC' end stage,i.latest eligible
    from inspections i join public.initial_qc_findings f on f.inspection_id=i.id and f.issue_found
    join classified_service_names n on n.name=f.check_item
    union all
    select j.job_id,v.service_name,v.is_required,false,false,v.reviewed_at,2,
      case st.department::text when 'frame' then 'B-DEPT' when 'final_qc' then 'Last QC' else 'Lab & Glass' end,true
    from jobs j join public.lab_service_reviews v on v.job_id=j.job_id
    join public.job_work_order_steps st on st.id=v.work_order_step_id
    join public.job_work_orders w on w.id=st.work_order_id and w.job_id=j.job_id and w.device_id=j.device_id
    union all
    select j.job_id,n.name,true,false,s.completed_at is not null,coalesce(s.completed_at,s.saved_at),3,'Lab & Glass',true
    from jobs j join greenloop_private.lab_only_services s on s.job_id=j.job_id
    cross join lateral jsonb_array_elements_text(s.names)n(name)
    union all
    select j.job_id,case jsonb_typeof(n.item) when 'string' then n.item#>>'{}' else n.item->>'name' end,
      coalesce(n.item->>'status','pending') not in ('cancelled','not_required','rejected'),
      coalesce(n.item->>'status' in ('confirmed','completed'),false),
      coalesce(n.item->>'status'='completed',false),coalesce(o.completed_at,o.submitted_at),3,'Parts plan',true
    from jobs j join greenloop_private.parts_flow_orders o on o.job_id=j.job_id and o.device_id=j.device_id
    cross join lateral jsonb_array_elements(o.services)n(item)
  ), service_lines as (
    select e.*,greenloop_private.pp_key(e.name) name_key
    from service_evidence e where nullif(btrim(e.name),'') is not null
  ), latest_service as (
    select distinct on(job_id,name_key) job_id,name_key,required
    from service_lines where eligible
    order by job_id,name_key,at desc nulls last,priority desc,required asc
  ), job_services as (
    select e.job_id,e.name_key,min(btrim(e.name)) name,bool_or(e.released) released,bool_or(e.completed) completed,
      bool_or(coalesce(l.required,false)) required,
      string_agg(distinct e.stage,', ' order by e.stage) stages
    from service_lines e left join latest_service l using(job_id,name_key)
    group by e.job_id,e.name_key having bool_or(e.required or e.released or e.completed)
  ), services as materialized (
    select j.phone_key,s.name_key,min(s.name) name,bool_or(s.required) required,
      bool_or(s.released) released,bool_or(s.completed) completed,
      bool_or(j.current_job and s.required and not(s.released or s.completed)) pending,
      string_agg(distinct s.stages,'; ' order by s.stages) stages
    from job_services s join jobs j using(job_id) group by j.phone_key,s.name_key
  ), phone_parts as (
    select phone_key,jsonb_agg(to_jsonb(p)-array['phone_key','name_key'] order by name_key) items,
      bool_or(p.pending>0) pending from parts p group by phone_key
  ), phone_services as (
    select phone_key,jsonb_agg(to_jsonb(s)-array['phone_key','name_key'] order by name_key) items,
      bool_or(s.pending) pending from services s group by phone_key
  ), scope_rows as materialized (
    select p.phone_key,p.job_id,p.batch_id,p.imei,p.serial_number,p.model,p.storage_gb,p.color,p.supplier_code,p.supplier_name,
      p.batch_number,p.invoice_number,p.receipt_quantity,p.stage,p.receiving_batch_id<>p.batch_id replacement,
      coalesce(a.items,'[]') parts,coalesce(s.items,'[]') services,
      case when coalesce(a.pending,false) or coalesce(s.pending,false)
        then p.stage not in ('shipped','returned_to_supplier','supplier_return_requested','return_pending',
          'qc_passed','production_pending','production_completed','ready_for_packing','ready_for_shipment')
          and greenloop_private.company_job_available(p.job_id)
        else false end pending,
      exists(select 1 from inspections i where i.job_id=p.job_id) qc_saved
    from phones p left join phone_parts a using(phone_key) left join phone_services s using(phone_key)
  ), totals as (
    select count(*) phones,count(*) filter(where pending) pending_issue,
      count(*) filter(where not qc_saved and stage in ('received','initial_qc_pending')
        and parts='[]' and services='[]') qc_pending,
      count(*) filter(where qc_saved and parts='[]' and services='[]') no_work,
      count(*) filter(where replacement) replacement_phones,
      count(*) filter(where not p_pending or pending) total,
      md5(jsonb_build_array(names,p_filters,(select to_jsonb(rt) from receipt_totals rt),
        string_agg(md5(to_jsonb(r)::text),'' order by phone_key))::text) snapshot
    from scope_rows r
  ), part_totals as (
    select min(a.name) name,count(*) phones,sum(a.required) required_qty,sum(a.issued) issued_qty,
      sum(a.returned) returned_qty,sum(a.manual) manual_qty,sum(case when r.pending then a.pending else 0 end) pending_qty
    from parts a join scope_rows r using(phone_key)
    where not p_pending or r.pending group by a.name_key
  ), service_totals as (
    select min(s.name) name,count(*) phones,count(*) filter(where s.released) released_phones,
      count(*) filter(where s.completed) completed_phones,count(*) filter(where r.pending and s.pending) pending_phones
    from services s join scope_rows r using(phone_key)
    where not p_pending or r.pending group by s.name_key
  ), paged as (
    select * from scope_rows where not p_pending or pending order by phone_key offset p_offset limit page_size
  )
  select jsonb_build_object('filters',p_filters,'pending_only',p_pending,'offset',p_offset,'names_allowed',names,
    'snapshot',t.snapshot,'total',t.total,'totals',(to_jsonb(t)-array['snapshot','total'])||to_jsonb(rt),
    'part_summary',coalesce((select jsonb_agg(to_jsonb(a) order by lower(name),name) from part_totals a),'[]'),
    'service_summary',coalesce((select jsonb_agg(to_jsonb(s) order by lower(name),name) from service_totals s),'[]'),
    'rows',coalesce((select jsonb_agg(to_jsonb(r)-array['phone_key','job_id','batch_id'] order by phone_key) from paged r),'[]'))
  into result from totals t cross join receipt_totals rt;

  if p_expected is not null and p_expected is distinct from result->>'snapshot' then
    raise exception 'Stock work changed. Refresh the report before opening details or downloading.' using errcode='40001';
  end if;
  return result;
end;
$fn$;

create or replace function public.get_stock_parts_services_page_v1(
  p_filters jsonb,p_offset integer default 0,p_expected text default null,p_pending boolean default false)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $fn$
  select greenloop_private.stock_parts_services_read(p_filters,p_offset,p_expected,p_pending,false)
$fn$;
create or replace function public.export_stock_parts_services_page_v1(
  p_filters jsonb,p_offset integer,p_expected text,p_pending boolean default false)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $fn$
  select greenloop_private.stock_parts_services_read(p_filters,p_offset,p_expected,p_pending,true)
$fn$;
revoke all on function greenloop_private.stock_parts_services_read(jsonb,integer,text,boolean,boolean),
  public.get_stock_parts_services_catalog_v1(),public.get_stock_parts_services_page_v1(jsonb,integer,text,boolean),
  public.export_stock_parts_services_page_v1(jsonb,integer,text,boolean) from public,anon,authenticated;
grant execute on function public.get_stock_parts_services_catalog_v1(),public.get_stock_parts_services_page_v1(jsonb,integer,text,boolean),
  public.export_stock_parts_services_page_v1(jsonb,integer,text,boolean) to authenticated;

insert into greenloop_private.capability_rpc_rules values
  ('get_stock_parts_services_catalog_v1','{"page":"reports","capability":"issuance_work_search","read":true}'),
  ('get_stock_parts_services_page_v1','{"page":"reports","capability":"report_issuance_work","read":true}'),
  ('export_stock_parts_services_page_v1','{"page":"reports","capability":"issuance_work_download","read":true}')
on conflict(rpc_name) do nothing;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create table if not exists greenloop_private.stock_parts_services_installation(identity text primary key,hash text not null);
alter table greenloop_private.stock_parts_services_installation enable row level security;
revoke all on greenloop_private.stock_parts_services_installation from public,anon,authenticated;
insert into greenloop_private.stock_parts_services_installation
select sig,md5(replace(pg_get_functiondef(sig::regprocedure),chr(13),'')) from unnest(array[
  'greenloop_private.stock_parts_services_read(jsonb,integer,text,boolean,boolean)',
  'public.get_stock_parts_services_catalog_v1()','public.get_stock_parts_services_page_v1(jsonb,integer,text,boolean)',
  'public.export_stock_parts_services_page_v1(jsonb,integer,text,boolean)'
]) sig on conflict(identity) do nothing;
create or replace function public.get_stock_parts_services_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $fn$
  select case when public.get_issuance_work_summary_version()='20261224-issuance-work-summary-1'
    and (select count(*)=4 and bool_and(coalesce(hash=md5(replace(pg_get_functiondef(to_regprocedure(identity)),chr(13),'')),false))
      from greenloop_private.stock_parts_services_installation)
    and not exists(select 1 from greenloop_private.stock_parts_services_installation
      where has_function_privilege('anon',to_regprocedure(identity),'EXECUTE')
         or has_function_privilege('authenticated',to_regprocedure(identity),'EXECUTE') is distinct from (identity like 'public.%'))
    and (select count(*)=3 from greenloop_private.capability_rpc_rules where
      (rpc_name,rule) in (
        ('get_stock_parts_services_catalog_v1','{"page":"reports","capability":"issuance_work_search","read":true}'::jsonb),
        ('get_stock_parts_services_page_v1','{"page":"reports","capability":"report_issuance_work","read":true}'::jsonb),
        ('export_stock_parts_services_page_v1','{"page":"reports","capability":"issuance_work_download","read":true}'::jsonb)
      ))
    then '20261224-stock-parts-services-1' end
$fn$;
revoke all on function public.get_stock_parts_services_version() from public,anon,authenticated;
grant execute on function public.get_stock_parts_services_version() to anon,authenticated;

do $verify$
begin
  if public.get_stock_parts_services_version() is distinct from '20261224-stock-parts-services-1' then
    raise exception 'Stock Parts & Services installation failed verification.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_stock_parts_services_version() as installed_stock_parts_services_version;
