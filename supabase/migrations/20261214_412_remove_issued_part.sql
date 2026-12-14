-- Queue a Parts-side removal on the exact issued request and use existing Returns review.
begin;

create or replace function public.get_parts_removal_order_v1(p_order_id uuid)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare
  payload jsonb;
  lines jsonb;
begin
  payload := public.get_parts_damage_order_v1(p_order_id);
  select coalesce(jsonb_agg(line.value || jsonb_build_object(
    'removal_pending',coalesce(returns.removed,0),
    'has_pending_return',coalesce(returns.pending,false) or exists(
      select 1 from public.lab_part_return_requests legacy
      where legacy.part_request_id=(line.value->>'request_id')::uuid and legacy.status='pending'
    )
  ) order by line.n),'[]') into lines
  from jsonb_array_elements(payload->'parts') with ordinality line(value,n)
  left join lateral (
    select count(*)>0 as pending,sum(ret.quantity) filter(where exists(
      select 1 from greenloop_private.parts_flow_audit a
      where a.order_id=p_order_id and a.action='issued_part_removed'
        and a.details->'return_ids' ? ret.id::text
    )) as removed
    from greenloop_private.parts_flow_returns ret
    join public.part_issue_transactions issue on issue.id=ret.issue_id
    where ret.order_id=p_order_id and ret.status='pending'
      and issue.part_request_id=(line.value->>'request_id')::uuid
  ) returns on true;
  return payload || jsonb_build_object('parts',lines);
end;
$$;

create or replace function public.remove_issued_part_v1(
  p_order_id uuid,p_revision integer,p_request_id uuid,p_quantity integer,p_action_id uuid
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  ord greenloop_private.parts_flow_orders%rowtype;
  part public.job_part_requests%rowtype;
  issue public.part_issue_transactions%rowtype;
  prior greenloop_private.parts_flow_audit%rowtype;
  return_id uuid;
  return_ids jsonb := '[]';
  queued bigint := 0;
  quantity integer;
  notes constant text := 'Removed from IMEI by Parts. Awaiting physical return review.';
begin
  perform greenloop_private.pf_cap('parts','view');
  perform greenloop_private.pf_cap('parts','return');
  if p_order_id is null or p_revision is null or p_request_id is null or p_action_id is null
    or p_quantity is null or p_quantity<1 then
    raise exception 'Choose an issued part to remove.' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(19920261026);
  select * into prior from greenloop_private.parts_flow_audit a
  where a.order_id=p_order_id and a.action='issued_part_removed' and a.details->>'action_id'=p_action_id::text;
  if found then
    if prior.actor is distinct from auth.uid() or prior.details->>'request_id' is distinct from p_request_id::text
      or prior.details->>'quantity' is distinct from p_quantity::text
      or prior.details->>'revision' is distinct from p_revision::text then
      raise exception 'This removal was already used on another request.' using errcode='40001';
    end if;
    return jsonb_build_object('quantity',p_quantity);
  end if;
  ord := greenloop_private.pf_lock(p_order_id,p_revision);
  select r.* into part from public.job_part_requests r
  join greenloop_private.parts_flow_requests m on m.request_id=r.id
  where r.id=p_request_id and m.order_id=ord.id and r.job_id=ord.job_id and r.device_id=ord.device_id
    and r.status<>'cancelled' for update of r;
  if not found then
    raise exception 'This issued part is unavailable.' using errcode='22023';
  end if;
  if exists(
    select 1 from greenloop_private.parts_flow_returns ret
    join public.part_issue_transactions i on i.id=ret.issue_id
    where i.part_request_id=part.id and ret.status='pending'
  ) or exists(
    select 1 from public.lab_part_return_requests legacy where legacy.part_request_id=part.id and legacy.status='pending'
  ) then
    raise exception 'This part already has a pending return.' using errcode='40001';
  end if;
  for issue in select * from public.part_issue_transactions i
    where i.part_request_id=part.id and i.quantity_issued>i.quantity_returned order by i.id for update
  loop
    quantity := issue.quantity_issued-issue.quantity_returned;
    insert into greenloop_private.parts_flow_returns(order_id,issue_id,quantity,notes,requested_by)
    values(ord.id,issue.id,quantity,notes,auth.uid()) returning id into return_id;
    return_ids := return_ids || jsonb_build_array(return_id);
    queued := queued+quantity;
  end loop;
  if queued<>p_quantity or queued<>part.quantity_issued-part.quantity_returned then
    raise exception 'The issued quantity changed. Refresh the order before removing the part.' using errcode='40001';
  end if;
  update greenloop_private.parts_flow_orders set revision=revision+1 where id=ord.id;
  insert into greenloop_private.parts_flow_audit(order_id,action,actor,details)
  values(ord.id,'issued_part_removed',auth.uid(),jsonb_build_object(
    'action_id',p_action_id,'revision',p_revision,'request_id',part.id,'return_ids',return_ids,
    'part',part.part_name,'quantity',queued,'notes',notes));
  insert into public.device_events(device_id,job_id,event_type,event_title,event_data,actor_id)
  values(ord.device_id,ord.job_id,'parts_flow_return_requested','Parts removed an issued part for return',
    jsonb_build_object('part_name',part.part_name,'quantity',queued,'notes',notes),auth.uid());
  return jsonb_build_object('quantity',queued);
end;
$$;

create or replace function public.review_parts_return_with_removal_v1(
  p_order_id uuid,p_revision integer,p_return_id uuid,p_approve boolean,
  p_classification text,p_replacement boolean,p_notes text
) returns boolean language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  ord greenloop_private.parts_flow_orders%rowtype;
  ret greenloop_private.parts_flow_returns%rowtype;
  issue public.part_issue_transactions%rowtype;
  part public.job_part_requests%rowtype;
  installed bigint;
  before_installations jsonb;
  reviewed boolean;
begin
  perform greenloop_private.pf_cap('parts','return');
  if p_approve is true and p_replacement is false then
    ord := greenloop_private.pf_lock(p_order_id,p_revision);
    if exists(
      select 1 from greenloop_private.parts_flow_audit a
      where a.order_id=ord.id and a.action='issued_part_removed'
        and a.details->'return_ids' ? p_return_id::text
    ) then
      select * into ret from greenloop_private.parts_flow_returns
      where id=p_return_id and order_id=ord.id and status='pending' for update;
      if found then
        select * into issue from public.part_issue_transactions where id=ret.issue_id for update;
        select * into part from public.job_part_requests where id=issue.part_request_id for update;
        if not found or part.job_id<>ord.job_id or part.device_id<>ord.device_id
          or not exists(select 1 from greenloop_private.parts_flow_requests m where m.request_id=part.id and m.order_id=ord.id)
          or ret.quantity<>issue.quantity_issued-issue.quantity_returned then
          raise exception 'The issued part changed. Review the removal before confirming the return.' using errcode='40001';
        end if;
        perform 1 from public.part_installations where part_issue_id=issue.id for update;
        select coalesce(sum(i.quantity_installed),0),jsonb_agg(to_jsonb(i)-'unit_cost'-'notes' order by i.id)
        into installed,before_installations from public.part_installations i where i.part_issue_id=issue.id;
        if installed>ret.quantity or installed>part.quantity_installed or exists(
          select 1 from public.part_installations i where i.part_issue_id=issue.id
            and (i.part_request_id<>part.id or i.job_id<>ord.job_id or i.device_id<>ord.device_id)
        ) then
          raise exception 'The recorded installation needs reconciliation before returning this part.' using errcode='40001';
        end if;
        if installed>0 then
          -- Keep the original installation in the audit before reversing its live usage.
          perform greenloop_private.pf_context(true);
          delete from public.part_installations where part_issue_id=issue.id;
          update public.job_part_requests set quantity_installed=quantity_installed-installed,updated_at=now()
          where id=part.id;
          perform greenloop_private.pf_context(false);
          insert into greenloop_private.parts_flow_audit(order_id,action,actor,details)
          values(ord.id,'issued_part_installation_reversed',auth.uid(),jsonb_build_object(
            'return_id',ret.id,'part',part.part_name,'quantity',installed,'installations_before',before_installations));
        end if;
      end if;
    end if;
  end if;
  reviewed := public.review_parts_flow_return_v1(
    p_order_id,p_revision,p_return_id,p_approve,p_classification,p_replacement,p_notes);
  if reviewed is distinct from true then
    raise exception 'The return could not be confirmed.' using errcode='40001';
  end if;
  return reviewed;
end;
$$;

revoke all on function public.get_parts_removal_order_v1(uuid),
  public.remove_issued_part_v1(uuid,integer,uuid,integer,uuid),
  public.review_parts_return_with_removal_v1(uuid,integer,uuid,boolean,text,boolean,text) from public,anon,authenticated;
grant execute on function public.get_parts_removal_order_v1(uuid),
  public.remove_issued_part_v1(uuid,integer,uuid,integer,uuid),
  public.review_parts_return_with_removal_v1(uuid,integer,uuid,boolean,text,boolean,text) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_parts_removal_order_v1','{"page":"parts","capability":"view","read":true}'),
  ('remove_issued_part_v1','{"page":"parts","capability":"return"}'),
  ('review_parts_return_with_removal_v1','{"page":"parts","capability":"return"}')
on conflict(rpc_name) do update set rule=excluded.rule;

create or replace function public.get_parts_remove_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $$
  select case when count(*)=3 and bool_and(has_function_privilege('authenticated',sign,'execute')
    and not has_function_privilege('anon',sign,'execute') and rules.rule->>'page'='parts'
    and rules.rule->>'capability'=v.cap)
  then '20261214-parts-remove-1' end
  from (values
    ('get_parts_removal_order_v1','public.get_parts_removal_order_v1(uuid)','view'),
    ('remove_issued_part_v1','public.remove_issued_part_v1(uuid,integer,uuid,integer,uuid)','return'),
    ('review_parts_return_with_removal_v1','public.review_parts_return_with_removal_v1(uuid,integer,uuid,boolean,text,boolean,text)','return')
  ) v(name,sign,cap) join greenloop_private.capability_rpc_rules rules on rules.rpc_name=v.name;
$$;
revoke all on function public.get_parts_remove_version() from public,anon,authenticated;
grant execute on function public.get_parts_remove_version() to anon,authenticated;

do $$begin
  if public.get_parts_remove_version() is distinct from '20261214-parts-remove-1' then
    raise exception 'Parts Remove update could not be verified.';
  end if;
end;$$;
notify pgrst,'reload schema';
commit;
select public.get_parts_remove_version() as installed_parts_remove_version;
