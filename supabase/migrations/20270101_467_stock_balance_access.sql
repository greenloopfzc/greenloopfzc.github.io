begin;
set local lock_timeout='5s';
set local search_path=pg_catalog;

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.stock_balance_access.467',0));
  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1'
    or public.get_handover_returns_intake_version() is distinct from '20261221-handover-returns-intake-1'
    or not exists (
      select 1 from greenloop_private.report_access_config_seal
      where singleton
        and sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s)
        and dependencies_hash=(select md5(jsonb_agg(to_jsonb(d) order by capability)::text) from greenloop_private.report_access_dependencies d)
    ) then
    raise exception 'The current report permissions and intake reader could not be verified.';
  end if;
end;
$preflight$;

-- The calling report checks its own section and source permissions before
-- invoking this private reader. Both reports use the same intake figures.
create or replace function greenloop_private.handover_intake_read(
  p_as_of timestamptz,p_metric text,p_offset integer,p_snapshot text
) returns jsonb language sql stable set search_path=pg_catalog as $intake$
with intake as materialized (
  select j.id job_id,j.receiving_batch_id batch_id
  from greenloop_private.stock_intake_parts_facts_v2('-infinity',p_as_of,p_as_of) f
  join public.jobs j on j.id=case when f.kind='new_stock_initial' then substr(f.id,8)::uuid end
  where f.kind='new_stock_initial'
), intake_counts as (
  select i.batch_id,count(*) intake
  from intake i group by i.batch_id
), entry_jobs as materialized (
  select j.receiving_batch_id batch_id,j.id, false replacement from public.jobs j
  where j.deleted_at is null
    and not exists(select 1 from greenloop_private.srp_phone_links l where l.replacement_job_id=j.id)
  union all
  select r.replacement_batch_id,j.id,true
  from greenloop_private.srp_phone_links l
  join greenloop_private.srp_receipts r on r.replacement_batch_id=l.replacement_batch_id
  join public.jobs j on j.id=l.replacement_job_id and j.deleted_at is null
), entered_counts as (
  select j.batch_id,count(*) entered,
    count(*) filter(where not replacement and i.job_id is null and rma.job_id is not null) rma,
    count(*) filter(where not replacement and i.job_id is null and rma.job_id is null) outside_intake
  from entry_jobs j left join intake i on i.job_id=j.id and i.batch_id=j.batch_id
  left join (select distinct job_id from public.device_events
    where event_type in ('opening_stock_marked_rma','customer_rma_received') and created_at<=p_as_of) rma on rma.job_id=j.id
  group by j.batch_id
), unentered_returns as (
  select batch_id,count(*) unentered_returns,
    count(*) filter(where status='returned') returned_before_imei,
    count(*) filter(where status in ('requested','approved')) reserved_before_imei
  from public.supplier_returns where device_id is null and status in ('requested','approved','returned')
  group by batch_id
), batch_counts as materialized (
  select b.id batch_id, case when b.batch_number is not null and b.planned_quantity is not null
    then b.batch_number||'-('||b.planned_quantity||')' end batch,
    b.planned_quantity saved_receipt_quantity,
    not exists(select 1 from greenloop_private.srp_receipts x where x.replacement_batch_id=b.id) original_receipt,
    coalesce(b.planned_quantity is not null and c.is_active and s.is_active and s.deleted_at is null,false) eligible_for_imei_entry,
    coalesce(i.intake,0) new_intake,
    coalesce(e.entered,0) entry_jobs,
    case when b.planned_quantity is not null then coalesce(e.rma,0) else 0 end rma,
    case when b.planned_quantity is not null then coalesce(e.outside_intake,0) else 0 end outside_intake,
    coalesce(u.unentered_returns,0) unentered_returns,
    case when b.planned_quantity is not null then coalesce(u.returned_before_imei,0) else 0 end returned_before_imei,
    case when b.planned_quantity is not null then coalesce(u.reserved_before_imei,0) else 0 end reserved_before_imei
  from public.receiving_batches b
  left join public.stock_channels c on c.id=b.stock_channel_id
  left join public.suppliers s on s.id=b.supplier_id
  left join intake_counts i on i.batch_id=b.id
  left join entered_counts e on e.batch_id=b.id
  left join unentered_returns u on u.batch_id=b.id
), quantities as (
  select b.*,
    case when original_receipt then coalesce(saved_receipt_quantity,0) else 0 end stock_received,
    case when eligible_for_imei_entry then greatest(saved_receipt_quantity-entry_jobs-unentered_returns,0) else 0 end pending
  from batch_counts b
), batches as materialized (
  select batch_id,batch,stock_received,new_intake,pending,stock_received-new_intake-pending difference,
    returned_before_imei,reserved_before_imei,rma,outside_intake,
    stock_received-new_intake-pending-returned_before_imei-reserved_before_imei-rma-outside_intake other_stock
  from quantities
), summary as (
  select jsonb_build_object('stock_received',coalesce(sum(stock_received),0),'new_intake',coalesce(sum(new_intake),0),
    'pending',coalesce(sum(pending),0),'difference',coalesce(sum(difference),0),
    'returned_before_imei',coalesce(sum(returned_before_imei),0),'reserved_before_imei',coalesce(sum(reserved_before_imei),0),
    'rma',coalesce(sum(rma),0),'outside_intake',coalesce(sum(outside_intake),0),'other_stock',coalesce(sum(other_stock),0)) counts,
    md5(coalesce(string_agg(to_jsonb(b)::text,chr(10) order by batch_id),'')) snapshot
  from batches b
), selected as (
  select b.* from batches b where (to_jsonb(b)->>p_metric)::bigint<>0
), page as (
  select b.* from selected b cross join summary s where p_snapshot=s.snapshot
  order by batch nulls last,batch_id limit 50 offset coalesce(p_offset,0)
)
select jsonb_build_object('offset',p_offset,'snapshot',s.snapshot,'counts',s.counts,
  'rows',coalesce((select jsonb_agg(to_jsonb(p)-'batch_id' order by p.batch nulls last,p.batch_id) from page p),'[]'::jsonb),
  'row_count',case when p_metric is null then 0 else (select count(*) from selected) end)
from summary s;
$intake$;
revoke all on function greenloop_private.handover_intake_read(timestamptz,text,integer,text)
  from public,anon,authenticated;

create or replace function public.get_handover_returns_intake_v1(
  p_scope text,p_from timestamp default null,p_to timestamp default null,p_metric text default null,
  p_offset integer default null,p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $read$
declare
  now_at timestamptz:=statement_timestamp();
  today date:=(now_at at time zone 'Asia/Dubai')::date;
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if p_scope is null or p_scope not in ('returns','intake')
    or (p_offset is null)<>(p_snapshot is null) or (p_offset is null)<>(p_metric is null)
    or (p_offset is not null and (p_offset<0 or p_offset%50<>0 or p_snapshot !~ '^[0-9a-f]{32}$'))
    or (p_from is null)<>(p_to is null)
    or (p_from is not null and (p_scope<>'returns' or not isfinite(p_from) or not isfinite(p_to) or p_from>p_to)) then
    raise exception 'Choose a valid Handover breakdown page or UAE date range.' using errcode='22023';
  end if;
  if p_scope='returns' then
    if p_metric is not null and p_metric not in ('actual','archived','other_return') then
      raise exception 'Choose a valid return breakdown.' using errcode='22023';
    end if;
    if p_from is not null then perform greenloop_private.rp_require('lab_qc_handover','search'); end if;
    from_at:=coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
    until_at:=least(now_at,coalesce(date_trunc('minute',p_to)+interval '1 minute',
      (today+1)::timestamp) at time zone 'Asia/Dubai');
    if from_at>until_at then raise exception 'The opening time is later than the closing snapshot.' using errcode='22023'; end if;

    with roots as materialized (
      select r.batch_id, r.descendant_ids from greenloop_private.sc_receipts() r where r.parent_batch_id is null
    ), receipt_batches as materialized (
      select r.batch_id root_id,n.batch_id from roots r cross join lateral unnest(r.descendant_ids) n(batch_id)
    ), return_candidates as (
      select s.id, s.batch_id,
        coalesce(s.device_id::text,s.job_id::text,s.imei_1,s.id::text) return_key,
        exists(select 1 from greenloop_private.srp_allocations a
          join greenloop_private.srp_receipts x on x.id=a.receipt_id
          join receipt_batches y on y.batch_id=x.replacement_batch_id and y.root_id=b.root_id
          where a.return_id=s.id and x.original_batch_id=s.batch_id) replaced,
        coalesce(s.handed_over_at,s.requested_at) effective_at
      from public.supplier_returns s join receipt_batches b on b.batch_id=s.batch_id
      where s.archived_at is null and s.status='returned'
    ), accounts_returns as materialized (
      select distinct on (batch_id,return_key) id from return_candidates
      order by batch_id,return_key,replaced desc,effective_at desc,id
    ), handovers as materialized (
      select s.id,s.return_number,coalesce(nullif(s.imei_1,''),d.imei_1::text,d.serial_number,s.serial_number) imei,
        case when b.batch_number is not null and b.planned_quantity is not null
          then b.batch_number||'-('||b.planned_quantity||')' end batch,
        s.handed_over_at,s.archived_at,
        case when s.archived_at is not null then 'archived'
          when a.id is not null then 'actual' else 'other_return' end kind
      from public.supplier_returns s
      left join accounts_returns a on a.id=s.id
      left join public.devices d on d.id=s.device_id
      left join public.receiving_batches b on b.id=coalesce(s.batch_id,
        case when s.source_snapshot->>'batch_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          then (s.source_snapshot->>'batch_id')::uuid end)
      where s.handed_over_at>=from_at and s.handed_over_at<until_at
    ), summary as (
      select jsonb_build_object('actual',count(*) filter(where kind='actual'),
        'archived',count(*) filter(where kind='archived'),
        'other_return',count(*) filter(where kind='other_return')) counts,
        md5(coalesce(string_agg(to_jsonb(h)::text,chr(10) order by h.id),'')) snapshot
      from handovers h
    ), page as (
      select h.* from handovers h cross join summary s
      where h.kind=p_metric and p_snapshot=s.snapshot
      order by handed_over_at desc,id limit 50 offset coalesce(p_offset,0)
    )
    select jsonb_build_object('offset',p_offset,'snapshot',s.snapshot,'counts',s.counts,
      'rows',coalesce((select jsonb_agg(to_jsonb(p)-'id' order by p.handed_over_at desc,p.id) from page p),'[]'::jsonb))
    into result from summary s;
  else
    if greenloop_private.sbn_can('stock_received') is distinct from true
      or greenloop_private.sbn_can('imei_entry') is distinct from true then
      raise exception 'Stock Received and IMEI Entry access are required.' using errcode='42501';
    end if;
    if p_metric is not null and p_metric not in ('pending','difference','returned_before_imei','reserved_before_imei',
      'rma','outside_intake','other_stock') then
      raise exception 'Choose a valid stock intake breakdown.' using errcode='22023';
    end if;

    result:=greenloop_private.handover_intake_read(now_at,p_metric,p_offset,p_snapshot);
  end if;

  if p_snapshot is not null and p_snapshot is distinct from result->>'snapshot' then
    raise exception 'The Handover breakdown changed. Select Refresh report and open the list again.' using errcode='40001';
  end if;
  return result;
end;
$read$;

create or replace function public.get_complete_stock_balance_v1(p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $api$
declare intake jsonb;
begin
  perform greenloop_private.rp_require('complete_stock_balance');
  if not (greenloop_private.sbn_can('stock_received') and greenloop_private.sbn_can('imei_entry')
    and greenloop_private.sbn_can('stock_exported')) then
    raise exception 'Stock Received, IMEI Entry and Stock Exported view access is required.' using errcode='42501';
  end if;
  perform greenloop_private.rma_require_intake(false,'view');
  if p_offset is null or p_offset<0 or mod(p_offset,50)<>0 then
    raise exception 'Choose a valid 50-row page.' using errcode='22023';
  end if;
  intake:=greenloop_private.handover_intake_read(statement_timestamp(),null,null,null)->'counts';
  if jsonb_typeof(intake) is distinct from 'object' then
    raise exception 'Stock intake totals could not be verified.';
  end if;
  return greenloop_private.csb_read(p_offset,intake);
end;
$api$;

do $access$
begin
  if not exists (
    select 1 from greenloop_private.page_capability_catalog
    where page_key='reports' and capabilities @> '[{"key":"report_stock_balance"}]'
  ) then
    -- Carry forward existing selections once. Keep a later independent
    -- revocation if this migration is replayed.
    update greenloop_private.user_page_capabilities
    set capabilities=jsonb_set(capabilities,'{reports}',capabilities->'reports'||'["report_stock_balance"]'::jsonb)
    where capabilities->'reports' @> '["view","report_lab_qc_handover"]'
      and not (capabilities->'reports' ? 'report_stock_balance');

    update greenloop_private.page_capability_catalog
    set capabilities=capabilities||'[{"key":"report_stock_balance","label":"View Stock Balance","write":false}]'::jsonb
    where page_key='reports';
    if not found then raise exception 'The Reports permission catalog is missing.'; end if;
  end if;
end;
$access$;

insert into greenloop_private.report_access_sections(report_key,config)
values ('complete_stock_balance','{"label":"Stock Balance","view":"report_stock_balance","actions":[]}')
on conflict(report_key) do update set config=excluded.config;

update greenloop_private.capability_rpc_rules
set rule='{"page":"reports","capability":"report_stock_balance","read":true}'
where rpc_name='get_complete_stock_balance_v1';

update greenloop_private.page_capability_installation set hash=case identity
  when 'catalog' then (select md5(jsonb_agg(to_jsonb(c) order by page_key)::text) from greenloop_private.page_capability_catalog c)
  when 'rules' then (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  end where identity in ('catalog','rules');
update greenloop_private.report_access_config_seal set
  sections_hash=(select md5(jsonb_agg(to_jsonb(s) order by report_key)::text) from greenloop_private.report_access_sections s)
where singleton;

create or replace function public.get_handover_returns_intake_version()
returns text language sql stable security definer set search_path=pg_catalog as $marker$
  with expected(signature,authenticated_access,anonymous_access) as (values
    ('public.get_handover_returns_intake_v1(text,timestamp,timestamp,text,integer,text)'::regprocedure,true,false),
    ('public.get_handover_returns_intake_version()'::regprocedure,true,true),
    ('greenloop_private.handover_intake_read(timestamptz,text,integer,text)'::regprocedure,false,false)
  )
  select case when public.get_handover_current_exports_version()='20261221-handover-current-exports-2'
    and (select count(*) from greenloop_private.handover_returns_intake_installation)=3
    and not exists (
      select 1 from expected e
      left join greenloop_private.handover_returns_intake_installation i on i.identity=e.signature::text
      join pg_proc p on p.oid=e.signature
      where i.hash is distinct from md5(pg_get_functiondef(e.signature))
        or has_function_privilege('authenticated',e.signature,'EXECUTE') is distinct from e.authenticated_access
        or has_function_privilege('anon',e.signature,'EXECUTE') is distinct from e.anonymous_access
        or exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE')
    )
    and exists(select 1 from pg_class where oid='greenloop_private.handover_returns_intake_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.handover_returns_intake_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and not has_table_privilege('authenticated','greenloop_private.handover_returns_intake_installation','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_handover_returns_intake_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-handover-returns-intake-1' end;
$marker$;

insert into greenloop_private.handover_returns_intake_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_handover_returns_intake_v1(text,timestamp,timestamp,text,integer,text)'::regprocedure,
  'public.get_handover_returns_intake_version()'::regprocedure,
  'greenloop_private.handover_intake_read(timestamptz,text,integer,text)'::regprocedure
]) p
on conflict(identity) do update set hash=excluded.hash;

do $verify$
begin
  if public.get_page_capabilities_version() is distinct from '20261016-page-capabilities-1'
    or public.get_handover_returns_intake_version() is distinct from '20261221-handover-returns-intake-1'
    or not exists (
      select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_complete_stock_balance_v1'
        and rule='{"page":"reports","capability":"report_stock_balance","read":true}'::jsonb
    )
    or not has_function_privilege('authenticated','public.get_complete_stock_balance_v1(integer)','EXECUTE')
    or has_function_privilege('anon','public.get_complete_stock_balance_v1(integer)','EXECUTE') then
    raise exception 'Independent Stock Balance permission could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
