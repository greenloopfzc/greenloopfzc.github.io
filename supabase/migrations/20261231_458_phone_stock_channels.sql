begin;

create or replace function greenloop_private.phone_stock_channel(p_batch_id uuid)
returns text language sql stable set search_path=pg_catalog,public as $fn$
  select coalesce(nullif(btrim(c.channel_name),''),nullif(btrim(b.receiving_source),''))
    from public.receiving_batches b
    left join public.stock_channels c on c.id=b.stock_channel_id
    where b.id=p_batch_id
$fn$;
revoke all on function greenloop_private.phone_stock_channel(uuid) from public,anon,authenticated;

-- Extend guarded reader payloads. Existing signatures, workflow writes and grants are unchanged.
do $migration$
declare
  patch record;
  receipt record;
  target regprocedure;
  definition text;
  updated text;
  old_hash text;
  new_hash text;
  old_lf_hash text;
  new_lf_hash text;
begin
  for patch in
    select identity,office_wrapper,array_agg(needle order by step) needles,
      array_agg(replacement order by step) replacements
    from (values
    (1,'greenloop_private.ia_read(text)',false,
      $old$'initial_battery_health',d.battery_health,'supplier_grade',latest.supplier_grade$old$,
      $new$'initial_battery_health',d.battery_health,'stock_channel',greenloop_private.phone_stock_channel(latest.receiving_batch_id),'supplier_grade',latest.supplier_grade$new$),
    (2,'public.get_box_workflow_v1(uuid,text)',true,
      $old$coalesce(b.received_at,j.received_at) received_at,b.invoice_number,b.batch_number$old$,
      $new$coalesce(b.received_at,j.received_at) received_at,b.invoice_number,b.batch_number,
 coalesce(nullif(btrim(channel.channel_name),''),nullif(btrim(b.receiving_source),'')) stock_channel$new$),
    (3,'public.get_box_workflow_v1(uuid,text)',true,
      $old$left join public.receiving_batches b on b.id=j.receiving_batch_id left join public.suppliers$old$,
      $new$left join public.receiving_batches b on b.id=j.receiving_batch_id
 left join public.stock_channels channel on channel.id=b.stock_channel_id
 left join public.suppliers$new$),
    (4,'greenloop_private.aid_rows(jsonb)',false,
      $old$select r||jsonb_build_object('category'$old$,
      $new$select r||jsonb_build_object('stock_channel',coalesce(nullif(btrim(channel.channel_name),''),nullif(btrim(receipt_batch.receiving_source),'')),'category'$new$),
    (5,'greenloop_private.aid_rows(jsonb)',false,
      $old$left join greenloop_private.srp_phone_links l on l.replacement_job_id=nullif(r->>'job_id','')::uuid$old$,
      $new$left join greenloop_private.srp_phone_links l on l.replacement_job_id=nullif(r->>'job_id','')::uuid
 left join public.receiving_batches receipt_batch on receipt_batch.id=nullif(r->>'batch_id','')::uuid
 left join public.stock_channels channel on channel.id=receipt_batch.stock_channel_id$new$),
    (6,'greenloop_private.srd_links(uuid)',false,
      $old$'return_id',sr.id,'old_imei'$old$,
      $new$'return_id',sr.id,'old_stock_channel',greenloop_private.phone_stock_channel(sr.batch_id),
 'stock_channel',greenloop_private.phone_stock_channel(coalesce(j.receiving_batch_id,rc.replacement_batch_id)),'old_imei'$new$),
    (7,'greenloop_private.su_return_pairs(jsonb)',false,
      $old$'entered',l.x->'entered')end$old$,
      $new$'entered',l.x->'entered','stock_channel',l.x->'stock_channel')end$new$),
    (8,'public.get_authorized_report_v1(text,date,date)',true,
      $old$elsif p_report='export_boxes'then select jsonb_build_object('export_boxes',coalesce(jsonb_agg(to_jsonb(x)),'[]'))into data from public.get_export_box_report(f,t)x;$old$,
      $new$elsif p_report='export_boxes'then
   select jsonb_build_object('export_boxes',coalesce(jsonb_agg(
     to_jsonb(x)||jsonb_build_object('stock_channel',coalesce(nullif(btrim(channel.channel_name),''),nullif(btrim(receipt_batch.receiving_source),'')))
     order by x.opened_at desc,x.box_number,x.serial_no),'[]')) into data
   from public.get_export_box_report(f,t) x
   left join public.export_boxes box on box.box_number=x.box_number
   left join public.export_box_items item on item.box_id=box.id and item.serial_no=x.serial_no
     and item.imei::text=x.imei and item.scanned_at=x.scanned_at
   left join public.jobs job on job.id=item.job_id
   left join public.receiving_batches receipt_batch on receipt_batch.id=job.receiving_batch_id
   left join public.stock_channels channel on channel.id=receipt_batch.stock_channel_id;$new$)
    ) as specs(step,identity,office_wrapper,needle,replacement)
    group by identity,office_wrapper order by min(step)
  loop
    target:=to_regprocedure(patch.identity);
    if patch.office_wrapper then
      select to_regprocedure(o.implementation) into strict target
      from greenloop_private.office_routines o where to_regprocedure(o.identity)=target;
    end if;
    definition:=pg_get_functiondef(target);
    if definition is null then
      raise exception 'Stock channel reader is missing: %',patch.identity;
    end if;
    updated:=definition;
    -- Validate SQL routines only after their projection and joins are installed together.
    for i in 1..cardinality(patch.needles) loop
      if strpos(replace(updated,chr(13),''),patch.replacements[i])>0 then continue;end if;
      if cardinality(string_to_array(updated,patch.needles[i]))<>2 then
        raise exception 'Stock channel reader has changed: %',patch.identity;
      end if;
      updated:=replace(updated,patch.needles[i],patch.replacements[i]);
    end loop;
    if updated=definition then continue;end if;

    old_hash:=md5(definition);
    old_lf_hash:=md5(replace(definition,chr(13),''));
    execute updated;
    updated:=pg_get_functiondef(target);
    new_hash:=md5(updated);
    new_lf_hash:=md5(replace(updated,chr(13),''));

    update greenloop_private.office_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=old_hash;
    update greenloop_private.capability_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target and original_hash=old_hash;
    for receipt in
      select h.table_name,h.column_name hash_col,i.column_name id_col
      from information_schema.columns h join information_schema.columns i using(table_schema,table_name)
      where h.table_schema='greenloop_private' and h.table_name like '%\_installation' escape '\'
        and h.data_type='text' and h.column_name in ('hash','definition_hash')
        and i.data_type='text' and i.column_name in ('identity','function_identity','object_identity')
    loop
      execute format('update greenloop_private.%I set %I=case %I when $2 then $3 else $5 end where to_regprocedure(%I)=$1 and %I in($2,$4)',
        receipt.table_name,receipt.hash_col,receipt.hash_col,receipt.id_col,receipt.hash_col)
        using target,old_hash,new_hash,old_lf_hash,new_lf_hash;
    end loop;
  end loop;
end;
$migration$;
commit;
