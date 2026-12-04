-- Register a Wi-Fi iPad by its real serial without inventing an IMEI.
begin;
set local lock_timeout='5s';

alter table public.devices add column if not exists is_wifi_ipad boolean not null default false;
alter table public.devices alter column imei_1 drop not null;
do $constraint$
begin
  if not exists(select 1 from pg_constraint where conrelid='public.devices'::regclass and conname='devices_wifi_ipad_identity') then
    alter table public.devices add constraint devices_wifi_ipad_identity check (
      (not is_wifi_ipad and imei_1 is not null)
      or (is_wifi_ipad and imei_1 is null and imei_2 is null and brand is not distinct from 'Apple' and device_platform is not distinct from 'ios'
          and serial_number is not null and serial_number ~ '^[A-Z0-9]{5,32}$' and serial_number !~ '^[0-9]+$')
    );
  end if;
end;
$constraint$;

create table if not exists greenloop_private.ipad_serial_intakes (
  request_id uuid primary key,
  actor uuid not null,
  arguments jsonb not null,
  result jsonb not null
);
alter table greenloop_private.ipad_serial_intakes enable row level security;
revoke all on greenloop_private.ipad_serial_intakes from public,anon,authenticated;

create or replace function public.receive_wifi_ipad_v1(
  p_batch_id uuid, p_serial text, p_model text, p_storage_gb integer, p_color text,
  p_battery_health smallint, p_request_id uuid
)
returns jsonb
language plpgsql security definer set search_path=pg_catalog,public
as $body$
declare
  sn text := upper(btrim(p_serial));
  model_name text := nullif(regexp_replace(btrim(p_model),'\s+',' ','g'),'');
  color_name text := nullif(regexp_replace(btrim(p_color),'\s+',' ','g'),'');
  actor_id uuid := auth.uid();
  payload jsonb;
  receipt public.receiving_batches%rowtype;
  plan public.stock_batch_plan_lines%rowtype;
  previous greenloop_private.ipad_serial_intakes%rowtype;
  balance jsonb;
  received_location uuid;
  new_device uuid;
  new_job uuid;
  saved jsonb;
  entered_for_plan integer;
begin
  perform greenloop_private.pf_cap('imei_entry','entry');
  perform public.greenloop_require_entry(array['imei_entry']::text[]);
  if actor_id is null or not coalesce(public.has_page_edit_access('imei_entry'),false)
     or not coalesce(public.has_role(array['super_admin','owner','manager','receiving','rma']::public.app_role_key[]),false) then
    raise exception 'IMEI Entry edit permission is required.' using errcode='42501';
  end if;
  if p_request_id is null or sn is null or sn !~ '^[A-Z0-9]{5,32}$' or sn ~ '^[0-9]+$' then
    raise exception 'Enter the iPad serial number from Settings or the cable reader.' using errcode='22023';
  end if;
  if model_name is null or model_name !~* '^ipad\s+' or length(model_name)>120
     or p_storage_gb is null or p_storage_gb<=0 or color_name is null or length(color_name)>120
     or p_battery_health is not null and p_battery_health not between 0 and 100 then
    raise exception 'Enter an iPad model, valid storage, color and any available battery health.' using errcode='22023';
  end if;
  payload := jsonb_build_array(p_batch_id,sn,model_name,p_storage_gb,color_name,p_battery_health);
  perform pg_advisory_xact_lock(hashtextextended('gl-ipad-intake:'||p_request_id,0));
  select * into previous from greenloop_private.ipad_serial_intakes where request_id=p_request_id;
  if found then
    if previous.actor<>actor_id or previous.arguments is distinct from payload then
      raise exception 'This request belongs to another iPad entry.' using errcode='22023';
    end if;
    return previous.result;
  end if;

  perform greenloop_private.lock_cable_identity_v1(null,null,sn);
  if exists(select 1 from public.devices d where upper(btrim(d.serial_number))=sn) then
    raise exception 'This serial number is already registered. Search by serial to open its history.' using errcode='23505';
  end if;

  select * into receipt from public.receiving_batches where id=p_batch_id and planned_quantity is not null for update;
  if receipt.id is null then raise exception 'Select a stock receipt with a recorded received quantity.' using errcode='22023'; end if;
  if lower(btrim(receipt.receiving_source))='rma' or exists(
    select 1 from greenloop_private.srp_receipts r where r.replacement_batch_id=receipt.id
  ) then
    raise exception 'Serial iPad entry is available for a regular stock receipt.' using errcode='22023';
  end if;
  balance := greenloop_private.supplier_return_batch(receipt.id);
  if coalesce((balance->>'remaining_quantity')::integer,0)<=0 then
    raise exception 'This stock batch is already complete.' using errcode='22023';
  end if;

  if exists(select 1 from public.stock_batch_plan_lines where receiving_batch_id=receipt.id) then
    select * into plan from public.stock_batch_plan_lines p
    where p.receiving_batch_id=receipt.id
      and (p.model is null or lower(regexp_replace(btrim(p.model),'\s+',' ','g'))=lower(model_name))
      and (p.storage_gb is null or p.storage_gb=p_storage_gb)
      and (p.color is null or lower(regexp_replace(btrim(p.color),'\s+',' ','g'))=lower(color_name))
    order by (p.model is null),(p.storage_gb is null),(p.color is null),p.id limit 1 for update;
    if plan.id is null then raise exception 'This Model, GB and Color combination is not in the selected supplier stock plan.' using errcode='22023'; end if;
    select count(*) into entered_for_plan
    from public.jobs j join public.devices d on d.id=j.device_id
    where j.receiving_batch_id=receipt.id and j.deleted_at is null
      and (plan.model is null or lower(regexp_replace(btrim(d.model),'\s+',' ','g'))=lower(regexp_replace(btrim(plan.model),'\s+',' ','g')))
      and (plan.storage_gb is null or d.storage_gb=plan.storage_gb)
      and (plan.color is null or lower(regexp_replace(btrim(d.color),'\s+',' ','g'))=lower(regexp_replace(btrim(plan.color),'\s+',' ','g')));
    if entered_for_plan+(select count(*) from public.supplier_returns r where r.plan_line_id=plan.id
        and r.device_id is null and r.status in ('requested','approved','returned'))>=plan.planned_quantity then
      raise exception 'The Total Stock for this plan line is already complete.' using errcode='22023';
    end if;
  end if;

  select id into received_location from public.locations where location_code='RECEIVING' and is_active;
  if received_location is null then raise exception 'Receiving location is not configured.' using errcode='22023'; end if;
  insert into public.devices(device_number,serial_number,is_wifi_ipad,brand,device_platform,model,storage_gb,color,
      battery_health,current_owner_type,current_location_id,current_status,notes,created_by)
    values(null,sn,true,'Apple','ios',model_name,p_storage_gb,color_name,p_battery_health,'company_owned',
      received_location,'received',receipt.notes,actor_id)
    returning id into new_device;
  insert into public.jobs(job_number,device_id,job_type,ownership_type,supplier_id,receiving_source,
      purchase_cost,received_by,receiving_batch_id,current_location_id,current_status,notes,created_by)
    values(null,new_device,'company_refurbishment','company_owned',receipt.supplier_id,receipt.receiving_source,
      0,actor_id,receipt.id,received_location,'received',receipt.notes,actor_id)
    returning id into new_job;
  insert into public.device_location_history(device_id,job_id,to_location_id,movement_reason,moved_by)
    values(new_device,new_job,received_location,'Wi-Fi iPad registered by serial number',actor_id);
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
    values(new_device,new_job,'stock_batch_serial_received','Wi-Fi iPad registered',
      jsonb_build_object('batch_number',receipt.batch_number,'stock_channel',receipt.receiving_source),actor_id);

  balance := greenloop_private.supplier_return_batch(receipt.id);
  saved := jsonb_build_object('saved',true,'serial_number',sn,'device_id',new_device,'job_id',new_job,
    'planned_quantity',receipt.planned_quantity,'entered_quantity',(balance->>'entered_quantity')::integer,
    'remaining_quantity',(balance->>'remaining_quantity')::integer);
  insert into greenloop_private.ipad_serial_intakes values(p_request_id,actor_id,payload,saved);
  return saved;
end;
$body$;
revoke all on function public.receive_wifi_ipad_v1(uuid,text,text,integer,text,smallint,uuid) from public,anon,authenticated;
grant execute on function public.receive_wifi_ipad_v1(uuid,text,text,integer,text,smallint,uuid) to authenticated;

insert into greenloop_private.capability_rpc_rules values
  ('receive_wifi_ipad_v1','{"page":"imei_entry","capability":"entry"}'),
  ('get_wifi_ipad_entry_version','{"read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation
set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
where identity='rules';

-- Use the existing protected journey and receipt/history projections for serial records.
do $history$
declare
  sig constant regprocedure := 'greenloop_private.ia_read(text)'::regprocedure;
  anchor constant text := $key$select *into d from public.devices where imei_1=data->'device'->>'imei_1'and deleted_at is null;$key$;
  before_ddl text := pg_get_functiondef(sig);
  before_hash text := md5(before_ddl);
  after_hash text;
begin
  if public.get_imei_phone_history_version() is distinct from '20261203-imei-phone-history-1' then
    raise exception 'Install the verified Phone History update first.';
  end if;
  if position('or (is_wifi_ipad and device_number=' in before_ddl)=0 then
    if (length(before_ddl)-length(replace(before_ddl,anchor,'')))/length(anchor)<>1 then
      raise exception 'The IMEI History lookup boundary changed.';
    end if;
    execute replace(before_ddl,anchor,$patch$select *into d from public.devices where deleted_at is null
   and (imei_1=data->'device'->>'imei_1' or (is_wifi_ipad and device_number=data->'device'->>'device_number'));$patch$);
    after_hash := md5(pg_get_functiondef(sig));
    update greenloop_private.imei_activity_installation set hash=after_hash where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.imei_qc_corrections_installation set hash=after_hash where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.chaman_flow_installation set hash=after_hash where to_regprocedure(identity)=sig and hash=before_hash;
    update greenloop_private.office_routines set original_hash=after_hash where to_regprocedure(implementation)=sig and original_hash=before_hash;
    update greenloop_private.capability_routines set original_hash=after_hash where to_regprocedure(implementation)=sig and original_hash=before_hash;
  end if;
end;
$history$;

create or replace function public.get_wifi_ipad_entry_version()
returns text language sql stable security definer set search_path=pg_catalog
as $body$
  select case when exists(select 1 from pg_constraint where conrelid='public.devices'::regclass and conname='devices_wifi_ipad_identity')
    and public.get_imei_phone_history_version()='20261203-imei-phone-history-1'
    and has_function_privilege('authenticated','public.receive_wifi_ipad_v1(uuid,text,text,integer,text,smallint,uuid)','EXECUTE')
    and not has_function_privilege('anon','public.receive_wifi_ipad_v1(uuid,text,text,integer,text,smallint,uuid)','EXECUTE')
    and position('or (is_wifi_ipad and device_number=' in pg_get_functiondef('greenloop_private.ia_read(text)'::regprocedure))>0
  then '20261204-wifi-ipad-entry-1' end;
$body$;
revoke all on function public.get_wifi_ipad_entry_version() from public,anon,authenticated;
grant execute on function public.get_wifi_ipad_entry_version() to anon,authenticated;

do $verify$
begin
  if public.get_wifi_ipad_entry_version() is distinct from '20261204-wifi-ipad-entry-1' then
    raise exception 'Wi-Fi iPad Entry did not verify.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_wifi_ipad_entry_version() as installed_wifi_ipad_entry_version;
