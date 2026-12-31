begin;

-- Both readers classify the same facts that feed the existing grade totals.
-- Use the actual job receipt before the root receipt used for display labels.
do $patch$
declare
  spec record;
  target regprocedure;
  original text;
  updated text;
  old_normalized text;
  new_hash text;
  i integer;
begin
  if public.get_ready_stock_color_groups_version() is distinct from '20261112-ready-stock-color-1'
    or public.get_ready_stock_models_version() is distinct from '20261113-ready-stock-models-1' then
    raise exception 'The Ready Stock readers could not be verified.';
  end if;

  for spec in
    select identity,array_agg(needle order by step) needles,array_agg(replacement order by step) replacements
    from (values
      (1,'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)',
        $old$names boolean;result jsonb;$old$,
        $new$names boolean;result jsonb;
 with_grade_channels constant boolean:=p_mode='current' and p_groups is not null and p_group is null;$new$),
      (2,'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)',
        $old$sp.id supplier_id,sp.supplier_code,case when names then sp.company_name end supplier_name,$old$,
        $new$sp.id supplier_id,sp.supplier_code,case when names then sp.company_name end supplier_name,
  case when with_grade_channels then greenloop_private.ready_stock_channel_key(channel.channel_name,b.receiving_source) end stock_channel,$new$),
      (3,'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)',
        $old$left join public.receiving_batches b on b.id=j.receiving_batch_id left join public.suppliers sp$old$,
        $new$left join public.receiving_batches b on b.id=j.receiving_batch_id
  left join public.stock_channels channel on with_grade_channels and channel.id=b.stock_channel_id
  left join public.suppliers sp$new$),
      (4,'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)',
        $old$supplier_code,supplier_name,count(*)quantity from base group by$old$,
        $new$supplier_code,supplier_name,count(*)quantity,
  case when with_grade_channels then jsonb_build_object(
    'company',count(*) filter(where stock_channel='company'),
    'customer',count(*) filter(where stock_channel='customer'),
    'other',count(*) filter(where stock_channel='other')) end stock_channel_counts
  from base group by$new$),
      (5,'greenloop_private.rsc_read(text,date,jsonb,date,date,jsonb,integer,integer,boolean)',
        $old$'phone_total',(select count(*)from base),$old$,
        $new$'phone_total',(select count(*)from base),
  'stock_channel_totals',case when with_grade_channels then (
    select jsonb_build_object('company',count(*) filter(where stock_channel='company'),
      'customer',count(*) filter(where stock_channel='customer'),
      'other',count(*) filter(where stock_channel='other')) from base
  ) end,$new$),
      (6,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$names boolean;result jsonb;payload jsonb;token text;$old$,
        $new$names boolean;result jsonb;payload jsonb;token text;
 with_grade_channels constant boolean:=p_mode='current' and p_groups is not null
   and greenloop_private.ready_stock_channel_scope(p_groups) is null;$new$),
      (7,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$sim.kind sim_type,coalesce(sim.kind='esim',false) esim_only,$old$,
        $new$sim.kind sim_type,coalesce(sim.kind='esim',false) esim_only,
   case when with_grade_channels then greenloop_private.ready_stock_channel_key(channel.channel_name,b.receiving_source) end stock_channel,$new$),
      (8,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$left join public.receiving_batches b on b.id=j.receiving_batch_id left join receipts rb$old$,
        $new$left join public.receiving_batches b on b.id=j.receiving_batch_id
  left join public.stock_channels channel on with_grade_channels and channel.id=b.stock_channel_id
  left join receipts rb$new$),
      (9,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$jsonb_agg(to_jsonb(b)order by b.model_key,b.storage_gb,b.grade_key,b.imei,b.job_id)$old$,
        $new$jsonb_agg(case when with_grade_channels then to_jsonb(b) else to_jsonb(b)-'stock_channel' end
   order by b.model_key,b.storage_gb,b.grade_key,b.imei,b.job_id)$new$),
      (10,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$from jsonb_array_elements(payload)),models as materialized(select r->>'model_key'key,min(r->>'model')model,count(*) quantity,$old$,
        $new$from jsonb_array_elements(payload)),models as materialized(select r->>'model_key'key,min(r->>'model')model,count(*) quantity,
  case when with_grade_channels then jsonb_build_object(
    'company',count(*) filter(where r->>'stock_channel'='company'),
    'customer',count(*) filter(where r->>'stock_channel'='customer'),
    'other',count(*) filter(where r->>'stock_channel'='other')) end stock_channel_counts,$new$),
      (11,'greenloop_private.rsm_read(text,date,jsonb,date,date,text,text,jsonb,integer,integer,text)',
        $old$'model_esim_total',(select count(*) from selected where r @> '{"esim_only":true}'),$old$,
        $new$'stock_channel_totals',case when with_grade_channels and p_view='models' then (
   select jsonb_build_object('company',count(*) filter(where r->>'stock_channel'='company'),
     'customer',count(*) filter(where r->>'stock_channel'='customer'),
     'other',count(*) filter(where r->>'stock_channel'='other')) from base
 ) end,
 'model_esim_total',(select count(*) from selected where r @> '{"esim_only":true}'),$new$)
    ) edits(step,identity,needle,replacement)
    group by identity order by min(step)
  loop
    target:=to_regprocedure(spec.identity);
    original:=pg_get_functiondef(target);
    old_normalized:=replace(original,chr(13),'');
    updated:=old_normalized;
    for i in 1..cardinality(spec.needles) loop
      if strpos(updated,spec.replacements[i])>0 then continue;end if;
      if cardinality(string_to_array(updated,spec.needles[i]))<>2 then
        raise exception 'The Ready Stock reader % changed. No grade breakdown was installed.',spec.identity;
      end if;
      updated:=replace(updated,spec.needles[i],spec.replacements[i]);
    end loop;
    if updated=old_normalized then continue;end if;

    execute updated;
    new_hash:=md5(pg_get_functiondef(target));
    update greenloop_private.ready_color_installation set hash=new_hash
      where to_regprocedure(identity)=target and hash in(md5(original),md5(old_normalized));
    update greenloop_private.ready_models_installation set hash=new_hash
      where to_regprocedure(identity)=target and hash in(md5(original),md5(old_normalized));
    update greenloop_private.office_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash in(md5(original),md5(old_normalized));
    update greenloop_private.capability_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash in(md5(original),md5(old_normalized));
  end loop;

  if public.get_ready_stock_color_groups_version() is distinct from '20261112-ready-stock-color-1'
    or public.get_ready_stock_models_version() is distinct from '20261113-ready-stock-models-1' then
    raise exception 'The updated Ready Stock readers failed verification.';
  end if;
end;
$patch$;

commit;
