-- Reduced disposable test database. NEVER run this file in Supabase.
create role anon; create role authenticated;
create schema greenloop_private;
grant usage on schema public to anon,authenticated;
create table public.devices(id uuid primary key,imei_1 text,imei_2 text,serial_number text,model text,storage_gb int,color text,deleted_at timestamptz);
create table public.jobs(id uuid primary key,device_id uuid,created_at timestamptz,deleted_at timestamptz);
create table public.locations(id uuid primary key,location_code text);
create table public.device_location_history(id uuid primary key,device_id uuid,job_id uuid,from_location_id uuid,to_location_id uuid,moved_at timestamptz,moved_by uuid,movement_reason text);
create table public.final_qc_inspections(id uuid primary key,device_id uuid,job_id uuid,inspected_at timestamptz,result text,routed_to_frame boolean,attempt_number int,final_grade text,final_battery_health int,final_battery_health_unavailable boolean,failure_reason text);
create table public.device_events(id uuid primary key,device_id uuid,job_id uuid,created_at timestamptz,event_type text,event_data jsonb,actor_id uuid,event_title text);
create table public.user_profiles(id uuid primary key,full_name text);
create table public.job_work_orders(id uuid,job_id uuid,device_id uuid);
create table public.job_work_order_steps(id uuid,work_order_id uuid,department text);
create table public.supplier_returns(device_id uuid,job_id uuid,requested_at timestamptz,status text,closed_at timestamptz);
create table greenloop_private.department_handover_receipts(movement_id text,received_at timestamptz,received_by uuid);
create table greenloop_private.lab_rework_receipts(job_id uuid,device_id uuid,returned_at timestamptz,received_at timestamptz,received_by uuid);
create table greenloop_private.lab_parts_holds(device_id uuid,held_at timestamptz,released_at timestamptz);
create table greenloop_private.chaman_events(line_id uuid,device_id uuid,occurred_at timestamptz,event_order bigint,action text);
create table greenloop_private.chaman_lines(id uuid,device_id uuid,voided_at timestamptz);
create table greenloop_private.capability_rpc_rules(rpc_name text primary key,rule jsonb);
insert into greenloop_private.capability_rpc_rules values('get_department_handovers_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}');
create table greenloop_private.page_capability_installation(identity text primary key,hash text);
insert into greenloop_private.page_capability_installation select 'rules',md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)from greenloop_private.capability_rpc_rules r;
create table greenloop_private.report_access_sections(report_key text primary key,config jsonb);
insert into greenloop_private.report_access_sections values('lab_qc_handover','{"view":"report_lab_qc_handover","search":"report_lab_qc_handover_search"}');
-- Boundary dependencies are reduced; rp_require itself is loaded from the real migration.
create function greenloop_private.require_office_network() returns void language plpgsql as $$begin
 if current_setting('fixture.office',true)='off' or current_setting('fixture.tv',true)='on' then raise exception 'Office/TV denied'using errcode='42501';end if;
end;$$;
create function greenloop_private.pf_cap(p text,c text) returns void language plpgsql as $$begin
 if p<>'reports' or current_setting('fixture.'||c,true)='off' then raise exception 'Report access denied: %',c using errcode='42501';end if;
end;$$;
create function public.get_department_handovers_version() returns text language sql as $$select '20261217-department-handovers-1'::text$$;
alter table public.supplier_returns add column archived_at timestamptz;
alter table greenloop_private.lab_parts_holds add column job_id uuid;
create table greenloop_private.workflow_reopened_qc(device_id uuid,job_id uuid,reopened_at timestamptz,original_data jsonb);
create table public.stock_out_records(job_id uuid,dispatched_at timestamptz);
create table public.export_boxes(id uuid primary key,closed_at timestamptz);
create table public.export_box_items(box_id uuid,job_id uuid,device_id uuid,scanned_at timestamptz);
create table greenloop_private.box_workflow(box_id uuid,state text);
