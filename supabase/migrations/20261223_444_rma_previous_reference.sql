-- Read prior supplier and customer information through an authorized RMA phone preview.
begin;
set local lock_timeout='5s';
set local search_path=pg_catalog;

do $install$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.rma_previous_reference.444',0));
  if public.get_rma_user_access_version() is distinct from '20261223-rma-user-access-1' then
    raise exception 'Verify the RMA Entry and Access update before installing Previous Reference.';
  end if;
  if to_regprocedure('public.get_rma_previous_reference_version()') is not null then
    if public.get_rma_previous_reference_version() is distinct from '20261223-rma-previous-reference-1' then
      raise exception 'The existing RMA Previous Reference installation could not be verified.';
    end if;
    return;
  elsif to_regprocedure('greenloop_private.rma_previous_reference(jsonb)') is not null
      or to_regclass('greenloop_private.rma_previous_reference_installation') is not null then
    raise exception 'Unexpected partial RMA Previous Reference installation.';
  end if;
  execute $ddl$

create or replace function greenloop_private.rma_previous_reference(info jsonb)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare
  phone_job public.jobs%rowtype;
  saved_case greenloop_private.customer_rma_cases%rowtype;
  batch_id uuid;
  original_batches uuid[];
  export_item_id uuid;
  see_names boolean;
  supplier text;
  batch text;
  customer text;
  box text;
begin
  -- An unknown IMEI has no prior context. The selected receipt is never a fallback source.
  select j.* into phone_job from public.jobs j
    where j.id=(info->>'job_id')::uuid and j.device_id=(info->>'device_id')::uuid and j.deleted_at is null;
  if not found then return null; end if;
  select c.* into saved_case from greenloop_private.customer_rma_cases c
    where c.id=(info->>'existing_case')::uuid and c.job_id=phone_job.id and c.device_id=phone_job.device_id;
  see_names:=coalesce(public.get_my_partner_name_access(),false);

  batch_id:=coalesce((info->>'original_batch_id')::uuid,saved_case.original_batch_id,phone_job.receiving_batch_id);
  select array_agg(distinct x.original_batch_id) into original_batches
    from greenloop_private.srp_receipts x where x.replacement_batch_id=batch_id;
  if cardinality(original_batches)>1 then
    raise exception 'The original stock receipt could not be verified.' using errcode='22023';
  end if;
  batch_id:=coalesce(original_batches[1],batch_id);
  select concat_ws(' ',nullif(s.supplier_code,'')||
      case when b.planned_quantity is not null then '-('||b.planned_quantity||')' else '' end,
      case when see_names then nullif(s.company_name,'') end),
    nullif(b.batch_number,'')||
      case when b.planned_quantity is not null then '-('||b.planned_quantity||')' else '' end
  into supplier,batch
  from (values(batch_id)) src(id)
  left join public.receiving_batches b on b.id=src.id
  left join public.suppliers s on s.id=coalesce(b.supplier_id,case when b.id is null then phone_job.supplier_id end);

  export_item_id:=coalesce((info->>'original_item_id')::uuid,saved_case.original_item_id);
  select concat_ws(' ',coalesce(nullif(w.customer_code,''),nullif(c.customer_code,'')),
      case when see_names then coalesce(nullif(w.customer_name,''),nullif(c.company_name,'')) end),
    coalesce(nullif(info->>'original_box_number',''),nullif(saved_case.original_box_number,''),nullif(b.box_number,''))
  into customer,box
  from (values(export_item_id)) src(id)
  left join public.export_box_items i on i.id=src.id and i.device_id=phone_job.device_id
  left join greenloop_private.box_workflow w on w.box_id=i.box_id
  left join public.export_boxes b on b.id=i.box_id
  left join public.customers c on c.id=coalesce(w.customer_id,(info->>'customer_id')::uuid,saved_case.customer_id,phone_job.customer_id);

  return nullif(jsonb_strip_nulls(jsonb_build_object('supplier',nullif(supplier,''),'batch',batch,
    'customer',nullif(customer,''),'export_box',box)),'{}'::jsonb);
end;
$body$;
revoke all on function greenloop_private.rma_previous_reference(jsonb) from public,anon,authenticated;

do $preview$
declare
  reader constant regprocedure := 'public.preview_rma_receipt_phone_v1(uuid,text)'::regprocedure;
  old_pattern constant text := $pattern$jsonb_build_object\([[:space:]]*'already_saved'[[:space:]]*,[[:space:]]*info[[:space:]]*\?[[:space:]]*'existing_case'[[:space:]]*,[[:space:]]*'receipt'[[:space:]]*,[[:space:]]*greenloop_private\.rma_receipt_display\(receipt\)[[:space:]]*\)$pattern$;
  new_fragment constant text := $fragment$jsonb_build_object('already_saved',info?'existing_case','receipt',greenloop_private.rma_receipt_display(receipt),
       'previous_reference_data',greenloop_private.rma_previous_reference(info))$fragment$;
  ddl text:=pg_get_functiondef(reader);
begin
  if strpos(ddl,new_fragment)>0 then return; end if;
  if (select count(*) from regexp_matches(ddl,old_pattern,'g'))<>1 then
    raise exception 'The existing RMA preview return boundary could not be verified.';
  end if;
  ddl:=regexp_replace(ddl,old_pattern,new_fragment);
  if strpos(ddl,new_fragment)=0 then raise exception 'The RMA preview patch could not be verified.'; end if;
  execute ddl;
end;
$preview$;

create table if not exists greenloop_private.rma_previous_reference_installation (
  identity text primary key,
  hash text not null
);
alter table greenloop_private.rma_previous_reference_installation enable row level security;
revoke all on greenloop_private.rma_previous_reference_installation from public,anon,authenticated;
insert into greenloop_private.rma_previous_reference_installation
select signature,md5(pg_get_functiondef(signature::regprocedure)) from unnest(array[
  'greenloop_private.rma_previous_reference(jsonb)','public.preview_rma_receipt_phone_v1(uuid,text)'
]) signature on conflict(identity) do nothing;

create or replace function public.get_rma_previous_reference_version()
returns text language sql stable security definer set search_path=pg_catalog as $body$
  select case when public.get_rma_user_access_version()='20261223-rma-user-access-1'
    and (select count(*)=2 and bool_and(coalesce(hash=md5(pg_get_functiondef(to_regprocedure(identity))),false))
      from greenloop_private.rma_previous_reference_installation)
    and strpos(pg_get_functiondef('public.preview_rma_receipt_phone_v1(uuid,text)'::regprocedure),
      $$'previous_reference_data',greenloop_private.rma_previous_reference(info)$$)>0
    and not has_function_privilege('authenticated','greenloop_private.rma_previous_reference(jsonb)','EXECUTE')
    and not has_function_privilege('anon','greenloop_private.rma_previous_reference(jsonb)','EXECUTE')
    and (select relrowsecurity from pg_class where oid='greenloop_private.rma_previous_reference_installation'::regclass)
    and not has_table_privilege('authenticated','greenloop_private.rma_previous_reference_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and not has_table_privilege('anon','greenloop_private.rma_previous_reference_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
  then '20261223-rma-previous-reference-1' end;
$body$;
revoke all on function public.get_rma_previous_reference_version() from public,anon,authenticated;
grant execute on function public.get_rma_previous_reference_version() to anon,authenticated;

  $ddl$;
  if public.get_rma_previous_reference_version() is distinct from '20261223-rma-previous-reference-1' then
    raise exception 'RMA Previous Reference installation could not be verified.';
  end if;
end;
$install$;
notify pgrst,'reload schema';
commit;
select public.get_rma_previous_reference_version() as installed_rma_previous_reference_version;
