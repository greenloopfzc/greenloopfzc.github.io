-- Grade breakdown for the same recorded completions used by Technician Work.
begin;
set local lock_timeout='5s';

do $preflight$
begin
  if public.get_technician_work_bdept_version() is distinct from '20261123-technician-work-bdept-1' then
    raise exception 'Install the verified Technician Work Report first.';
  end if;
end
$preflight$;

create or replace function public.get_technician_grade_report_v1(
  p_from date default null, p_to date default null, p_offset integer default 0
) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $report$
declare
  today date := (now() at time zone 'Asia/Dubai')::date;
  from_day date := coalesce(p_from,today);
  to_day date := coalesce(p_to,today);
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
begin
  perform greenloop_private.rp_require('technician_work');
  if (p_from is null)<>(p_to is null) or not isfinite(from_day) or not isfinite(to_day)
    or from_day>to_day or to_day>today or p_offset is null or p_offset<0 or mod(p_offset,50)<>0 then
    raise exception 'Choose a valid date range and report page.' using errcode='22023';
  end if;
  if from_day<>today or to_day<>today then
    perform greenloop_private.rp_require('technician_work','search');
  end if;
  from_at := from_day::timestamp at time zone 'Asia/Dubai';
  until_at := (to_day+1)::timestamp at time zone 'Asia/Dubai';

  with completions as materialized (
    select e.job_id,s.id step_id,e.created_at completed_at,false frame
    from public.device_events e
    join public.job_work_order_steps s on s.id=case
      when e.event_data->>'step_id'~*'^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
      then (e.event_data->>'step_id')::uuid end
    where e.event_type='laboratory_completed' and e.created_at>=from_at and e.created_at<until_at
    union
    select l.job_id,l.work_order_step_id,l.completed_at,false from public.laboratory_work_records l
    where l.completed_at>=from_at and l.completed_at<until_at
    union
    select g.job_id,g.work_order_step_id,g.completed_at,false from public.glass_work_records g
    where g.completed_at>=from_at and g.completed_at<until_at
    union
    select b.job_id,b.work_order_step_id,b.reviewed_at,true from public.frame_department_results b
    where b.result='pass' and b.reviewed_at>=from_at and b.reviewed_at<until_at
  ), graded as (
    select c.*,regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') grade
    from completions c
    join public.jobs j on j.id=c.job_id and j.deleted_at is null
    join public.devices d on d.id=j.device_id and d.deleted_at is null
    where regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') in ('B','D')
  ), attributed as (
    select g.job_id,g.grade,
      case when g.frame and p.employee_id is null and p.employee_name is null then 'unrecorded:b_dept'
        else coalesce(p.employee_id::text,'legacy:'||greenloop_private.ed_key(p.employee_name),'unrecorded') end employee_key,
      case when g.frame and p.employee_id is null and p.employee_name is null then 'B-Dept'
        else coalesce(r.full_name,p.employee_name,'Technician not recorded') end name
    from graded g
    left join lateral greenloop_private.technician_work_employee(g.job_id,g.step_id,g.completed_at) p on true
    left join public.technician_roster r on r.id=p.employee_id
  ), counts as materialized (
    select employee_key,min(name) name,
      count(distinct job_id) filter(where grade='B') grade_b,
      count(distinct job_id) filter(where grade='D') grade_d
    from attributed group by employee_key
  ), rows as (
    select *,grade_b+grade_d total from counts
    order by grade_b+grade_d desc,lower(name),employee_key
    limit 50 offset p_offset
  )
  select jsonb_build_object('from',from_day,'to',to_day,'offset',p_offset,
    'total',count(*),'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),
    'rows',coalesce((select jsonb_agg(to_jsonb(r) order by r.total desc,lower(r.name),r.employee_key) from rows r),'[]'))
  into result from counts;
  return result;
end
$report$;
revoke all on function public.get_technician_grade_report_v1(date,date,integer) from public,anon,authenticated;
grant execute on function public.get_technician_grade_report_v1(date,date,integer) to authenticated;

insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_technician_grade_report_v1','{"page":"reports","capability":"report_technician_work","read":true}'),
  ('get_technician_grade_report_version','{"read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation
set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
where identity='rules';

create table if not exists greenloop_private.technician_grade_report_installation(
  identity text primary key, hash text not null
);
alter table greenloop_private.technician_grade_report_installation enable row level security;
revoke all on greenloop_private.technician_grade_report_installation from public,anon,authenticated;
insert into greenloop_private.technician_grade_report_installation
select s,md5(pg_get_functiondef(s::regprocedure))
from (values ('public.get_technician_grade_report_v1(date,date,integer)')) a(s)
on conflict(identity) do update set hash=excluded.hash;

create or replace function public.get_technician_grade_report_version()
returns text language sql stable security definer set search_path=pg_catalog as $version$
  select case when public.get_technician_work_bdept_version()='20261123-technician-work-bdept-1'
    and exists(select 1 from greenloop_private.technician_grade_report_installation
      where identity='public.get_technician_grade_report_v1(date,date,integer)'
      and hash=md5(pg_get_functiondef(identity::regprocedure))
      and has_function_privilege('authenticated',identity,'EXECUTE')
      and not has_function_privilege('anon',identity,'EXECUTE'))
    and exists(select 1 from greenloop_private.capability_rpc_rules
      where rpc_name='get_technician_grade_report_v1'
      and rule='{"page":"reports","capability":"report_technician_work","read":true}')
  then '20261204-technician-grade-report-1' end
$version$;
revoke all on function public.get_technician_grade_report_version() from public,anon,authenticated;
grant execute on function public.get_technician_grade_report_version() to anon,authenticated;

do $verify$
begin
  if public.get_technician_grade_report_version() is distinct from '20261204-technician-grade-report-1' then
    raise exception 'Technician Grade Report verification failed.';
  end if;
end
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_technician_grade_report_version() as installed_technician_grade_report_version;
