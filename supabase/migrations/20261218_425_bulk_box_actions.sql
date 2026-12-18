-- Apply selected box actions through the existing single-box workflow.
begin;

create or replace function greenloop_private.validate_bulk_box_selection(p_box_ids uuid[],p_revisions integer[])
returns void language plpgsql immutable set search_path=pg_catalog as $fn$
begin
  if coalesce(cardinality(p_box_ids),0) not between 1 and 50
    or cardinality(p_revisions) is distinct from cardinality(p_box_ids)
    or array_ndims(p_box_ids) is distinct from 1 or array_ndims(p_revisions) is distinct from 1
    or exists(select from unnest(p_box_ids,p_revisions) s(id,rev) where s.id is null or s.rev is null or s.rev<0)
    or cardinality(p_box_ids)<>(select count(distinct id) from unnest(p_box_ids) as s(id)) then
    raise exception 'Select 1 to 50 different boxes from the current list.' using errcode='22023';
  end if;
end;
$fn$;

create or replace function greenloop_private.request_bulk_box_recheck(
  p_box_ids uuid[],p_revisions integer[],p_reasons text[],p_exported boolean
) returns integer language plpgsql security definer set search_path=pg_catalog,public as $fn$
declare
  page text := case when p_exported then 'stock_exported' else 'accounts' end;
  expected_state text := case when p_exported then 'exported' else 'accounts' end;
  box record;
  applied boolean;
begin
  perform greenloop_private.require_box_review_cap(page,'view');
  perform greenloop_private.require_box_review_cap(page,case when p_exported then 'recheck_exported' else 'verify' end);
  perform greenloop_private.validate_bulk_box_selection(p_box_ids,p_revisions);
  if cardinality(p_reasons) is distinct from cardinality(p_box_ids) or array_ndims(p_reasons) is distinct from 1
    or exists(select from unnest(p_reasons) r(reason)
      where length(btrim(coalesce(r.reason,''))) not between 2 and 1000 or r.reason !~ '[^[:space:]]') then
    raise exception 'Enter a reason of 2 to 1000 characters for every selected box.' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(16320261010);
  perform 1 from public.export_boxes b join greenloop_private.box_workflow w on w.box_id=b.id
    where b.id=any(p_box_ids) order by b.id for update of b,w;
  for box in
    select s.id,s.rev,b.box_number,w.revision,w.state,w.verified_at
    from unnest(p_box_ids,p_revisions) s(id,rev)
    left join public.export_boxes b on b.id=s.id
    left join greenloop_private.box_workflow w on w.box_id=s.id
  loop
    if box.state is distinct from expected_state or box.revision is distinct from box.rev
      or (p_exported and box.verified_at is null) then
      raise exception '% changed or is no longer eligible. Refresh and select the boxes again.',
        coalesce(box.box_number,'A selected box') using errcode='40001';
    end if;
  end loop;

  for box in select * from unnest(p_box_ids,p_revisions,p_reasons) s(id,rev,reason) order by id loop
    if p_exported then
      applied:=public.request_exported_box_recheck_v1(box.id,box.rev,box.reason);
    else
      applied:=public.request_box_recheck_v1(box.id,box.rev,box.reason);
    end if;
    if applied is distinct from true then
      raise exception 'A selected box could not be sent to Box Entry.';
    end if;
  end loop;
  return cardinality(p_box_ids);
end;
$fn$;

create or replace function public.request_accounts_boxes_recheck_v1(p_box_ids uuid[],p_revisions integer[],p_reasons text[])
returns integer language sql security definer set search_path=pg_catalog set lock_timeout='5s' as $fn$
  select greenloop_private.request_bulk_box_recheck(p_box_ids,p_revisions,p_reasons,false);
$fn$;

create or replace function public.request_exported_boxes_recheck_v1(p_box_ids uuid[],p_revisions integer[],p_reasons text[])
returns integer language sql security definer set search_path=pg_catalog set lock_timeout='5s' as $fn$
  select greenloop_private.request_bulk_box_recheck(p_box_ids,p_revisions,p_reasons,true);
$fn$;

create or replace function public.get_selected_export_boxes_v1(p_box_ids uuid[],p_revisions integer[])
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  box record;
  detail jsonb;
  boxes jsonb := '[]';
begin
  perform greenloop_private.require_box_review_cap('stock_exported','view');
  perform greenloop_private.require_box_review_cap('stock_exported','print');
  perform greenloop_private.validate_bulk_box_selection(p_box_ids,p_revisions);
  for box in
    select s.id,s.rev,b.box_number,w.revision,w.state,
      coalesce(w.first_verified_at,w.verified_at) first_exported_at
    from unnest(p_box_ids,p_revisions) with ordinality s(id,rev,position)
    left join public.export_boxes b on b.id=s.id
    left join greenloop_private.box_workflow w on w.box_id=s.id
    order by s.position
  loop
    if box.state is null or box.state not in ('exported','legacy') or box.revision is distinct from box.rev then
      raise exception '% changed or is no longer exported. Refresh and select the boxes again.',
        coalesce(box.box_number,'A selected box') using errcode='40001';
    end if;
    detail:=public.get_box_workflow_v1(box.id,null);
    if jsonb_typeof(detail->'lines') is distinct from 'array' or (detail#>>'{box,box_id}')::uuid is distinct from box.id then
      raise exception 'The phones in % could not be verified.',box.box_number;
    end if;
    boxes:=boxes||jsonb_build_array(
      jsonb_set(detail,'{box,first_verified_at}',coalesce(to_jsonb(box.first_exported_at),'null'::jsonb)));
  end loop;
  return boxes;
end;
$fn$;

revoke all on function greenloop_private.validate_bulk_box_selection(uuid[],integer[]),
  greenloop_private.request_bulk_box_recheck(uuid[],integer[],text[],boolean) from public,anon,authenticated;
revoke all on function public.request_accounts_boxes_recheck_v1(uuid[],integer[],text[]),
  public.request_exported_boxes_recheck_v1(uuid[],integer[],text[]),
  public.get_selected_export_boxes_v1(uuid[],integer[]) from public,anon,authenticated;
grant execute on function public.request_accounts_boxes_recheck_v1(uuid[],integer[],text[]),
  public.request_exported_boxes_recheck_v1(uuid[],integer[],text[]),
  public.get_selected_export_boxes_v1(uuid[],integer[]) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('request_accounts_boxes_recheck_v1','{"page":"accounts","capability":"verify"}'),
  ('request_exported_boxes_recheck_v1','{"page":"stock_exported","capability":"recheck_exported"}'),
  ('get_selected_export_boxes_v1','{"page":"stock_exported","capability":"print","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text)
  from greenloop_private.capability_rpc_rules r) where identity='rules';

create or replace function public.get_bulk_box_actions_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
  select case when
    to_regprocedure('public.verify_boxes_v1(uuid[],integer[],uuid)') is not null
    and to_regprocedure('public.request_box_recheck_v1(uuid,integer,text)') is not null
    and to_regprocedure('public.request_exported_box_recheck_v1(uuid,integer,text)') is not null
    and to_regprocedure('public.get_box_workflow_v1(uuid,text)') is not null
    and exists(select from pg_trigger where tgrelid='greenloop_private.box_workflow'::regclass
      and tgname='keep_box_first_verification' and tgenabled in ('O','A'))
    and (select count(*)=3 from greenloop_private.capability_rpc_rules where rpc_name in
      ('request_accounts_boxes_recheck_v1','request_exported_boxes_recheck_v1','get_selected_export_boxes_v1'))
    and (select bool_and(has_function_privilege('authenticated',signature,'EXECUTE')
      and not has_function_privilege('anon',signature,'EXECUTE'))
      from unnest(array['public.request_accounts_boxes_recheck_v1(uuid[],integer[],text[])',
        'public.request_exported_boxes_recheck_v1(uuid[],integer[],text[])',
        'public.get_selected_export_boxes_v1(uuid[],integer[])']) as checks(signature))
    then '20261218-bulk-box-actions-1' end;
$fn$;
revoke all on function public.get_bulk_box_actions_version() from public,anon,authenticated;
grant execute on function public.get_bulk_box_actions_version() to anon,authenticated;
do $verify$
begin
  if public.get_bulk_box_actions_version() is distinct from '20261218-bulk-box-actions-1' then
    raise exception 'Bulk box actions require the existing box verification, exported recheck and first-export history updates.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_bulk_box_actions_version() as installed_bulk_box_actions_version;
