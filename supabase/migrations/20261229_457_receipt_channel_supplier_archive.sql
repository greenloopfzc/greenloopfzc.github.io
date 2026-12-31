begin;

-- Keep the four-argument reader available for already open clients.
create or replace function public.get_stock_receipt_correction_receipts_v1(
  p_supplier_id uuid, p_query text, p_offset integer, p_limit integer, p_stock_channel text
) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  names_allowed boolean;
  can_archive boolean;
  search_value text := lower(nullif(btrim(p_query),''));
  result jsonb;
begin
  perform greenloop_private.src_require(false);
  if p_offset is null or p_offset<0 or p_limit is distinct from 50
    or length(coalesce(p_query,''))>160 then
    raise exception 'Use a valid receipt search and a 50-record page.' using errcode='22023';
  end if;

  names_allowed := coalesce(public.get_my_partner_name_access(),false);
  can_archive := coalesce(public.has_page_edit_access('reports'),false)
    and coalesce(public.has_page_capability_v1('reports','delete_supplier'),false)
    and coalesce(public.has_role(array['owner','super_admin']::public.app_role_key[]),false);

  -- The picker needs receipt metadata only. The correction detail keeps its existing stock totals.
  with receipts as materialized (
    select b.id as batch_id,b.supplier_id,s.supplier_code,
      case when names_allowed then s.company_name end as supplier_name,
      b.batch_number,b.invoice_number,b.planned_quantity as quantity,b.received_at,
      coalesce(nullif(btrim(c.channel_name),''),nullif(btrim(b.receiving_source),''),'Not recorded') as stock_channel
    from public.receiving_batches b
    left join public.suppliers s on s.id=b.supplier_id
    left join public.stock_channels c on c.id=b.stock_channel_id
    where b.planned_quantity is not null
  ), matches as materialized (
    select r.* from receipts r
    where (p_supplier_id is null or r.supplier_id=p_supplier_id)
      and (p_stock_channel is null or r.stock_channel=p_stock_channel)
      and (search_value is null or strpos(lower(concat_ws(' ',r.supplier_code,r.supplier_name,r.batch_number,r.invoice_number)),search_value)>0)
  ), page as (
    select * from matches order by received_at desc,batch_id offset p_offset limit p_limit
  ), suppliers as (
    select s.id as supplier_id,s.supplier_code,
      case when names_allowed then s.company_name end as supplier_name,
      (s.is_active is not true or s.deleted_at is not null) as archived
    from public.suppliers s
    where (s.is_active and s.deleted_at is null)
      or exists (select 1 from public.receiving_batches b where b.supplier_id=s.id)
  )
  select jsonb_build_object(
    'suppliers',coalesce((select jsonb_agg(to_jsonb(s) order by s.archived,s.supplier_code,s.supplier_id) from suppliers s),'[]'),
    'channels',coalesce((select jsonb_agg(ch.stock_channel order by ch.stock_channel) from (select distinct stock_channel from receipts) ch),'[]'),
    'receipts',coalesce((select jsonb_agg(to_jsonb(p) order by p.received_at desc,p.batch_id) from page p),'[]'),
    'total',(select count(*) from matches),
    'names_allowed',names_allowed,'can_archive_supplier',can_archive,'stock_channel',p_stock_channel)
  into result;
  return result;
end;
$fn$;

create or replace function public.archive_stock_receipt_supplier_v1(
  p_supplier_id uuid, p_supplier_code text, p_deletion_code text
) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $fn$
begin
  perform greenloop_private.src_require(false);
  perform greenloop_private.rds_access('supplier');
  if greenloop_private.valid_deletion_code(p_deletion_code) is distinct from true then
    raise exception 'Deletion code is incorrect.' using errcode='22023';
  end if;

  -- Supplier master only. Historical receipts still reference this supplier.
  update public.suppliers
  set is_active=false,deleted_at=now(),deleted_by=auth.uid(),
      deleted_reason='Archived in Reports > Stock Receipt Correction'
  where id=p_supplier_id and supplier_code=p_supplier_code
    and is_active and deleted_at is null;
  if not found then
    raise exception 'This supplier changed or is already archived. Refresh the selection.' using errcode='22023';
  end if;
  return true;
end;
$fn$;

revoke all on function public.get_stock_receipt_correction_receipts_v1(uuid,text,integer,integer,text),
  public.archive_stock_receipt_supplier_v1(uuid,text,text) from public,anon,authenticated;
grant execute on function public.get_stock_receipt_correction_receipts_v1(uuid,text,integer,integer,text),
  public.archive_stock_receipt_supplier_v1(uuid,text,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('archive_stock_receipt_supplier_v1','{"all":[{"page":"reports","capability":"report_receipt_correction"},{"page":"reports","capability":"delete_supplier"}]}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

notify pgrst,'reload schema';
commit;
