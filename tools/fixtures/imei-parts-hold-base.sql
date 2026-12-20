-- Disposable, reduced test schema. Never run this fixture in Supabase.
create role anon; create role authenticated;
create schema greenloop_private;
grant usage on schema public to anon,authenticated;
create table public.devices(id uuid primary key,imei_1 text,imei_2 text,deleted_at timestamptz,battery_health int,gc_grade text,current_status text,base_stage text);
create table public.jobs(id uuid primary key,device_id uuid,deleted_at timestamptz,received_at timestamptz,created_at timestamptz,current_status text,supplier_grade text,job_number text,receiving_batch_id uuid);
create table public.receiving_batches(id uuid,planned_quantity int,supplier_id uuid);
create table public.initial_qc_inspections(id uuid,device_id uuid,job_id uuid,inspected_at timestamptz);
create table public.suppliers(id uuid,supplier_code text);
create table public.initial_qc_part_requirements(id uuid,inspection_id uuid,part_name text,quantity_required int,identified_at timestamptz);
create table public.initial_qc_findings(id uuid,inspection_id uuid,check_item text,created_at timestamptz,issue_found boolean);
create table public.device_events(id uuid,device_id uuid,job_id uuid,event_type text,created_at timestamptz);
create table public.final_qc_inspections(id uuid,device_id uuid,routed_to_frame boolean,notes text);
create table public.device_location_history(id uuid,device_id uuid,movement_reason text);
create table greenloop_private.lab_parts_holds(device_id uuid,job_id uuid,released_at timestamptz);
alter table greenloop_private.lab_parts_holds enable row level security;
revoke all on greenloop_private.lab_parts_holds from public,anon,authenticated;
create table greenloop_private.office_routines(identity text primary key,implementation text,original_hash text,wrapped_hash text);
create table greenloop_private.capability_routines(identity text primary key,implementation text,original_hash text,wrapped_hash text);
create table greenloop_private.capability_rpc_rules(rpc_name text primary key,rule jsonb);
create table greenloop_private.page_capability_installation(identity text primary key,hash text);
insert into greenloop_private.page_capability_installation values('rules','synthetic-before-install');
create table greenloop_private.imei_qc_corrections_installation(identity text primary key,hash text);
create table greenloop_private.chaman_flow_installation(identity text primary key,hash text);
create table greenloop_private.additional_reader_installation(identity text primary key,hash text);
create function greenloop_private.require_office_network() returns void language plpgsql as $$begin
 if current_setting('fixture.office',true)='off' then raise exception 'Office access denied' using errcode='42501';end if;
end;$$;
create function greenloop_private.pf_cap(p text,c text) returns void language plpgsql as $$begin
 if p<>'imei_search' or c<>'view' or current_setting('fixture.imei_view',true)='off' then raise exception 'IMEI Search view denied' using errcode='42501';end if;
end;$$;
create function public.get_installation_component_engine_version() returns text language sql as $$select '20261107-installation-components-1'::text$$;
create function public.get_installation_component_version(text) returns jsonb language sql as $$select '{"result":{"version":"20261105-journey-status-1"}}'::jsonb$$;
create function public.get_page_capabilities_version() returns text language sql as $$select '20261016-page-capabilities-1'::text$$;
create function public.get_office_access_version() returns text language sql as $$select '20261024-office-access-1'::text$$;
create function public.get_lab_parts_hold_version() returns text language sql as $$select '20261217-lab-parts-hold-1'::text$$;
create function public.is_initial_qc_service(text) returns boolean language sql as $$select true$$;
create function public.search_imei_journey_v1(p text) returns jsonb language sql stable as $$
 select coalesce((select jsonb_build_object('found',true,'device',jsonb_build_object('imei_1',imei_1,'current_stage',base_stage,'current_status',current_status),
 'rows',jsonb_build_array(jsonb_build_object('id','history:unchanged','stage','history','job_number',null,'details','[]'::jsonb,'occurred_at','2026-12-01T12:00:00Z')))
 from public.devices where deleted_at is null and (imei_1=p or imei_2=p)),jsonb_build_object('found',false))
$$;
create function greenloop_private.chaman_journey(data jsonb,p text) returns jsonb language sql stable as $$
 select case when nullif(current_setting('fixture.chaman_stage',true),'') is not null
 then jsonb_set(data,'{device,current_stage}',to_jsonb(current_setting('fixture.chaman_stage',true))) else data end
$$;
