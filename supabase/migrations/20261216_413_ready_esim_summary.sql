-- Reuse the existing Model Summary for the current eSIM Ready Stock subset.
do $install$
declare
  api regprocedure := to_regprocedure('public.get_ready_stock_models_v1(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)');
  reader regprocedure;
  definition text;
  prior_hash text;
  next_hash text;
  edit record;
  install_marker constant text := '-- ready-esim-summary-413';
begin
  perform set_config('lock_timeout','5s',true);
  perform pg_advisory_xact_lock(hashtextextended('greenloop.ready_esim_summary_413',0));

  if public.get_ready_model_esim_version() is distinct from '20261125-ready-model-esim-1' then
    raise exception 'The existing Ready Stock Model Summary eSIM reader could not be verified.';
  end if;
  if public.get_ready_stock_esim_version() is distinct from '20261125-ready-stock-esim-1'
     or public.get_ready_stock_groups_version() is distinct from '20261111-ready-stock-groups-1' then
    raise exception 'The existing Ready Stock eSIM or grouped stock reader could not be verified.';
  end if;
  -- The original model version also depends on a global permissions catalog
  -- version. Check the model API's grants and rule directly.
  if not has_function_privilege('authenticated',api,'EXECUTE')
     or has_function_privilege('anon',api,'EXECUTE')
     or not exists (
       select 1 from greenloop_private.capability_rpc_rules
       where rpc_name='get_ready_stock_models_v1'
         and rule='{"page":"ready_stock","capability":"view","read":true}'::jsonb
     ) then
    raise exception 'Ready Stock Model Summary access could not be verified.';
  end if;

  select to_regprocedure(implementation) into strict reader
  from greenloop_private.office_routines
  where to_regprocedure(identity)=api;
  definition := replace(pg_get_functiondef(reader),chr(13),'');
  prior_hash := md5(pg_get_functiondef(reader));
  if not exists (
    select 1 from greenloop_private.ready_models_installation
    where to_regprocedure(identity)=reader and hash=prior_hash
  ) or not exists (
    select 1 from greenloop_private.office_routines
    where to_regprocedure(identity)=api and to_regprocedure(implementation)=reader
      and original_hash=prior_hash and wrapped_hash=md5(pg_get_functiondef(api))
  ) then
    raise exception 'The installed Ready Stock model reader differs.';
  end if;

  if strpos(definition,install_marker)=0 then
    for edit in select * from (values
      ($old$p_mode not in('current','ready','export')$old$,
       $new$p_mode not in('current','ready','export','current_esim')$new$,1),
      ($old$if p_offset is null or p_offset<0$old$,
       $new$-- ready-esim-summary-413
 if p_mode='current_esim' and (p_date is not null or p_groups is not null or p_from is not null or p_to is not null) then
  raise exception 'Choose current Ready Stock for the eSIM model summary.' using errcode='22023';
 end if;
 if p_offset is null or p_offset<0$new$,1),
      ($old$greenloop_private.rsg_facts(p_mode,day_value,p_groups,p_from,p_to)$old$,
       $new$greenloop_private.rsg_facts(case when p_mode='current_esim' then 'current' else p_mode end,
    day_value,p_groups,p_from,p_to)$new$,1),
      ($old$case when p_mode='current' then$old$,
       $new$case when p_mode in ('current','current_esim') then$new$,1),
      ($old$into payload from base b;$old$,
       $new$into payload from base b
 where p_mode<>'current_esim' or b.esim_only;$new$,1),
      ($old$case when p_mode<>'current'then day_value end$old$,
       $new$case when p_mode not in ('current','current_esim') then day_value end$new$,2)
    ) as substitutions(previous,revised,occurrences)
    loop
      if cardinality(string_to_array(definition,edit.previous))-1<>edit.occurrences then
        raise exception 'The Ready Stock model reader differs at %',left(edit.previous,70);
      end if;
      definition := replace(definition,edit.previous,edit.revised);
    end loop;
    execute definition;
    next_hash := md5(pg_get_functiondef(reader));

    update greenloop_private.ready_models_installation set hash=next_hash
    where to_regprocedure(identity)=reader and hash=prior_hash;
    update greenloop_private.office_routines set original_hash=next_hash
    where to_regprocedure(identity)=api and to_regprocedure(implementation)=reader and original_hash=prior_hash;
  end if;

  execute $version_ddl$
    create or replace function public.get_ready_esim_summary_version()
    returns text language sql stable security definer set search_path=pg_catalog as $version$
      select case when public.get_ready_model_esim_version()='20261125-ready-model-esim-1'
        and public.get_ready_stock_esim_version()='20261125-ready-stock-esim-1'
        and public.get_ready_stock_groups_version()='20261111-ready-stock-groups-1'
        and exists (
          select 1 from greenloop_private.office_routines r
          where to_regprocedure(r.identity)=to_regprocedure('public.get_ready_stock_models_v1(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)')
            and has_function_privilege('authenticated',to_regprocedure(r.identity),'EXECUTE')
            and not has_function_privilege('anon',to_regprocedure(r.identity),'EXECUTE')
            and strpos(pg_get_functiondef(to_regprocedure(r.implementation)),'-- ready-esim-summary-413')>0
            and strpos(pg_get_functiondef(to_regprocedure(r.implementation)),'or b.esim_only;')>0
        )
        and exists (
          select 1 from greenloop_private.capability_rpc_rules
          where rpc_name='get_ready_stock_models_v1'
            and rule='{"page":"ready_stock","capability":"view","read":true}'::jsonb
        )
      then '20261216-ready-esim-summary-2' end
    $version$;
    revoke all on function public.get_ready_esim_summary_version() from public,anon,authenticated;
    grant execute on function public.get_ready_esim_summary_version() to anon,authenticated;
  $version_ddl$;

  if public.get_ready_esim_summary_version() is distinct from '20261216-ready-esim-summary-2' then
    raise exception 'The Ready Stock eSIM Model Summary update could not be verified.';
  end if;
  notify pgrst,'reload schema';
end;
$install$;

select public.get_ready_esim_summary_version() as installed_ready_esim_summary_version;
