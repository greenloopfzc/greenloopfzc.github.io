-- A qualifying battery issue supplies the default. An explicit measured reading wins.
do $migration$
declare
  route record;
  receipt record;
  target regprocedure;
  definition text;
  old_hash text;
  new_hash text;
  original_assignment text;
  default_assignment text;
begin
  for route in
    select * from (values
      ('public.save_final_qc_route_v1(uuid,text,text,text,smallint,boolean,uuid,uuid,jsonb,text)', 'p_bh', false),
      ('public.fail_ready_stock_final_qc_recheck_v1(uuid,text,smallint,boolean,uuid)', 'p_bh', false),
      ('public.complete_final_qc_with_final_grade_v2(uuid,public.final_qc_result,text,smallint,text,public.work_department,text,jsonb,boolean)', 'p_final_battery_health', true),
      ('public.route_final_qc_pass_to_frame_v3(uuid,text,smallint,text,boolean)', 'p_final_battery_health', true)
    ) as routes(identity, reading, wrapped)
  loop
    target := to_regprocedure(route.identity);
    if route.wrapped then
      select to_regprocedure(c.implementation) into strict target
        from greenloop_private.capability_routines c
        where to_regprocedure(c.identity)=target
          and c.original_hash=md5(pg_get_functiondef(to_regprocedure(c.implementation)))
          and c.wrapped_hash=md5(pg_get_functiondef(target));
    end if;
    definition := pg_get_functiondef(target);

    if definition is null then
      raise exception 'Missing Final QC battery routine: %', route.identity;
    end if;
    original_assignment := route.reading || ':=100;';
    default_assignment := format('%1$s:=coalesce(%1$s,100);', route.reading);
    if strpos(definition, default_assignment)>0 and strpos(definition, original_assignment)=0 then
      continue;
    end if;
    if cardinality(string_to_array(definition, original_assignment))<>2
      or strpos(definition, 'validate_mobile_battery')=0 then
      raise exception 'Final QC battery rule changed: %. Nothing installed.', route.identity;
    end if;

    old_hash := md5(definition);
    execute replace(definition, original_assignment, default_assignment);
    new_hash := md5(pg_get_functiondef(target));

    update greenloop_private.capability_routines
      set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=old_hash;
    update greenloop_private.capability_routines
      set wrapped_hash=new_hash
      where to_regprocedure(identity)=target and wrapped_hash=old_hash;
    update greenloop_private.office_routines
      set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=old_hash;
    update greenloop_private.office_routines
      set wrapped_hash=new_hash
      where to_regprocedure(identity)=target and wrapped_hash=old_hash;

    for receipt in
      select h.table_name,h.column_name as hash_column,i.column_name as identity_column
      from information_schema.columns h
      join information_schema.columns i using (table_schema,table_name)
      where h.table_schema='greenloop_private' and h.table_name like '%\_installation' escape '\'
        and h.column_name in ('hash','definition_hash') and h.data_type='text'
        and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
    loop
      execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
        receipt.table_name,receipt.hash_column,receipt.identity_column,receipt.hash_column)
        using new_hash,target,old_hash;
    end loop;
  end loop;
end;
$migration$;
