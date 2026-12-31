begin;

create or replace function greenloop_private.ready_stock_channel_key(channel_name text, receiving_source text)
returns text language sql immutable set search_path=pg_catalog as $fn$
  select case lower(coalesce(nullif(btrim(channel_name),''),nullif(btrim(receiving_source),'')))
    when 'company stock' then 'company'
    when 'customer stock' then 'customer'
    else 'other'
  end
$fn$;

-- A channel is a separate scope from a list of model/grade matches.
create or replace function greenloop_private.ready_stock_channel_scope(groups jsonb)
returns text language sql immutable set search_path=pg_catalog as $fn$
  select case groups
    when '[{"stock_channel":"company"}]'::jsonb then 'company'
    when '[{"stock_channel":"customer"}]'::jsonb then 'customer'
    when '[{"stock_channel":"other"}]'::jsonb then 'other'
  end
$fn$;

revoke all on function greenloop_private.ready_stock_channel_key(text,text),
  greenloop_private.ready_stock_channel_scope(jsonb) from public,anon,authenticated;

-- Channel-scoped variant of the existing Total Ready Stock panel.
-- Five-argument clients keep the existing all-stock report.
create or replace function public.get_ready_stock_total_esim_v1(
  p_view text,p_group jsonb,p_offset integer,p_show_color boolean,p_expected_snapshot text,p_stock_channel text
) returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $report$
declare
  names_allowed boolean;
  result jsonb;
begin
  perform greenloop_private.require_office_network();
  perform greenloop_private.pf_cap('ready_stock','view');
  if greenloop_private.damage_tv_only(auth.uid()) or not coalesce(public.has_role(array[
    'super_admin','owner','manager','production','final_qc','shop_staff'
  ]::public.app_role_key[]),false) then
    raise exception 'Ready Stock view permission is required.' using errcode='42501';
  end if;
  if p_stock_channel is null or p_stock_channel not in ('company','customer','other')
    or p_view is null or p_view not in ('summary','phones','esim_phones') or p_show_color is null
    or p_offset is null or p_offset<0 or mod(p_offset,50)<>0
    or (p_view='summary' and p_group is not null) or (p_view='phones' and p_group is null)
    or (p_view<>'esim_phones' and p_expected_snapshot is not null)
    or (p_view='esim_phones' and (p_expected_snapshot is null or p_expected_snapshot!~'^[0-9a-f]{32}$')) then
    raise exception 'Choose a valid Ready Stock channel and page.' using errcode='22023';
  end if;
  if p_group is not null then
    if jsonb_typeof(p_group)<>'array' or jsonb_array_length(p_group)<>6 then
      raise exception 'Choose a valid Ready Stock group.' using errcode='22023';
    end if;
  end if;
  names_allowed:=coalesce(public.get_my_partner_name_access(),false);

  with facts as materialized (
    select r.device_id,r.passed_at occurred_at,d.imei_1 imei,d.serial_number,d.color actual_color,
      coalesce(nullif(btrim(d.model),''),'Unknown model') model,d.storage_gb,
      case when p_show_color then d.color end color,r.final_grade,
      b.id batch_id,b.batch_number,b.invoice_number,b.planned_quantity,
      s.id supplier_id,s.supplier_code,case when names_allowed then s.company_name end supplier_name,
      greenloop_private.ready_stock_sim_type(d.brand,d.device_platform::text,d.model,d.specification_region) sim_type
    from greenloop_private.rsbe_current(null,null) r
    join public.devices d on d.id=r.device_id
    join public.jobs j on j.id=r.job_id
    left join public.receiving_batches b on b.id=j.receiving_batch_id
    left join public.stock_channels channel on channel.id=b.stock_channel_id
    left join public.suppliers s on s.id=coalesce(j.supplier_id,b.supplier_id)
    where greenloop_private.ready_stock_channel_key(channel.channel_name,b.receiving_source)=p_stock_channel
  ), stock as materialized (
    select *,jsonb_build_array(model,storage_gb,color,final_grade,batch_id,supplier_id) group_key,
      device_id::text||':'||coalesce(nullif(imei,''),serial_number,'') snapshot_key
    from facts
  ), selected_phones as materialized (
    select * from stock where p_view<>'summary'
      and (p_group is null or group_key=p_group)
      and (p_view='phones' or sim_type='esim')
  ), matching as (
    select count(*) quantity,md5(coalesce(string_agg(snapshot_key,',' order by device_id),'')) snapshot
    from stock where sim_type='esim' and (p_group is null or group_key=p_group)
  ), groups as materialized (
    select group_key,model,storage_gb,color,final_grade,batch_number,invoice_number,
      planned_quantity,supplier_code,supplier_name,count(*) quantity,
      count(*) filter(where sim_type='esim') esim_quantity,
      md5(coalesce(string_agg(snapshot_key,',' order by device_id) filter(where sim_type='esim'),'')) esim_snapshot
    from stock where p_view='summary'
    group by group_key,model,storage_gb,color,final_grade,batch_number,invoice_number,planned_quantity,supplier_code,supplier_name
  ), group_page as (
    select * from groups order by model,storage_gb,color,final_grade,batch_number,group_key limit 50 offset p_offset
  ), phone_page as (
    select * from selected_phones order by imei,serial_number,device_id limit 50 offset p_offset
  )
  select jsonb_build_object(
    'mode','current','stock_channel',p_stock_channel,
    'view',case when p_view='summary' then 'groups' else 'phones' end,
    'show_color',p_show_color,'offset',p_offset,'limit',50,
    'phone_total',(select count(*) from stock),
    'total',case when p_view='summary' then (select count(*) from groups) else (select count(*) from selected_phones) end,
    'esim_total',matching.quantity,'esim_snapshot',matching.snapshot,
    'rows',coalesce(case when p_view='summary' then (
      select jsonb_agg(to_jsonb(g) order by model,storage_gb,color,final_grade,batch_number,group_key) from group_page g
    ) else (
      select jsonb_agg(jsonb_build_object('imei',imei,'serial_number',serial_number,'model',model,'storage_gb',storage_gb,
        'color',actual_color,'final_grade',final_grade,'batch_number',batch_number,'invoice_number',invoice_number,
        'planned_quantity',planned_quantity,'supplier_code',supplier_code,'supplier_name',supplier_name,
        'occurred_at',occurred_at,'sim_type',sim_type) order by imei,serial_number,device_id) from phone_page
    ) end,'[]'::jsonb)
  ) into result from matching;

  if p_view='esim_phones' and result->>'esim_snapshot' is distinct from p_expected_snapshot then
    raise exception 'e-Sim stock changed. Return to the summary and select the updated quantity.' using errcode='40001';
  end if;
  return result;
end;
$report$;

revoke all on function public.get_ready_stock_total_esim_v1(text,jsonb,integer,boolean,text,text)
  from public,anon,authenticated;
grant execute on function public.get_ready_stock_total_esim_v1(text,jsonb,integer,boolean,text,text) to authenticated;

-- Keep the existing readers and access checks. Apply each projection and its joins together.
do $patch$
declare
  spec record;
  receipt record;
  target regprocedure;
  original text;
  updated text;
  old_hash text;
  old_lf_hash text;
  new_hash text;
begin
  for spec in
    select identity,array_agg(needle order by step) needles,array_agg(replacement order by step) replacements
    from (values
      (1,'public.get_ready_stock_esim_v1(text,jsonb,integer,boolean)',
        $old$select r.job_id,r.device_id,r.final_grade,r.passed_at occurred_at,$old$,
        $new$select r.job_id,r.device_id,r.final_grade,r.passed_at occurred_at,
      greenloop_private.ready_stock_channel_key(card_channel.channel_name,card_batch.receiving_source) stock_channel,$new$),
      (2,'public.get_ready_stock_esim_v1(text,jsonb,integer,boolean)',
        $old$join public.devices d on d.id=r.device_id
  ), cards as ($old$,
        $new$join public.devices d on d.id=r.device_id
    left join public.jobs card_job on p_view='cards' and card_job.id=r.job_id
    left join public.receiving_batches card_batch on card_batch.id=card_job.receiving_batch_id
    left join public.stock_channels card_channel on card_channel.id=card_batch.stock_channel_id
  ), cards as ($new$),
      (3,'public.get_ready_stock_esim_v1(text,jsonb,integer,boolean)',
        $old$'esim_count',(select count(*) from ready where esim),$old$,
        $new$'esim_count',(select count(*) from ready where esim),
    'stock_channels',coalesce((select jsonb_object_agg(c.stock_channel,jsonb_build_object('quantity',c.quantity,'esim',c.esim))
      from (select stock_channel,count(*) quantity,count(*) filter(where esim) esim from ready group by stock_channel)c),'{}'::jsonb),$new$),
      (4,'greenloop_private.rsg_facts(text,date,jsonb,date,date)',
        $old$join public.devices d on d.id = r.device_id
      where p_mode = 'current'
        and (p_groups is null or exists ($old$,
        $new$join public.devices d on d.id = r.device_id
      cross join (select greenloop_private.ready_stock_channel_scope(p_groups) stock_channel) scope
      left join public.jobs channel_job on scope.stock_channel is not null and channel_job.id=r.job_id
      left join public.receiving_batches channel_batch on channel_batch.id=channel_job.receiving_batch_id
      left join public.stock_channels channel on channel.id=channel_batch.stock_channel_id
      where p_mode = 'current'
        and (scope.stock_channel is null or greenloop_private.ready_stock_channel_key(channel.channel_name,channel_batch.receiving_source)=scope.stock_channel)
        and (p_groups is null or scope.stock_channel is not null or exists ($new$),
      (5,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$if p_groups is not null then$old$,
        $new$if p_groups is not null and greenloop_private.ready_stock_channel_scope(p_groups) is null then$new$),
      (6,'public.get_ready_stock_download_v1(text,integer,date,date)',
        $old$p_scope not in ('all','A','B','D','BA','BB')$old$,
        $new$p_scope not in ('all','A','B','D','BA','BB','channel:company','channel:customer','channel:other')$new$),
      (7,'public.get_ready_stock_download_v1(text,integer,date,date)',
        $old$s.supplier_code,case when names_allowed then s.company_name end supplier_name,r.passed_at ready_at$old$,
        $new$s.supplier_code,case when names_allowed then s.company_name end supplier_name,r.passed_at ready_at,
      greenloop_private.ready_stock_channel_key(channel.channel_name,b.receiving_source) stock_channel$new$),
      (8,'public.get_ready_stock_download_v1(text,integer,date,date)',
        $old$left join public.receiving_batches b on b.id=j.receiving_batch_id$old$,
        $new$left join public.receiving_batches b on b.id=j.receiving_batch_id
    left join public.stock_channels channel on channel.id=b.stock_channel_id$new$),
      (9,'public.get_ready_stock_download_v1(text,integer,date,date)',
        $old$where p_scope='all'$old$,
        $new$where p_scope='all'
      or (left(p_scope,8)='channel:' and greenloop_private.ready_stock_channel_key(channel.channel_name,b.receiving_source)=substr(p_scope,9))$new$)
    ) x(step,identity,needle,replacement)
    group by identity order by min(step)
  loop
    target:=to_regprocedure(spec.identity);
    if target is null then raise exception 'Ready Stock reader missing: %',spec.identity;end if;
    original:=pg_get_functiondef(target);
    updated:=replace(original,chr(13),'');
    for i in 1..cardinality(spec.needles) loop
      if strpos(updated,spec.replacements[i])>0 then continue;end if;
      if cardinality(string_to_array(updated,spec.needles[i]))<>2 then
        raise exception 'Ready Stock reader changed: %. Nothing installed.',spec.identity;
      end if;
      updated:=replace(updated,spec.needles[i],spec.replacements[i]);
    end loop;
    if updated=replace(original,chr(13),'') then continue;end if;

    old_hash:=md5(original);
    old_lf_hash:=md5(replace(original,chr(13),''));
    execute updated;
    new_hash:=md5(pg_get_functiondef(target));
    update greenloop_private.office_routines set original_hash=new_hash where to_regprocedure(implementation)=target and original_hash in(old_hash,old_lf_hash);
    update greenloop_private.office_routines set wrapped_hash=new_hash where to_regprocedure(identity)=target and wrapped_hash in(old_hash,old_lf_hash);
    update greenloop_private.capability_routines set original_hash=new_hash where to_regprocedure(implementation)=target and original_hash in(old_hash,old_lf_hash);
    update greenloop_private.capability_routines set wrapped_hash=new_hash where to_regprocedure(identity)=target and wrapped_hash in(old_hash,old_lf_hash);
    for receipt in
      select h.table_name,h.column_name hash_col,i.column_name id_col
      from information_schema.columns h join information_schema.columns i using(table_schema,table_name)
      where h.table_schema='greenloop_private' and h.table_name like '%\_installation' escape '\'
        and h.data_type='text' and h.column_name in ('hash','definition_hash')
        and i.data_type='text' and i.column_name in ('identity','function_identity','object_identity')
    loop
      execute format('update greenloop_private.%I set %I=$2 where to_regprocedure(%I)=$1 and %I in($3,$4)',
        receipt.table_name,receipt.hash_col,receipt.id_col,receipt.hash_col)
        using target,new_hash,old_hash,old_lf_hash;
    end loop;
  end loop;
end;
$patch$;

notify pgrst,'reload schema';
commit;
