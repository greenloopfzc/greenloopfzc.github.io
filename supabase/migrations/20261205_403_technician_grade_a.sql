begin;
set local lock_timeout = '5s';

do $install$
declare
  source constant regprocedure := 'public.get_technician_grade_report_v2(date,date,integer,text,boolean,boolean,text,text,text)'::regprocedure;
  ddl text;
  change record;
begin
  if public.get_technician_grade_controls_version() is distinct from '20261205-technician-grade-controls-1' then
    raise exception 'Install the verified Technician Grade Controls update first.';
  end if;
  -- Keep the installed B/D reader compatible with older versions of the report.
  ddl := replace(pg_get_functiondef(source), chr(13), '');
  for change in select * from (values
    ('FUNCTION public.get_technician_grade_report_v2(', 'FUNCTION public.get_technician_grade_report_v3('),
    ($old$'name','grade_b','grade_d','total','avg_b','avg_d'$old$,
     $new$'name','grade_a','grade_b','grade_d','total','avg_a','avg_b','avg_d'$new$),
    ($old$p_grade not in ('B','D','all')$old$, $new$p_grade not in ('A','B','D','all')$new$),
    ($old$in ('B','D')$old$, $new$in ('A','B','D')$new$),
    ($old$select employee_key,min(name) name,count(*) filter (where grade='B') grade_b,$old$,
     $new$select employee_key,min(name) name,count(*) filter (where grade='A') grade_a,
      count(*) filter (where grade='B') grade_b,$new$),
    ($old$case when not p_desc then case p_sort when 'grade_b' then grade_b$old$,
     $new$case when not p_desc then case p_sort when 'grade_a' then grade_a when 'avg_a' then grade_a
        when 'grade_b' then grade_b$new$),
    ($old$case when p_desc then case p_sort when 'grade_b' then grade_b$old$,
     $new$case when p_desc then case p_sort when 'grade_a' then grade_a when 'avg_a' then grade_a
        when 'grade_b' then grade_b$new$),
    ($old$'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),$old$,
     $new$'grade_a',coalesce(sum(grade_a),0),'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),$new$)
  ) changes(before_text,after_text) loop
    if cardinality(string_to_array(ddl,change.before_text)) <> 2 then
      raise exception 'The installed Grade Report differs near %. No changes installed.',left(change.before_text,80);
    end if;
    ddl := replace(ddl,change.before_text,change.after_text);
  end loop;
  execute ddl;
end;
$install$;

revoke all on function public.get_technician_grade_report_v3(date,date,integer,text,boolean,boolean,text,text,text) from public,anon,authenticated;
grant execute on function public.get_technician_grade_report_v3(date,date,integer,text,boolean,boolean,text,text,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_technician_grade_report_v3','{"page":"reports","capability":"report_technician_work","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation
set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
where identity='rules';

create or replace function public.get_technician_grade_a_version()
returns text language sql stable security definer set search_path=pg_catalog as $version$
  select case when public.get_technician_grade_controls_version()='20261205-technician-grade-controls-1'
    and to_regprocedure('public.get_technician_grade_report_v3(date,date,integer,text,boolean,boolean,text,text,text)') is not null
  then '20261205-technician-grade-a-1' end
$version$;
revoke all on function public.get_technician_grade_a_version() from public,anon,authenticated;
grant execute on function public.get_technician_grade_a_version() to anon,authenticated;

notify pgrst,'reload schema';
commit;
select public.get_technician_grade_a_version() as installed_technician_grade_a_version;
