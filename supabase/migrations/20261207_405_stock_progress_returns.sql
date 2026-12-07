-- Include confirmed supplier returns alongside the current company workflow.
begin;
set local lock_timeout = '5s';

do $install$
declare
  signature constant text := 'public.get_company_stock_progress_v2(uuid,uuid,text,integer,boolean,text)';
  source_oid regprocedure := to_regprocedure(signature);
  ddl text;
  edit record;
begin
  if source_oid is null or
     public.get_company_stock_progress_download_version() is distinct from '20261123-stock-progress-download-1' then
    raise exception 'Install the verified Stock Progress downloads first.';
  end if;

  ddl := replace(pg_get_functiondef(source_oid), chr(13), '');
  if strpos(ddl, 'stock-progress-confirmed-returns-405') > 0 then
    return;
  end if;

  for edit in select * from (values
    ($old$  ), selected as materialized ($old$,
     $new$  ), returned_stock as materialized (
    -- Same classified rows and original receipt rollup as Supplier Progress.
    -- Only read return counts here; linked replacements and return details are not needed.
    select r.batch_id,
      coalesce(nullif(btrim(regexp_replace(btrim(phone->>'model'), '^iphone[[:space:]]+', '', 'i')), ''), 'Unspecified') model,
      (phone->>'storage_gb')::integer storage_gb
    from greenloop_private.aid_rows('{}'::jsonb) p(phone)
    join receipts r on (phone->>'batch_id')::uuid = any(r.descendant_ids)
    where phone->>'category' = 'returned'
  ), selected as materialized ( /* stock-progress-confirmed-returns-405 */$new$),
    ($old$  ), grouped as materialized (
    select min(model) model, storage_gb, count(*) quantity,$old$,
     $new$    union all
    select s.model, s.storage_gb, false ready, 'returned' stage
    from returned_stock s join receipts r on r.batch_id = s.batch_id
    where (p_supplier_id is null or r.supplier_id = p_supplier_id)
      and (p_batch_id is null or r.batch_id = p_batch_id)
      and (p_invoice is null or r.invoice_number = p_invoice)
  ), grouped as materialized (
    select min(model) model, storage_gb, count(*) filter (where stage <> 'returned') quantity,
      count(*) filter (where stage = 'returned') returned,$new$),
    ($old$    select coalesce(sum(quantity),0) quantity,$old$,
     $new$    select coalesce(sum(quantity),0) quantity, coalesce(sum(returned),0) returned,$new$),
    ($old$      from receipts r where exists (select 1 from stock s where s.batch_id = r.batch_id)$old$,
     $new$      from receipts r where exists (select 1 from stock s where s.batch_id = r.batch_id)
        or exists (select 1 from returned_stock s where s.batch_id = r.batch_id)$new$)
  ) patches(before_text, after_text) loop
    edit.before_text := replace(edit.before_text, chr(13), '');
    edit.after_text := replace(edit.after_text, chr(13), '');
    if cardinality(string_to_array(ddl, edit.before_text)) is distinct from 2 then
      raise exception 'Stock Progress source differs at %', left(edit.before_text, 75);
    end if;
    ddl := replace(ddl, edit.before_text, edit.after_text);
  end loop;

  execute ddl;
  update greenloop_private.stock_progress_download_installation
    set hash = md5(pg_get_functiondef(source_oid))
    where identity = signature;
  if not found or public.get_company_stock_progress_download_version() is distinct from '20261123-stock-progress-download-1' then
    raise exception 'Updated Stock Progress download boundary could not be verified.';
  end if;
end;
$install$;

create or replace function public.get_company_stock_progress_returns_version()
returns text language sql stable security definer set search_path = pg_catalog, public as $version$
  select case when public.get_company_stock_progress_download_version() = '20261123-stock-progress-download-1'
    and strpos(pg_get_functiondef(to_regprocedure('public.get_company_stock_progress_v2(uuid,uuid,text,integer,boolean,text)')),
      'stock-progress-confirmed-returns-405') > 0
  then '20261207-stock-progress-returns-1' end;
$version$;
revoke all on function public.get_company_stock_progress_returns_version() from public, anon, authenticated;
grant execute on function public.get_company_stock_progress_returns_version() to anon, authenticated;

do $verify$
begin
  if public.get_company_stock_progress_returns_version() is distinct from '20261207-stock-progress-returns-1' then
    raise exception 'Stock Progress returns verification failed.';
  end if;
end;
$verify$;
notify pgrst, 'reload schema';
commit;
select public.get_company_stock_progress_returns_version() as installed_stock_progress_returns_version;
