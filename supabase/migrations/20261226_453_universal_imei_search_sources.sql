-- Read each universal search source independently. Apply after SQL452.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.universal_imei_search.453',0));
  if to_regprocedure('public.get_universal_imei_search_version()') is null then
    raise exception 'Install Universal IMEI Search SQL452 before this update.';
  end if;
  if coalesce(public.get_universal_imei_search_version(),'') not in
    ('20261226-universal-imei-search-2','20261226-universal-imei-search-3') then
    raise exception 'The installed Universal IMEI Search could not be verified.';
  end if;
end;
$preflight$;

-- An independent statement per source keeps a broad workflow lookup off
-- the critical path for box, stock and phone suggestions.
create or replace function greenloop_private.uis_source(p_source text,names boolean,patterns text[])
returns table(kind text, key text, caption text, detail text, target jsonb, fields jsonb)
language plpgsql stable set search_path=pg_catalog,public as $fn$
begin
  case p_source
    when 'phone' then return query
    with mapping as materialized (
      select * from greenloop_private.uis_receipts(names)
    ), latest_job as materialized (
      select distinct on(j.device_id) j.device_id,j.job_number,j.receiving_batch_id,j.customer_id,j.supplier_id
      from public.jobs j where j.deleted_at is null order by j.device_id,j.created_at desc nulls last,j.id desc
    )
      select 'device' kind,d.id::text key,coalesce(nullif(d.imei_1::text,''),nullif(d.serial_number,''),d.device_number) caption,
        concat_ws(' · ',concat_ws(' ',d.brand,d.model,case when d.storage_gb is not null then d.storage_gb||' GB' end,d.color),
          greenloop_private.uis_stage(d.current_status::text),r.batch_label) detail,
        jsonb_build_object('imei_1',d.imei_1,'serial_number',d.serial_number,'device_number',d.device_number) target,
        jsonb_build_object('IMEI',d.imei_1,'IMEI 2',d.imei_2,'Serial number',d.serial_number,'Device number',d.device_number,
          'Job number',j.job_number,'Model / GB',concat_ws(' ',d.brand,d.model,d.storage_gb,d.color),'Brand',d.brand,'Model',d.model,
          'Storage',d.storage_gb,'Color',d.color,'Region',d.specification_region,
          'Current stage',greenloop_private.uis_stage(d.current_status::text),'Invoice',r.invoice_number,'Batch',r.batch_label,
          'Supplier code',coalesce(r.supplier_label,s.supplier_code),'Supplier',coalesce(r.safe_name,case when names then s.company_name end),
          'Customer code',c.customer_code,
          'Customer',case when names then c.company_name end,'Record type','Phone IMEI Device') fields
      from public.devices d left join latest_job j on j.device_id=d.id
      left join mapping r on r.batch_id=j.receiving_batch_id left join public.customers c on c.id=j.customer_id
      left join public.suppliers s on r.batch_id is null and s.id=j.supplier_id
      where d.deleted_at is null
        and greenloop_private.uis_normalize(concat_ws(' ',d.imei_1,d.imei_2,d.serial_number,d.device_number,
          j.job_number,d.brand,d.model,d.storage_gb,d.color,d.specification_region,
          greenloop_private.uis_stage(d.current_status::text),r.invoice_number,r.batch_label,
          coalesce(r.supplier_label,s.supplier_code),coalesce(r.safe_name,case when names then s.company_name end),
          c.customer_code,case when names then c.company_name end,'Phone IMEI Device')) like all(patterns);
    when 'stock' then return query
    with mapping as materialized (select * from greenloop_private.uis_receipts(names))
      select 'receipt',r.batch_id::text,r.batch_label,concat_ws(' · ',r.invoice_number,r.supplier_label,r.safe_name),
        jsonb_build_object('invoice_number',r.invoice_number),jsonb_build_object('Record type','Stock receipt batch invoice',
          'Batch',r.batch_label,'Invoice',r.invoice_number,'Supplier code',r.supplier_label,'Supplier',r.safe_name,
          'UAE receipt date',(r.received_at at time zone 'Asia/Dubai')::date)
      from mapping r where r.batch_id=r.root_id;
    when 'box' then return query
    with access as materialized (select public.get_my_page_capabilities_v1() caps),
    visible_states as (
      select state from access a cross join (values ('draft'),('accounts'),('recheck'),('exported'),('legacy')) states(state)
      where a.caps->'export_boxes'?'view'
        or state='accounts' and a.caps->'accounts'?'view'
        or state in ('exported','legacy') and (a.caps->'stock_exported'?'view'
          or a.caps->'reports'?&array['view','report_export_boxes'])
    )
      select 'box',b.id::text,b.box_number,concat_ws(' · ',initcap(w.state::text),w.customer_code,case when names then w.customer_name end),
        jsonb_build_object('box_number',b.box_number,'state',w.state,'first_verified_at',w.first_verified_at,'saved_at',w.saved_at),
        jsonb_build_object('Box number',b.box_number,'Status',case when w.state in ('exported','legacy') then 'Exported' else w.state::text end,
          'Customer code',w.customer_code,'Customer',case when names then w.customer_name end,
          'UAE export date',(w.first_verified_at at time zone 'Asia/Dubai')::date,'Record type','Box')
      from visible_states s join greenloop_private.box_workflow w on w.state::text=s.state join public.export_boxes b on b.id=w.box_id
      where greenloop_private.uis_normalize(concat_ws(' ',b.box_number,w.state,
        case when w.state in ('exported','legacy') then 'Exported' end,w.customer_code,
        case when names then w.customer_name end,(w.first_verified_at at time zone 'Asia/Dubai')::date,'Box')) like all(patterns);
    when 'rma' then return query
      select r.kind,r.id::text,r.caption,r.detail,jsonb_build_object('imei_1',r.imei),r.fields
      from greenloop_private.uis_rma(names) r;
    when 'work' then return query
    with work_groups as materialized (
      select f.kind,f.work_key,min(f.label) label,count(distinct f.device_id) phones
      from greenloop_private.uis_work_filtered(null,patterns) f
      group by f.kind,f.work_key
    )
      select w.kind,w.work_key,w.label,w.phones||' matching phones','{}'::jsonb,
        jsonb_build_object(initcap(w.kind),w.label,'Record type',w.kind)
      from work_groups w;
    else raise exception 'Choose a valid search source.' using errcode='22023';
  end case;
end;
$fn$;

create or replace function public.search_greenloop_universal_v1(p_query text,p_offset integer,p_source text)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $fn$
declare
  term text;
  tokens text[];
  patterns text[];
  names boolean;
  result jsonb;
begin
  perform greenloop_private.uis_access();
  if length(coalesce(p_query,''))>120 or p_offset is null or p_offset<0 or p_offset%12<>0 then
    raise exception 'Enter up to 120 search characters and choose a valid results page.' using errcode='22023';
  end if;
  if p_source is null or p_source not in ('phone','stock','box','rma','work') then
    raise exception 'Choose a valid search source.' using errcode='22023';
  end if;
  term:=greenloop_private.uis_normalize(p_query);
  if term='' then return jsonb_build_object('source',p_source,'items','[]'::jsonb,'has_more',false,'next_offset',null,'exact_match',false); end if;
  tokens:=string_to_array(term,' ');
  names:=coalesce(public.get_my_partner_name_access(),false);

  patterns:=array(select '%'||token||'%' from unnest(tokens) token);
  with candidates as (select * from greenloop_private.uis_source(p_source,names,patterns)
  ), matches as (
    select c.*,m.score,m.matched_field,
      case when c.kind='device' and m.matched_field in ('Batch','Invoice','Supplier','Supplier code','Customer','Customer code')
        then 1 else 0 end context_rank,
      row_number() over(partition by c.kind,m.score order by lower(c.caption),c.key) kind_rank
    from candidates c cross join lateral greenloop_private.uis_match(term,tokens,c.fields) m
    where nullif(btrim(c.caption),'') is not null
  ), page as (
    select * from matches order by score,kind_rank,context_rank,kind,lower(caption),key offset p_offset limit 13
  ), numbered as (
    select p.*,row_number() over(order by score,kind_rank,context_rank,kind,lower(caption),key) n from page p
  )
  select jsonb_build_object('source',p_source,'items',coalesce(jsonb_agg(
    jsonb_build_object('kind',kind,'id',key,'identifier',caption,'title',caption,'detail',detail,'matched_field',matched_field,'match_rank',score,'kind_rank',kind_rank)
      ||target order by n) filter(where n<=12),'[]'),
    'has_more',count(*)>12,'next_offset',case when count(*)>12 then p_offset+12 end,
    'exact_match',count(*)=1 and min(score)=0)
  into result from numbered;
  return result;
end;
$fn$;

revoke all on function greenloop_private.uis_source(text,boolean,text[]),
  public.search_greenloop_universal_v1(text,integer,text) from public,anon,authenticated;
grant execute on function public.search_greenloop_universal_v1(text,integer,text) to authenticated;

insert into greenloop_private.universal_imei_search_installation
select sig,md5(replace(pg_get_functiondef(sig::regprocedure),chr(13),'')) from unnest(array[
  'greenloop_private.uis_source(text,boolean,text[])',
  'public.search_greenloop_universal_v1(text,integer,text)'
]) sig on conflict(identity) do update set hash=excluded.hash;

create or replace function public.get_universal_imei_search_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $fn$
  select case when public.get_imei_box_steps_version()='20261211-imei-box-steps-1'
    and (select count(*)=14 and bool_and(coalesce(hash=md5(replace(pg_get_functiondef(to_regprocedure(identity)),chr(13),'')),false))
      from greenloop_private.universal_imei_search_installation)
    and not exists(select 1 from greenloop_private.universal_imei_search_installation
      where has_function_privilege('anon',to_regprocedure(identity),'EXECUTE')
        or has_function_privilege('authenticated',to_regprocedure(identity),'EXECUTE') is distinct from (identity like 'public.%'))
    and (select count(*)=2 from greenloop_private.capability_rpc_rules
      where rpc_name in ('search_greenloop_universal_v1','get_universal_imei_matches_v1')
        and rule='{"page":"imei_search","capability":"search","read":true}'::jsonb)
    then '20261226-universal-imei-search-3' end
$fn$;
revoke all on function public.get_universal_imei_search_version() from public,anon,authenticated;
grant execute on function public.get_universal_imei_search_version() to anon,authenticated;

do $verify$
begin
  if public.get_universal_imei_search_version() is distinct from '20261226-universal-imei-search-3' then
    raise exception 'Universal IMEI Search installation failed verification.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_universal_imei_search_version() as installed_universal_imei_search_version;
