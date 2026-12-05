begin;
set local lock_timeout = '5s';

do $preflight$
begin
  if public.get_technician_stage_credit_version() is distinct from '20261204-technician-stage-credit-1' then
    raise exception 'Install the verified Technician Stage Credit update first.';
  end if;
end;
$preflight$;

create or replace function public.get_technician_grade_report_v2(
  p_from date, p_to date, p_offset integer default 0, p_sort text default 'total',
  p_desc boolean default true, p_export boolean default false, p_expected text default null,
  p_grade text default null, p_employee_key text default null
)
returns jsonb language plpgsql stable security definer
set search_path = pg_catalog, public
as $report$
declare
  today date := (now() at time zone 'Asia/Dubai')::date;
  from_at timestamptz;
  until_at timestamptz;
  result jsonb;
begin
  perform greenloop_private.rp_require('technician_work');
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
    or p_from > p_to or p_to > today or p_offset is null or p_offset < 0 or mod(p_offset,50) <> 0
    or p_sort is null or p_sort not in ('name','grade_b','grade_d','total','avg_b','avg_d')
    or p_desc is null or p_export is null or (p_export and (p_offset <> 0 or p_grade is not null))
    or (p_expected is not null and p_expected !~ '^[a-f0-9]{32}$')
    or ((p_export or p_grade is not null) and p_expected is null)
    or (p_grade is not null and p_grade not in ('B','D','all'))
    or (p_employee_key is not null and (p_grade is null or length(p_employee_key) not between 1 and 200)) then
    raise exception 'Choose a valid date range and report selection.' using errcode = '22023';
  end if;
  if p_from <> today or p_to <> today then
    perform greenloop_private.rp_require('technician_work','search');
  end if;
  if p_sort <> 'total' or not p_desc then
    perform greenloop_private.rp_require('technician_work','sort');
  end if;
  if p_export then
    perform greenloop_private.rp_require('technician_work','download');
  end if;
  from_at := p_from::timestamp at time zone 'Asia/Dubai';
  until_at := (p_to + 1)::timestamp at time zone 'Asia/Dubai';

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
    select c.*,d.id device_id,regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') grade
    from completions c
    join public.jobs j on j.id=c.job_id and j.deleted_at is null
    join public.devices d on d.id=j.device_id and d.deleted_at is null
    where regexp_replace(upper(btrim(d.gc_grade)),'^GRADE\s+','') in ('B','D')
  ), attributed as (
    select g.job_id,g.device_id,g.grade,g.completed_at,'department:b_dept' employee_key,'B-Dept' name
    from graded g where g.frame
    union all
    select g.job_id,g.device_id,g.grade,g.completed_at,
      coalesce(p.employee_id::text,'legacy:'||greenloop_private.ed_key(p.employee_name),'unrecorded'),
      coalesce(r.full_name,p.employee_name,'Technician not recorded')
    from graded g
    left join lateral greenloop_private.technician_work_employee(g.job_id,g.step_id,g.completed_at) p on true
    left join public.technician_roster r on r.id=p.employee_id
    where not g.frame
  ), credits as materialized (
    select job_id,device_id,grade,employee_key,min(name) name,max(completed_at) completed_at
    from attributed
    group by job_id,device_id,grade,employee_key
  ), counts as materialized (
    select employee_key,min(name) name,count(*) filter (where grade='B') grade_b,
      count(*) filter (where grade='D') grade_d,count(*) total
    from credits group by employee_key
  ), ordered_counts as (
    select *,row_number() over (order by
      case when p_sort='name' and not p_desc then lower(name) end asc,
      case when p_sort='name' and p_desc then lower(name) end desc,
      case when not p_desc then case p_sort when 'grade_b' then grade_b when 'avg_b' then grade_b
        when 'grade_d' then grade_d when 'avg_d' then grade_d when 'total' then total end end asc,
      case when p_desc then case p_sort when 'grade_b' then grade_b when 'avg_b' then grade_b
        when 'grade_d' then grade_d when 'avg_d' then grade_d when 'total' then total end end desc,
      lower(name),employee_key) position
    from counts where p_grade is null
  ), report_page as (
    select * from ordered_counts order by position offset p_offset limit (case when not p_export then 50 end)
  ), selected_credits as materialized (
    select * from credits where p_grade is not null and (p_grade='all' or grade=p_grade)
      and (p_employee_key is null or employee_key=p_employee_key)
  ), detail_page as (
    select * from selected_credits order by completed_at desc,job_id,employee_key offset p_offset limit 50
  )
  select jsonb_build_object(
    'from',p_from,'to',p_to,'offset',p_offset,'days',p_to-p_from+1,
    'sort',p_sort,'desc',p_desc,'export',p_export,'grade',p_grade,'employee_key',p_employee_key,
    'snapshot',(select md5(coalesce(string_agg(
      md5(jsonb_build_array(employee_key,job_id,device_id,grade,completed_at,name)::text),''
      order by employee_key,job_id,grade),'')) from credits),
    'total',case when p_grade is null then count(*) else (select count(*) from selected_credits) end,
    'grade_b',coalesce(sum(grade_b),0),'grade_d',coalesce(sum(grade_d),0),
    'unique_phones',(select count(distinct device_id) from credits),
    'rows',case when p_grade is null then coalesce((select jsonb_agg(to_jsonb(r)-'position' order by position) from report_page r),'[]')
      else coalesce((select jsonb_agg(jsonb_build_object(
        'name',p.name,'grade',p.grade,'model',d.model,'completed_at',p.completed_at,
        'identifier',coalesce(nullif(btrim(d.imei_1),''),nullif(btrim(d.serial_number),''),d.device_number)
      ) order by p.completed_at desc,p.job_id,p.employee_key)
      from detail_page p join public.devices d on d.id=p.device_id),'[]') end
  )
  into result from counts;
  if p_expected is not null and result->>'snapshot' <> p_expected then
    raise exception 'The grade report changed. Refresh it and try again.' using errcode = '40001';
  end if;
  return result;
end;
$report$;

revoke all on function public.get_technician_grade_report_v2(date,date,integer,text,boolean,boolean,text,text,text) from public,anon,authenticated;
grant execute on function public.get_technician_grade_report_v2(date,date,integer,text,boolean,boolean,text,text,text) to authenticated;
insert into greenloop_private.capability_rpc_rules(rpc_name,rule) values
  ('get_technician_grade_report_v2','{"page":"reports","capability":"report_technician_work","read":true}')
on conflict(rpc_name) do update set rule=excluded.rule;
update greenloop_private.page_capability_installation
set hash=(select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
where identity='rules';

create or replace function public.get_technician_grade_controls_version()
returns text language sql stable security definer set search_path=pg_catalog as $version$
  select case when public.get_technician_stage_credit_version()='20261204-technician-stage-credit-1'
    and to_regprocedure('public.get_technician_grade_report_v2(date,date,integer,text,boolean,boolean,text,text,text)') is not null
  then '20261205-technician-grade-controls-1' end
$version$;
revoke all on function public.get_technician_grade_controls_version() from public,anon,authenticated;
grant execute on function public.get_technician_grade_controls_version() to anon,authenticated;

notify pgrst,'reload schema';
commit;
select public.get_technician_grade_controls_version() as installed_technician_grade_controls_version;
