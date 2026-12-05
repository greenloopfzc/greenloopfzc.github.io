begin;

alter table public.part_inventory_receipts
  add column if not exists part_model text,
  add column if not exists part_color text,
  add column if not exists battery_capacity text
    check (battery_capacity in ('High Capacity', 'Standard Capacity')),
  alter column total_cost drop not null,
  alter column unit_cost drop not null;

create or replace function public.receive_part_inventory_with_invoice_v2(
  p_part_name text, p_invoice_number text, p_source_origin text,
  p_quantity_received integer, p_total_cost numeric, p_notes text,
  p_part_model text, p_part_color text, p_battery_capacity text
)
returns jsonb language plpgsql volatile security definer
set search_path = pg_catalog, public
as $$
declare
  part_name text := nullif(regexp_replace(btrim(p_part_name), '\s+', ' ', 'g'), '');
  invoice text := nullif(regexp_replace(btrim(p_invoice_number), '\s+', ' ', 'g'), '');
  origin text := lower(btrim(p_source_origin));
  v_part_model text := nullif(regexp_replace(btrim(p_part_model), '\s+', ' ', 'g'), '');
  v_part_color text := nullif(regexp_replace(btrim(p_part_color), '\s+', ' ', 'g'), '');
  capacity text := nullif(btrim(p_battery_capacity), '');
  stock_sku text;
  saved record;
begin
  perform greenloop_private.pf_cap('inventory', 'view');
  perform greenloop_private.pf_cap('inventory', 'entry');
  if part_name is null or invoice is null or origin is null or origin not in ('local', 'china', 'other')
    or p_quantity_received is null or p_quantity_received < 1
    or length(v_part_model) > 100 or length(v_part_color) > 100
    or capacity not in ('High Capacity', 'Standard Capacity') then
    raise exception 'Enter valid part, invoice, origin, quantity and optional part details.' using errcode = '22023';
  end if;
  if p_total_cost is not null and (p_total_cost < 0 or p_total_cost > 9999999999.99 or p_total_cost <> round(p_total_cost, 2)) then
    raise exception 'Enter a non-negative total cost with up to two decimal places.' using errcode = '22023';
  end if;

  -- Preserve the original invoice lot for priced receipts without optional details.
  -- An unpriced lot has no cost basis to blend into a priced lot.
  if v_part_model is null and v_part_color is null and capacity is null and p_total_cost is not null then
    stock_sku := 'PART-' || upper(btrim(regexp_replace(part_name, '[^A-Za-z0-9]+', '-', 'g'), '-'))
      || '-' || upper(btrim(regexp_replace(invoice, '[^A-Za-z0-9]+', '-', 'g'), '-'));
  else
    stock_sku := 'PART-V2-' || upper(md5(jsonb_build_array(
      lower(part_name), lower(invoice), origin, lower(v_part_model), lower(v_part_color), capacity,
      p_total_cost is null
    )::text));
  end if;
  stock_sku := btrim(stock_sku, '-');
  perform pg_advisory_xact_lock(hashtextextended(stock_sku, 40120261205));

  select * into strict saved from public.receive_part_inventory_with_invoice(
    stock_sku, part_name, invoice, origin, p_quantity_received, coalesce(p_total_cost, 0), p_notes
  );
  update public.part_inventory_receipts r
  set part_model = v_part_model,
      part_color = v_part_color,
      battery_capacity = capacity,
      total_cost = case when p_total_cost is null then null else r.total_cost end,
      unit_cost = case when p_total_cost is null then null else r.unit_cost end
  where r.inventory_part_id = saved.inventory_part_id and r.receipt_number = saved.receipt_number;
  if not found then
    raise exception 'The saved receipt could not be verified.' using errcode = '40001';
  end if;
  return to_jsonb(saved) || jsonb_build_object(
    'average_unit_cost', case when p_total_cost is not null then saved.average_unit_cost end
  );
end;
$$;

create or replace function public.get_part_inventory_receipt_details_v1(
  p_source text, p_filters jsonb default '{}', p_offset integer default 0,
  p_limit integer default 50, p_sort_by text default null, p_sort_direction text default 'asc'
)
returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
declare
  report jsonb;
  rows jsonb;
begin
  perform greenloop_private.pf_cap('inventory', 'view');
  if p_source is distinct from 'inventory_receipts' then
    raise exception 'Choose a parts receipt report.' using errcode = '22023';
  end if;
  report := public.get_sorted_filter_records_v1(p_source,p_filters,p_offset,p_limit,p_sort_by,p_sort_direction);
  select coalesce(jsonb_agg(x.item || jsonb_build_object(
    'part_model', r.part_model, 'part_color', r.part_color, 'battery_capacity', r.battery_capacity
  ) order by x.position), '[]'::jsonb)
  into rows
  from jsonb_array_elements(report -> 'rows') with ordinality x(item, position)
  left join public.part_inventory_receipts r on r.id = (x.item ->> 'id')::uuid;
  return jsonb_set(report, '{rows}', rows);
end;
$$;

create or replace function public.get_available_part_stock_v1(
  p_search text default '', p_status text default 'all', p_offset integer default 0, p_limit integer default 50
)
returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
declare
  search_text text := lower(btrim(coalesce(p_search, '')));
  result jsonb;
begin
  perform greenloop_private.pf_cap('inventory', 'view');
  if p_status is null or p_status not in ('all','in','out') or p_offset is null or p_offset < 0
    or p_limit is null or p_limit not between 1 and 50 or length(search_text) > 160 then
    raise exception 'Select a valid stock filter and page.' using errcode = '22023';
  end if;
  if search_text <> '' or p_status <> 'all' then
    perform greenloop_private.pf_cap('inventory', 'search');
  end if;
  with stock as materialized (
    select b.id, btrim(b.part_name::text) as part_name, b.stock_quantity
    from public.get_part_inventory_breakdown() b
    where p_status = 'all' or (p_status = 'in' and b.stock_quantity > 0) or (p_status = 'out' and b.stock_quantity <= 0)
  ), matched as materialized (
    select s.id, s.part_name, s.stock_quantity, r.invoice_number, r.source_origin, r.quantity_received,
      r.total_cost, r.unit_cost, r.notes, r.part_model, r.part_color, r.battery_capacity
    from stock s
    left join lateral (
      select pr.invoice_number, pr.source_origin, pr.quantity_received, pr.total_cost,
        pr.unit_cost, pr.notes, pr.part_model, pr.part_color, pr.battery_capacity
      from public.part_inventory_receipts pr
      where pr.inventory_part_id = s.id
      order by pr.received_at desc, pr.receipt_number desc
      limit 1
    ) r on true
    where search_text = '' or strpos(lower(concat_ws(' ', s.part_name, r.invoice_number, r.notes,
      r.part_model,r.part_color,r.battery_capacity)), search_text) > 0
  ), page as (
    select *, row_number() over (
      order by (stock_quantity > 0) desc nulls last, lower(part_name), invoice_number, id
    ) as display_order
    from matched
    order by display_order
    offset p_offset limit p_limit
  )
  select jsonb_build_object('total', (select count(*) from matched),
    'rows', coalesce(jsonb_agg(to_jsonb(page) - 'id' - 'display_order' order by display_order), '[]'::jsonb))
  into result
  from page;
  return result;
end;
$$;

revoke all on function public.receive_part_inventory_with_invoice_v2(text,text,text,integer,numeric,text,text,text,text) from public, anon, authenticated;
revoke all on function public.get_part_inventory_receipt_details_v1(text,jsonb,integer,integer,text,text) from public, anon, authenticated;
revoke all on function public.get_available_part_stock_v1(text,text,integer,integer) from public, anon, authenticated;
grant execute on function public.receive_part_inventory_with_invoice_v2(text,text,text,integer,numeric,text,text,text,text) to authenticated;
grant execute on function public.get_part_inventory_receipt_details_v1(text,jsonb,integer,integer,text,text) to authenticated;
grant execute on function public.get_available_part_stock_v1(text,text,integer,integer) to authenticated;

insert into greenloop_private.capability_rpc_rules values
  ('receive_part_inventory_with_invoice_v2','{"page":"inventory","capability":"entry"}'),
  ('get_part_inventory_receipt_details_v1','{"page":"inventory","capability":"view","read":true}')
on conflict (rpc_name) do update set rule = excluded.rule;
update greenloop_private.page_capability_installation
set hash = (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
where identity = 'rules';

create or replace function public.get_part_receipt_options_version()
returns text language sql stable set search_path = pg_catalog
as $$ select '20261205-part-receipt-options-1'::text $$;
revoke all on function public.get_part_receipt_options_version() from public, anon, authenticated;
grant execute on function public.get_part_receipt_options_version() to anon, authenticated;

notify pgrst, 'reload schema';
commit;
select public.get_part_receipt_options_version() as installed_part_receipt_options_version;
