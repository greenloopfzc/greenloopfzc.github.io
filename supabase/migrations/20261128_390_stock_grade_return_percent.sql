-- Keep historical quantities and calculate percentages from non-returned phones.
begin;

do $install$
declare
  report_routine constant regprocedure := 'greenloop_private.sga_report(jsonb,boolean,text)'::regprocedure;
  detail_routine constant regprocedure := 'greenloop_private.sga_phone_details(jsonb,text,integer,text,text)'::regprocedure;
  routine regprocedure;
  ddl text;
  before_hash text;
  after_hash text;
  first_pos integer;
  last_pos integer;
  receipt record;
begin
  if public.get_stock_grade_analysis_all_version_v2() is distinct from '20261123-stock-grade-analysis-all-2' then
    raise exception 'The current Stock Grade Analysis report could not be verified.';
  end if;
  foreach routine in array array[report_routine,detail_routine] loop
    ddl:=replace(pg_get_functiondef(routine),chr(13),'');
    before_hash:=md5(pg_get_functiondef(routine));
    if position('-- stock-grade-return-percent-390' in ddl)>0 then continue; end if;

    if routine=report_routine then
      first_pos:=strpos(ddl,'with p as materialized(select *from greenloop_private.sgc_rows(f)),groups as(');
      last_pos:=strpos(ddl,'into rows,totals,other,phone_snapshot from p;');
      if first_pos=0 or last_pos<=first_pos or strpos(ddl,'''returned_ungraded'',count(*)filter(where returned and grade is null)')=0 then
        raise exception 'The existing stock grade totals definition differs.';
      end if;
      ddl:=overlay(ddl placing $aggregate$
      -- stock-grade-return-percent-390
      with p as materialized(select * from greenloop_private.sgc_rows(f)), groups as (
        select model, grouping(model) is_total, count(*) qty,
          count(*) filter (where not qc_pending and grade='A') a,
          count(*) filter (where not qc_pending and grade='B') b,
          count(*) filter (where not qc_pending and grade='D') d,
          count(*) filter (where not qc_pending and grade not in ('A','B','D')) other,
          count(*) filter (where qc_pending) pending,
          count(*) filter (where glass) glass,
          count(*) filter (where polish) polish,
          count(*) filter (where returned) returned,
          count(*) filter (where qc_waiting) qc_waiting,
          count(*) filter (where grade_missing) grade_missing,
          count(*) filter (where qc_record_missing) qc_record_missing,
          count(*) filter (where saved_grade_used) saved_grade_used,
          count(*) filter (where returned and grade is null) returned_ungraded,
          jsonb_build_object(
            'qty', count(*) filter (where not returned),
            'a', count(*) filter (where not returned and not qc_pending and grade='A'),
            'b', count(*) filter (where not returned and not qc_pending and grade='B'),
            'd', count(*) filter (where not returned and not qc_pending and grade='D'),
            'other', count(*) filter (where not returned and not qc_pending and grade not in ('A','B','D')),
            'pending', count(*) filter (where qc_pending and not returned),
            'glass', count(*) filter (where glass and not returned),
            'polish', count(*) filter (where polish and not returned),
            'qc_waiting', count(*) filter (where qc_waiting and not returned),
            'grade_missing', count(*) filter (where grade_missing and not returned),
            'qc_record_missing', count(*) filter (where qc_record_missing and not returned)
          ) eligible_counts
        from p group by grouping sets ((model),())
      )
      select coalesce((select jsonb_agg(to_jsonb(m)-'is_total' order by model) from groups m where m.is_total=0),'[]'),
        to_jsonb(total)-array['is_total','model'],
        coalesce((select jsonb_agg(to_jsonb(x) order by grade) from (
          select grade,count(*) qty from p where not qc_pending and grade not in ('A','B','D') group by grade
        ) x),'[]'),
        coalesce((select md5(jsonb_agg(to_jsonb(p) order by batch_id,device_id)::text) from p),md5('[]'))
      into rows,totals,other,phone_snapshot from groups total where total.is_total=1;$aggregate$
        from first_pos for last_pos-first_pos+length('into rows,totals,other,phone_snapshot from p;'));
    else
      if strpos(ddl,'declare summary jsonb;allrows jsonb;token text;expected_count integer;begin')=0
        or strpos(ddl,'if metric is null or metric<>all(array[')=0
        or strpos(ddl,'expected_count:=(summary->''totals''->>metric)::integer;')=0
        or strpos(ddl,'from greenloop_private.sgc_rows(f)p where case metric when')=0 then
        raise exception 'The existing stock grade phone details definition differs.';
      end if;
      ddl:=replace(ddl,'declare summary jsonb;allrows jsonb;token text;expected_count integer;begin',$new$
declare
 summary jsonb; allrows jsonb; token text; expected_count integer;
 -- stock-grade-return-percent-390
 eligible_only boolean := left(metric,9)='eligible_';
 base_metric text := case when eligible_only then substr(metric,10) else metric end;
begin$new$);
      ddl:=replace(ddl,'if metric is null or metric<>all(array[','if base_metric is null or (eligible_only and base_metric=''returned'') or base_metric<>all(array[');
      ddl:=replace(ddl,'expected_count:=(summary->''totals''->>metric)::integer;',
        'expected_count:=((case when eligible_only then summary->''totals''->''eligible_counts'' else summary->''totals'' end)->>base_metric)::integer;');
      ddl:=replace(ddl,'from greenloop_private.sgc_rows(f)p where case metric when',
        'from greenloop_private.sgc_rows(f)p where (not eligible_only or not p.returned) and case base_metric when');
    end if;

    execute ddl;
    after_hash:=md5(pg_get_functiondef(routine));
    for receipt in
      select c.table_name,c.column_name hash_column,i.column_name identity_column
      from information_schema.columns c join information_schema.columns i using(table_schema,table_name)
      where c.table_schema='greenloop_private' and c.table_name like '%installation'
        and c.column_name in ('hash','before_hash','definition_hash') and c.data_type='text'
        and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
    loop
      execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
        receipt.table_name,receipt.hash_column,receipt.identity_column,receipt.hash_column)
        using after_hash,routine,before_hash;
    end loop;
    update greenloop_private.office_routines set original_hash=after_hash
      where to_regprocedure(implementation)=routine and original_hash=before_hash;
    update greenloop_private.capability_routines set original_hash=after_hash
      where to_regprocedure(implementation)=routine and original_hash=before_hash;
  end loop;
end;
$install$;

create or replace function public.get_stock_grade_return_percent_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when public.get_stock_grade_analysis_all_version_v2()='20261123-stock-grade-analysis-all-2'
    and position('-- stock-grade-return-percent-390' in pg_get_functiondef('greenloop_private.sga_report(jsonb,boolean,text)'::regprocedure))>0
    and position('-- stock-grade-return-percent-390' in pg_get_functiondef('greenloop_private.sga_phone_details(jsonb,text,integer,text,text)'::regprocedure))>0
    then '20261128-stock-grade-return-percent-1' end;
$version$;
revoke all on function public.get_stock_grade_return_percent_version() from public,anon,authenticated;
grant execute on function public.get_stock_grade_return_percent_version() to anon,authenticated;

do $verify$
begin
  if public.get_stock_grade_return_percent_version() is distinct from '20261128-stock-grade-return-percent-1' then
    raise exception 'The stock grade percentage update did not verify.';
  end if;
end;
$verify$;

notify pgrst,'reload schema';
commit;
select public.get_stock_grade_return_percent_version() as installed_stock_grade_return_percent_version;
