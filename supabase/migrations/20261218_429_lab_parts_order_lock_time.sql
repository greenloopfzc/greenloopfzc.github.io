-- Keep the existing workflow lock and use the plan already produced by an
-- additional-parts order. Damage marks only change the order revision and
-- the damage metadata that pd_enrich reads below.
begin;
set local lock_timeout = '2s';
do $install$
declare
  target constant regprocedure := 'public.order_lab_parts_damage_v1(uuid,integer,jsonb,boolean,uuid)';
  add_parts constant regprocedure := 'public.add_lab_parts_v1(uuid,integer,jsonb)';
  add_impl regprocedure;
  original text := pg_get_functiondef(target);
  patched text;
  previous_hash text := md5(original);
  old_body text := $old$if changed then update greenloop_private.parts_flow_orders set revision=revision+1 where id=o;end if;
  result:=greenloop_private.pd_enrich(greenloop_private.pp_plan(p_step_id));$old$;
begin
  if not exists (select 1 from greenloop_private.parts_damage_installation
      where to_regprocedure(identity)=target and hash=previous_hash)
     or strpos(original,'pg_try_advisory_xact_lock(19920261026::bigint)')=0 then
    raise exception 'Install the verified Data API pool recovery first.';
  end if;

  if strpos(original,'-- reuse-additional-parts-plan-429')>0 then
    return;
  end if;

  old_body := replace(old_body,chr(13),'');
  select to_regprocedure(implementation) into strict add_impl
    from greenloop_private.office_routines where to_regprocedure(identity)=add_parts
      and wrapped_hash=md5(pg_get_functiondef(add_parts))
      and original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)));
  if regexp_replace((select prosrc from pg_proc where oid=add_impl),'\s+','','g')
       not like '%returngreenloop_private.pp_plan(p_step_id);end;%'
     or cardinality(string_to_array(replace(original,chr(13),''),old_body))<>2
     or cardinality(string_to_array(original,'flag boolean;'))<>2 then
    raise exception 'Current additional-parts result or order boundary has changed.';
  end if;

  patched := replace(replace(original,chr(13),''),'flag boolean;','flag boolean; new_revision integer;');
  patched := replace(patched,old_body,$new$-- reuse-additional-parts-plan-429
  if changed then
    update greenloop_private.parts_flow_orders set revision=revision+1 where id=o
      returning revision into new_revision;
  end if;
  if p_additional then
    if changed then
      result:=jsonb_set(result,'{revision}',to_jsonb(new_revision),false);
    end if;
  else
    result:=greenloop_private.pp_plan(p_step_id);
  end if;
  result:=greenloop_private.pd_enrich(result);$new$);
  execute patched;
  alter function public.order_lab_parts_damage_v1(uuid,integer,jsonb,boolean,uuid) set lock_timeout='750ms';

  if has_function_privilege('anon',target,'EXECUTE')
     or not has_function_privilege('authenticated',target,'EXECUTE') then
    raise exception 'Order function permissions have changed.';
  end if;
  update greenloop_private.parts_damage_installation
    set hash=md5(pg_get_functiondef(target))
    where to_regprocedure(identity)=target and hash=previous_hash;
end;
$install$;
commit;
