-- Extend the existing paginated IMEI lookup with two read-only phone flags.
begin;

do $install$
declare
  api constant regprocedure := 'public.get_imei_bulk_history_list_v1(text[],integer,integer)'::regprocedure;
  reader constant regprocedure := 'greenloop_private.ibh_list(text[],integer,integer)'::regprocedure;
  needle constant text := $anchor$'current_status',coalesce(j.current_status::text,d.current_status::text)$anchor$;
  definition text := pg_get_functiondef(reader);
  before_hash text := md5(definition);
  after_hash text;
begin
  if public.get_imei_bulk_history_version() is distinct from '20261109-imei-bulk-history-1'
    or public.get_customer_rma_version() is distinct from '20261128-customer-rma-1'
    or public.get_esim_stock_version() is distinct from '20261125-esim-stock-1'
    or not exists (select 1 from greenloop_private.office_routines o
      where to_regprocedure(o.identity)=api and to_regprocedure(o.implementation)=reader
        and o.original_hash=before_hash and o.wrapped_hash=md5(pg_get_functiondef(api))) then
    raise exception 'The existing bulk IMEI reader, eSIM and Customer RMA updates could not be verified.';
  end if;

  if position('-- imei-bulk-rma-389' in definition)>0 then return; end if;
  if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then
    raise exception 'The bulk IMEI row definition differs from the reviewed version.';
  end if;

  execute replace(definition,needle,$field$
    -- imei-bulk-rma-389
    'esim_only',case when d.id is not null then coalesce(greenloop_private.esim_stock_class(
      d.brand,d.device_platform::text,d.model,d.specification_region
    ) in ('esim_only_by_a_number','esim_only_by_model','likely_esim_only_by_region'),false) end,
    'is_rma',case when d.id is not null then exists(
      select 1 from greenloop_private.customer_rma_cases r
      join public.jobs rma_job on rma_job.id=r.job_id and rma_job.deleted_at is null
      where r.device_id=d.id
    ) end,
$field$||needle);

  after_hash:=md5(pg_get_functiondef(reader));
  update greenloop_private.office_routines set original_hash=after_hash
    where to_regprocedure(identity)=api and original_hash=before_hash;
  update greenloop_private.imei_bulk_history_installation set hash=after_hash
    where to_regprocedure(identity)=reader and hash=before_hash;
end;
$install$;

create or replace function public.get_imei_bulk_rma_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when public.get_imei_bulk_history_version()='20261109-imei-bulk-history-1'
    and public.get_customer_rma_version()='20261128-customer-rma-1'
    and public.get_esim_stock_version()='20261125-esim-stock-1'
    and exists (select 1 from greenloop_private.office_routines o
      join pg_proc p on p.oid=to_regprocedure(o.implementation)
      where to_regprocedure(o.identity)='public.get_imei_bulk_history_list_v1(text[],integer,integer)'::regprocedure
        and o.original_hash=md5(pg_get_functiondef(p.oid))
        and position('-- imei-bulk-rma-389' in p.prosrc)>0)
    then '20261128-imei-bulk-rma-1'
  end;
$version$;
revoke all on function public.get_imei_bulk_rma_version() from public,anon,authenticated;
grant execute on function public.get_imei_bulk_rma_version() to anon,authenticated;

do $verify$
begin
  if public.get_imei_bulk_rma_version() is distinct from '20261128-imei-bulk-rma-1' then
    raise exception 'The bulk IMEI e-Sim/RMA update did not verify.';
  end if;
end;
$verify$;

notify pgrst,'reload schema';
commit;
select public.get_imei_bulk_rma_version() as installed_imei_bulk_rma_version;
