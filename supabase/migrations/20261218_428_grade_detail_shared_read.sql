-- Read the canonical grade rows once per detail request, while keeping the
-- same report totals, row ordering, snapshot hashes, and access checks.
begin;
set local lock_timeout = '2s';

do $install$
declare
  report constant regprocedure := 'greenloop_private.sga_report(jsonb,boolean,text)';
  detail constant regprocedure := 'greenloop_private.sga_phone_details(jsonb,text,integer,text,text)';
  summary_api constant regprocedure := 'public.get_stock_grade_analysis_v1(jsonb)';
  summary_impl regprocedure;
  core regprocedure := to_regprocedure('greenloop_private.sga_report_data(jsonb,boolean,text,boolean)');
  report_ddl text := replace(pg_get_functiondef(report),chr(13),'');
  detail_ddl text := replace(pg_get_functiondef(detail),chr(13),'');
  summary_ddl text := pg_get_functiondef(summary_api);
  body text;
  routine regprocedure;
  signature text;
  receipt record;
  previous_hash text;
  current_hash text;
  before_versions text[];
  after_versions text[];
  old_defs jsonb := '{}';
  old_text text;
  new_text text;
begin
  select array[public.get_stock_grade_analysis_all_version_v2(), public.get_stock_grade_return_percent_version()]
    into before_versions;

  if before_versions is distinct from array['20261123-stock-grade-analysis-all-2','20261128-stock-grade-return-percent-1'] then
    raise exception 'Stock Grade Analysis installation needs review.';
  end if;

  if core is not null then
    if strpos(report_ddl, 'sga_report_data(f,download,expected,false)') = 0
       or strpos(detail_ddl, 'sga_report_data(f,false,null,true)') = 0
       or not exists (select 1 from greenloop_private.stock_grade_all_scope_installation
          where identity='greenloop_private.sga_report_data(jsonb,boolean,text,boolean)'
            and hash=md5(pg_get_functiondef(core)))
       or has_function_privilege('anon',core,'EXECUTE')
       or has_function_privilege('authenticated',core,'EXECUTE') then
      raise exception 'Existing shared grade reader could not be verified.';
    end if;
    return;
  end if;

  -- Resolve and verify the existing public reader before reusing its exact
  -- office, report section and filter checks inside the detail reader.
  select to_regprocedure(implementation) into strict summary_impl
    from greenloop_private.office_routines where to_regprocedure(identity)=summary_api
      and wrapped_hash=md5(summary_ddl)
      and original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)));
  if regexp_replace((select prosrc from pg_proc where oid=summary_impl),'\s+','','g')
      <> $shape$beginperformgreenloop_private.sga_access(coalesce(p_filters,'{}'),false);returngreenloop_private.sga_report(coalesce(p_filters,'{}'),false,null);end;$shape$
     or strpos(summary_ddl,'greenloop_private.require_office_network()')=0
     or strpos(summary_ddl,$shape$greenloop_private.rp_require('stock_grade_analysis')$shape$)=0 then
    raise exception 'Public Stock Grade Analysis access checks have changed.';
  end if;

  foreach routine in array array[
    report,detail,
    'public.get_stock_grade_analysis_all_version_v2()'::regprocedure,
    'public.get_stock_grade_return_percent_version()'::regprocedure
  ] loop
    old_defs := old_defs || jsonb_build_object(routine::text,md5(pg_get_functiondef(routine)));
  end loop;

  body := report_ddl;
  for old_text,new_text in select * from (values
    ('FUNCTION greenloop_private.sga_report(f jsonb, download boolean, expected text)',
     'FUNCTION greenloop_private.sga_report_data(f jsonb, download boolean, expected text, include_phone_rows boolean)'),
    ('phone_snapshot text;', 'phone_snapshot text; phone_rows jsonb;'),
    ($old$coalesce((select md5(jsonb_agg(to_jsonb(p) order by batch_id,device_id)::text) from p),md5('[]'))$old$,
     $new$coalesce((select jsonb_agg(to_jsonb(p) order by batch_id,device_id) from p),'[]'::jsonb)$new$),
    ('into rows,totals,other,phone_snapshot from groups total where total.is_total=1;',
     'into rows,totals,other,phone_rows from groups total where total.is_total=1; phone_snapshot := md5(phone_rows::text);'),
    ($old$'generated_at',now());$old$,
     $new$'generated_at',now()) || case when include_phone_rows then jsonb_build_object('internal_phone_rows',phone_rows) else '{}'::jsonb end;$new$)
  ) x(old_text,new_text) loop
    if cardinality(string_to_array(body,old_text))<>2 then
      raise exception 'Grade report fragment changed: %',left(old_text,85);
    end if;
    body := replace(body,old_text,new_text);
  end loop;
  execute body;
  core := 'greenloop_private.sga_report_data(jsonb,boolean,text,boolean)'::regprocedure;
  revoke all on function greenloop_private.sga_report_data(jsonb,boolean,text,boolean) from public,anon,authenticated;

  create or replace function greenloop_private.sga_report(f jsonb,download boolean,expected text)
  returns jsonb language sql stable security definer set search_path=pg_catalog,public
  as $body$select greenloop_private.sga_report_data(f,download,expected,false)$body$;

  body := detail_ddl;
  for old_text,new_text in select * from (values
    ($old$summary:=public.get_stock_grade_analysis_v1(coalesce(f,'{}'));$old$,
     $new$perform greenloop_private.rp_require('stock_grade_analysis');
 perform greenloop_private.sga_access(coalesce(f,'{}'),false);
 summary:=greenloop_private.sga_report_data(f,false,null,true);$new$),
    ('from greenloop_private.sgc_rows(f)p where',
     $new$from jsonb_to_recordset(summary->'internal_phone_rows') as p(
    batch_id uuid, device_id uuid, model text, grade text, qc_pending boolean, glass boolean,
    polish boolean, returned boolean, job_id uuid, qc_waiting boolean, grade_missing boolean,
    qc_record_missing boolean, grade_source text, grade_issue text
  ) where$new$)
  ) x(old_text,new_text) loop
    if cardinality(string_to_array(body,old_text))<>2 then
      raise exception 'Grade detail fragment changed: %',left(old_text,85);
    end if;
    body := replace(body,old_text,new_text);
  end loop;
  execute body;

  foreach routine in array array[
    'public.get_stock_grade_analysis_all_version_v2()'::regprocedure,
    'public.get_stock_grade_return_percent_version()'::regprocedure
  ] loop
    body := pg_get_functiondef(routine);
    old_text := $old$pg_get_functiondef('greenloop_private.sga_report(jsonb,boolean,text)'::regprocedure)$old$;
    if cardinality(string_to_array(body,old_text))<>2 then
      raise exception 'Stock Grade version check has changed.';
    end if;
    body := replace(body,old_text,$new$pg_get_functiondef('greenloop_private.sga_report_data(jsonb,boolean,text,boolean)'::regprocedure)$new$);
    if routine='public.get_stock_grade_analysis_all_version_v2()'::regprocedure then
      if cardinality(string_to_array(body,'count(*)=4'))<>2 then
        raise exception 'Stock Grade receipt count has changed.';
      end if;
      body := replace(body,'count(*)=4','count(*)=5');
    end if;
    execute body;
  end loop;

  for signature,previous_hash in select key,value from jsonb_each_text(old_defs) loop
    routine := signature::regprocedure;
    current_hash := md5(pg_get_functiondef(routine));
    for receipt in select c.table_name,c.column_name hash_column,i.column_name identity_column
      from information_schema.columns c join information_schema.columns i using(table_schema,table_name)
      where c.table_schema='greenloop_private' and c.table_name like '%installation'
        and c.column_name in ('hash','before_hash','definition_hash') and c.data_type='text'
        and i.column_name in ('identity','object_identity','function_identity') and i.data_type='text'
    loop
      execute format('update greenloop_private.%I set %I=$1 where to_regprocedure(%I)=$2 and %I=$3',
        receipt.table_name,receipt.hash_column,receipt.identity_column,receipt.hash_column)
        using current_hash,routine,previous_hash;
    end loop;
  end loop;
  insert into greenloop_private.stock_grade_all_scope_installation(identity,hash)
    values ('greenloop_private.sga_report_data(jsonb,boolean,text,boolean)',md5(pg_get_functiondef(core)));

  select array[public.get_stock_grade_analysis_all_version_v2(), public.get_stock_grade_return_percent_version()]
    into after_versions;
  if after_versions is distinct from before_versions then
    raise exception 'Stock Grade report changed its installation markers.';
  end if;
end;
$install$;
commit;
