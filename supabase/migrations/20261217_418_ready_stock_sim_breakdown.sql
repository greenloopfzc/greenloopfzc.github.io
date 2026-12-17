-- Use the saved SIM-variant evidence for Ready Stock model counts and phone details.
begin;
set local lock_timeout = '5s';

create or replace function greenloop_private.ready_stock_sim_type(
  p_brand text, p_platform text, p_model text, p_region text
)
returns text language sql stable set search_path = pg_catalog as $type$
  select case greenloop_private.esim_stock_class(p_brand,p_platform,p_model,p_region)
    when 'esim_only_by_a_number' then 'esim'
    when 'esim_only_by_model' then 'esim'
    when 'likely_esim_only_by_region' then 'esim'
    when 'physical_sim_variant' then 'physical'
    else 'check' end;
$type$;
revoke all on function greenloop_private.ready_stock_sim_type(text,text,text,text) from public,anon,authenticated;

do $install$
declare
  model_reader constant regprocedure := 'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)'::regprocedure;
  color_reader constant regprocedure := 'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)'::regprocedure;
  model_api constant regprocedure := 'public.get_ready_stock_models_v1(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)'::regprocedure;
  color_api constant regprocedure := 'public.get_ready_stock_color_groups_v1(text,date,jsonb,date,date,jsonb,integer,integer,boolean)'::regprocedure;
  reader regprocedure;
  definition text;
  prior_hash text;
  next_hash text;
  installation_table regclass;
  entry record;
  edit record;
  sealed boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.ready_stock_sim_breakdown_418',0));
  if public.get_ready_esim_summary_version() is distinct from '20261216-ready-esim-summary-2'
    or public.get_ready_stock_color_groups_version() is distinct from '20261112-ready-stock-color-1' then
    raise exception 'Verified Ready Stock eSIM Model Summary and Color Groups are required.';
  end if;

  for entry in select * from (values
    (model_reader,model_api,'greenloop_private.ready_models_installation'::regclass),
    (color_reader,color_api,'greenloop_private.ready_color_installation'::regclass)
  ) as readers(reader_id,api_id,seal_table) loop
    reader := entry.reader_id;
    installation_table := entry.seal_table;
    prior_hash := md5(pg_get_functiondef(reader));
    execute format('select exists(select 1 from %s where to_regprocedure(identity)=$1 and hash=$2)', installation_table)
      into sealed using reader,prior_hash;
    if not sealed or not exists (
      select 1 from greenloop_private.office_routines
      where to_regprocedure(identity)=entry.api_id and to_regprocedure(implementation)=reader
        and original_hash=prior_hash and wrapped_hash=md5(pg_get_functiondef(entry.api_id))
    ) then
      raise exception 'The installed Ready Stock reader could not be verified: %', reader;
    end if;

    definition := replace(pg_get_functiondef(reader),chr(13),'');
    if strpos(definition,'-- ready-stock-sim-breakdown-418') > 0 then continue; end if;
    for edit in select * from (values
      (model_reader,
       $old$elsif\s+jsonb_typeof\(p_cell\)\s*is\s+distinct\s+from\s+'object'$old$,
       $new$elsif jsonb_typeof(p_cell)='object' and p_cell?'sim_type' then
   if p_mode not in ('current','current_esim')
     or jsonb_typeof(p_cell->'sim_type') is distinct from 'string'
     or p_cell->>'sim_type' not in ('all','esim','physical','check')
     or (p_cell-'sim_type'-'storage_gb')<>'{}'::jsonb
     or (p_cell?'storage_gb' and jsonb_typeof(p_cell->'storage_gb') not in ('number','null')) then
    raise exception 'Choose a valid Ready Stock SIM quantity.' using errcode='22023';
   end if;
  elsif jsonb_typeof(p_cell) is distinct from 'object'$new$),
      (model_reader,
       $old$case\s+when\s+p_mode\s+in\s*\('current','current_esim'\)\s+then\s+greenloop_private\.esim_stock_class\(d.brand,d.device_platform::text,d.model,d.specification_region\)\s+in\s*\('esim_only_by_a_number','esim_only_by_model','likely_esim_only_by_region'\)\s+else\s+false\s+end\s+esim_only,$old$,
       $new$-- ready-stock-sim-breakdown-418
   sim.kind sim_type,coalesce(sim.kind='esim',false) esim_only,$new$),
      (model_reader,
       $old$from\s+facts\s+f\s+join\s+public\.devices\s+d\s+on\s+d.id=f.device_id\s+join\s+public\.jobs$old$,
       $new$from facts f join public.devices d on d.id=f.device_id
  left join lateral (
    select greenloop_private.ready_stock_sim_type(d.brand,d.device_platform::text,d.model,d.specification_region) kind
    where p_mode in ('current','current_esim') offset 0
  ) sim on true
  join public.jobs$new$),
      (model_reader,
       $old$count\(\*\)quantity\s+from\s+base\s+group\s+by\s+r->>'model_key'$old$,
       $new$count(*) quantity,
  jsonb_build_object(
    'esim',count(*) filter(where r->>'sim_type'='esim'),
    'physical',count(*) filter(where r->>'sim_type'='physical'),
    'check',count(*) filter(where r->>'sim_type'='check')) sim_counts
  from base group by r->>'model_key'$new$),
      (model_reader,
       $old$count\(\*\)\s+filter\s+\(where\s+r\s+@>\s+'{"esim_only":true}'\)\s+esim_quantity$old$,
       $new$count(*) filter (where r @> '{"esim_only":true}') esim_quantity,
   jsonb_build_object(
     'esim',count(*) filter(where r->>'sim_type'='esim'),
     'physical',count(*) filter(where r->>'sim_type'='physical'),
     'check',count(*) filter(where r->>'sim_type'='check')) sim_counts$new$),
      (model_reader,
       $old$else\s+r->>'grade_key'=p_cell->>'grade_key'\s+end$old$,
       $new$when p_cell?'sim_type' then p_cell->>'sim_type'='all' or r->>'sim_type'=p_cell->>'sim_type'
              else r->>'grade_key'=p_cell->>'grade_key' end$new$),
      (model_reader,
       $old$'model_esim_total'\s*,\s*\(select\s+count\(\*\)\s+from\s+selected\s+where\s+r\s+@>\s+'{"esim_only":true}'\),\s*'total'$old$,
       $new$'model_esim_total',(select count(*) from selected where r @> '{"esim_only":true}'),
 'model_sim_counts',coalesce((select sim_counts from models where key=p_model),'{"esim":0,"physical":0,"check":0}'::jsonb),'total'$new$),
      (color_reader,
       $old$'imei',imei,'device_number',device_number,'model',model,'storage_gb',storage_gb,'color',actual_color$old$,
       $new$'imei',imei,'device_number',device_number,'model',model,'storage_gb',storage_gb,
  -- ready-stock-sim-breakdown-418
  'sim_type',case when p_mode='current' then (
    select greenloop_private.ready_stock_sim_type(d.brand,d.device_platform::text,d.model,d.specification_region)
    from public.devices d where d.id=phone_page.device_id
  ) end,'color',actual_color$new$)
    ) as edits(reader_id,pattern,replacement) where reader_id=reader loop
      if (select count(*) from regexp_matches(definition,edit.pattern,'g')) <> 1 then
        raise exception 'Ready Stock SIM breakdown could not match % at %',reader,left(edit.pattern,75);
      end if;
      definition := regexp_replace(definition,edit.pattern,edit.replacement);
    end loop;

    execute definition;
    next_hash := md5(pg_get_functiondef(reader));
    execute format('update %s set hash=$1 where to_regprocedure(identity)=$2 and hash=$3', installation_table)
      using next_hash,reader,prior_hash;
    update greenloop_private.office_routines set original_hash=next_hash
    where to_regprocedure(identity)=entry.api_id and to_regprocedure(implementation)=reader and original_hash=prior_hash;
  end loop;
end;
$install$;

create or replace function public.get_ready_stock_sim_breakdown_version()
returns text language sql stable security definer set search_path = pg_catalog as $version$
  select case when public.get_ready_esim_summary_version()='20261216-ready-esim-summary-2'
    and public.get_ready_stock_color_groups_version()='20261112-ready-stock-color-1'
    and not has_function_privilege('authenticated','greenloop_private.ready_stock_sim_type(text,text,text,text)','EXECUTE')
    and not has_function_privilege('anon','greenloop_private.ready_stock_sim_type(text,text,text,text)','EXECUTE')
    and exists (
      select 1 from greenloop_private.ready_models_installation
      where to_regprocedure(identity)='greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)'::regprocedure
        and strpos(pg_get_functiondef(to_regprocedure(identity)),'-- ready-stock-sim-breakdown-418') > 0
    )
    and exists (
      select 1 from greenloop_private.office_routines
      where to_regprocedure(implementation)='greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)'::regprocedure
        and original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)))
        and wrapped_hash=md5(pg_get_functiondef(to_regprocedure(identity)))
        and strpos(pg_get_functiondef(to_regprocedure(implementation)),'-- ready-stock-sim-breakdown-418') > 0
    )
  then '20261217-ready-stock-sim-breakdown-1' end;
$version$;
revoke all on function public.get_ready_stock_sim_breakdown_version() from public,anon,authenticated;
grant execute on function public.get_ready_stock_sim_breakdown_version() to anon,authenticated;

do $verify$
begin
  if public.get_ready_stock_sim_breakdown_version() is distinct from '20261217-ready-stock-sim-breakdown-1' then
    raise exception 'Ready Stock SIM breakdown installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_ready_stock_sim_breakdown_version() as installed_ready_stock_sim_breakdown_version;
