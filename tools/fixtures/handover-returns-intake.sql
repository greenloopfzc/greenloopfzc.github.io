-- Synthetic fixture for read-only Handover reconciliation.
insert into receiving_batches values(fixture_uuid(2),'BATCH-2026-0199',10);
alter table receiving_batches add column supplier_id uuid,add column stock_channel_id uuid,add column received_at timestamptz;
update receiving_batches set supplier_id=fixture_uuid(20),stock_channel_id=fixture_uuid(21),received_at='2026-10-01';
create table public.suppliers(id uuid,supplier_code text,is_active boolean,deleted_at timestamptz);
insert into public.suppliers values(fixture_uuid(20),'SUP-TEST',true,null);
create table public.stock_channels(id uuid,is_active boolean);
insert into public.stock_channels values(fixture_uuid(21),true);
alter table supplier_returns add column batch_id uuid,add column source_snapshot jsonb;
alter table greenloop_private.srp_phone_links add column replacement_batch_id uuid;
alter table greenloop_private.srp_receipts add column original_batch_id uuid,add column id uuid;
create table greenloop_private.srp_allocations(return_id uuid,receipt_id uuid);
create function greenloop_private.sc_receipts() returns table(batch_id uuid,parent_batch_id uuid,descendant_ids uuid[])
language sql as $$select id,null::uuid,array[id] from public.receiving_batches$$;
insert into devices select fixture_uuid(i),'3999'||lpad(i::text,11,'0'),null,null,'Fixture',128,'Black',null from generate_series(810,812) i;
insert into jobs(id,device_id,receiving_batch_id,ownership_type,job_type,created_at)
select fixture_uuid(i+20),fixture_uuid(i),fixture_uuid(2),'company_owned','company_refurbishment','2026-10-08T00:00Z' from generate_series(810,812) i;
insert into device_events(id,device_id,job_id,created_at,event_type)
select fixture_uuid(i+100),fixture_uuid(i),fixture_uuid(i+20),'2026-10-08T00:00Z','stock_batch_imei_received' from generate_series(810,811) i;
insert into supplier_returns(id,return_number,batch_id,device_id,imei_1,status,requested_at,handed_over_at,archived_at,source_snapshot)
values
 (fixture_uuid(101),'RET-ARCHIVE',null,null,'399900000000010','returned','2026-10-10','2026-10-11','2026-10-12',jsonb_build_object('batch_id',fixture_uuid(2))),
 (fixture_uuid(102),'RET-DUP',fixture_uuid(2),null,'399900000000053','returned','2026-10-11','2026-10-12',null,null),
 (fixture_uuid(103),'RET-LATEST',fixture_uuid(2),null,'399900000000053','returned','2026-10-12','2026-10-13',null,null);

    insert into device_events(id,device_id,job_id,created_at,event_type)
    values(fixture_uuid(72),fixture_uuid(811),fixture_uuid(831),'2026-10-10','opening_stock_marked_rma');
    insert into supplier_returns(id,return_number,status,requested_at,handed_over_at,archived_at)
    select fixture_uuid(i+7000),'RET-ARCHIVED-'||i,'returned','2026-10-03','2026-10-04','2026-10-05'
    from generate_series(1,95) i;
