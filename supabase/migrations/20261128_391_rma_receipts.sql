-- Customer RMA receipts track the physical delivery independently of the repair job.
begin;
set local lock_timeout='5s';

do $preflight$
begin
  if public.get_customer_rma_version() is distinct from '20261128-customer-rma-1' then
    raise exception 'The current Customer RMA update is required.';
  end if;
end;
$preflight$;

alter table greenloop_private.customer_rma_cases
  add column if not exists legacy_pre_system boolean not null default false;
do $legacy_constraint$
declare old_check text;
begin
  if exists(select 1 from pg_constraint where conrelid='greenloop_private.customer_rma_cases'::regclass
    and conname='customer_rma_case_source_check') then return; end if;
  select conname into strict old_check from pg_constraint
  where conrelid='greenloop_private.customer_rma_cases'::regclass and contype='c'
    and regexp_replace(pg_get_constraintdef(oid),'[[:space:]()]','','g')='CHECKopening_stock=original_item_idISNULL';
  execute format('alter table greenloop_private.customer_rma_cases drop constraint %I',old_check);
  alter table greenloop_private.customer_rma_cases add constraint customer_rma_case_source_check check (
    (legacy_pre_system and not opening_stock and original_item_id is null)
    or (not legacy_pre_system and opening_stock=(original_item_id is null))
  );
end;
$legacy_constraint$;

create table if not exists greenloop_private.rma_receipts (
  id uuid primary key default gen_random_uuid(),
  receipt_no bigint generated always as identity unique,
  request_id uuid not null unique,
  customer_id uuid not null references public.customers(id),
  received_on date not null,
  quantity integer not null check(quantity>0),
  entered_quantity integer not null default 0 check(entered_quantity between 0 and quantity),
  created_by uuid not null,
  created_at timestamptz not null default now()
);
create index if not exists rma_receipts_date_idx on greenloop_private.rma_receipts(received_on desc,receipt_no desc);
create index if not exists rma_receipts_pending_idx on greenloop_private.rma_receipts(received_on desc,receipt_no desc)
  where entered_quantity<quantity;
create table if not exists greenloop_private.rma_receipt_entries (
  receipt_id uuid not null references greenloop_private.rma_receipts(id),
  device_id uuid not null references public.devices(id),
  case_id uuid not null unique references greenloop_private.customer_rma_cases(id),
  request_id uuid not null unique,
  command jsonb not null,
  entered_by uuid not null,
  entered_at timestamptz not null default now(),
  primary key(receipt_id,device_id)
);
alter table greenloop_private.rma_receipts enable row level security;
alter table greenloop_private.rma_receipt_entries enable row level security;
revoke all on greenloop_private.rma_receipts,greenloop_private.rma_receipt_entries from public,anon,authenticated;

create or replace function greenloop_private.rma_receipt_display(r greenloop_private.rma_receipts)
returns jsonb language sql stable security definer set search_path=pg_catalog,public as $body$
  select jsonb_build_object('id',r.id,
    'number','RMA-'||extract(year from r.received_on)||'-'||lpad(r.receipt_no::text,greatest(4,length(r.receipt_no::text)),'0'),
    'received_on',r.received_on,'quantity',r.quantity,'entered',r.entered_quantity,'remaining',r.quantity-r.entered_quantity,
    'customer_code',c.customer_code,
    'customer_name',case when public.get_my_partner_name_access() then c.company_name end)
  from public.customers c where c.id=r.customer_id;
$body$;

create or replace function public.get_rma_receipt_customers_v1()
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare names boolean;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.rma_require_intake(false,'entry');
  names:=public.get_my_partner_name_access();
  return (select coalesce(jsonb_agg(jsonb_build_object('id',id,'customer_code',customer_code,
    'customer_name',case when names then company_name end) order by
      case when names then company_name else customer_code end,customer_code,id),'[]')
    from public.customers where is_active);
end;
$body$;

create or replace function public.get_rma_receipts_v1(p_pending boolean,p_offset integer,p_search text default null)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare found_rows jsonb; search text:=lower(btrim(coalesce(p_search,''))); names boolean;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.rma_require_intake(false,'view');
  if p_pending is null or p_offset is null or p_offset<0 or length(search)>120 then
    raise exception 'Enter a valid receipt search.' using errcode='22023';
  end if;
  names:=public.get_my_partner_name_access();
  with filtered as materialized (
    select r.received_on,r.receipt_no,r.id
    from greenloop_private.rma_receipts r join public.customers c on c.id=r.customer_id
    where (not p_pending or r.entered_quantity<r.quantity)
      and (search='' or strpos(lower(concat_ws(' ',
        'RMA-'||extract(year from r.received_on)||'-'||lpad(r.receipt_no::text,greatest(4,length(r.receipt_no::text)),'0'),
        c.customer_code,case when names then c.company_name end)),search)>0)
  ), page as (
    select * from filtered order by received_on desc,receipt_no desc offset p_offset limit 50
  )
  select jsonb_build_object('total',(select count(*) from filtered),
    'rows',coalesce((select jsonb_agg(greenloop_private.rma_receipt_display(r) order by p.received_on desc,p.receipt_no desc)
      from page p join greenloop_private.rma_receipts r on r.id=p.id),'[]')) into found_rows;
  return found_rows;
end;
$body$;

create or replace function public.create_rma_receipt_v1(p_customer uuid,p_received_on date,p_quantity integer,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $body$
declare receipt greenloop_private.rma_receipts%rowtype;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.rma_require_intake(false,'entry');
  if p_customer is null or p_request_id is null or p_quantity is null or p_quantity<=0
     or p_received_on is null or not isfinite(p_received_on)
     or p_received_on>(now() at time zone 'Asia/Dubai')::date then
    raise exception 'Choose a customer, an actual received date and a positive whole quantity.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('rma-receipt:'||p_request_id,0));
  select * into receipt from greenloop_private.rma_receipts where request_id=p_request_id;
  if found then
    if (receipt.created_by,receipt.customer_id,receipt.received_on,receipt.quantity)
      is distinct from (auth.uid(),p_customer,p_received_on,p_quantity) then
      raise exception 'This receipt request already belongs to another save.' using errcode='22023';
    end if;
  else
    perform 1 from public.customers where id=p_customer and is_active;
    if not found then raise exception 'Select an active customer.' using errcode='22023'; end if;
    insert into greenloop_private.rma_receipts(request_id,customer_id,received_on,quantity,created_by)
      values(p_request_id,p_customer,p_received_on,p_quantity,auth.uid()) returning * into receipt;
  end if;
  return greenloop_private.rma_receipt_display(receipt);
end;
$body$;

-- A receipt may contain multiple intake sources. Resolve the physical phone,
-- the current visit, and any saved RMA before accepting a row.
create or replace function greenloop_private.rma_receipt_context(receipt greenloop_private.rma_receipts, scanned text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare
  d public.devices%rowtype;
  j public.jobs%rowtype;
  found_case greenloop_private.customer_rma_cases%rowtype;
  phone jsonb;
  kind text;
  verified_box boolean;
  pending_box record;
begin
  if scanned is null or scanned !~ '^[0-9]{15}$' then
    raise exception 'Enter a valid 15-digit IMEI.' using errcode='22023';
  end if;
  if receipt.entered_quantity>=receipt.quantity then
    raise exception 'This RMA receipt is complete. Select a pending receipt.' using errcode='22023';
  end if;
  select * into d from public.devices where imei_1=scanned or imei_2=scanned
    order by (imei_1=scanned) desc,id limit 1;
  if not found then
    return jsonb_build_object('kind','legacy','imei',scanned,
      'context_token',md5(jsonb_build_array(receipt.id,receipt.customer_id,scanned,'legacy')::text));
  end if;
  if d.deleted_at is not null then
    raise exception 'This IMEI belongs to a deleted phone record.' using errcode='22023';
  end if;
  if exists(select 1 from greenloop_private.rma_receipt_entries e where e.receipt_id=receipt.id and e.device_id=d.id) then
    raise exception 'This phone is already entered on the selected receipt.' using errcode='23505';
  end if;
  select * into j from public.jobs where device_id=d.id and deleted_at is null
    order by received_at desc nulls last,created_at desc,id limit 1;
  if not found then raise exception 'This saved phone has no active job to review.' using errcode='22023'; end if;
  select * into found_case from greenloop_private.customer_rma_cases where job_id=j.id;
  select exists(select 1 from public.export_box_items i join greenloop_private.box_workflow w on w.box_id=i.box_id
    where i.job_id=j.id and w.state in ('exported','legacy')) into verified_box;

  if found_case.id is not null and not exists(select 1 from greenloop_private.rma_receipt_entries e where e.case_id=found_case.id)
      and (j.current_status<>'shipped' or found_case.opening_stock and verified_box) then
    if not greenloop_private.company_job_available(j.id)
      or j.current_status in ('returned_to_customer','returned_to_supplier','rma_completed','scrap')
      or exists(select 1 from public.supplier_returns s where s.archived_at is null
        and s.status in ('requested','approved','returned') and (s.job_id=j.id or (s.job_id is null and s.device_id=d.id))) then
      raise exception 'This phone is in a different custody or return workflow.' using errcode='22023';
    end if;
    if found_case.opening_stock then perform greenloop_private.rma_require_intake(true,'view'); end if;
    if (found_case.customer_id is not null and found_case.customer_id<>receipt.customer_id)
      or (verified_box and not exists(select 1 from public.export_box_items i
        join greenloop_private.box_workflow w on w.box_id=i.box_id where i.job_id=j.id
        and w.state in ('exported','legacy') and w.customer_id=receipt.customer_id)) then
      raise exception 'Customer mismatch. Choose the receipt for this phone’s customer.' using errcode='22023';
    end if;
    kind:=case when found_case.opening_stock then 'opening' when found_case.legacy_pre_system then 'legacy' else 'export' end;
    phone:=jsonb_build_object('existing_case',found_case.id,'reason',found_case.reason,
      'previous_reference',found_case.previous_reference,'original_box_number',found_case.original_box_number,
      'original_export_at',found_case.original_export_at,
      'source_token',md5(jsonb_build_array(j.id,j.current_status,j.current_location_id,found_case.id,
        found_case.customer_id,found_case.reason,verified_box)::text));
  elsif j.current_status='shipped' then
    kind:='export';
    phone:=greenloop_private.rma_intake_context(d.imei_1,false);
    if (phone->>'customer_id')::uuid is distinct from receipt.customer_id then
      raise exception 'Customer mismatch. This phone’s original export must match the selected customer.' using errcode='22023';
    end if;
  elsif found_case.id is not null then
    raise exception 'This RMA phone is already entered on another receipt.' using errcode='23505';
  else
    if not exists(select 1 from public.receiving_batches b left join public.suppliers s on s.id=coalesce(j.supplier_id,b.supplier_id)
      where b.id=j.receiving_batch_id and (lower(btrim(b.receiving_source))='opening stock' or lower(btrim(s.company_name))='opening stock'))
      and not exists(select 1 from public.suppliers s where s.id=j.supplier_id and lower(btrim(s.company_name))='opening stock') then
      raise exception 'This phone has a saved job outside Opening Stock and no eligible export.' using errcode='22023';
    end if;
    perform greenloop_private.rma_require_intake(true,'view');
    kind:='opening';
    select i.box_id,w.state,w.revision into pending_box
    from public.export_box_items i join greenloop_private.box_workflow w on w.box_id=i.box_id
    where i.job_id=j.id and i.device_id=d.id and w.state in ('draft','accounts','recheck');
    if found and j.current_status in ('box_entry','accounts_pending') then
      if not greenloop_private.company_job_available(j.id)
        or exists(select 1 from public.supplier_returns s where s.archived_at is null
          and s.status in ('requested','approved','returned') and (s.job_id=j.id or (s.job_id is null and s.device_id=d.id))) then
        raise exception 'This phone is in a different custody or return workflow.' using errcode='22023';
      end if;
      phone:=jsonb_build_object('pending_opening',true,'original_batch_id',j.receiving_batch_id,
        'source_token',md5(jsonb_build_array(j.current_status,j.current_location_id,j.receiving_batch_id,
          pending_box.box_id,pending_box.state,pending_box.revision)::text));
    else
      phone:=greenloop_private.rma_intake_context(d.imei_1,true);
    end if;
  end if;
  return phone||jsonb_build_object('kind',kind,'imei',d.imei_1,'device_id',d.id,'job_id',j.id,
    'model',d.model,'color',d.color,'storage_gb',d.storage_gb,'battery_health',d.battery_health,'current_stage',j.current_status,
    'context_token',md5(jsonb_build_array(receipt.id,receipt.customer_id,d.id,j.id,kind,
      coalesce(phone->>'source_token',phone->>'context_token'))::text),
    'intake_token',phone->>'context_token');
end;
$body$;

create or replace function public.preview_rma_receipt_phone_v1(p_receipt_id uuid,p_imei text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $body$
declare receipt greenloop_private.rma_receipts%rowtype; info jsonb;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.rma_require_intake(false,'view');
  select * into receipt from greenloop_private.rma_receipts where id=p_receipt_id;
  if not found then raise exception 'Select a saved RMA receipt.' using errcode='22023'; end if;
  info:=greenloop_private.rma_receipt_context(receipt,btrim(p_imei));
  return (info-array['device_id','job_id','source_token','intake_token','original_item_id','original_batch_id','customer_id','job_number','existing_case','pending_opening'])
    ||jsonb_build_object('already_saved',info?'existing_case','receipt',greenloop_private.rma_receipt_display(receipt));
end;
$body$;

create or replace function greenloop_private.rma_create_legacy_phone(receipt greenloop_private.rma_receipts, imei text,
    fields jsonb, reason text, reference text, reviewed text, request_id uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog,public as $body$
declare
  d uuid; j uuid; c uuid; loc uuid;
  brand text:=btrim(fields->>'brand'); platform text:=fields->>'platform';
  model text:=nullif(btrim(fields->>'model'),''); color text:=nullif(btrim(fields->>'color'),'');
  imei2 text:=nullif(btrim(fields->>'imei2'),''); serial text:=nullif(btrim(fields->>'serial'),'');
  region text:=nullif(btrim(fields->>'region'),'');
  storage integer; bh smallint;
  unavailable boolean:=fields->'battery_unavailable'='true'::jsonb;
begin
  if jsonb_typeof(fields) is distinct from 'object' or coalesce(fields->>'storage_gb','') !~ '^[0-9]{1,8}$'
    or (fields->>'battery_health' is not null and fields->>'battery_health' !~ '^[0-9]{1,3}$')
    or model is null or length(model)>120 or color is null or length(color)>80
    or length(serial)>128 or length(region)>128 then
    raise exception 'Fill in the phone model, storage, color and valid cable details.' using errcode='22023';
  end if;
  storage:=(fields->>'storage_gb')::integer;
  bh:=(fields->>'battery_health')::smallint;
  if storage<=0 then raise exception 'Enter valid storage in GB.' using errcode='22023'; end if;
  perform greenloop_private.validate_mobile_identity(brand,platform);
  perform greenloop_private.validate_mobile_battery(platform,bh,unavailable,false);
  select id into loc from public.locations where location_code='INITIAL-QC' and is_active;
  if loc is null then raise exception 'Initial QC location is not configured.'; end if;

  insert into public.devices(imei_1,imei_2,serial_number,specification_region,device_platform,brand,model,storage_gb,color,
    battery_health,battery_health_unavailable,current_owner_type,current_owner_customer_id,current_status,current_location_id)
    values(imei,imei2,serial,region,platform,brand,model,storage,color,bh,coalesce(unavailable,false),
      'customer_owned',receipt.customer_id,'initial_qc_pending',loc) returning id into d;
  insert into public.jobs(device_id,job_type,ownership_type,customer_id,receiving_source,purchase_cost,current_status,
    current_location_id,notes,received_by,created_by)
    values(d,'rma','customer_owned',receipt.customer_id,'RMA Received',0,'initial_qc_pending',loc,reason,auth.uid(),auth.uid())
    returning id into j;
  insert into greenloop_private.customer_rma_cases(request_id,device_id,job_id,customer_id,opening_stock,legacy_pre_system,
    reason,previous_reference,recorded_by,reviewed_token)
    values(request_id,d,j,receipt.customer_id,false,true,reason,reference,auth.uid(),reviewed) returning id into c;

  perform greenloop_private.begin_capability('save_rma_receipt_phone_v1','{}');
  insert into public.device_location_history(device_id,job_id,to_location_id,movement_reason,notes,moved_by)
    values(d,j,loc,'RMA received for Initial QC',reference,auth.uid());
  perform greenloop_private.end_capability();
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
    values(d,j,'customer_rma_received','RMA received for Initial QC',
      jsonb_build_object('rma_id',c,'legacy_pre_system',true,'reason',reason,'previous_reference',reference,
        'notes',concat_ws(' · ',reason,reference)),auth.uid());
  return c;
end;
$body$;

create or replace function public.save_rma_receipt_phone_v1(p_receipt_id uuid,p_imei text,p_context_token text,
    p_reason text,p_previous_reference text,p_legacy_confirmed boolean,p_phone jsonb,p_request_id uuid)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $body$
declare
  receipt greenloop_private.rma_receipts%rowtype;
  prev greenloop_private.rma_receipt_entries%rowtype;
  info jsonb; kind text; c uuid; d uuid; existing boolean;
  scanned text:=btrim(p_imei); reason text:=btrim(coalesce(p_reason,''));
  reference text:=nullif(btrim(p_previous_reference),'');
  fields jsonb:=coalesce(p_phone,'{}');
  command jsonb;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.rma_require_intake(false,'entry');
  if p_request_id is null or p_context_token is null or p_context_token !~ '^[0-9a-f]{32}$'
    or scanned is null or scanned !~ '^[0-9]{15}$' or length(reason)>1000 or length(reference)>120
    or jsonb_typeof(fields) is distinct from 'object' or pg_column_size(fields)>2048 then
    raise exception 'Review the phone before saving the RMA entry.' using errcode='22023';
  end if;

  command:=jsonb_build_array(p_context_token,scanned,reason,reference,coalesce(p_legacy_confirmed,false),fields);
  -- Share the lock with box scan, export verification and existing customer-RMA intake.
  perform pg_advisory_xact_lock(16320261010);
  select * into receipt from greenloop_private.rma_receipts where id=p_receipt_id for update;
  if not found then raise exception 'Select a saved RMA receipt.' using errcode='22023'; end if;
  select * into prev from greenloop_private.rma_receipt_entries where request_id=p_request_id;
  if found then
    if (prev.receipt_id,prev.entered_by,prev.command) is distinct from (receipt.id,auth.uid(),command) then
      raise exception 'This entry request already belongs to another save.' using errcode='22023';
    end if;
    return jsonb_build_object('id',prev.case_id,'replayed',true,'receipt',greenloop_private.rma_receipt_display(receipt));
  end if;

  info:=greenloop_private.rma_receipt_context(receipt,scanned);
  kind:=info->>'kind';
  existing:=info?'existing_case';
  if kind='opening' then perform greenloop_private.rma_require_intake(true,'entry'); end if;
  if kind='legacy' and not existing then
    perform greenloop_private.lock_cable_identity_v1(scanned,fields->>'imei2',fields->>'serial');
  else
    perform 1 from public.jobs where id=(info->>'job_id')::uuid and deleted_at is null for update;
    perform 1 from public.devices where id=(info->>'device_id')::uuid and deleted_at is null for update;
  end if;
  info:=greenloop_private.rma_receipt_context(receipt,scanned);
  if info->>'context_token' is distinct from p_context_token then
    raise exception 'The phone changed since review. Review it again before saving.' using errcode='40001';
  end if;

  if existing then
    c:=(info->>'existing_case')::uuid;
  elsif length(reason)<2 then
    raise exception 'Enter a return reason.' using errcode='22023';
  elsif kind='legacy' then
    if p_legacy_confirmed is distinct from true then
      raise exception 'Confirm this phone was exported before the software.' using errcode='22023';
    end if;
    c:=greenloop_private.rma_create_legacy_phone(receipt,scanned,fields,reason,reference,p_context_token,p_request_id);
  elsif info?'pending_opening' then
    insert into greenloop_private.customer_rma_cases(request_id,device_id,job_id,original_batch_id,customer_id,
        opening_stock,reason,previous_reference,recorded_by,reviewed_token)
      values(p_request_id,(info->>'device_id')::uuid,(info->>'job_id')::uuid,(info->>'original_batch_id')::uuid,
        receipt.customer_id,true,reason,reference,auth.uid(),p_context_token) returning id into c;
    insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
      values((info->>'device_id')::uuid,(info->>'job_id')::uuid,'opening_stock_marked_rma','Opening Stock marked as RMA',
        jsonb_build_object('rma_id',c,'reason',reason,'previous_reference',reference,'notes',concat_ws(' · ',reason,reference)),auth.uid());
  else
    c:=(public.receive_customer_rma_v1(info->>'imei',kind='opening',info->>'intake_token',reason,
      case when kind='opening' then reference end,p_request_id)->>'id')::uuid;
  end if;
  update greenloop_private.customer_rma_cases set customer_id=receipt.customer_id
    where id=c and (customer_id is null or customer_id=receipt.customer_id) returning device_id into d;
  if not found then raise exception 'Customer mismatch. Review the phone and receipt.' using errcode='22023'; end if;

  insert into greenloop_private.rma_receipt_entries(receipt_id,device_id,case_id,request_id,command,entered_by)
    values(receipt.id,d,c,p_request_id,command,auth.uid());
  update greenloop_private.rma_receipts set entered_quantity=entered_quantity+1 where id=receipt.id
    returning * into receipt;
  return jsonb_build_object('id',c,'replayed',false,'receipt',greenloop_private.rma_receipt_display(receipt));
end;
$body$;

revoke all on function greenloop_private.rma_receipt_display(greenloop_private.rma_receipts),
  greenloop_private.rma_receipt_context(greenloop_private.rma_receipts,text),
  greenloop_private.rma_create_legacy_phone(greenloop_private.rma_receipts,text,jsonb,text,text,text,uuid)
  from public,anon,authenticated;
revoke all on function public.get_rma_receipt_customers_v1(),public.get_rma_receipts_v1(boolean,integer,text),
  public.create_rma_receipt_v1(uuid,date,integer,uuid),public.preview_rma_receipt_phone_v1(uuid,text),
  public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.get_rma_receipt_customers_v1(),public.get_rma_receipts_v1(boolean,integer,text),
  public.create_rma_receipt_v1(uuid,date,integer,uuid),public.preview_rma_receipt_phone_v1(uuid,text),
  public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_rma_receipt_customers_v1','{"page":"stock_received","capability":"entry","read":true}'),
  ('get_rma_receipts_v1','{"page":"stock_received","capability":"view","read":true}'),
  ('create_rma_receipt_v1','{"page":"stock_received","capability":"entry"}'),
  ('preview_rma_receipt_phone_v1','{"page":"stock_received","capability":"view","read":true}'),
  ('save_rma_receipt_phone_v1','{"page":"stock_received","capability":"entry"}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(
  select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r
) where identity='rules';

create or replace function public.get_rma_receipts_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when public.get_customer_rma_version()='20261128-customer-rma-1'
    and exists (select 1 from pg_constraint where conrelid='greenloop_private.customer_rma_cases'::regclass
      and conname='customer_rma_case_source_check')
    and (select count(*)=2 and bool_and(relrowsecurity
      and not has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      and not has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
      from pg_class where oid in ('greenloop_private.rma_receipts'::regclass,'greenloop_private.rma_receipt_entries'::regclass))
    and not exists(select 1 from unnest(array[
      'public.get_rma_receipt_customers_v1()','public.get_rma_receipts_v1(boolean,integer,text)',
      'public.create_rma_receipt_v1(uuid,date,integer,uuid)','public.preview_rma_receipt_phone_v1(uuid,text)',
      'public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid)'
    ]) f where not has_function_privilege('authenticated',f,'EXECUTE') or has_function_privilege('anon',f,'EXECUTE'))
  then '20261128-rma-receipts-1' end;
$version$;
revoke all on function public.get_rma_receipts_version() from public,anon,authenticated;
grant execute on function public.get_rma_receipts_version() to anon,authenticated;

do $verify$
begin
  if public.get_rma_receipts_version() is distinct from '20261128-rma-receipts-1' then
    raise exception 'The RMA Receipts installation did not verify.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_receipts_version() as installed_rma_receipts_version;
