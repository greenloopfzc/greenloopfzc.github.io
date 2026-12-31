begin;
set local lock_timeout='5s';

-- Keep the existing report scope and recognize the label saved by older clients.
create or replace function greenloop_private.ready_stock_channel_key(channel_name text, receiving_source text)
returns text language sql immutable set search_path=pg_catalog as $fn$
  select case lower(coalesce(nullif(btrim(channel_name),''),nullif(btrim(receiving_source),'')))
    when 'company stock' then 'company'
    when 'customer stock' then 'customer'
    when 'service stock' then 'customer'
    else 'other'
  end
$fn$;

revoke all on function greenloop_private.ready_stock_channel_key(text,text) from public,anon,authenticated;

do $rename$
declare
  channel_id uuid;
  change_id constant uuid := gen_random_uuid();
  aliases integer;
  saved_label text;
  catalog_hash text;
begin
  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1' then
    raise exception 'The Accounts permission catalogue could not be verified.';
  end if;

  lock table public.stock_channels in share row exclusive mode;
  select count(*) into aliases
    from public.stock_channels where lower(btrim(channel_name)) in ('customer stock','service stock');
  if aliases>1 then
    raise exception 'Customer Stock and Service Stock refer to multiple saved channels.';
  end if;

  select id into channel_id
    from public.stock_channels where lower(btrim(channel_name)) in ('customer stock','service stock');

  -- Rename the original channel in place. Receipt intake copies receiving_source
  -- into new jobs, so keep that source current on receipts in this channel.
  if channel_id is not null then
    update public.stock_channels set channel_name='Service Stock',updated_at=statement_timestamp()
      where id=channel_id and channel_name is distinct from 'Service Stock';

    perform 1 from public.receiving_batches
      where stock_channel_id=channel_id and lower(btrim(receiving_source))='customer stock'
      order by id for update;

    insert into greenloop_private.receipt_channel_audit
      (request_id,batch_id,reason,before_receipt,new_channel_id,new_channel_name)
    select change_id,b.id,'Rename the existing Customer Stock channel to Service Stock.',
      to_jsonb(b),channel_id,'Service Stock'
    from public.receiving_batches b
    where b.stock_channel_id=channel_id and lower(btrim(b.receiving_source))='customer stock';

    update public.receiving_batches
      set receiving_source='Service Stock'
      where stock_channel_id=channel_id and lower(btrim(receiving_source))='customer stock';
  end if;

  select item->>'label' into strict saved_label
    from greenloop_private.page_capability_catalog catalogue
    cross join lateral jsonb_array_elements(catalogue.capabilities) items(item)
    where catalogue.page_key='accounts' and item->>'key'='customer_stock';
  if saved_label is distinct from 'View Customer Stock' and saved_label is distinct from 'View Customer Export' then
    raise exception 'The saved Accounts customer permission differs.';
  end if;

  if saved_label='View Customer Stock' then
    select md5(jsonb_agg(to_jsonb(c) order by c.page_key)::text) into catalog_hash
      from greenloop_private.page_capability_catalog c;
    update greenloop_private.page_capability_catalog c
      set capabilities=(
        select jsonb_agg(case when item->>'key'='customer_stock'
          then jsonb_set(item,'{label}',to_jsonb('View Customer Export'::text)) else item end order by position)
        from jsonb_array_elements(c.capabilities) with ordinality entries(item,position)
      )
      where c.page_key='accounts';
    update greenloop_private.page_capability_installation
      set hash=(select md5(jsonb_agg(to_jsonb(c) order by c.page_key)::text) from greenloop_private.page_capability_catalog c)
      where identity='catalog' and hash=catalog_hash;
  end if;
end;
$rename$;

do $accounts$
declare
  signature text;
  target regprocedure;
  original text;
  updated text;
  new_hash text;
  before_message constant text := 'Select Supplier Stock or Customer Stock.';
  after_message constant text := 'Select Supplier Stock or Customer Export.';
begin
  if public.get_accounts_stock_filters_version() is distinct from '20261109-accounts-stock-filters-1'
    or public.get_accounts_read_speed_version() is distinct from '20261113-accounts-read-speed-1' then
    raise exception 'The Accounts report readers could not be verified.';
  end if;

  foreach signature in array array[
    'greenloop_private.asf_report(text,jsonb,integer,integer,text,text)',
    'greenloop_private.su_filter_report(text,jsonb,integer,integer,text,text)'
  ] loop
    target:=to_regprocedure(signature);
    original:=pg_get_functiondef(target);
    if strpos(original,after_message)>0 then continue;end if;
    if cardinality(string_to_array(original,before_message))<>2 then
      raise exception 'The Accounts report message differs in %.',signature;
    end if;

    updated:=replace(original,before_message,after_message);
    execute updated;
    new_hash:=md5(pg_get_functiondef(target));
    update greenloop_private.office_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=md5(original);
    update greenloop_private.capability_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=md5(original);
    update greenloop_private.accounts_stock_filters_installation set hash=new_hash
      where to_regprocedure(identity)=target and hash=md5(original);
    update greenloop_private.accounts_read_speed_installation set hash=new_hash
      where to_regprocedure(identity)=target and hash=md5(original);
  end loop;

  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1'
    or public.get_accounts_stock_filters_version() is distinct from '20261109-accounts-stock-filters-1'
    or public.get_accounts_read_speed_version() is distinct from '20261113-accounts-read-speed-1'
    or public.get_ready_stock_color_groups_version() is distinct from '20261112-ready-stock-color-1'
    or public.get_ready_stock_models_version() is distinct from '20261113-ready-stock-models-1' then
    raise exception 'The Service Stock and Customer Export changes did not verify.';
  end if;
end;
$accounts$;

commit;
