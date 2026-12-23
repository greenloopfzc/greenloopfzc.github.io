-- Disposable schema for running the actual RMA receipt and correction installers.
create role anon;
create role authenticated;
create schema auth;
create schema greenloop_private;
create function auth.uid() returns uuid language sql stable as
  $$select coalesce(nullif(current_setting('fixture.actor',true),''),'00000000-0000-0000-0000-000000000001')::uuid$$;
create type public.ownership_type as enum ('customer_owned','company_owned');
create table public.user_profiles(id uuid primary key,full_name text,login_username text);
insert into user_profiles values(auth.uid(),'Fixture operator','fixture');
create table public.user_page_permissions(user_id uuid,page_key text,access_level text);
insert into user_page_permissions values(auth.uid(),'reports','edit');
create table public.roles(id int,role_key text);
create table public.user_roles(user_id uuid,role_id int);
insert into roles values(1,'owner');
insert into user_roles values(auth.uid(),1);
create table public.customers(id uuid primary key,customer_code text,company_name text,is_active boolean);
create table public.receiving_batches(id uuid primary key,supplier_id uuid,receiving_source text);
create table public.suppliers(id uuid primary key,company_name text);
create table public.locations(id uuid primary key,location_code text,is_active boolean);
create table public.devices(id uuid primary key default gen_random_uuid(),imei_1 text unique,imei_2 text,serial_number text,
  specification_region text,device_platform text,brand text,model text,storage_gb int,color text,battery_health smallint,
  battery_health_unavailable boolean,current_owner_type ownership_type,current_owner_customer_id uuid,
  current_status text,current_location_id uuid,deleted_at timestamptz);
create table public.jobs(id uuid primary key default gen_random_uuid(),device_id uuid,job_type text,ownership_type ownership_type,
  customer_id uuid,receiving_source text,purchase_cost numeric,current_status text,current_location_id uuid,notes text,
  received_by uuid,created_by uuid,supplier_id uuid,supplier_grade text,receiving_batch_id uuid,
  received_at timestamptz default now(),created_at timestamptz default now(),closed_at timestamptz,deleted_at timestamptz);
create table public.initial_qc_inspections(job_id uuid);
create table public.job_work_orders(job_id uuid);
create table public.supplier_returns(job_id uuid,device_id uuid,status text,archived_at timestamptz);
create table public.export_box_items(id uuid primary key,job_id uuid,device_id uuid,box_id uuid);
create table greenloop_private.box_workflow(box_id uuid,customer_id uuid,state text,revision int,verified_at timestamptz);
create table public.device_events(device_id uuid,job_id uuid,event_type text,event_title text,event_data jsonb,actor_id uuid);
create table public.device_location_history(device_id uuid,job_id uuid,from_location_id uuid,to_location_id uuid,
  movement_reason text,notes text,moved_by uuid);
create table greenloop_private.capability_rpc_rules(rpc_name text primary key,rule jsonb);
create table greenloop_private.page_capability_installation(identity text primary key,hash text);
insert into greenloop_private.page_capability_installation values ('rules',''),('catalog','');
create table greenloop_private.page_capability_catalog(page_key text primary key,capabilities jsonb);
insert into greenloop_private.page_capability_catalog values ('reports','[]');
create table greenloop_private.report_access_sections(report_key text primary key,config jsonb);
create table greenloop_private.report_access_dependencies(capability text primary key,required_views jsonb);
create table greenloop_private.report_access_config_seal(singleton boolean primary key,sections_hash text,dependencies_hash text);
insert into greenloop_private.report_access_config_seal values(true,'','');
create table greenloop_private.user_page_capabilities(user_id uuid primary key,capabilities jsonb);
create table greenloop_private.customer_rma_installation(identity text primary key,hash text);
create function greenloop_private.user_capabilities(uuid) returns jsonb language sql as
  $$select '{"reports":["view","report_receipt_correction"]}'::jsonb$$;
create function public.get_my_partner_name_access() returns boolean language sql stable as
  $$select current_setting('fixture.names',true)='on'$$;
create function public.is_active_staff() returns boolean language sql as $$select true$$;
create function greenloop_private.damage_tv_only(uuid) returns boolean language sql as $$select current_setting('fixture.tv',true)='on'$$;
create function public.get_report_section_access_version() returns text language plpgsql as $$
begin raise exception 'Legacy Reports dependency did not respond' using errcode='57014'; end $$;
create function public.get_page_capabilities_version() returns text language sql as $$select '20261016-page-capabilities-1'$$;
create table greenloop_private.report_access_installation(identity text primary key,hash text not null);
alter table greenloop_private.report_access_sections enable row level security;
alter table greenloop_private.report_access_dependencies enable row level security;
alter table greenloop_private.report_access_config_seal enable row level security;
alter table greenloop_private.report_access_installation enable row level security;
insert into greenloop_private.report_access_sections values ('fixture','{"view":"report_fixture"}');
insert into greenloop_private.report_access_dependencies values ('fixture_edit','"report_fixture"');
update greenloop_private.report_access_config_seal set
  sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s),
  dependencies_hash=(select md5(jsonb_agg(to_jsonb(d) order by capability)::text) from greenloop_private.report_access_dependencies d)
where singleton;
create function public.get_customer_rma_version() returns text language sql as $$
  select '20261128-customer-rma-1' where not exists(
    select 1 from greenloop_private.customer_rma_installation i where i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
$$;
create function greenloop_private.require_office_network() returns void language plpgsql as $$
begin if current_setting('fixture.office',true)='off' then raise exception 'Office required' using errcode='42501'; end if; end
$$;
create function greenloop_private.pf_cap(p text,c text) returns void language plpgsql as $$
begin if current_setting('fixture.denied',true)=c then raise exception 'Capability required' using errcode='42501'; end if; end
$$;
create function greenloop_private.rma_require_intake(p_opening boolean,p_capability text) returns void language plpgsql as $$
begin perform greenloop_private.pf_cap('stock_received',p_capability);end$$;
create function greenloop_private.company_job_available(uuid) returns boolean language sql as $$select true$$;
create function greenloop_private.validate_mobile_identity(text,text) returns void language plpgsql as $$begin end$$;
create function greenloop_private.validate_mobile_battery(text,smallint,boolean,boolean) returns void language plpgsql as $$begin end$$;
create function greenloop_private.lock_cable_identity_v1(text,text,text) returns void language plpgsql as $$begin end$$;
create function greenloop_private.rma_intake_context(text,boolean) returns jsonb language plpgsql as $$
begin raise exception 'Fixture supports saved and legacy RMA'; end$$;
create function greenloop_private.begin_capability(text,jsonb) returns void language plpgsql as $$begin end$$;
create function greenloop_private.end_capability() returns void language plpgsql as $$begin end$$;
