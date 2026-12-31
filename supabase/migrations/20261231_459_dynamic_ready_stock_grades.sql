-- Extend complete downloads to the same Final Grades that the cards display.
do $migration$
declare
  target constant regprocedure := 'public.get_ready_stock_download_v1(text,integer,date,date)'::regprocedure;
  original text := pg_get_functiondef(target);
  revised text;
  old_hash text;
  new_hash text;
  old_scope constant text := $old$p_scope not in ('all','A','B','D','BA','BB')$old$;
  scoped constant text := $new$(p_scope not in ('all','A','B','D','BA','BB') and (
      left(p_scope,6)<>'grade:' or length(substr(p_scope,7)) not between 1 and 200
      or substr(p_scope,7)<>lower(btrim(regexp_replace(substr(p_scope,7),'[[:space:]]+',' ','g')))
    ))$new$;
  old_filter constant text := $old$where p_scope='all' or upper(btrim(r.final_grade))=p_scope$old$;
  grade_filter constant text := $new$where p_scope='all'
      or upper(btrim(r.final_grade))=p_scope
      or (left(p_scope,6)='grade:' and coalesce(nullif(lower(btrim(regexp_replace(r.final_grade,'[[:space:]]+',' ','g'))),''),'unspecified')=substr(p_scope,7))$new$;
begin
  if public.get_ready_stock_download_version() is distinct from '20261218-ready-stock-downloads-2' then
    raise exception 'Verified Ready Stock downloads are required.';
  end if;
  if strpos(replace(original,chr(13),''),grade_filter)>0
    and strpos(replace(original,chr(13),''),scoped)>0 then return;end if;
  if cardinality(string_to_array(original,old_scope))<>2
    or cardinality(string_to_array(original,old_filter))<>2 then
    raise exception 'Ready Stock download rules have changed. Nothing installed.';
  end if;
  old_hash:=md5(original);
  execute replace(replace(original,old_scope,scoped),old_filter,grade_filter);
  revised:=pg_get_functiondef(target);
  new_hash:=md5(revised);

  update greenloop_private.office_routines set wrapped_hash=new_hash
    where to_regprocedure(identity)=target and wrapped_hash=old_hash;
  update greenloop_private.capability_routines set wrapped_hash=new_hash
    where to_regprocedure(identity)=target and wrapped_hash=old_hash;
  if public.get_ready_stock_download_version() is distinct from '20261218-ready-stock-downloads-2' then
    raise exception 'Ready Stock download verification failed. Nothing installed.';
  end if;
end;
$migration$;
