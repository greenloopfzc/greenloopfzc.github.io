-- Show box workflow steps and changes from the saved audit before paging.
begin;

do $prerequisite$
begin
  if public.get_imei_box_history_version() is distinct from '20261211-imei-box-history-1' then
    raise exception 'Install the IMEI Box History update first.';
  end if;
end;
$prerequisite$;

create or replace function public.get_imei_search_box_v1(
  p_box_id uuid,p_phones_offset integer default 0,p_activity_offset integer default 0,p_snapshot text default null
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare
  box public.export_boxes%rowtype;
  workflow greenloop_private.box_workflow%rowtype;
  can_names boolean;
  snapshot text;
  phone_count integer;
  activity_count integer;
  payload jsonb;
begin
  perform greenloop_private.require_record_search_access();
  perform greenloop_private.pf_cap('imei_search','search');
  if p_box_id is null or p_phones_offset is null or p_activity_offset is null or
    p_phones_offset<0 or p_activity_offset<0 or p_phones_offset%50<>0 or p_activity_offset%50<>0 then
    raise exception 'Choose a valid box and page.' using errcode='22023';
  end if;
  select * into box from public.export_boxes b where b.id=p_box_id;
  select * into workflow from greenloop_private.box_workflow w where w.box_id=p_box_id;
  if box.id is null or workflow.box_id is null or not greenloop_private.imei_box_visible(workflow.state) then
    raise exception 'This box was not found or is unavailable for your account.' using errcode='42501';
  end if;
  can_names:=coalesce(public.get_my_partner_name_access(),false);

  with scanned as materialized (
    select i.id,i.serial_no,i.imei,i.model,i.storage_gb,i.color,i.final_grade,i.scanned_at,i.scanned_by
    from public.export_box_items i where i.box_id=p_box_id
  ), audit as materialized (
    select a.id,a.occurred_at,a.action,a.actor,a.details
    from greenloop_private.box_workflow_audit a where a.box_id=p_box_id
  ), token as (
    select md5(jsonb_build_array('box-steps-1',box.id,workflow.state,workflow.revision,workflow.verified_at,
      workflow.first_verified_at,workflow.saved_at,
      (select coalesce(jsonb_agg(i order by i.id),'[]') from scanned i),
      (select count(*) from audit),(select max(a.id) from audit a))::text) as value
  ), first_handover as (
    select min(a.occurred_at) as sent_at from audit a
    where a.action in ('saved_to_accounts','verified_exported','recheck_requested','exported_recheck_requested')
  ), scan_records as (
    select i.scanned_at as at_time,i.scanned_by as actor,i.imei::text as imei
    from scanned i where i.scanned_at is not null
    union
    select a.occurred_at,a.actor,a.details->>'imei'
    from audit a where a.action='phone_scanned'
  ), scans_for_display as (
    select s.* from scan_records s
    where not exists (
      select 1 from audit a where a.action='recheck_imei_added'
      and a.details->>'imei'=s.imei and a.occurred_at=s.at_time
    )
  ), initial_fill as (
    select s.actor,max(s.at_time) as at_time,count(*) as scan_count
    from scans_for_display s cross join first_handover h
    where h.sent_at is null or s.at_time<=h.sent_at
    group by s.actor
  ), recorded_steps as (
    select a.id,a.actor,a.occurred_at,a.action,a.details,
      (select coalesce(jsonb_agg(jsonb_build_object('label',f.label,'before',a.details->'before'->>f.key,
        'after',a.details->'after'->>f.key) order by f.n),'[]')
        from (values (1,'imei','IMEI'),(2,'model','Model'),(3,'storage_gb','GB'),
          (4,'color','Color'),(5,'final_grade','Grade')) f(n,key,label)
        where jsonb_typeof(a.details->'before')='object' and jsonb_typeof(a.details->'after')='object'
          and (a.details->'before'->>f.key) is distinct from (a.details->'after'->>f.key)) as changes
    from audit a
    where a.action in ('saved_to_accounts','verified_exported','recheck_requested','exported_recheck_requested',
      'draft_imei_removed','recheck_imei_added','recheck_imei_removed','resubmitted_to_accounts',
      'correction','source_corrected','bulk_imei_metadata_corrected')
  ), activity as (
    select 1 kind,coalesce(f.actor::text,'') stable_id,f.at_time,'box_filled' action,
      u.full_name actor,null::text imei,null::text reason,null::text customer_code,null::text customer_name,
      '[]'::jsonb changes,f.scan_count
    from initial_fill f left join public.user_profiles u on u.id=f.actor
    union all
    select 1,concat_ws('/',s.actor,s.imei),s.at_time,'phone_added',u.full_name,s.imei,
      null,null,null,'[]',null
    from scans_for_display s cross join first_handover h
    left join public.user_profiles u on u.id=s.actor where s.at_time>h.sent_at
    union all
    select 2,lpad(a.id::text,20,'0'),a.occurred_at,
      case when a.action='verified_exported' and a.occurred_at>workflow.first_verified_at then 'verified_again'
           when a.action='source_corrected' and a.details->>'correction_kind'='supplier_link_only' then 'supplier_corrected'
           else a.action end,u.full_name,
      coalesce(a.details->>'imei',a.details#>>'{after,imei}',a.details#>>'{before,imei}'),
      case when can_names then nullif(left(a.details->>'reason',1000),'') end,
      a.details->>'customer_code',case when can_names then a.details->>'customer_name' end,a.changes,null
    from recorded_steps a left join public.user_profiles u on u.id=a.actor
    where a.action not in ('correction','bulk_imei_metadata_corrected') or a.changes<>'[]'::jsonb
  ), items_page as (
    select * from scanned order by serial_no,id offset p_phones_offset limit 50
  ), activity_page as (
    select *,count(*) over(partition by at_time)>1 as same_time
    from activity order by at_time,kind,stable_id offset p_activity_offset limit 50
  )
  select (select value from token),(select count(*) from scanned),(select count(*) from activity),
    jsonb_build_object(
      'box',jsonb_build_object('id',box.id,'box_number',box.box_number,'state',workflow.state,
        'first_verified_at',workflow.first_verified_at,'verified_at',workflow.verified_at,
        'saved_at',workflow.saved_at,'customer_code',workflow.customer_code,
        'customer_name',case when can_names then workflow.customer_name end),
      'phones',coalesce((select jsonb_agg(to_jsonb(p)-'scanned_by' order by serial_no,id) from items_page p),'[]'),
      'activity',coalesce((select jsonb_agg(to_jsonb(a)-'kind'-'stable_id' order by at_time,kind,stable_id) from activity_page a),'[]')
    )
  into snapshot,phone_count,activity_count,payload;
  if p_snapshot is not null and p_snapshot is distinct from snapshot then
    raise exception 'This box changed. Refresh it before changing pages.' using errcode='40001';
  end if;
  return payload||jsonb_build_object('snapshot',snapshot,'phone_total',phone_count,'activity_total',activity_count,
    'phones_offset',p_phones_offset,'activity_offset',p_activity_offset);
end;
$$;

create or replace function public.get_imei_box_steps_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $$
  select case when public.get_imei_box_history_version()='20261211-imei-box-history-1'
    and position('initial_fill as (' in pg_get_functiondef('public.get_imei_search_box_v1(uuid,integer,integer,text)'::regprocedure))>0
    and has_function_privilege('authenticated','public.get_imei_search_box_v1(uuid,integer,integer,text)','execute')
    and not has_function_privilege('anon','public.get_imei_search_box_v1(uuid,integer,integer,text)','execute')
  then '20261211-imei-box-steps-1' end;
$$;
revoke all on function public.get_imei_box_steps_version() from public,anon,authenticated;
grant execute on function public.get_imei_box_steps_version() to anon,authenticated;

do $verify$
begin
  if public.get_imei_box_steps_version() is distinct from '20261211-imei-box-steps-1' then
    raise exception 'Compact Box History could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_imei_box_steps_version() as installed_imei_box_steps_version;
