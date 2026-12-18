-- Keep the Data API pool available while preserving workflow locks and access checks.
begin;
set local lock_timeout = '2s';
do $install$
declare
  parts regprocedure := 'public.order_lab_parts_damage_v1(uuid,integer,jsonb,boolean,uuid)';
  grade regprocedure := 'public.get_stock_grade_phone_details_v1(jsonb,text,integer,text,text)';
  part_step regprocedure := 'greenloop_private.pf_step(uuid)';
  parts_anchor text := 'j:=greenloop_private.pf_step(p_step_id);';
  grade_anchor text := 'return greenloop_private.sga_phone_details(p_filters,p_metric,p_offset,p_expected_analysis,p_expected_snapshot);';
  parts_gate text := $gate$if not pg_try_advisory_xact_lock(19920261026::bigint) then
    raise exception 'Parts is busy. Your order was not saved. Try again shortly.' using errcode='55P03';
  end if;$gate$;
  grade_gate text := $gate$perform greenloop_private.rp_require('stock_grade_analysis','search');
 if not pg_try_advisory_xact_lock(1131743568, 427) then
   raise exception 'Stock Grade phone details are busy. Try again shortly.' using errcode='55P03';
 end if;$gate$;
  routine regprocedure;
  anchor text;
  gate text;
  seal regclass;
  ddl text;
  recorded_hash text;
  old_hash text;
  new_hash text;
begin
  if strpos(pg_get_functiondef(part_step), 'pg_advisory_xact_lock(19920261026)') = 0
     or strpos(pg_get_functiondef(parts), 'perform greenloop_private.pf_cap(''lab_glass'',''entry'');') = 0
     or strpos(pg_get_functiondef(grade), 'perform greenloop_private.require_office_network();') = 0 then
    raise exception 'Expected production access checks or Parts lock have changed.';
  end if;

  for routine, anchor, gate, seal in
    select * from (values
      (parts, parts_anchor, parts_gate, 'greenloop_private.parts_damage_installation'::regclass),
      (grade, grade_anchor, grade_gate, 'greenloop_private.grade_phone_details_installation'::regclass)
    ) as targets(routine, anchor, gate, seal)
  loop
    ddl := pg_get_functiondef(routine);
    old_hash := md5(ddl);
    execute format('select hash from %s where to_regprocedure(identity) = $1', seal)
      into strict recorded_hash using routine;
    if recorded_hash is distinct from old_hash
       or exists (select 1 from greenloop_private.office_routines where to_regprocedure(identity) = routine)
       or length(ddl) - length(replace(ddl, anchor, '')) <> length(anchor) then
      raise exception 'Unreviewed definition or install signature for %.', routine;
    end if;
    if strpos(ddl, gate) = 0 then
      execute replace(ddl, anchor, gate || E'\n  ' || anchor);
      new_hash := md5(pg_get_functiondef(routine));
      execute format('update %s set hash = $2 where to_regprocedure(identity) = $1', seal)
        using routine, new_hash;
    end if;
    if strpos(pg_get_functiondef(routine), gate) = 0
       or has_function_privilege('anon', routine, 'EXECUTE')
       or not has_function_privilege('authenticated', routine, 'EXECUTE') then
      raise exception 'Admission checks or grants could not be verified for %.', routine;
    end if;
  end loop;
end;
$install$;
commit;
