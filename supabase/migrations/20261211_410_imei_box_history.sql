-- Keep the first export date and expose audited box history through IMEI Search.
begin;
set local lock_timeout = '5s';

alter table greenloop_private.box_workflow add column if not exists first_verified_at timestamptz;

-- Recover the real original timestamp from verification and the Recheck record.
with first_audit as (
  select a.box_id,min(case
    when a.action='verified_exported' then a.occurred_at
    when a.action='exported_recheck_requested'
      and nullif(a.details->>'previous_verified_at','') is not null
      then (a.details->>'previous_verified_at')::timestamptz end) as original_at
  from greenloop_private.box_workflow_audit a
  where a.action in ('verified_exported','exported_recheck_requested')
  group by a.box_id
), recovered as (
  select w.box_id,least(w.first_verified_at,w.verified_at,a.original_at) as original_at
  from greenloop_private.box_workflow w left join first_audit a on a.box_id=w.box_id
)
update greenloop_private.box_workflow w set first_verified_at=r.original_at
from recovered r where w.box_id=r.box_id and w.first_verified_at is distinct from r.original_at;
set constraints all immediate;

create or replace function greenloop_private.keep_box_first_verification()
returns trigger language plpgsql set search_path=pg_catalog,public as $$
begin
  if tg_op='UPDATE' then
    new.first_verified_at:=coalesce(old.first_verified_at,old.verified_at,new.verified_at);
  else
    new.first_verified_at:=new.verified_at;
  end if;
  return new;
end;
$$;
drop trigger if exists keep_box_first_verification on greenloop_private.box_workflow;
create trigger keep_box_first_verification before insert or update of verified_at,first_verified_at
  on greenloop_private.box_workflow for each row execute function greenloop_private.keep_box_first_verification();

create index if not exists box_first_export_activity_idx
  on greenloop_private.box_workflow(first_verified_at) where state='exported' and verified_at is not null;
create index if not exists box_history_audit_time_idx
  on greenloop_private.box_workflow_audit(box_id,occurred_at,id);

-- Keep future original scans in history even if a later correction removes the item.
create or replace function greenloop_private.audit_imei_box_scan()
returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if new.scanned_at is not null then
    insert into greenloop_private.box_workflow_audit(box_id,box_number,action,actor,occurred_at,details)
    select b.id,b.box_number,'phone_scanned',new.scanned_by,new.scanned_at,
      jsonb_build_object('imei',new.imei,'position',new.serial_no)
    from public.export_boxes b where b.id=new.box_id;
  end if;
  return new;
end;
$$;
revoke all on function greenloop_private.audit_imei_box_scan() from public,anon,authenticated;
drop trigger if exists audit_imei_box_scan on public.export_box_items;
create trigger audit_imei_box_scan after insert on public.export_box_items
  for each row execute function greenloop_private.audit_imei_box_scan();

-- Count the latest verified contents on the original export day. Membership
-- still uses the current verification cutoff, since Recheck can replace a phone.
do $reports$
declare
  fn record;
  ddl text;
  changed text;
  prior_definition_hash text;
  changed_hash text;
  seal record;
begin
  for fn in
    select p.oid::regprocedure key,p.proname name
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('greenloop_private','public') and (
      p.oid in ('greenloop_private.rpta_facts(date,date)'::regprocedure,
        'greenloop_private.rpta_first(text)'::regprocedure,
        'greenloop_private.asf_report(text,jsonb,integer,integer,text,text)'::regprocedure)
      or p.proname in ('filter_get_box_queue_v1','get_box_queue_v1',
        'get_box_data_table_v1','get_box_data_table_v2','get_box_data_table_v3','get_box_data_table_v4')
      or (n.nspname='greenloop_private' and p.prosrc like $target$%jsonb_build_object('filter_date',coalesce(value->>'verified_at',value->>'saved_at'))%$target$)
    )
  loop
    ddl:=pg_get_functiondef(fn.key);
    if position('first_verified_at' in ddl)>0 then continue; end if;
    changed:=ddl;
    if fn.name='rpta_facts' then
      changed:=replace(changed,'w.verified_at occurred_at','w.first_verified_at occurred_at');
      changed:=replace(changed,'w.verified_at>=b.lo','w.first_verified_at>=b.lo');
      changed:=replace(changed,'w.verified_at<b.hi','w.first_verified_at<b.hi');
      if changed=ddl or position('w.first_verified_at>=b.lo' in changed)=0
        or position('w.first_verified_at<b.hi' in changed)=0
        or position('i.scanned_at<=w.verified_at' in changed)=0 then
        raise exception 'The installed Stock Export activity query differs.';
      end if;
    elsif fn.name='rpta_first' then
      changed:=replace(changed,'select w.verified_at into box_time','select w.first_verified_at into box_time');
      changed:=replace(changed,'(w.verified_at at time zone','(w.first_verified_at at time zone');
      changed:=replace(changed,'order by w.verified_at,w.box_id','order by w.first_verified_at nulls last,w.box_id');
      if changed=ddl or position('order by w.first_verified_at' in changed)=0 then
        raise exception 'The installed first export activity query differs.';
      end if;
    elsif fn.name='asf_report' then
      changed:=replace(changed,'coalesce(w.verified_at,b.closed_at)exported_at',
        'coalesce(w.first_verified_at,w.verified_at,b.closed_at)exported_at');
    elsif fn.name in ('filter_get_box_queue_v1','get_box_queue_v1') then
      changed:=replace(changed,'saved_at,w.verified_at,','saved_at,w.verified_at,w.first_verified_at,');
      changed:=replace(changed,$old$when p_page='stock_exported' then w.verified_at end$old$,
        $new$when p_page='stock_exported' then coalesce(w.first_verified_at,w.verified_at) end$new$);
      changed:=replace(changed,'order by coalesce(verified_at,saved_at)',
        $new$order by case when p_page='stock_exported' then coalesce(first_verified_at,verified_at,saved_at) else saved_at end$new$);
    elsif fn.name like 'get_box_data_table_v%' then
      changed:=replace(changed,'coalesce(workflow.verified_at, workflow.saved_at, box.closed_at, box.opened_at)',
        'coalesce(workflow.first_verified_at, workflow.verified_at, workflow.saved_at, box.closed_at, box.opened_at)');
    else
      changed:=replace(changed,$old$coalesce(value->>'verified_at',value->>'saved_at')$old$,
        $new$case when p_source='stock_exported' then coalesce(value->>'first_verified_at',value->>'verified_at',value->>'saved_at') else value->>'saved_at' end$new$);
    end if;
    if changed=ddl then continue; end if;
    prior_definition_hash:=md5(ddl);
    execute changed;
    changed_hash:=md5(pg_get_functiondef(fn.key));
    update greenloop_private.office_routines set original_hash=changed_hash
      where to_regprocedure(implementation)=fn.key and original_hash=prior_definition_hash;
    update greenloop_private.capability_routines set original_hash=changed_hash
      where to_regprocedure(implementation)=fn.key and original_hash=prior_definition_hash;
    for seal in
      select c.table_name,c.column_name hash_col,i.column_name id_col
      from information_schema.columns c join information_schema.columns i
        on i.table_schema=c.table_schema and i.table_name=c.table_name
      where c.table_schema='greenloop_private' and c.table_name like '%installation'
        and c.column_name in ('hash','definition_hash')
        and i.column_name in ('identity','object_identity','function_identity')
    loop
      execute format('update greenloop_private.%I set %I=$2 where to_regprocedure(%I)=$1 and %I=$3',
        seal.table_name,seal.hash_col,seal.id_col,seal.hash_col) using fn.key,changed_hash,prior_definition_hash;
    end loop;
  end loop;
end;
$reports$;

create or replace function greenloop_private.imei_box_visible(p_state text)
returns boolean language sql stable set search_path=pg_catalog,public as $$
  select coalesce(public.has_page_capability_v1('export_boxes','view'),false)
    or (p_state='accounts' and coalesce(public.has_page_capability_v1('accounts','view'),false))
    or (p_state in ('exported','legacy') and (
      coalesce(public.has_page_capability_v1('stock_exported','view'),false)
      or (coalesce(public.has_page_capability_v1('reports','view'),false)
        and coalesce(public.has_page_capability_v1('reports','report_export_boxes'),false))));
$$;

create or replace function public.search_imei_export_boxes_v1(p_query text,p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare
  term text:=upper(btrim(coalesce(p_query,'')));
  payload jsonb;
begin
  perform greenloop_private.require_record_search_access();
  perform greenloop_private.pf_cap('imei_search','search');
  if length(term) not between 2 and 45 or p_offset is null or p_offset<0 or p_offset>10000 then
    raise exception 'Enter a box number or at least two characters.' using errcode='22023';
  end if;
  with matches as materialized (
    select b.id,b.box_number,w.state,w.first_verified_at,w.saved_at
    from public.export_boxes b join greenloop_private.box_workflow w on w.box_id=b.id
    where strpos(upper(b.box_number),term)>0 and greenloop_private.imei_box_visible(w.state)
  ), chosen as (
    select *,row_number() over(order by box_number,id) n
    from matches where box_number=term or not exists(select 1 from matches where box_number=term)
  ), page as (
    select * from chosen order by n offset p_offset limit 13
  )
  select jsonb_build_object(
    'items',coalesce((select jsonb_agg(jsonb_build_object('kind','box','id',p.id,'identifier',p.box_number,
      'box_number',p.box_number,'state',p.state,'first_verified_at',p.first_verified_at,'saved_at',p.saved_at)
      order by p.n) from page p where p.n<=p_offset+12),'[]'),
    'has_more',(select count(*)>12 from page),'next_offset',p_offset+12,
    'exact_match',exists(select 1 from chosen where box_number=term)
  ) into payload;
  return payload;
end;
$$;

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
    select md5(jsonb_build_array(box.id,workflow.state,workflow.revision,workflow.verified_at,
      workflow.first_verified_at,workflow.saved_at,
      (select coalesce(jsonb_agg(i order by i.id),'[]') from scanned i),
      (select count(*) from audit),(select max(a.id) from audit a))::text) as value
  ), activity as (
    select 1 kind,i.id::text stable_id,i.scanned_at at_time,'phone_scanned' action,
      u.full_name actor,i.imei::text as imei,null::text reason,null::text customer_code,null::text customer_name,'[]'::jsonb changes
    from scanned i left join public.user_profiles u on u.id=i.scanned_by
    where i.scanned_at is not null and not exists(
      select 1 from audit a where a.action in ('recheck_imei_added','phone_scanned')
        and a.occurred_at=i.scanned_at and a.details->>'imei'=i.imei
    )
    union all
    select 2,lpad(a.id::text,20,'0'),a.occurred_at,
      case when a.action='verified_exported' and a.occurred_at>workflow.first_verified_at
           then 'verified_again' else a.action end,u.full_name,
      coalesce(a.details->>'imei',a.details#>>'{after,imei}',a.details#>>'{before,imei}'),
      case when can_names then nullif(left(a.details->>'reason',1000),'') end,
      a.details->>'customer_code',case when can_names then a.details->>'customer_name' end,
      (select coalesce(jsonb_agg(jsonb_build_object('label',f.label,'before',a.details->'before'->>f.key,
        'after',a.details->'after'->>f.key) order by f.n),'[]')
        from (values (1,'imei','IMEI'),(2,'serial_no','Position'),(3,'model','Model'),
          (4,'storage_gb','GB'),(5,'color','Color'),(6,'final_grade','Grade')) f(n,key,label)
        where a.details?'before' and a.details?'after'
          and (a.details->'before'->>f.key) is distinct from (a.details->'after'->>f.key))
    from audit a left join public.user_profiles u on u.id=a.actor
    where a.action<>'phone_scanned' or not exists(select 1 from audit other
      where other.action='recheck_imei_added' and other.occurred_at=a.occurred_at and other.details->>'imei'=a.details->>'imei')
    union all
    select 0,box.id::text,box.opened_at,'box_opened',u.full_name,null,null,null,null,'[]'::jsonb
    from (select box.created_by as actor_id) origin
    left join public.user_profiles u on u.id=origin.actor_id where box.opened_at is not null
  ), items_page as (
    select * from scanned order by serial_no,id offset p_phones_offset limit 50
  ), activity_page as (
    select *,count(*) over(partition by at_time)>1 as same_time
    from activity order by at_time desc,kind desc,stable_id desc offset p_activity_offset limit 50
  )
  select (select value from token),(select count(*) from scanned),(select count(*) from activity),
    jsonb_build_object(
      'box',jsonb_build_object('id',box.id,'box_number',box.box_number,'state',workflow.state,
        'first_verified_at',workflow.first_verified_at,'verified_at',workflow.verified_at,
        'saved_at',workflow.saved_at,'customer_code',workflow.customer_code,
        'customer_name',case when can_names then workflow.customer_name end),
      'phones',coalesce((select jsonb_agg(to_jsonb(p)-'scanned_by' order by serial_no,id) from items_page p),'[]'),
      'activity',coalesce((select jsonb_agg(to_jsonb(a)-'kind'-'stable_id' order by at_time desc,kind desc,stable_id desc) from activity_page a),'[]')
    )
  into snapshot,phone_count,activity_count,payload;
  if p_snapshot is not null and p_snapshot is distinct from snapshot then
    raise exception 'This box changed. Refresh it before changing pages.' using errcode='40001';
  end if;
  return payload||jsonb_build_object('snapshot',snapshot,'phone_total',phone_count,'activity_total',activity_count,
    'phones_offset',p_phones_offset,'activity_offset',p_activity_offset);
end;
$$;

revoke all on function greenloop_private.keep_box_first_verification(),greenloop_private.imei_box_visible(text)
  from public,anon,authenticated;
revoke all on function public.search_imei_export_boxes_v1(text,integer),
  public.get_imei_search_box_v1(uuid,integer,integer,text) from public,anon,authenticated;
grant execute on function public.search_imei_export_boxes_v1(text,integer),
  public.get_imei_search_box_v1(uuid,integer,integer,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('search_imei_export_boxes_v1','{"page":"imei_search","capability":"search","read":true}'),
  ('get_imei_search_box_v1','{"page":"imei_search","capability":"search","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;

create or replace function public.get_imei_box_history_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $$
  select case when exists(select 1 from pg_trigger where tgrelid='greenloop_private.box_workflow'::regclass
    and tgname='keep_box_first_verification' and tgenabled='O')
    and position('w.first_verified_at occurred_at' in pg_get_functiondef('greenloop_private.rpta_facts(date,date)'::regprocedure))>0
    and has_function_privilege('authenticated','public.get_imei_search_box_v1(uuid,integer,integer,text)','execute')
    and not has_function_privilege('anon','public.get_imei_search_box_v1(uuid,integer,integer,text)','execute')
  then '20261211-imei-box-history-1' end;
$$;
revoke all on function public.get_imei_box_history_version() from public,anon,authenticated;
grant execute on function public.get_imei_box_history_version() to anon,authenticated;
do $verify$
begin
  if public.get_imei_box_history_version() is distinct from '20261211-imei-box-history-1' then
    raise exception 'Box history and export dates could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_imei_box_history_version() as installed_imei_box_history_version;
