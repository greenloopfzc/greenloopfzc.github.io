-- Add canonical original Stock / Batch to RMA Stock, including grouped and exported rows.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';

do $check$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.rma_ready_stock_details.455',0));
  if to_regprocedure('public.get_rma_ready_stock_details_version()') is null then
    raise exception 'Install the existing RMA Ready Stock details update first.';
  end if;
  if coalesce(public.get_rma_ready_stock_details_version(),'') not in
      ('20261229-rma-ready-stock-details-1','20261229-rma-ready-stock-details-2') then
    raise exception 'The existing RMA Stock details installation could not be verified.';
  end if;
end;
$check$;

-- Keep the original report RPC available. The additional arguments identify
-- the UI's snapshot-checked views without changing its Ready Stock capability.
create or replace function public.get_rma_ready_report_v1(
  p_from date,p_to date,p_offset integer,p_view text,p_show_color boolean,p_filter jsonb,p_snapshot text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  names boolean;
  page_size constant integer:=case when p_view='download' then 250 else 50 end;
  result jsonb;
  selected_group text:=p_filter->>'group';
  selected_model text:=p_filter->>'model';
begin
  perform greenloop_private.pf_cap('ready_stock','view');
  if not coalesce(public.has_role(array[
    'super_admin','owner','manager','production','final_qc','shop_staff'
  ]::public.app_role_key[]),false) then
    raise exception 'Ready Stock view permission is required.' using errcode='42501';
  end if;
  if not coalesce(p_view in ('groups','models','matrix','phones','download'),false)
    or p_offset is null or p_offset<0 or p_offset%page_size<>0 or p_show_color is null
    or (p_from is not null and not isfinite(p_from)) or (p_to is not null and not isfinite(p_to))
    or p_from>p_to or p_snapshot is not null and p_snapshot!~'^[a-f0-9]{32}$'
    or (p_offset>0 or p_view in ('matrix','phones','download')) and p_snapshot is null then
    raise exception 'Choose valid RMA Stock filters and refresh the list.' using errcode='22023';
  end if;
  if (case p_view
    when 'matrix' then p_filter is distinct from jsonb_build_object('model',selected_model)
      or nullif(selected_model,'') is null
    when 'phones' then not coalesce(
      selected_group~'^[a-f0-9]{32}$' and p_filter=jsonb_build_object('group',selected_group)
      or nullif(selected_model,'') is not null and nullif(p_filter->>'grade','') is not null
        and jsonb_typeof(p_filter->'gb') in ('number','null')
        and p_filter=jsonb_build_object('model',selected_model,'gb',p_filter->'gb','grade',p_filter->>'grade'),
      false)
    else p_filter is not null end) then
    raise exception 'Choose a valid RMA Stock group or model.' using errcode='22023';
  end if;
  names:=coalesce(public.get_my_partner_name_access(),false);

  with recursive ready_cases as materialized (
    select r.id case_id,ready.job_id,d.id device_id,nullif(btrim(d.imei_1::text),'') imei,
      nullif(btrim(d.serial_number),'') serial_number,
      coalesce(nullif(btrim(d.model),''),'Unknown model') model,d.storage_gb,
      nullif(btrim(d.color),'') color,ready.final_grade,
      nullif(btrim(r.original_box_number),'') original_box_number,
      customer.customer_code,case when names then customer.company_name end customer_name,
      coalesce(r.original_batch_id,original_job.receiving_batch_id,current_job.receiving_batch_id) source_batch_id,
      ready.passed_at ready_at,(ready.passed_at at time zone 'Asia/Dubai')::date ready_date
    from greenloop_private.rsbe_current(null,null) ready
    join greenloop_private.customer_rma_cases r on r.job_id=ready.job_id and r.device_id=ready.device_id
    join public.devices d on d.id=ready.device_id
    join public.jobs current_job on current_job.id=ready.job_id and current_job.device_id=d.id
    left join public.export_box_items original_item on original_item.id=r.original_item_id and original_item.device_id=d.id
    left join public.jobs original_job on original_job.id=original_item.job_id and original_job.device_id=d.id
    left join greenloop_private.rma_receipt_entries e on e.case_id=r.id and e.device_id=r.device_id
    left join greenloop_private.rma_receipts receipt on receipt.id=e.receipt_id
    left join public.customers customer on customer.id=coalesce(r.customer_id,receipt.customer_id)
    where greenloop_private.rma_ready_after_qc(r.job_id,r.opening_stock,r.recorded_at)
      and (p_from is null or (ready.passed_at at time zone 'Asia/Dubai')::date>=p_from)
      and (p_to is null or (ready.passed_at at time zone 'Asia/Dubai')::date<=p_to)
  ), parents as materialized (
    -- A missing or ambiguous parent cannot produce an asserted original label.
    select replacement_batch_id child,case when count(distinct original_batch_id)=1
      then (array_agg(distinct original_batch_id))[1] end parent
    from greenloop_private.srp_receipts group by replacement_batch_id
  ), receipt_path(source_id,batch_id,visited) as (
    select distinct source_batch_id,source_batch_id,array[source_batch_id]
    from ready_cases where source_batch_id is not null
    union all
    select p.source_id,l.parent,p.visited||l.parent from receipt_path p
    join parents l on l.child=p.batch_id and l.parent is not null
    where not l.parent=any(p.visited)
  ), receipt_roots as (
    select p.source_id,p.batch_id from receipt_path p
    where not exists(select 1 from parents l where l.child=p.batch_id)
  ), scoped as materialized (
    select r.*,b.id receipt_id,nullif(btrim(b.batch_number),'') batch_number,
      b.planned_quantity receipt_quantity
    from ready_cases r left join receipt_roots rt on rt.source_id=r.source_batch_id
    left join public.receiving_batches b on b.id=rt.batch_id
  ), membership as materialized (
    select count(*) phone_total,md5(jsonb_build_array(p_from,p_to,names,
      string_agg(md5(to_jsonb(s)::text),'' order by s.device_id,s.case_id))::text) snapshot
    from scoped s
  ), phones as materialized (
    select s.*,lower(s.model) model_key,case when p_show_color then s.color end group_color,
      md5(jsonb_build_array(s.model,s.storage_gb,s.final_grade,s.customer_code,s.customer_name,
        s.original_box_number,s.ready_date,s.receipt_id,s.batch_number,s.receipt_quantity,
        case when p_show_color then s.color end)::text) group_key
    from scoped s
  ), chosen as materialized (
    select p.* from phones p
    where case p_view when 'matrix' then p.model_key=selected_model
      when 'phones' then case when selected_group is not null then p.group_key=selected_group
        else p.model_key=selected_model and p.final_grade=p_filter->>'grade'
          and coalesce(to_jsonb(p.storage_gb),'null'::jsonb)=p_filter->'gb' end
      else true end
  ), groups as (
    select p.group_key,p.model,p.storage_gb,p.group_color color,p.final_grade,
      p.customer_code,p.customer_name,p.original_box_number,p.ready_date,p.batch_number,p.receipt_quantity,count(*) quantity
    from chosen p where p_view='groups'
    group by p.group_key,p.model,p.storage_gb,p.group_color,p.final_grade,
      p.customer_code,p.customer_name,p.original_box_number,p.ready_date,p.batch_number,p.receipt_quantity
  ), models as (
    select p.model_key,min(p.model) model,count(*) quantity
    from chosen p where p_view='models' group by p.model_key
  ), cells as (
    select p.storage_gb,p.final_grade,count(*) quantity
    from chosen p where p_view='matrix' group by p.storage_gb,p.final_grade
  ), matrix as (
    select c.storage_gb,sum(c.quantity) quantity,jsonb_object_agg(c.final_grade,c.quantity) grades
    from cells c group by c.storage_gb
  ), records as (
    select to_jsonb(g) row_data,row_number() over(order by g.ready_date desc,lower(g.model),
      g.storage_gb,g.final_grade,g.batch_number,g.customer_code,g.original_box_number,g.group_key) seq from groups g
    union all
    select to_jsonb(m),row_number() over(order by m.model_key) from models m
    union all
    select to_jsonb(m),row_number() over(order by m.storage_gb) from matrix m
    union all
    select to_jsonb(p)-array['case_id','job_id','device_id','ready_at','group_color','group_key','source_batch_id','receipt_id'],
      row_number() over(order by p.model_key,p.storage_gb,p.final_grade,p.imei,p.serial_number,p.device_id)
    from chosen p where p_view in ('phones','download')
  ), page as (
    select r.* from records r order by seq offset p_offset limit page_size
  )
  select jsonb_build_object('from',p_from,'to',p_to,'view',p_view,'show_color',p_show_color,
    'filter',p_filter,'offset',p_offset,'limit',page_size,'names_allowed',names,
    'snapshot',m.snapshot,'phone_total',m.phone_total,'selected_total',(select count(*) from chosen),
    'grades',coalesce((select jsonb_agg(g.final_grade order by g.final_grade)
      from (select distinct c.final_grade from cells c) g),'[]'::jsonb),
    'total',(select count(*) from records),'rows',coalesce((select jsonb_agg(p.row_data order by p.seq) from page p),'[]'::jsonb))
  into result from membership m;

  if p_snapshot is not null and result->>'snapshot' is distinct from p_snapshot then
    raise exception 'RMA Stock changed. Refresh the list before opening details or downloading.' using errcode='40001';
  end if;
  if p_view in ('matrix','phones') and result->>'selected_total'='0' then
    raise exception 'This RMA Stock group is no longer available. Refresh the list.' using errcode='40001';
  end if;
  return result;
end;
$fn$;

revoke all on function public.get_rma_ready_report_v1(date,date,integer,text,boolean,jsonb,text)
  from public,anon,authenticated;
grant execute on function public.get_rma_ready_report_v1(date,date,integer,text,boolean,jsonb,text)
  to authenticated;

create table if not exists greenloop_private.rma_ready_stock_details_installation(identity text primary key,hash text not null);
alter table greenloop_private.rma_ready_stock_details_installation enable row level security;
revoke all on greenloop_private.rma_ready_stock_details_installation from public,anon,authenticated;
insert into greenloop_private.rma_ready_stock_details_installation
select sig,md5(replace(pg_get_functiondef(sig::regprocedure),chr(13),''))
from (values ('public.get_rma_ready_report_v1(date,date,integer,text,boolean,jsonb,text)')) def(sig)
on conflict(identity) do update set hash=excluded.hash;

create or replace function public.get_rma_ready_stock_details_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $fn$
  select case when exists(select 1 from greenloop_private.rma_ready_stock_details_installation i
      where i.identity='public.get_rma_ready_report_v1(date,date,integer,text,boolean,jsonb,text)'
        and i.hash=md5(replace(pg_get_functiondef(to_regprocedure(i.identity)),chr(13),''))
        and has_function_privilege('authenticated',to_regprocedure(i.identity),'EXECUTE')
        and not has_function_privilege('anon',to_regprocedure(i.identity),'EXECUTE'))
    and exists(select 1 from greenloop_private.capability_rpc_rules
      where rpc_name='get_rma_ready_report_v1' and rule='{"page":"ready_stock","capability":"view","read":true}'::jsonb)
    then '20261229-rma-ready-stock-details-2' end
$fn$;
revoke all on function public.get_rma_ready_stock_details_version() from public,anon,authenticated;
grant execute on function public.get_rma_ready_stock_details_version() to anon,authenticated;

do $verify$
begin
  if public.get_rma_ready_stock_details_version() is distinct from '20261229-rma-ready-stock-details-2' then
    raise exception 'RMA Stock details verification failed.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_ready_stock_details_version() as installed_rma_ready_stock_details_version;
