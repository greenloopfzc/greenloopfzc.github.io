begin;

create or replace function public.get_available_part_stock_v1(
  p_search text default '',
  p_status text default 'all',
  p_offset integer default 0,
  p_limit integer default 50
)
returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
declare
  search_text text := lower(btrim(coalesce(p_search, '')));
  result jsonb;
begin
  perform greenloop_private.pf_cap('inventory', 'view');
  if p_status is null or p_status not in ('all', 'in', 'out')
     or p_offset is null or p_offset < 0
     or p_limit is null or p_limit not between 1 and 50
     or length(search_text) > 160 then
    raise exception 'Select a valid stock filter and page.' using errcode = '22023';
  end if;
  if search_text <> '' or p_status <> 'all' then
    perform greenloop_private.pf_cap('inventory', 'search');
  end if;

  with stock as materialized (
    select b.sku::text as lot, btrim(b.part_name::text) as part_name, b.stock_quantity
    from public.get_part_inventory_breakdown() b
    where (p_status = 'all' or (p_status = 'in' and b.stock_quantity > 0)
      or (p_status = 'out' and b.stock_quantity <= 0))
  ), latest_receipt as (
    select distinct on (r.sku::text)
      r.sku::text as lot, r.invoice_number, r.source_origin, r.quantity_received,
      r.total_cost, r.unit_cost, r.notes
    from greenloop_private.filter_get_part_inventory_receipts(150) r
    where exists (select 1 from stock s where s.lot = r.sku::text)
    order by r.sku::text, r.received_at desc nulls last, r.receipt_number desc nulls last
  ), matched as materialized (
    select s.lot, s.part_name, s.stock_quantity, r.invoice_number, r.source_origin,
      r.quantity_received, r.total_cost, r.unit_cost, r.notes
    from stock s
    left join latest_receipt r using (lot)
    where search_text = '' or strpos(lower(concat_ws(' ', s.part_name, r.invoice_number, r.notes)), search_text) > 0
  ), page as (
    select *, row_number() over (
      order by (stock_quantity > 0) desc nulls last, lower(part_name), invoice_number, lot
    ) as display_order
    from matched
    order by display_order
    offset p_offset limit p_limit
  )
  select jsonb_build_object(
    'total', (select count(*) from matched),
    'rows', coalesce(jsonb_agg(to_jsonb(page) - 'lot' - 'display_order' order by display_order), '[]'::jsonb)
  )
  into result
  from page;

  return result;
end;
$$;

revoke all on function public.get_available_part_stock_v1(text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.get_available_part_stock_v1(text, text, integer, integer) to authenticated;

commit;

select 'Available Stock receipt columns installed' as result;
