-- Display the real identity of stock registered by serial. No stock records are rewritten.
begin;
set local lock_timeout='5s';

create function pg_temp.stock_identity_replace(source text, anchor text, replacement text, matches integer default 1)
returns text language plpgsql as $fn$
begin
  if (length(source)-length(replace(source,anchor,'')))/length(anchor)<>matches then
    raise exception 'Stock identity report source changed near %. Nothing was installed.',left(anchor,90);
  end if;
  return replace(source,anchor,replacement);
end
$fn$;

do $install$
declare
  sig text;
  oid_sig regprocedure;
  old text;
  ddl text;
  prior_hash text;
  new_hash text;
  config record;
  stamp record;
  order_value text := $text$lower(case when k='imei' then coalesce(r->>'imei',r->>'serial_number',r->>'device_number') else r->>k end)$text$;
begin
  if public.get_wifi_ipad_entry_version() is distinct from '20261204-wifi-ipad-entry-1'
    or public.get_accounts_imei_speed_version() is distinct from '20261113-accounts-imei-speed-1'
    or public.get_accounts_stock_overview_net_export_version() is distinct from '20261121-accounts-stock-overview-net-export-1' then
    raise exception 'Verify Wi-Fi iPad Entry, Accounts IMEI Data and Stock Overview first.';
  end if;

  foreach sig in array array[
    'greenloop_private.cl_base_aid_rows(jsonb)',
    'greenloop_private.aid_report(jsonb,integer,integer,text,text,boolean,text)',
    'greenloop_private.isu_report(jsonb,integer,integer,text,text,boolean,text)',
    'greenloop_private.acard_report(text,jsonb,text,integer,integer,text,text,boolean,boolean,text)',
    'greenloop_private.srd_progress(date,date)',
    'greenloop_private.sga_phone_details(jsonb,text,integer,text,text)',
    'greenloop_private.aso_phone_export_counts_report(text,uuid,uuid,text,text,integer,boolean,boolean,text)',
    'greenloop_private.aso_unreplaced_out_report(text,uuid,uuid,text,text,integer,boolean,boolean,text)'
  ] loop
    oid_sig:=sig::regprocedure;
    old:=pg_get_functiondef(oid_sig);
    if position('stock-identifier-397' in old)>0 then continue; end if;
    prior_hash:=md5(old);
    ddl:=old;

    if sig like '%.cl_base_aid_rows%' then
      ddl:=pg_temp.stock_identity_replace(ddl,'d.imei_1::text imei,d.brand',
        'd.imei_1::text imei,case when nullif(d.imei_1,'''') is null then nullif(btrim(d.serial_number),'''') end serial_number,case when nullif(d.imei_1,'''') is null then d.device_number end device_number,d.brand /* stock-identifier-397 */');
      ddl:=pg_temp.stock_identity_replace(ddl,'supplier_name,p.imei,p.brand','supplier_name,p.imei,p.serial_number,p.device_number,p.brand');
      ddl:=pg_temp.stock_identity_replace(ddl,$text$nullif(r.imei_1,'')imei,null::text brand$text$,
        $text$nullif(r.imei_1,'')imei,null::text serial_number,null::text device_number,null::text brand$text$);
      ddl:=pg_temp.stock_identity_replace(ddl,$text$when current_status in('received','initial_qc_pending'$text$,
        $text$when current_status='received' and serial_number is not null then 'Receiving'
         when current_status in('received','initial_qc_pending'$text$);
    elsif sig like '%.aid_report%' or sig like '%.isu_report%' then
      ddl:=pg_temp.stock_identity_replace(ddl,$text$r->>'imei',r->>'model'$text$,
        $text$r->>'imei',r->>'serial_number',r->>'device_number',r->>'model' /* stock-identifier-397 */$text$);
      ddl:=pg_temp.stock_identity_replace(ddl,'lower(r->>k)',order_value,2);
      ddl:=pg_temp.stock_identity_replace(ddl,$text$'missing_imei',count(*)filter(where r->>'imei'is null)$text$,
        $text$'missing_imei',count(*)filter(where r->>'imei'is null),
        'serial_only',count(*) filter(where r->>'imei' is null and r->>'serial_number' is not null),
        'unentered_returns',count(*) filter(where r->>'record_key' like 'return:%' and r->>'imei' is null)$text$);
    elsif sig like '%.acard_report%' then
      ddl:=pg_temp.stock_identity_replace(ddl,$text$'missing_imei',count(*)filter(where r->>'imei'is null)$text$,
        $text$'missing_imei',count(*)filter(where r->>'imei'is null) /* stock-identifier-397 */,
        'serial_only',count(*) filter(where r->>'imei' is null and r->>'serial_number' is not null),
        'unentered_returns',count(*) filter(where r->>'record_key' like 'return:%' and r->>'imei' is null)$text$);
    elsif sig like '%.srd_progress%' then
      ddl:=pg_temp.stock_identity_replace(ddl,$text$when r->>'current_status'in('received','initial_qc_pending'$text$,
        $text$when r->>'stage'='Receiving' then 'other' /* stock-identifier-397 */
        when r->>'current_status'in('received','initial_qc_pending'$text$);
    elsif sig like '%.sga_phone_details%' then
      ddl:=pg_temp.stock_identity_replace(ddl,'d.imei_1 imei,p.model',
        'd.imei_1 imei,case when nullif(d.imei_1,'''') is null then nullif(btrim(d.serial_number),'''') end serial_number,p.model /* stock-identifier-397 */');
    else
      ddl:=pg_temp.stock_identity_replace(ddl,$text$p_imei !~ '^[0-9]{3,15}$'$text$,
        $text$p_imei !~ '^[A-Za-z0-9]{3,32}$' /* stock-identifier-397 */$text$);
      ddl:=pg_temp.stock_identity_replace(ddl,'d.imei_2::text imei_2,',
          'd.imei_2::text imei_2,case when d.imei_1 is null then nullif(btrim(d.serial_number),'''') end serial_number,');
      ddl:=pg_temp.stock_identity_replace(ddl,$text$u.payload->>'imei',d.imei_2::text,$text$,
        $text$u.payload->>'imei',d.imei_2::text,case when d.imei_1 is null then nullif(btrim(d.serial_number),'') end,$text$,
        case when sig like '%.aso_phone_export_counts_report%' then 1 else 0 end);
      ddl:=pg_temp.stock_identity_replace(ddl,'end,d.imei_2::text,',
        'end,d.imei_2::text,case when d.imei_1 is null then nullif(btrim(d.serial_number),'''') end,');
      ddl:=pg_temp.stock_identity_replace(ddl,'c.imei,d.imei_2::text,',
        'c.imei,d.imei_2::text,case when d.imei_1 is null then nullif(btrim(d.serial_number),'''') end,');
      ddl:=pg_temp.stock_identity_replace(ddl,'select s.received_at,p.imei,p.row_key',
        'select s.received_at,p.imei,p.serial_number,p.row_key');
      ddl:=pg_temp.stock_identity_replace(ddl,$text$'imei',p.imei,'model'$text$,$text$'imei',p.imei,'serial_number',p.serial_number,'model'$text$);
      ddl:=pg_temp.stock_identity_replace(ddl,$text$p.status='Returned to Supplier' and p.imei is null$text$,
        $text$p.status='Returned to Supplier' and p.imei is null and p.serial_number is null
      ) or (
        p.imei is null and p.serial_number is not null
        and (p_imei is null or strpos(upper(p.serial_number),upper(p_imei))>0)$text$);
      ddl:=pg_temp.stock_identity_replace(ddl,$text$'missing_imei',(select count(*) from matches where imei is null),$text$,
        $text$'missing_imei',(select count(*) from matches where imei is null and serial_number is null),
      'serial_only',(select count(*) from matches where imei is null and serial_number is not null),$text$);
    end if;

    execute ddl;
    new_hash:=md5(pg_get_functiondef(oid_sig));
    for config in select * from (values ('identity','hash'),('object_identity','definition_hash'),
      ('function_identity','definition_hash'),('identity','definition_hash'),('identity','before_hash')) c(id_col,hash_col)
    loop
      for stamp in select p.oid::regclass::text name from pg_class p
        where p.relnamespace='greenloop_private'::regnamespace and p.relkind='r' and p.relname like '%_installation'
        and exists(select 1 from pg_attribute where attrelid=p.oid and attname=config.id_col and atttypid='text'::regtype)
        and exists(select 1 from pg_attribute where attrelid=p.oid and attname=config.hash_col and atttypid='text'::regtype)
      loop
        execute format('update %s set %I=$1 where replace(%I,'' '','''')=replace($2,'' '','''') and %I=$3',
          stamp.name,config.hash_col,config.id_col,config.hash_col) using new_hash,sig,prior_hash;
      end loop;
    end loop;
    update greenloop_private.office_routines set original_hash=new_hash
      where to_regprocedure(implementation)=oid_sig and original_hash=prior_hash;
    update greenloop_private.capability_routines set original_hash=new_hash
      where to_regprocedure(implementation)=oid_sig and original_hash=prior_hash;
  end loop;
end;
$install$;

create or replace function public.get_stock_serial_display_version()
returns text language sql stable security definer set search_path=pg_catalog as $fn$
 select case when public.get_wifi_ipad_entry_version()='20261204-wifi-ipad-entry-1'
   and public.get_accounts_imei_speed_version()='20261113-accounts-imei-speed-1'
   and public.get_accounts_stock_overview_net_export_version()='20261121-accounts-stock-overview-net-export-1'
   and (
     select bool_and(position('stock-identifier-397' in pg_get_functiondef(s::regprocedure))>0)
     from unnest(array[
       'greenloop_private.cl_base_aid_rows(jsonb)',
       'greenloop_private.aid_report(jsonb,integer,integer,text,text,boolean,text)',
       'greenloop_private.isu_report(jsonb,integer,integer,text,text,boolean,text)',
       'greenloop_private.acard_report(text,jsonb,text,integer,integer,text,text,boolean,boolean,text)',
       'greenloop_private.srd_progress(date,date)',
       'greenloop_private.sga_phone_details(jsonb,text,integer,text,text)',
       'greenloop_private.aso_phone_export_counts_report(text,uuid,uuid,text,text,integer,boolean,boolean,text)',
       'greenloop_private.aso_unreplaced_out_report(text,uuid,uuid,text,text,integer,boolean,boolean,text)'
     ]) s
   ) then '20261204-stock-serial-display-1' end;
$fn$;
revoke all on function public.get_stock_serial_display_version() from public,anon,authenticated;
grant execute on function public.get_stock_serial_display_version() to anon,authenticated;

do $verify$
begin
  if public.get_stock_serial_display_version() is distinct from '20261204-stock-serial-display-1' then
    raise exception 'The stock serial display update did not verify.';
  end if;
end;
$verify$;
drop function pg_temp.stock_identity_replace(text,text,text,integer);
notify pgrst,'reload schema';
commit;
select public.get_stock_serial_display_version() as installed_stock_serial_display_version;
