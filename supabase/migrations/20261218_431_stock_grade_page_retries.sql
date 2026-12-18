-- A stale review is an application conflict, not a serialization failure.
-- Build only the requested 50-row JSON page while validating all matching rows.
begin;
set local lock_timeout = '2s';
do $install$
declare
  detail constant regprocedure := 'greenloop_private.sga_phone_details(jsonb,text,integer,text,text)';
  report constant regprocedure := 'greenloop_private.sga_report_data(jsonb,boolean,text,boolean)';
  api constant regprocedure := 'public.get_stock_grade_phone_details_v1(jsonb,text,integer,text,text)';
  routine regprocedure;
  previous_hash text;
  patched text;
  receipt record;
  analysis_version text := public.get_stock_grade_analysis_all_version_v2();
  percent_version text := public.get_stock_grade_return_percent_version();
  before_aggregate text := $old$)select coalesce(jsonb_agg(to_jsonb(x)order by x.model,x.imei,x.batch_id,x.device_id),'[]')into allrows from details x;$old$;
  after_aggregate text := $new$), ranked as (
    select row_number() over (order by x.model,x.imei,x.batch_id,x.device_id) as n,
           to_jsonb(x) as payload
    from details x
  )
  select count(*),
         md5(coalesce(string_agg(md5(payload::text),'' order by n),'')),
         coalesce(jsonb_agg(payload order by n) filter (
           where n>start_row and n<=start_row::bigint+50
         ),'[]'::jsonb)
  into matched_count, rows_hash, page_rows from ranked;$new$;
  old_text text;
  new_text text;
begin
  if analysis_version is distinct from '20261123-stock-grade-analysis-all-2'
     or percent_version is distinct from '20261128-stock-grade-return-percent-1'
     or not exists(select 1 from greenloop_private.grade_phone_details_installation
       where to_regprocedure(identity)=api and hash=md5(pg_get_functiondef(api)))
     or strpos(pg_get_functiondef(api),'pg_try_advisory_xact_lock(1131743568, 428)')=0
     or has_function_privilege('anon',api,'EXECUTE')
     or not has_function_privilege('authenticated',api,'EXECUTE') then
    raise exception 'Verified shared grade reader and pool safeguards are required.';
  end if;

  foreach routine in array array[detail,report,api] loop
    patched := replace(pg_get_functiondef(routine),chr(13),'');
    previous_hash := md5(pg_get_functiondef(routine));
    if routine=detail and strpos(patched,'into matched_count, rows_hash, page_rows from ranked;')=0 then
      if cardinality(string_to_array(patched,$c$errcode='40001'$c$))<>4 then
        raise exception 'Grade phone conflict checks have changed.';
      end if;
      for old_text,new_text in select * from (values
        ('allrows jsonb;', 'page_rows jsonb; matched_count bigint; rows_hash text;'),
        (before_aggregate,replace(after_aggregate,chr(13),'')),
        ('if jsonb_array_length(allrows)<>expected_count','if matched_count<>expected_count'),
        ($c$'rows',allrows$c$,$c$'rows_hash',rows_hash$c$),
        ($c$coalesce((select jsonb_agg(r order by n)from jsonb_array_elements(allrows)with ordinality a(r,n)where n>start_row and n<=start_row+50),'[]')$c$,'page_rows'),
        ($c$errcode='40001'$c$,$c$errcode='PT409'$c$)
      ) x(old_text,new_text) loop
        if (old_text=$c$errcode='40001'$c$ and cardinality(string_to_array(patched,old_text))<>4)
           or (old_text<>$c$errcode='40001'$c$ and cardinality(string_to_array(patched,old_text))<>2) then
          raise exception 'Grade detail code has changed: %',left(old_text,70);
        end if;
        patched:=replace(patched,old_text,new_text);
      end loop;
      execute patched;
    elsif routine=report and strpos(patched,$c$errcode='PT409'$c$)=0 then
      if cardinality(string_to_array(patched,$c$errcode='40001'$c$))<>2
        or strpos(patched,'The stock analysis changed. Refresh it before creating the PDF.')=0 then
        raise exception 'Grade export conflict check has changed.';
      end if;
      execute replace(patched,$c$errcode='40001'$c$,$c$errcode='PT409'$c$);
    elsif routine=api then
      alter function public.get_stock_grade_phone_details_v1(jsonb,text,integer,text,text)
        set statement_timeout='15s';
    end if;

    if previous_hash=md5(pg_get_functiondef(routine)) then continue; end if;
    for receipt in select c.table_name,c.column_name hash_column,i.column_name identity_column
      from information_schema.columns c join information_schema.columns i using(table_schema,table_name)
      where c.table_schema='greenloop_private' and c.table_name like '%installation'
        and c.column_name in ('hash','before_hash','definition_hash') and c.data_type='text'
        and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
    loop
      execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
        receipt.table_name,receipt.hash_column,receipt.identity_column,receipt.hash_column)
        using md5(pg_get_functiondef(routine)),routine,previous_hash;
    end loop;
  end loop;

  if public.get_stock_grade_analysis_all_version_v2() is distinct from analysis_version
     or public.get_stock_grade_return_percent_version() is distinct from percent_version
     or strpos(pg_get_functiondef(detail),$c$errcode='40001'$c$)>0 then
    raise exception 'Grade page changes could not be verified.';
  end if;
end;
$install$;
notify pgrst,'reload schema';
commit;
