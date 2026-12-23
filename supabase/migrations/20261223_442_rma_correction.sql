-- Audited RMA receipt, customer and phone-entry corrections.
begin;
set local search_path=pg_catalog;
set local lock_timeout='5s';

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.rma_correction.442',0));
  if public.get_rma_receipts_version() is distinct from '20261128-rma-receipts-1'
    or public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1' then
    raise exception 'Verify the installed RMA Receipts and Page Capabilities first.';
  end if;
  if to_regprocedure('public.get_rma_correction_version()') is not null then
    if public.get_rma_correction_version() is distinct from '20261223-rma-correction-2' then
      raise exception 'The existing RMA Correction installation needs review.';
    end if;
  elsif to_regclass('greenloop_private.rma_correction_audit') is not null
    or to_regclass('greenloop_private.rma_correction_installation') is not null
    or to_regprocedure('public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid)') is not null
    or exists(select 1 from greenloop_private.report_access_sections where report_key='rma_correction') then
    raise exception 'Unexpected partial RMA Correction installation.';
  end if;
end;
$preflight$;

-- RMA uses these two sealed Reports guards. Verify them and their configuration
-- directly without walking legacy reports unrelated to the correction.
create or replace function greenloop_private.rmac_reports_ready()
returns boolean language sql stable set search_path=pg_catalog as $func$
  select (select count(*)=2 and coalesce(bool_and(i.hash=md5(pg_get_functiondef(to_regprocedure(i.identity)))
      and not has_function_privilege('anon',to_regprocedure(i.identity),'execute')
      and not has_function_privilege('authenticated',to_regprocedure(i.identity),'execute')),false)
    from greenloop_private.report_access_installation i where to_regprocedure(i.identity) in
      ('greenloop_private.rp_require(text,text)'::regprocedure,'greenloop_private.rp_cap_allowed(text,jsonb)'::regprocedure))
    and exists(select 1 from greenloop_private.report_access_config_seal where singleton
      and sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s)
      and dependencies_hash=(select md5(jsonb_agg(to_jsonb(d) order by capability)::text) from greenloop_private.report_access_dependencies d))
    and (select count(*)=4 and coalesce(bool_and(relrowsecurity
      and not has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      and not has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')),false)
      from pg_class where oid in (
        'greenloop_private.report_access_sections'::regclass,'greenloop_private.report_access_dependencies'::regclass,
        'greenloop_private.report_access_installation'::regclass,'greenloop_private.report_access_config_seal'::regclass))
$func$;
revoke all on function greenloop_private.rmac_reports_ready() from public,anon,authenticated;

do $reports$
begin
  if greenloop_private.rmac_reports_ready() is distinct from true then
    raise exception 'The Reports permission guards or configuration seal could not be verified.';
  end if;
end;
$reports$;

create table if not exists greenloop_private.rma_correction_audit (
  request_id uuid primary key,
  action text not null check(action in ('receipt','customer','phone')),
  receipt_id uuid not null,
  case_id uuid,
  destination_id uuid,
  actor_id uuid not null,
  corrected_at timestamptz not null default clock_timestamp(),
  reason text not null check(length(btrim(reason)) between 5 and 2000),
  reviewed_snapshot text not null,
  command jsonb not null,
  before_scope jsonb not null,
  after_scope jsonb not null,
  before_display jsonb not null,
  after_display jsonb not null
);
alter table greenloop_private.rma_correction_audit enable row level security;
revoke all on greenloop_private.rma_correction_audit from public,anon,authenticated;
create index if not exists rma_correction_audit_source_idx on greenloop_private.rma_correction_audit(receipt_id,corrected_at,request_id);
create index if not exists rma_correction_audit_target_idx on greenloop_private.rma_correction_audit(destination_id,corrected_at,request_id)
  where destination_id is not null;
create index if not exists rma_correction_audit_case_idx on greenloop_private.rma_correction_audit(case_id,corrected_at,request_id)
  where case_id is not null;

create or replace function greenloop_private.rmac_audit_immutable()
returns trigger language plpgsql set search_path=pg_catalog as $func$
begin
  raise exception 'RMA correction history is permanent.' using errcode='55000';
end;
$func$;
drop trigger if exists rma_correction_audit_immutable on greenloop_private.rma_correction_audit;
create trigger rma_correction_audit_immutable before update or delete or truncate on greenloop_private.rma_correction_audit
  for each statement execute function greenloop_private.rmac_audit_immutable();

create or replace function greenloop_private.rmac_require(p_action text default null)
returns void language plpgsql stable security definer set search_path=pg_catalog as $func$
declare required text;
begin
  perform greenloop_private.rp_require('rma_correction');
  if auth.uid() is null or not coalesce(public.is_active_staff(),false) or greenloop_private.damage_tv_only(auth.uid()) then
    raise exception 'Active Reports access is required.' using errcode='42501';
  end if;
  if p_action is null then return; end if;
  required:=case p_action when 'receipt' then 'rma_correct_receipt' when 'customer' then 'rma_correct_customer'
    when 'phone' then 'rma_correct_phone' end;
  if required is null then raise exception 'Choose a valid RMA correction.' using errcode='22023'; end if;
  perform greenloop_private.pf_cap('reports',required);
  if not exists(select 1 from public.user_page_permissions p
    where p.user_id=auth.uid() and p.page_key='reports' and p.access_level='edit') then
    raise exception 'Reports edit access is required.' using errcode='42501';
  end if;
end;
$func$;

-- Capture the complete current receipt and linked case/entry/job scope. Record
-- movement blockers against the current device/job; do not include other jobs' history.
create or replace function greenloop_private.rmac_scope(p_receipt uuid)
returns jsonb language sql stable set search_path=pg_catalog as $func$
  select jsonb_build_object('receipt',to_jsonb(r),
    'phones',coalesce((select jsonb_agg(jsonb_build_object(
      'entry',to_jsonb(e),'case',to_jsonb(c),'job',to_jsonb(j),
      'device',jsonb_build_object('id',d.id,'imei',d.imei_1,'imei2',d.imei_2,'deleted_at',d.deleted_at,
        'owner_type',d.current_owner_type,'customer_id',d.current_owner_customer_id,
        'status',d.current_status,'location',d.current_location_id),
      'original_customer',case when w.state in ('exported','legacy') then w.customer_id end,
      'owner_change_keeps_boxes',not exists(
        select 1 from public.export_box_items item
        join greenloop_private.box_workflow box on box.box_id=item.box_id
        where item.device_id=d.id and not (box.state in ('exported','legacy') and exists(
          select 1 from public.export_box_items exported
          join greenloop_private.customer_rma_cases bound on bound.original_item_id=exported.id
          where exported.box_id=item.box_id))),
      'can_relink',coalesce(d.deleted_at is null and j.deleted_at is null
        and j.id is not null and d.id is not null and c.job_id=j.id and c.device_id=d.id
        and j.device_id=d.id and j.current_status='initial_qc_pending'
        and j.closed_at is null and greenloop_private.company_job_available(j.id)
        and not exists(select 1 from public.jobs newer where newer.device_id=d.id and newer.deleted_at is null
          and newer.id<>j.id and (coalesce(newer.received_at,'-infinity'),newer.created_at,newer.id)>
            (coalesce(j.received_at,'-infinity'),j.created_at,j.id))
        and not exists(select 1 from public.initial_qc_inspections i where i.job_id=j.id)
        and not exists(select 1 from public.job_work_orders o where o.job_id=j.id)
        and not exists(select 1 from public.export_box_items i where i.job_id=j.id)
        and not exists(select 1 from public.supplier_returns s where s.archived_at is null
          and s.status in ('requested','approved','returned') and (s.job_id=j.id or s.device_id=d.id)),false))
      order by e.case_id)
      from greenloop_private.rma_receipt_entries e
      join greenloop_private.customer_rma_cases c on c.id=e.case_id
      left join public.jobs j on j.id=c.job_id
      left join public.devices d on d.id=e.device_id
      left join public.export_box_items original on original.id=c.original_item_id
      left join greenloop_private.box_workflow w on w.box_id=original.box_id
      where e.receipt_id=r.id),'[]'::jsonb))
  from greenloop_private.rma_receipts r where r.id=p_receipt
$func$;

create or replace function greenloop_private.rmac_review(
  p_action text,p_receipt uuid,p_case uuid,p_proposed jsonb,p_reason text
) returns jsonb language plpgsql stable set search_path=pg_catalog as $func$
declare
  source jsonb:=greenloop_private.rmac_scope(p_receipt);
  destination jsonb;
  phone jsonb;
  receipt greenloop_private.rma_receipts%rowtype;
  target greenloop_private.rma_receipts%rowtype;
  customer public.customers%rowtype;
  changed_date date;
  changed_quantity integer;
  changed_reason text;
  reference text;
  before_view jsonb;
  after_view jsonb;
  scope jsonb;
  command jsonb;
begin
  if source is null then raise exception 'Select a saved RMA receipt.' using errcode='22023'; end if;
  receipt:=jsonb_populate_record(null::greenloop_private.rma_receipts,source->'receipt');
  if jsonb_array_length(source->'phones')<>receipt.entered_quantity then
    raise exception 'Receipt progress and saved phone entries disagree. Have this receipt reviewed.' using errcode='55000';
  end if;
  if p_action is null or p_action not in ('receipt','customer','phone') or jsonb_typeof(p_proposed) is distinct from 'object'
    or pg_column_size(p_proposed)>5000 or length(coalesce(btrim(p_reason),'')) not between 5 and 2000
    or (p_action='phone')<>(p_case is not null) then
    raise exception 'Enter a valid correction and a reason of at least five characters.' using errcode='22023';
  end if;
  before_view:=greenloop_private.rma_receipt_display(receipt)-'customer_name'-'id';

  if p_action='receipt' then
    if p_proposed-array['received_on','quantity']<>'{}'::jsonb
      or coalesce(p_proposed->>'quantity','')!~'^[0-9]{1,10}$'
      or coalesce(p_proposed->>'received_on','')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception 'Enter a received date and a whole quantity.' using errcode='22023';
    end if;
    if (p_proposed->>'quantity')::bigint>2147483647 then raise exception 'The quantity is too large.' using errcode='22023'; end if;
    changed_date:=(p_proposed->>'received_on')::date;
    changed_quantity:=(p_proposed->>'quantity')::integer;
    if changed_date>(now() at time zone 'Asia/Dubai')::date or changed_quantity<greatest(1,receipt.entered_quantity)
      or (changed_date,changed_quantity) is not distinct from (receipt.received_on,receipt.quantity) then
      raise exception 'Choose a changed date through today and a quantity at least as large as the saved IMEIs.' using errcode='22023';
    end if;
    target:=receipt;
    target.received_on:=changed_date; target.quantity:=changed_quantity;
    after_view:=greenloop_private.rma_receipt_display(target)-'customer_name'-'id';
  elsif p_action='customer' then
    if p_proposed-'customer_id'<>'{}'::jsonb or p_proposed->>'customer_id' is null then
      raise exception 'Select the replacement customer.' using errcode='22023';
    end if;
    select * into customer from public.customers where id=(p_proposed->>'customer_id')::uuid and is_active;
    if not found or customer.id=receipt.customer_id then
      raise exception 'Select a different active customer.' using errcode='22023';
    end if;
    if exists(select 1 from jsonb_array_elements(source->'phones') x
      where x->'case'->>'customer_id' is distinct from receipt.customer_id::text
        or x->>'can_relink' is distinct from 'true'
        or (x->'case'->>'original_item_id' is not null and x->>'original_customer' is distinct from customer.id::text)
        or (x->'case'->>'opening_stock'='false' and (
          x->>'owner_change_keeps_boxes' is distinct from 'true'
          or x->'job'->>'customer_id' is distinct from receipt.customer_id::text
          or x->'device'->>'customer_id' is distinct from receipt.customer_id::text
          or x->'job'->>'ownership_type' is distinct from 'customer_owned'
          or x->'device'->>'owner_type' is distinct from 'customer_owned'))
        or (x->'case'->>'opening_stock'='true' and (
          x->'job'->>'ownership_type' is distinct from 'company_owned'
          or x->'job'->>'customer_id' is not null))) then
      raise exception 'A linked phone has downstream work or conflicting export or ownership evidence. Its customer cannot be changed here.' using errcode='22023';
    end if;
    target:=receipt;
    target.customer_id:=customer.id;
    after_view:=greenloop_private.rma_receipt_display(target)-'customer_name'-'id';
  else
    if p_proposed-array['reason','previous_reference','destination_id']<>'{}'::jsonb then
      raise exception 'Review the return reason, reference or destination receipt.' using errcode='22023';
    end if;
    select x into phone from jsonb_array_elements(source->'phones') x where x->'case'->>'id'=p_case::text;
    if not found or phone->'case'->>'customer_id' is distinct from receipt.customer_id::text then
      raise exception 'Select a current phone entry on this receipt.' using errcode='22023';
    end if;
    changed_reason:=btrim(coalesce(p_proposed->>'reason',''));
    reference:=nullif(btrim(p_proposed->>'previous_reference'),'');
    if length(changed_reason) not between 2 and 1000 or length(reference)>120 then
      raise exception 'Enter a return reason and a reference of up to 120 characters.' using errcode='22023';
    end if;
    if p_proposed->>'destination_id' is not null then
      destination:=greenloop_private.rmac_scope((p_proposed->>'destination_id')::uuid);
      target:=jsonb_populate_record(null::greenloop_private.rma_receipts,destination->'receipt');
      if target.id is null or target.id=receipt.id or target.customer_id<>receipt.customer_id
        or target.entered_quantity>=target.quantity or jsonb_array_length(destination->'phones')<>target.entered_quantity
        or phone->>'can_relink' is distinct from 'true'
        or exists(select 1 from jsonb_array_elements(destination->'phones') x
          where x->'entry'->>'device_id'=phone->'entry'->>'device_id') then
        raise exception 'Moving the entry requires a same-customer receipt with space and a phone still awaiting Initial QC.' using errcode='22023';
      end if;
    elsif (changed_reason,reference) is not distinct from (phone->'case'->>'reason',phone->'case'->>'previous_reference') then
      raise exception 'Change the return reason, reference or receipt before review.' using errcode='22023';
    end if;
    before_view:=before_view||jsonb_build_object('imei',phone->'device'->>'imei','return_reason',phone->'case'->>'reason',
      'previous_reference',phone->'case'->>'previous_reference','stage',phone->'job'->>'current_status');
    after_view:=before_view||jsonb_build_object('return_reason',changed_reason,'previous_reference',reference);
    if destination is not null then
      after_view:=after_view||jsonb_build_object('entered',receipt.entered_quantity-1,
        'remaining',receipt.quantity-receipt.entered_quantity+1,'destination',greenloop_private.rma_receipt_display(target)-'customer_name'-'id',
        'destination_entered',target.entered_quantity+1,'destination_pending',target.quantity-target.entered_quantity-1);
    end if;
  end if;
  scope:=jsonb_build_object('source',source,'destination',destination);
  command:=jsonb_build_object('action',p_action,'receipt',p_receipt,'case',p_case,'changes',p_proposed,'reason',btrim(p_reason));
  return jsonb_build_object('scope',scope,'command',command,'before',before_view,'after',after_view,
    'snapshot',md5(jsonb_build_array(auth.uid(),scope,command,before_view,after_view)::text));
end;
$func$;

create or replace function public.get_rma_correction_v1(
  p_view text,p_receipt uuid default null,p_search text default null,p_offset integer default 0,p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $func$
declare
  term text:=lower(btrim(coalesce(p_search,'')));
  data jsonb;
  selected greenloop_private.rma_receipts%rowtype;
  see_names boolean;
begin
  perform greenloop_private.rmac_require();
  if p_view is null or p_view not in ('receipts','phones','customers','targets','history')
    or length(term)>120 or p_offset is null or p_offset<0 or p_offset%50<>0
    or (p_snapshot is not null and p_snapshot !~ '^[a-f0-9]{32}$')
    or (p_offset>0 and p_snapshot is null) then
    raise exception 'Choose a valid RMA correction search or page.' using errcode='22023';
  end if;
  if p_view='customers' then perform greenloop_private.rmac_require('customer'); end if;
  if p_view='targets' then perform greenloop_private.rmac_require('phone'); end if;
  if p_view in ('phones','targets','history') then
    select * into selected from greenloop_private.rma_receipts where id=p_receipt;
    if not found then raise exception 'Select a saved RMA receipt.' using errcode='22023'; end if;
  end if;
  see_names:=coalesce(public.get_my_partner_name_access(),false);

  with rows as materialized (
    select r.id, r.received_on::timestamp at time zone 'Asia/Dubai' sort_at,
      lpad(r.receipt_no::text,20,'0') sort_text,greenloop_private.rma_receipt_display(r) payload
    from greenloop_private.rma_receipts r join public.customers c on c.id=r.customer_id
    where p_view in ('receipts','targets')
      and (p_view='receipts' or (r.id<>selected.id and r.customer_id=selected.customer_id and r.entered_quantity<r.quantity))
      and (term='' or strpos(lower(concat_ws(' ','RMA-'||extract(year from r.received_on)||'-'||
          lpad(r.receipt_no::text,greatest(4,length(r.receipt_no::text)),'0'),
          c.customer_code,case when see_names then c.company_name end)),term)>0
        or (term ~ '^[0-9]{15}$' and exists(select 1 from greenloop_private.rma_receipt_entries e
          join public.devices d on d.id=e.device_id where e.receipt_id=r.id and (d.imei_1=term or d.imei_2=term))))
    union all
    select e.case_id,e.entered_at,'',jsonb_build_object(
      'id',e.case_id,'imei',d.imei_1,'model',d.model,'gb',d.storage_gb,'color',d.color,
      'stage',j.current_status,'reason',c.reason,'previous_reference',c.previous_reference,'entered_at',e.entered_at)
    from greenloop_private.rma_receipt_entries e
    join greenloop_private.customer_rma_cases c on c.id=e.case_id
    join public.devices d on d.id=e.device_id left join public.jobs j on j.id=c.job_id
    where p_view='phones' and e.receipt_id=p_receipt
      and (term='' or strpos(lower(concat_ws(' ',d.imei_1,d.imei_2,d.model)),term)>0)
    union all
    select c.id,null::timestamptz,c.customer_code,
      jsonb_build_object('id',c.id,'customer_code',c.customer_code,'customer_name',case when see_names then c.company_name end)
    from public.customers c where p_view='customers' and c.is_active
      and (term='' or strpos(lower(concat_ws(' ',c.customer_code,case when see_names then c.company_name end)),term)>0)
    union all
    select a.request_id,a.corrected_at,'',
      jsonb_build_object('id',a.request_id,'action',a.action,'reason',a.reason,'corrected_at',a.corrected_at,
        'actor',coalesce(nullif(u.full_name,''),u.login_username),'before',a.before_display,'after',a.after_display)
    from greenloop_private.rma_correction_audit a left join public.user_profiles u on u.id=a.actor_id
    where p_view='history' and (a.receipt_id=p_receipt or a.destination_id=p_receipt)
  ), summary as (
    select count(*) total,md5(coalesce(string_agg(to_jsonb(r)::text,chr(10) order by r.id),'')) snapshot from rows r
  ), page as (
    select r.* from rows r cross join summary s where p_snapshot is null or p_snapshot=s.snapshot
    order by sort_at desc nulls last,sort_text desc nulls last,id limit 50 offset p_offset
  )
  select jsonb_build_object('total',s.total,'snapshot',s.snapshot,'offset',p_offset,
    'rows',coalesce((select jsonb_agg(p.payload order by sort_at desc nulls last,sort_text desc nulls last,id) from page p),'[]'::jsonb))
    into data from summary s;
  if p_snapshot is not null and p_snapshot is distinct from data->>'snapshot' then
    raise exception 'RMA records changed. Refresh the list to continue.' using errcode='40001';
  end if;
  return data;
end;
$func$;

create or replace function public.preview_rma_correction_v1(
  p_action text,p_receipt uuid,p_case uuid,p_proposed jsonb,p_reason text
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $func$
begin
  if p_action is null then raise exception 'Choose an RMA correction.' using errcode='22023'; end if;
  perform greenloop_private.rmac_require(p_action);
  return greenloop_private.rmac_review(p_action,p_receipt,p_case,p_proposed,p_reason)-'scope'-'command';
end;
$func$;

create or replace function public.apply_rma_correction_v1(
  p_action text,p_receipt uuid,p_case uuid,p_proposed jsonb,p_reason text,p_snapshot text,p_request_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog as $func$
declare
  existing greenloop_private.rma_correction_audit%rowtype;
  review jsonb;
  verify_scope jsonb;
  command jsonb;
  dest uuid;
  customer uuid;
  corrected_reason text;
  reference text;
begin
  if p_action is null or p_receipt is null or p_request_id is null
    or p_snapshot is null or p_snapshot !~ '^[0-9a-f]{32}$' then
    raise exception 'Review and confirm the RMA correction first.' using errcode='22023';
  end if;
  perform greenloop_private.rmac_require(p_action);
  command:=jsonb_build_object('action',p_action,'receipt',p_receipt,'case',p_case,'changes',p_proposed,'reason',btrim(p_reason));
  -- Match the original RMA/box lock order; lock both receipt and phone rows
  -- before the fresh scope read, including jobs that can otherwise enter QC.
  perform pg_advisory_xact_lock(16320261010);
  select * into existing from greenloop_private.rma_correction_audit where request_id=p_request_id;
  if found then
    if (existing.actor_id,existing.command,existing.reviewed_snapshot) is distinct from (auth.uid(),command,p_snapshot) then
      raise exception 'This request already belongs to another correction.' using errcode='22023';
    end if;
    return jsonb_build_object('request_id',existing.request_id,'replayed',true);
  end if;

  dest:=case when p_action='phone' then (p_proposed->>'destination_id')::uuid end;
  perform 1 from greenloop_private.rma_receipts where id in (p_receipt,dest) order by id for update;
  perform 1 from public.jobs j where exists (
    select 1 from greenloop_private.rma_receipt_entries e join greenloop_private.customer_rma_cases c on c.id=e.case_id
    where e.receipt_id in (p_receipt,dest) and c.job_id=j.id) order by j.id for update;
  perform 1 from public.devices d where exists (
    select 1 from greenloop_private.rma_receipt_entries e
    where e.receipt_id in (p_receipt,dest) and e.device_id=d.id) order by d.id for update;
  if p_action='customer' then
    perform 1 from public.customers where id=(p_proposed->>'customer_id')::uuid for share;
  end if;
  review:=greenloop_private.rmac_review(p_action,p_receipt,p_case,p_proposed,p_reason);
  if review->>'snapshot' is distinct from p_snapshot then
    raise exception 'RMA details changed since review. Review them again before confirming.' using errcode='40001';
  end if;

  if p_action='receipt' then
    update greenloop_private.rma_receipts set received_on=(p_proposed->>'received_on')::date,
      quantity=(p_proposed->>'quantity')::integer where id=p_receipt;
  elsif p_action='customer' then
    customer:=(p_proposed->>'customer_id')::uuid;
    update greenloop_private.rma_receipts set customer_id=customer where id=p_receipt;
    update greenloop_private.customer_rma_cases c set customer_id=customer
      from greenloop_private.rma_receipt_entries e where e.receipt_id=p_receipt and e.case_id=c.id;
    update public.jobs j set customer_id=customer
      from greenloop_private.rma_receipt_entries e join greenloop_private.customer_rma_cases c on c.id=e.case_id
      where e.receipt_id=p_receipt and j.id=c.job_id and not c.opening_stock;
    update public.devices d set current_owner_customer_id=customer
      from greenloop_private.rma_receipt_entries e join greenloop_private.customer_rma_cases c on c.id=e.case_id
      where e.receipt_id=p_receipt and d.id=e.device_id and not c.opening_stock;
  else
    corrected_reason:=btrim(p_proposed->>'reason');
    reference:=nullif(btrim(p_proposed->>'previous_reference'),'');
    update greenloop_private.customer_rma_cases set reason=corrected_reason,previous_reference=reference where id=p_case;
    if dest is not null then
      update greenloop_private.rma_receipt_entries set receipt_id=dest where case_id=p_case and receipt_id=p_receipt;
      if not found then raise exception 'The phone entry changed during correction.' using errcode='40001'; end if;
      update greenloop_private.rma_receipts
        set entered_quantity=entered_quantity+case when id=dest then 1 else -1 end
        where id in (p_receipt,dest);
    end if;
  end if;

  verify_scope:=jsonb_build_object('source',greenloop_private.rmac_scope(p_receipt),'destination',greenloop_private.rmac_scope(dest));
  insert into greenloop_private.rma_correction_audit(request_id,action,receipt_id,case_id,destination_id,actor_id,
    reason,reviewed_snapshot,command,before_scope,after_scope,before_display,after_display)
  values(p_request_id,p_action,p_receipt,p_case,dest,auth.uid(),btrim(p_reason),p_snapshot,command,
    review->'scope',verify_scope,review->'before',review->'after');
  return jsonb_build_object('request_id',p_request_id,'replayed',false);
end;
$func$;

-- An operational retry remains bound to the original command and actor.
create or replace function greenloop_private.rmac_original_receipt(p_id uuid)
returns jsonb language sql stable set search_path=pg_catalog as $func$
  select a.before_scope->'source'->'receipt' from greenloop_private.rma_correction_audit a
  where a.receipt_id=p_id order by a.corrected_at,a.request_id limit 1
$func$;
create or replace function greenloop_private.rmac_original_phone(p_id uuid)
returns jsonb language sql stable set search_path=pg_catalog as $func$
  select phone from greenloop_private.rma_correction_audit a
  cross join lateral jsonb_array_elements(a.before_scope->'source'->'phones') phone
  where a.case_id=p_id and phone->'case'->>'id'=p_id::text
  order by a.corrected_at,a.request_id limit 1
$func$;

do $replay$
declare target record; ddl text; fragment text; hits integer;
begin
  for target in select * from (values
    ('public.create_rma_receipt_v1(uuid,date,integer,uuid)'::regprocedure,
      $old$receipt\.created_by\s*,\s*receipt\.customer_id\s*,\s*receipt\.received_on\s*,\s*receipt\.quantity\)$old$,
      $new$receipt.created_by,
        coalesce((greenloop_private.rmac_original_receipt(receipt.id)->>'customer_id')::uuid,receipt.customer_id),
        coalesce((greenloop_private.rmac_original_receipt(receipt.id)->>'received_on')::date,receipt.received_on),
        coalesce((greenloop_private.rmac_original_receipt(receipt.id)->>'quantity')::integer,receipt.quantity))$new$),
    ('public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid)'::regprocedure,
      $old$prev\.receipt_id\s*,\s*prev\.entered_by\s*,\s*prev\.command\)$old$,
      $new$coalesce((greenloop_private.rmac_original_phone(prev.case_id)->'entry'->>'receipt_id')::uuid,prev.receipt_id),
        prev.entered_by,prev.command)$new$),
    ('public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure,
      $old$or\s+previous\.reason\s*<>\s*reason\s+or\s+previous\.previous_reference\s+is\s+distinct\s+from\s+reference$old$,
      $new$or coalesce(greenloop_private.rmac_original_phone(previous.id)->'case'->>'reason',previous.reason)<>reason
      or (case when greenloop_private.rmac_original_phone(previous.id) is not null
        then greenloop_private.rmac_original_phone(previous.id)->'case'->>'previous_reference'
        else previous.previous_reference end) is distinct from reference$new$)
  ) p(signature,pattern,replacement)
  loop
    ddl:=replace(pg_get_functiondef(target.signature),chr(13)||chr(10),chr(10));
    fragment:=replace(target.replacement,chr(13)||chr(10),chr(10));
    if strpos(ddl,fragment)=0 then
      select count(*) into hits from regexp_matches(ddl,target.pattern,'g');
      if hits<>1 then raise exception 'RMA original retry boundary differs: %',target.signature; end if;
      ddl:=regexp_replace(ddl,target.pattern,fragment);
      if strpos(ddl,fragment)=0 then raise exception 'RMA original retry patch could not be verified.'; end if;
      execute ddl;
    end if;
  end loop;
  update greenloop_private.customer_rma_installation
  set hash=md5(pg_get_functiondef(to_regprocedure(identity)))
  where to_regprocedure(identity)='public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure;
end;
$replay$;

do $permissions$
declare grant_keys constant jsonb:='["report_rma_correction","rma_correct_receipt","rma_correct_customer","rma_correct_phone"]';
begin
  if not exists(select 1 from greenloop_private.page_capability_catalog
    where page_key='reports' and capabilities@>'[{"key":"report_rma_correction"}]') then
    insert into greenloop_private.user_page_capabilities(user_id,capabilities)
      select id,greenloop_private.user_capabilities(id) from public.user_profiles
      on conflict(user_id) do nothing;
    update greenloop_private.page_capability_catalog set capabilities=capabilities||'[
      {"key":"report_rma_correction","label":"View RMA Correction and audit history","write":false},
      {"key":"rma_correct_receipt","label":"Correct RMA receipt date and quantity","write":true},
      {"key":"rma_correct_customer","label":"Change RMA receipt customer","write":true},
      {"key":"rma_correct_phone","label":"Correct RMA phone entry","write":true}
    ]'::jsonb where page_key='reports';
    update greenloop_private.user_page_capabilities u set capabilities=jsonb_set(u.capabilities,'{reports}',
      (u.capabilities->'reports')||grant_keys)
    where u.capabilities->'reports' ?& array['view','report_receipt_correction']
      and exists(select 1 from public.user_roles ur join public.roles r on r.id=ur.role_id
        where ur.user_id=u.user_id and r.role_key::text in ('owner','super_admin'))
      and exists(select 1 from public.user_page_permissions p where p.user_id=u.user_id and p.page_key='reports'
        and p.access_level='edit');
  end if;
end;
$permissions$;

insert into greenloop_private.report_access_sections(report_key,config)
values ('rma_correction','{"label":"RMA Correction","view":"report_rma_correction",
  "actions":["rma_correct_receipt","rma_correct_customer","rma_correct_phone"]}')
on conflict(report_key) do nothing;
insert into greenloop_private.report_access_dependencies(capability,required_views) values
  ('rma_correct_receipt','"report_rma_correction"'),('rma_correct_customer','"report_rma_correction"'),
  ('rma_correct_phone','"report_rma_correction"')
on conflict(capability) do nothing;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_rma_correction_v1','{"page":"reports","capability":"report_rma_correction","read":true}'),
  ('preview_rma_correction_v1','{"page":"reports","capability":"report_rma_correction","read":true}'),
  ('apply_rma_correction_v1','{"dynamic":"report_section","parameter":"p_action","actions":{
    "receipt":{"page":"reports","capability":"rma_correct_receipt"},
    "customer":{"page":"reports","capability":"rma_correct_customer"},
    "phone":{"page":"reports","capability":"rma_correct_phone"}}}')
on conflict(rpc_name) do nothing;
update greenloop_private.page_capability_installation set hash=case identity
  when 'catalog' then (select md5(jsonb_agg(to_jsonb(c) order by page_key)::text) from greenloop_private.page_capability_catalog c)
  when 'rules' then (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  end where identity in ('catalog','rules');
update greenloop_private.report_access_config_seal set
  sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s),
  dependencies_hash=(select md5(jsonb_agg(to_jsonb(d) order by capability)::text) from greenloop_private.report_access_dependencies d)
where singleton;

revoke all on function greenloop_private.rmac_audit_immutable(),greenloop_private.rmac_require(text),
  greenloop_private.rmac_scope(uuid),greenloop_private.rmac_review(text,uuid,uuid,jsonb,text),
  greenloop_private.rmac_original_receipt(uuid),greenloop_private.rmac_original_phone(uuid),
  public.get_rma_correction_v1(text,uuid,text,integer,text),public.preview_rma_correction_v1(text,uuid,uuid,jsonb,text),
  public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid) from public,anon,authenticated;
grant execute on function public.get_rma_correction_v1(text,uuid,text,integer,text),
  public.preview_rma_correction_v1(text,uuid,uuid,jsonb,text),public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid)
  to authenticated;

create table if not exists greenloop_private.rma_correction_installation(identity text primary key,hash text not null);
alter table greenloop_private.rma_correction_installation enable row level security;
revoke all on greenloop_private.rma_correction_installation from public,anon,authenticated;

create or replace function public.get_rma_correction_version()
returns text language sql stable security definer set search_path=pg_catalog as $func$
  select case when public.get_rma_receipts_version()='20261128-rma-receipts-1'
    and public.get_page_capabilities_version()='20261016-page-capabilities-1'
    and greenloop_private.rmac_reports_ready()
    and (select count(*)=14 and bool_and(to_regprocedure(i.identity) is not null
      and i.hash=md5(pg_get_functiondef(to_regprocedure(i.identity)))
      and has_function_privilege('authenticated',to_regprocedure(i.identity),'execute')=(i.identity like 'public.%')
      and has_function_privilege('anon',to_regprocedure(i.identity),'execute')=(i.identity='public.get_rma_correction_version()'))
      from greenloop_private.rma_correction_installation i)
    and exists(select 1 from pg_trigger where tgrelid='greenloop_private.rma_correction_audit'::regclass
      and tgname='rma_correction_audit_immutable' and tgenabled='O'
      and tgfoid='greenloop_private.rmac_audit_immutable()'::regprocedure)
    and (select count(*)=2 and bool_and(relrowsecurity
      and not has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      and not has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
      from pg_class where oid in ('greenloop_private.rma_correction_audit'::regclass,'greenloop_private.rma_correction_installation'::regclass))
    and exists(select 1 from greenloop_private.page_capability_catalog where page_key='reports' and capabilities @>
     '[{"key":"report_rma_correction","write":false},{"key":"rma_correct_receipt","write":true},
       {"key":"rma_correct_customer","write":true},{"key":"rma_correct_phone","write":true}]')
    and exists(select 1 from greenloop_private.report_access_sections where report_key='rma_correction'
      and config->>'view'='report_rma_correction'
      and config->'actions'='["rma_correct_receipt","rma_correct_customer","rma_correct_phone"]')
    and (select count(*)=3 and bool_and(required_views='"report_rma_correction"'::jsonb)
      from greenloop_private.report_access_dependencies where capability in ('rma_correct_receipt','rma_correct_customer','rma_correct_phone'))
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='apply_rma_correction_v1'
      and rule->>'parameter'='p_action' and rule->'actions'='{
        "receipt":{"page":"reports","capability":"rma_correct_receipt"},
        "customer":{"page":"reports","capability":"rma_correct_customer"},
        "phone":{"page":"reports","capability":"rma_correct_phone"}}')
    and (select count(*)=2 from greenloop_private.capability_rpc_rules
      where rpc_name in ('get_rma_correction_v1','preview_rma_correction_v1')
      and rule='{"page":"reports","capability":"report_rma_correction","read":true}')
  then '20261223-rma-correction-2' end
$func$;
revoke all on function public.get_rma_correction_version() from public,anon,authenticated;
grant execute on function public.get_rma_correction_version() to anon,authenticated;

insert into greenloop_private.rma_correction_installation(identity,hash)
select s,md5(pg_get_functiondef(to_regprocedure(s))) from unnest(array[
  'greenloop_private.rmac_reports_ready()','greenloop_private.rmac_audit_immutable()','greenloop_private.rmac_require(text)',
  'greenloop_private.rmac_scope(uuid)','greenloop_private.rmac_review(text,uuid,uuid,jsonb,text)',
  'greenloop_private.rmac_original_receipt(uuid)','greenloop_private.rmac_original_phone(uuid)',
  'public.get_rma_correction_v1(text,uuid,text,integer,text)','public.preview_rma_correction_v1(text,uuid,uuid,jsonb,text)',
  'public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid)','public.get_rma_correction_version()',
  'public.create_rma_receipt_v1(uuid,date,integer,uuid)','public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid)',
  'public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)']) s
on conflict(identity) do update set hash=excluded.hash;

do $verify$
begin
  if public.get_rma_correction_version() is distinct from '20261223-rma-correction-2' then
    raise exception 'RMA Correction installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_correction_version() as installed_rma_correction_version;
