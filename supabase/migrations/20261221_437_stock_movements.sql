-- Read-only Last QC -> Department Balance. No workflow/stock/history backfill.
begin;
set local lock_timeout = '5s';
set local search_path = pg_catalog;

do $preflight$
declare old_marker regprocedure := to_regprocedure('public.get_stock_movements_version()');
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.stock_movements.437',0));
  if public.get_stage_balances_version() is distinct from '20261221-stage-balances-1'
    or public.get_department_handover_breakdown_version() is distinct from '20261217-handover-department-breakdown-1'
    or public.get_department_balance_version() is distinct from '20261217-department-balance-1' then
    raise exception 'Install and verify the existing Handover Reports and Department Balance first.';
  end if;
  if (select hash from greenloop_private.page_capability_installation where identity='rules') is distinct from
    (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r) then
    raise exception 'Existing RPC permission rules could not be verified.';
  end if;
  if old_marker is not null then
    if to_regclass('greenloop_private.stock_movements_installation') is null then
      raise exception 'Existing Stock Movements installation is incomplete.';
    end if;
    if exists(select 1 from greenloop_private.stock_movements_installation
      where to_regprocedure(identity) is null or hash is distinct from md5(pg_get_functiondef(to_regprocedure(identity))))
      or (select count(*) from greenloop_private.stock_movements_installation)<>2 then
      raise exception 'Existing Stock Movements installation differs.';
    end if;
    if public.get_stock_movements_version() is distinct from '20261221-stock-movements-1' then
      raise exception 'Existing Department Balance permissions/integrity differ.';
    end if;
  elsif to_regprocedure('public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)') is not null
    or to_regclass('greenloop_private.stock_movements_installation') is not null then
    raise exception 'Unexpected partial Stock Movements installation.';
  end if;
  if exists(select 1 from greenloop_private.capability_rpc_rules
    where rpc_name='get_stock_movements_v1'
      and rule is distinct from '{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb) then
    raise exception 'Department Balance permission mapping differs.';
  end if;
end;
$preflight$;

create or replace function public.get_stock_movements_v1(
  p_from timestamp default null, p_to timestamp default null,
  p_department text default null, p_offset integer default 0, p_as_of timestamptz default null, p_snapshot text default null,
  p_metric text default null, p_reason text default null, p_stock text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $fn$
declare
  today date := (statement_timestamp() at time zone 'Asia/Dubai')::date;
  snapshot_at timestamptz := coalesce(p_as_of,statement_timestamp());
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
  stock_kinds constant text[] := array['exported','reexported','export_recheck','stock_out',
    'chaman_sent','chaman_shop_received','chaman_received','chaman_return_sent','chaman_out_pending','chaman_return_pending',
    'return_requested','return_pending','return_handed_over','return_cancelled','replacement_received'];
  balance_reasons constant text[] := stock_kinds || array['chaman_receive_undone','chaman_removed',
    'parts_hold','parts_released','rework','transfer','other','multiple_changes'];
begin
  perform greenloop_private.rp_require('lab_qc_handover');
  if (p_from is null) <> (p_to is null)
    or (p_from is not null and (not isfinite(p_from) or not isfinite(p_to) or p_from>p_to or p_to::date>today))
    or not isfinite(snapshot_at) or snapshot_at>statement_timestamp()
    or (p_department is not null and p_department not in ('initial_qc','issuance','laboratory','b_dept','last_qc','ready_stock'))
    or p_offset is null or p_offset<0 or p_offset%50<>0 or (p_offset<>0 and ((p_department is null and p_stock is null) or p_snapshot is null))
    or (p_metric is not null and (p_department is null or p_metric not in ('closing','in','out')))
    or (p_stock is not null and (p_department is not null or not p_stock=any(stock_kinds)))
    or (p_reason is not null and (p_metric is null or p_metric not in ('in','out') or not p_reason=any(balance_reasons)))
    or (p_as_of is null) <> (p_snapshot is null)
    or (p_snapshot is not null and p_snapshot !~ '^[a-f0-9]{32}$') then
    raise exception 'Choose a valid UAE date and time range and department.' using errcode='22023';
  end if;
  if p_from is not null then
    perform greenloop_private.rp_require('lab_qc_handover','search');
  end if;
  today := (snapshot_at at time zone 'Asia/Dubai')::date;
  from_at := coalesce(date_trunc('minute',p_from),today::timestamp) at time zone 'Asia/Dubai';
  until_at := least(snapshot_at,(coalesce(date_trunc('minute',p_to)+interval '1 minute',
    (today+1)::timestamp)) at time zone 'Asia/Dubai');
  if from_at>until_at then
    raise exception 'The opening time is later than the closing snapshot.' using errcode='22023';
  end if;

  with desks as materialized (
    select id,case
      when location_code in ('RECEIVING','INITIAL-QC') then 'initial_qc'
      when location_code in ('ISSUANCE','QC-ISSUANCE') then 'issuance'
      when location_code in ('LAB','LABORATORY','GLASS') then 'laboratory'
      when location_code='FRAME' then 'b_dept'
      when location_code='FINAL-QC' then 'last_qc'
      when location_code in ('PRODUCTION','READY','READY-STOCK','PACKING','BOX-ENTRY') then 'ready_stock'
    end department from public.locations
  ), moves as (
    select h.device_id,h.moved_at,src.department from_desk,
      case
        when dst.department='initial_qc' and (
          h.movement_reason='Ready Stock rework to Lab & Glass Issuance'
          or h.movement_reason like 'Reports stage correction: % to Lab & Glass Issuance'
        ) then 'issuance'
        else dst.department
      end to_desk
    from public.device_location_history h
    left join public.jobs j on j.id=h.job_id and j.device_id=h.device_id
    left join desks src on src.id=h.from_location_id
    left join desks dst on dst.id=h.to_location_id
    where h.moved_at<until_at and (h.job_id is null or j.id is not null)
  ), net as (
    -- Normalize mirrored/intermediate movement edges at the same time. A
    -- draft or Accounts box is still Ready Stock until verified for export.
    select m.device_id,m.moved_at,edge.department,sum(edge.delta) delta
    from moves m cross join lateral (values(m.from_desk,-1),(m.to_desk,1)) edge(department,delta)
    where m.from_desk is distinct from m.to_desk and edge.department is not null
    group by m.device_id,m.moved_at,edge.department
    having sum(edge.delta)<>0
  ), movement_positions as (
    select device_id,moved_at,
      case when count(*) filter(where delta>0)=1 then min(department) filter(where delta>0) end department,
      count(*) filter(where delta>0)>1 ambiguous
    from net group by device_id,moved_at
  ), saved_positions as (
    select e.device_id,e.created_at moved_at,case
      when e.event_type in ('initial_qc_saved','initial_qc_resaved') then 'issuance'
      when e.event_type in ('stock_batch_imei_received','replacement_received','customer_rma_received') then 'initial_qc'
      when e.event_type in ('initial_qc_direct_ready','frame_passed_ready_stock') then 'ready_stock'
      when e.event_type='ready_stock_rework_started' then 'issuance'
      when e.event_type='box_returned_for_recheck' then 'ready_stock'
      else 'outside'
    end department
    from public.device_events e join public.jobs j on j.id=e.job_id and j.device_id=e.device_id
    where e.created_at<until_at and (
      e.event_type in ('initial_qc_saved','initial_qc_resaved','stock_batch_imei_received',
        'replacement_received','customer_rma_received','initial_qc_direct_ready','frame_passed_ready_stock',
        'box_accounts_verified','customer_rma_reexported','stock_out_completed')
      or (e.event_type='box_returned_for_recheck' and e.event_title='Exported box returned for Recheck')
      or (e.event_type='ready_stock_rework_started'
        and coalesce(e.event_data->>'destination',e.event_data->>'department')='issuance')
    )
    union all
    -- Move Back can delete the queue row without changing physical location.
    select r.device_id,r.reopened_at,'initial_qc'
    from greenloop_private.workflow_reopened_qc r
    join public.jobs j on j.id=r.job_id and j.device_id=r.device_id
    where r.reopened_at<until_at and r.original_data ? 'receipt'
    union all
    select j.device_id,s.dispatched_at,'outside'
    from public.stock_out_records s join public.jobs j on j.id=s.job_id
    where s.dispatched_at<until_at
    union all
    -- Historical boxes closed before the Accounts verification workflow.
    select i.device_id,b.closed_at,'outside'
    from greenloop_private.box_workflow w join public.export_boxes b on b.id=w.box_id
    join public.export_box_items i on i.box_id=b.id and i.scanned_at<=b.closed_at
    join public.jobs j on j.id=i.job_id and j.device_id=i.device_id
    where w.state='legacy' and b.closed_at<until_at
  ), saved_at_time as (
    select device_id,moved_at,array_agg(distinct department order by department) departments
    from saved_positions group by device_id,moved_at
  ), positions as materialized (
    select coalesce(m.device_id,s.device_id) device_id,coalesce(m.moved_at,s.moved_at) moved_at,
      case
        -- A saved Initial QC review moves the phone into Issuance even
        -- while the physical location remains the Initial QC workbench.
        when m.department='initial_qc' and s.departments @> array['issuance'] then 'issuance'
        when m.device_id is not null then m.department
        when s.departments @> array['outside'] then null
        when s.departments @> array['ready_stock'] then 'ready_stock'
        when s.departments @> array['issuance'] then 'issuance'
        else 'initial_qc'
      end department,
      coalesce(m.ambiguous,false) or
        (coalesce(s.departments @> array['outside'],false) and
         (m.department is not null or cardinality(s.departments)>1)) ambiguous
    from movement_positions m full join saved_at_time s using(device_id,moved_at)
  ), opening_positions as (
    select distinct on(device_id) device_id,ambiguous from positions
    where moved_at<from_at
    order by device_id,moved_at desc
  ), successive as (
    select p.*,lag(department) over(partition by device_id order by moved_at) previous
    from positions p
  ), intervals as materialized (
    select device_id,department,moved_at entered_at,
      lead(moved_at) over(partition by device_id order by moved_at) departed_at
    from successive where department is distinct from previous
  ), tracked as materialized (
    select distinct device_id from intervals where department is not null
  ), receiving_jobs as (
    select j.id,j.device_id,j.created_at,j.deleted_at,
      lead(j.created_at) over(partition by j.device_id order by j.created_at,j.id) next_job_at
    from public.jobs j join tracked t on t.device_id=j.device_id
  ), custody_events as (
    select e.line_id,e.device_id,e.occurred_at,e.event_order,
      e.action in ('send','company_receipt_undone') blocks_desk
    from greenloop_private.chaman_events e join tracked t on t.device_id=e.device_id
    where e.occurred_at<until_at and e.action in ('send','company_receipt_undone','company_receive','transfer_removed')
    union all
    select l.id,l.device_id,l.voided_at,0::bigint,false
    from greenloop_private.chaman_lines l join tracked t on t.device_id=l.device_id
    where l.voided_at<until_at and not exists (
      select 1 from greenloop_private.chaman_events e where e.line_id=l.id and e.action='transfer_removed' and e.occurred_at<until_at)
  ), custody_intervals as (
    select device_id,occurred_at started_at,blocks_desk,
      lead(occurred_at) over(partition by line_id order by occurred_at,event_order) ended_at
    from custody_events
  ), exceptions as (
    select h.device_id,h.held_at started_at,least(h.released_at,j.next_job_at) ended_at,'laboratory'::text department
    from greenloop_private.lab_parts_holds h join receiving_jobs j on j.id=h.job_id and j.device_id=h.device_id
    where h.held_at<until_at
    union all
    select device_id,started_at,ended_at,null::text from custody_intervals where blocks_desk
    union all
    -- Supplier return removes the phone from work; a cancelled request restores it.
    select r.device_id,r.requested_at,
      least(j.next_job_at,r.archived_at,case when r.status in ('rejected','cancelled') then r.closed_at end),null::text
    from public.supplier_returns r join receiving_jobs j on j.device_id=r.device_id
      and (j.id=r.job_id or (r.job_id is null and r.requested_at>=j.created_at
        and (j.next_job_at is null or r.requested_at<j.next_job_at)))
    where r.requested_at<until_at
    union all
    select device_id,deleted_at,next_job_at,null::text from receiving_jobs where deleted_at<until_at
    union all
    select d.id,d.deleted_at,null::timestamptz,null::text
    from public.devices d join tracked t on t.device_id=d.id where d.deleted_at<until_at
  ), blocked as materialized (
    select device_id,department,range_agg(tstzrange(started_at,ended_at,'[)')) periods
    from exceptions where ended_at is null or started_at<ended_at
    group by device_id,department
  ), stock as materialized (
    select i.device_id,i.department,lower(piece) entered_at,upper(piece) departed_at
    from intervals i
    left join blocked b on b.device_id=i.device_id and b.department is null
    left join blocked h on h.device_id=i.device_id and h.department=i.department
    cross join lateral unnest(tstzmultirange(tstzrange(i.entered_at,i.departed_at,'[)'))
      -coalesce(b.periods,'{}'::tstzmultirange)-coalesce(h.periods,'{}'::tstzmultirange)) piece
    where i.department is not null
      and (i.departed_at is null or i.departed_at>=from_at)
      and (upper(piece) is null or upper(piece)>=from_at)
  ), counts as (
    select department,
      count(*) filter(where entered_at<from_at and (departed_at is null or departed_at>=from_at)) opening,
      count(*) filter(where entered_at>=from_at and entered_at<until_at) incoming,
      count(*) filter(where departed_at>=from_at and departed_at<until_at) outgoing,
      count(*) filter(where entered_at<until_at and (departed_at is null or departed_at>=until_at)) closing
    from stock group by department
  ), journeys as materialized (
    select e.* from greenloop_private.chaman_events e
    where e.occurred_at<until_at and e.action in ('send','shop_receive','return_send','company_receive',
      'company_receipt_undone','shop_receipt_undone','return_removed','transfer_removed')
  ), latest_trip as (
    select distinct on (line_id) line_id,action,document_id from journeys
    order by line_id,occurred_at desc,event_order desc
  ), latest_return_send as (
    select distinct on (line_id) line_id,id from journeys where action='return_send'
    order by line_id,occurred_at desc,event_order desc
  ), trip_facts as (
    select 'chaman:'||e.id id,e.device_id,e.occurred_at,action.kind,e.actor actor_id,
      d.reference reference,e.details->>'imei' saved_imei,null::text prior_imei,
      e.device_id stage_device,e.occurred_at stage_at,
      case when e.action in ('send','shop_receipt_undone') then 'from' else 'to' end stage_side
    from journeys e
    left join greenloop_private.chaman_documents d on d.id=e.document_id
    join latest_trip t using(line_id)
    left join latest_return_send selected on selected.line_id=e.line_id
    cross join lateral (values
      (case e.action when 'send' then 'chaman_sent' when 'return_send' then 'chaman_return_sent'
         when 'company_receive' then 'chaman_received' when 'shop_receive' then 'chaman_shop_received'
         when 'company_receipt_undone' then 'chaman_receive_undone' when 'transfer_removed' then 'chaman_removed' end),
      (case when e.action='send' and t.action in ('send','shop_receipt_undone') then 'chaman_out_pending'
         when e.action='return_send' and t.action in ('return_send','company_receipt_undone')
           and t.document_id=e.document_id and selected.id=e.id
         then 'chaman_return_pending' end)
    ) action(kind)
    where e.occurred_at>=from_at and action.kind is not null
  ), export_evidence as (
    select e.device_id,e.job_id,e.created_at occurred_at,
      case when e.event_type='box_returned_for_recheck' then 'export_recheck'
        when e.event_type='stock_out_completed' then 'stock_out' else 'exported' end kind,
      e.actor_id,e.event_data->>'box_number' reference,
      (e.event_type='customer_rma_reexported') rma,1 preference,e.id::text source_id
    from public.device_events e
    where e.created_at<until_at and (e.event_type in ('box_accounts_verified','customer_rma_reexported','stock_out_completed')
      or (e.event_type='box_returned_for_recheck' and e.event_title='Exported box returned for Recheck'))
    union all
    select h.device_id,h.job_id,h.moved_at,
      case when h.movement_reason='Exported box returned for Recheck' then 'export_recheck' else 'exported' end,
      h.moved_by,null,false,2,h.id::text
    from public.device_location_history h
    where h.moved_at<until_at and h.movement_reason in ('Accounts verified box','Exported box returned for Recheck')
    union all
    select j.device_id,s.job_id,s.dispatched_at,'stock_out',null,null,false,2,s.id::text
    from public.stock_out_records s join public.jobs j on j.id=s.job_id where s.dispatched_at<until_at
    union all
    select i.device_id,i.job_id,b.closed_at,'exported',null,b.box_number,false,3,i.id::text
    from greenloop_private.box_workflow w join public.export_boxes b on b.id=w.box_id
    join public.export_box_items i on i.box_id=b.id and i.scanned_at<=b.closed_at
    where w.state='legacy' and b.closed_at<until_at
  ), exports as (
    -- Prefer the event for its actor/reference. An RMA re-export mirror at
    -- the same timestamp is a single verified dispatch.
    select distinct on (device_id,job_id,occurred_at,kind) device_id,job_id,occurred_at,
      kind,actor_id,reference,rma,source_id
    from export_evidence
    order by device_id,job_id,occurred_at,kind,preference,rma desc,source_id
  ), export_facts as (
    select 'export:'||e.source_id id,e.device_id,e.occurred_at,
      case when e.kind='exported' and (e.rma or count(*) filter(where e.kind='exported') over prior>0)
        then 'reexported' else e.kind end kind,
      e.actor_id,e.reference,null::text saved_imei,null::text prior_imei,e.device_id stage_device,e.occurred_at stage_at,
      case when e.kind='export_recheck' then 'to' else 'from' end stage_side
    from exports e
    window prior as(partition by e.device_id,e.job_id order by e.occurred_at range between unbounded preceding and '1 microsecond' preceding)
  ), return_facts as (
    select 'return:'||r.id||':'||a.kind id,r.device_id,a.occurred_at,a.kind,a.actor_id,r.return_number,
      coalesce(r.imei_1,r.serial_number),null::text,r.device_id,r.requested_at,'from'::text
    from public.supplier_returns r
    cross join lateral (values
      ('return_requested',r.requested_at,r.requested_by),
      ('return_handed_over',r.handed_over_at,r.handed_over_by),
      (case when r.status in ('cancelled','rejected') then 'return_cancelled' end,r.closed_at,r.closed_by),
      (case when (r.handed_over_at is null or r.handed_over_at>=until_at)
         and (r.closed_at is null or r.closed_at>=until_at or r.status not in ('cancelled','rejected'))
         and (r.archived_at is null or r.archived_at>=until_at) then 'return_pending' end,r.requested_at,r.requested_by)
    ) a(kind,occurred_at,actor_id)
    where a.kind is not null and a.occurred_at>=from_at and a.occurred_at<until_at
  ), replacement_facts as (
    -- A settlement/reservation alone is not a received phone. Join the
    -- immutable return link to the actual new receiving job.
    select 'replacement:'||l.return_id id,j.device_id,a.received_at,'replacement_received' kind,
      coalesce(e.actor_id,j.received_by) actor_id,r.return_number,d.imei_1::text,
      coalesce(pair.original_imei,r.imei_1,r.serial_number) prior_imei,
      r.device_id stage_device,r.requested_at stage_at,'pair'::text stage_side
    from greenloop_private.srp_phone_links l
    join public.supplier_returns r on r.id=l.return_id
    join public.jobs j on j.id=l.replacement_job_id and j.device_id=l.replacement_device_id
    join public.devices d on d.id=j.device_id
    left join greenloop_private.srma_pairs pair on pair.return_id=l.return_id
    left join lateral (
      select e.created_at,e.actor_id from public.device_events e
      where e.job_id=j.id and e.device_id=j.device_id
        and e.event_type in ('replacement_received','stock_batch_imei_received')
      order by e.created_at,e.id limit 1
    ) e on true
    cross join lateral (values (coalesce(e.created_at,j.received_at))) a(received_at)
    where a.received_at>=from_at and a.received_at<until_at
  ), fact_sources(id,device_id,occurred_at,kind,actor_id,reference,saved_imei,prior_imei,stage_device,stage_at,stage_side) as (
    select * from trip_facts union all
    select * from export_facts where occurred_at>=from_at union all
    select * from return_facts union all select * from replacement_facts
  ), origin_stages as (
    select distinct on (f.id,f.kind) f.id,f.kind,i.department
    from fact_sources f join intervals i on i.device_id=f.stage_device
      and i.entered_at<=f.stage_at and (i.departed_at is null or i.departed_at>=f.stage_at)
    order by f.id,f.kind,
      case when f.stage_side in ('from','pair') and i.entered_at<f.stage_at then 0 else 1 end,
      i.entered_at desc
  ), receiving_stages as (
    select f.id,i.department from replacement_facts f join intervals i on i.device_id=f.device_id
      and i.entered_at<=f.received_at and (i.departed_at is null or i.departed_at>f.received_at)
  ), facts as materialized (
    select f.id||':'||f.kind id,f.device_id,f.occurred_at,f.kind,f.actor_id,f.reference,
      coalesce(nullif(f.saved_imei,''),d.imei_1,d.imei_2,d.serial_number)::text imei,
      f.prior_imei,d.model,d.storage_gb,
      case when f.kind='return_cancelled' then 'supplier_return'
        when f.stage_side in ('from','pair') then origin.department
        when f.kind in ('chaman_received','chaman_return_sent','chaman_return_pending','chaman_receive_undone') then 'chaman'
        when f.kind='export_recheck' then 'exported' end from_stage,
      case when f.stage_side='pair' then received_stage.department
        when f.kind in ('chaman_sent','chaman_out_pending','chaman_shop_received','chaman_receive_undone') then 'chaman'
        when f.kind in ('return_requested','return_pending','return_handed_over') then 'supplier_return'
        when f.kind in ('exported','reexported','stock_out') then 'exported'
        when f.kind in ('chaman_return_sent','chaman_return_pending') then 'company_receiving'
        when f.kind in ('chaman_received','export_recheck','chaman_removed') then origin.department
        when f.kind='return_cancelled' then origin.department end to_stage
    from fact_sources f
    left join public.devices d on d.id=f.device_id
    left join origin_stages origin on origin.id=f.id and origin.kind=f.kind
    left join receiving_stages received_stage on f.stage_side='pair' and received_stage.id=f.id
  ), closing_phones as materialized (
    select s.department,d.id,coalesce(d.imei_1,d.imei_2)::text imei,d.serial_number::text serial_number,
      d.model,d.storage_gb,d.color,s.entered_at
    from stock s join public.devices d on d.id=s.device_id
    where entered_at<until_at and (departed_at is null or departed_at>=until_at)
  ), edges as (
    -- Take both movements from the exact same effective intervals as the
    -- counters, including temporary holds and custody exclusions.
    select s.device_id,s.department,x.direction,x.occurred_at
    from stock s cross join lateral (values ('in',s.entered_at),('out',s.departed_at)) x(direction,occurred_at)
    where x.occurred_at>=from_at and x.occurred_at<until_at
  ), flow_sources as (
    select device_id,occurred_at,kind,reference,actor_id,from_stage,to_stage,
      case when kind in ('export_recheck','chaman_received','chaman_removed','return_cancelled','replacement_received')
        then 'in' else 'out' end direction
    from facts where kind in ('exported','reexported','export_recheck','stock_out','chaman_sent','chaman_received',
      'chaman_receive_undone','chaman_removed','return_requested','return_cancelled','replacement_received')
    union all
    select h.device_id,x.occurred_at,x.kind,null,null,null,null,x.direction
    from greenloop_private.lab_parts_holds h
    cross join lateral (values ('parts_hold',h.held_at,'out'),('parts_released',h.released_at,'in')) x(kind,occurred_at,direction)
    where x.occurred_at>=from_at and x.occurred_at<until_at
  ), causes as (
    select device_id,occurred_at,direction,
      case when count(distinct kind)=1 then min(kind) else 'multiple_changes' end kind,
      case when count(distinct actor_id)=1 then min(actor_id::text)::uuid end actor_id,
      case when count(distinct reference)=1 then min(reference) end reference,
      case when count(distinct from_stage)=1 then min(from_stage) end from_stage,
      case when count(distinct to_stage)=1 then min(to_stage) end to_stage
    from flow_sources group by device_id,occurred_at,direction
  ), workflow_edges as materialized (
    select e.*,
      coalesce(c.kind,case when m.rework then 'rework' when opposite.department is not null then 'transfer' else 'other' end) kind,
      case when c.kind='multiple_changes' then null else coalesce(c.actor_id,m.actor_id) end actor_id,c.reference,
      case when e.direction='out' then e.department else coalesce(c.from_stage,opposite.department) end from_stage,
      case when e.direction='in' then e.department else coalesce(c.to_stage,opposite.department) end to_stage
    from edges e
    left join causes c on c.device_id=e.device_id and c.occurred_at=e.occurred_at and c.direction=e.direction
      and (c.kind not in ('parts_hold','parts_released') or e.department='laboratory')
    left join edges opposite on opposite.device_id=e.device_id and opposite.occurred_at=e.occurred_at
      and opposite.direction<>e.direction
    left join lateral (
      select bool_or(h.movement_reason like 'Ready Stock rework to %') rework,
        case when count(distinct h.moved_by)=1 then min(h.moved_by::text)::uuid end actor_id
      from (
        select h.moved_by,h.movement_reason from public.device_location_history h
        where h.device_id=e.device_id and h.moved_at=e.occurred_at
        union all
        select v.actor_id,null from public.device_events v
        where v.device_id=e.device_id and v.created_at=e.occurred_at
          and v.event_type in ('initial_qc_saved','initial_qc_resaved','stock_batch_imei_received','initial_qc_issued')
      ) h
    ) m on true
  ), selected_flow as (
    select e.* from workflow_edges e where e.department=p_department and e.direction=p_metric
  ), breakdown as (
    select kind,count(*) total from selected_flow group by kind
  ), selection as (
    select id::text,imei,serial_number,model,storage_gb,color,entered_at,
      null::text kind,null::uuid actor_id,null::text reference,null::text from_stage,
      null::text to_stage,null::text prior_imei
    from closing_phones where department=p_department and coalesce(p_metric,'closing')='closing'
    union all
    select concat(e.device_id,':',e.direction,':',e.occurred_at),coalesce(d.imei_1,d.imei_2)::text,
      d.serial_number::text,d.model,d.storage_gb,d.color,e.occurred_at,e.kind,e.actor_id,e.reference,e.from_stage,e.to_stage,null
    from selected_flow e join public.devices d on d.id=e.device_id
    where p_reason is null or e.kind=p_reason
    union all
    select id,imei,null,model,storage_gb,null,occurred_at,kind,actor_id,reference,from_stage,to_stage,prior_imei
    from facts where kind=p_stock
  ), page as (
    select p.*,u.full_name actor from (select * from selection
      order by case when kind is null then entered_at end,
        case when kind is not null then entered_at end desc,id limit 50 offset p_offset) p
    left join public.user_profiles u on u.id=p.actor_id
  ), snapshot as (
    select md5(jsonb_build_array(from_at,until_at,
      (select jsonb_agg(to_jsonb(c) order by department) from counts c),
      (select string_agg(md5(to_jsonb(p)::text),',' order by department,entered_at,id) from closing_phones p),
      (select string_agg(md5(to_jsonb(p)::text),',' order by kind,occurred_at,id) from facts p),
      (select string_agg(md5(jsonb_build_array(p,d.imei_1,d.imei_2,d.serial_number,d.model,d.storage_gb)::text),','
        order by p.device_id,p.direction,p.occurred_at,p.department)
        from workflow_edges p join public.devices d on d.id=p.device_id))::text) fingerprint
  )
  select jsonb_build_object('version','20261221-stock-movements-1','as_of',snapshot_at,
    'snapshot',(select fingerprint from snapshot),
    'opening_at',from_at,'closing_at',until_at,'department',p_department,'metric',p_metric,'reason',p_reason,'stock',p_stock,'offset',p_offset,
    'totals',(select jsonb_object_agg(c.key,jsonb_build_object('opening',coalesce(t.opening,0),
      'in',coalesce(t.incoming,0),'out',coalesce(t.outgoing,0),'closing',coalesce(t.closing,0)))
      from unnest(array['initial_qc','issuance','laboratory','b_dept','last_qc','ready_stock']) c(key) left join counts t on t.department=c.key),
    'stock_totals',(select jsonb_object_agg(k,coalesce(c.total,0)) from unnest(stock_kinds) k
      left join (select kind,count(*) total from facts group by kind) c on c.kind=k),
    'breakdown',(select coalesce(jsonb_object_agg(kind,total),'{}'::jsonb) from breakdown),
    'total',(select count(*) from selection),
    'rows',(select coalesce(jsonb_agg(to_jsonb(p) order by case when p.kind is null then p.entered_at end, case when p.kind is not null then p.entered_at end desc,p.id),'[]'::jsonb) from page p),
    'ambiguous',(select count(*) from positions where ambiguous and moved_at>=from_at)
      +(select count(*) from opening_positions where ambiguous))
  into result;
  if p_snapshot is not null and p_snapshot is distinct from result->>'snapshot' then
    raise exception 'Stock movements changed. Select Refresh to open the updated list.' using errcode='40001';
  end if;
  return result;
end;
$fn$;

revoke all on function public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) from public,anon,authenticated;
grant execute on function public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule)
values('get_stock_movements_v1','{"page":"reports","capability":"report_lab_qc_handover","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create table if not exists greenloop_private.stock_movements_installation(identity text primary key,hash text not null);
alter table greenloop_private.stock_movements_installation enable row level security;
revoke all on greenloop_private.stock_movements_installation from public,anon,authenticated;

create or replace function public.get_stock_movements_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    public.get_stage_balances_version()='20261221-stage-balances-1'
    and public.get_department_handover_breakdown_version()='20261217-handover-department-breakdown-1'
    and public.get_department_balance_version()='20261217-department-balance-1'
    and (select count(*) from greenloop_private.stock_movements_installation)=2
    and not exists(select 1 from greenloop_private.stock_movements_installation i
      where to_regprocedure(i.identity) is null or i.hash is distinct from md5(pg_get_functiondef(to_regprocedure(i.identity))))
    and exists(select 1 from greenloop_private.stock_movements_installation
      where identity='public.get_stock_movements_v1(timestamp without time zone,timestamp without time zone,text,integer,timestamp with time zone,text,text,text,text)')
    and exists(select 1 from greenloop_private.stock_movements_installation where identity='public.get_stock_movements_version()')
    and exists(select 1 from pg_class where oid='greenloop_private.stock_movements_installation'::regclass and relrowsecurity)
    and not has_table_privilege('anon','greenloop_private.stock_movements_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated','greenloop_private.stock_movements_installation','SELECT,INSERT,UPDATE,DELETE')
    and not has_function_privilege('anon','public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)','EXECUTE')
    and has_function_privilege('authenticated','public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)','EXECUTE')
    and not exists(select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where p.oid in ('public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,
        'public.get_stock_movements_version()'::regprocedure) and a.grantee=0 and a.privilege_type='EXECUTE')
    and has_function_privilege('anon','public.get_stock_movements_version()','EXECUTE')
    and has_function_privilege('authenticated','public.get_stock_movements_version()','EXECUTE')
    and exists(select 1 from greenloop_private.capability_rpc_rules where rpc_name='get_stock_movements_v1'
      and rule='{"page":"reports","capability":"report_lab_qc_handover","read":true}'::jsonb)
    and (select hash from greenloop_private.page_capability_installation where identity='rules')=
      (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
  then '20261221-stock-movements-1' end;
$fn$;
revoke all on function public.get_stock_movements_version() from public,anon,authenticated;
grant execute on function public.get_stock_movements_version() to anon,authenticated;
insert into greenloop_private.stock_movements_installation(identity,hash)
select p::text,md5(pg_get_functiondef(p)) from unnest(array[
  'public.get_stock_movements_v1(timestamp,timestamp,text,integer,timestamptz,text,text,text,text)'::regprocedure,
  'public.get_stock_movements_version()'::regprocedure]) p
on conflict(identity) do update set hash=excluded.hash;
do $verify$
begin
  if public.get_stock_movements_version() is distinct from '20261221-stock-movements-1' then
    raise exception 'Stock Movements installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_stock_movements_version() as installed_stock_movements_version;
