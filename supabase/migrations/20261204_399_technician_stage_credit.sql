-- Credit B-DEPT separately from the Lab & Glass technician who completed the same job.
begin;
set local lock_timeout='5s';

do $install$
declare
  sig constant regprocedure := 'public.get_technician_grade_report_v1(date,date,integer)'::regprocedure;
  ddl text;
  change record;
begin
  if public.get_technician_grade_report_version() is distinct from '20261204-technician-grade-report-1' then
    raise exception 'Install the verified Technician Grade Report first.';
  end if;

  ddl:=replace(pg_get_functiondef(sig),chr(13),'');
  if position('technician-stage-credit-399' in ddl)>0 then return; end if;

  for change in select * from (values
    ($old$    select c.*,regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') grade$old$,
     $new$    select c.*,d.id device_id,regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') grade$new$),
    ($old$  ), attributed as (
    select g.job_id,g.grade,
      case when g.frame and p.employee_id is null and p.employee_name is null then 'unrecorded:b_dept'
        else coalesce(p.employee_id::text,'legacy:'||greenloop_private.ed_key(p.employee_name),'unrecorded') end employee_key,
      case when g.frame and p.employee_id is null and p.employee_name is null then 'B-Dept'
        else coalesce(r.full_name,p.employee_name,'Technician not recorded') end name
    from graded g
    left join lateral greenloop_private.technician_work_employee(g.job_id,g.step_id,g.completed_at) p on true
    left join public.technician_roster r on r.id=p.employee_id$old$,
     $new$  ), attributed as materialized (
    select g.job_id,g.device_id,g.grade,'department:b_dept' employee_key,'B-Dept' name
    from graded g where g.frame /* technician-stage-credit-399 */
    union all
    select g.job_id,g.device_id,g.grade,
      coalesce(p.employee_id::text,'legacy:'||greenloop_private.ed_key(p.employee_name),'unrecorded'),
      coalesce(r.full_name,p.employee_name,'Technician not recorded')
    from graded g
    left join lateral greenloop_private.technician_work_employee(g.job_id,g.step_id,g.completed_at) p on true
    left join public.technician_roster r on r.id=p.employee_id
    where not g.frame$new$),
    ($old$'total',count(*),'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),$old$,
     $new$'total',count(*),'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),
    'unique_phones',(select count(distinct device_id) from attributed),$new$)
  ) edits(before_text,after_text) loop
    change.before_text:=replace(change.before_text,chr(13),'');
    change.after_text:=replace(change.after_text,chr(13),'');
    if cardinality(string_to_array(ddl,change.before_text)) is distinct from 2 then
      raise exception 'Technician Grade Report source differs near %. No changes installed.',left(change.before_text,85);
    end if;
    ddl:=replace(ddl,change.before_text,change.after_text);
  end loop;
  execute ddl;
  update greenloop_private.technician_grade_report_installation
  set hash=md5(pg_get_functiondef(sig))
  where identity='public.get_technician_grade_report_v1(date,date,integer)';
end
$install$;

create or replace function public.get_technician_stage_credit_version()
returns text language sql stable security definer set search_path=pg_catalog as $version$
  select case when public.get_technician_grade_report_version()='20261204-technician-grade-report-1'
    and position('technician-stage-credit-399' in pg_get_functiondef('public.get_technician_grade_report_v1(date,date,integer)'::regprocedure))>0
  then '20261204-technician-stage-credit-1' end
$version$;
revoke all on function public.get_technician_stage_credit_version() from public,anon,authenticated;
grant execute on function public.get_technician_stage_credit_version() to anon,authenticated;

do $verify$
begin
  if public.get_technician_stage_credit_version() is distinct from '20261204-technician-stage-credit-1' then
    raise exception 'Technician stage credit verification failed.';
  end if;
end
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_technician_stage_credit_version() as installed_technician_stage_credit_version;
