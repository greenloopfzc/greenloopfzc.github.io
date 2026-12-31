begin;

-- Summarize all matching original receipts before slicing the exchanges.
do $patch$
declare
  reader regprocedure := 'greenloop_private.gl4_history(jsonb,boolean,text,integer)'::regprocedure;
  previous text;
  updated text;
  previous_hash text;
  updated_hash text;
  boundary constant text := $pattern$return\s+data\s*\|\|\s*jsonb_build_object\s*\(\s*'exchange_version'$pattern$;
  summary_boundary constant text := $pattern$'exchange_receipt_summary'\s*,\s*greenloop_private\.sc_summary\s*\($pattern$;
begin
  if public.get_supplier_exchange_pairs_version() is distinct from '20261113-exchange-pairs-1'
    or public.get_return_details_sync_version() is distinct from '20261113-return-details-sync-1' then
    raise exception 'The existing supplier exchange report could not be verified.';
  end if;

  previous := pg_get_functiondef(reader);
  if previous ~ summary_boundary then return; end if;
  if previous !~ boundary then
    raise exception 'The supplier exchange summary location changed.';
  end if;
  updated := regexp_replace(previous,boundary,$replacement$
  return data || jsonb_build_object(
    'exchange_receipt_summary',greenloop_private.sc_summary(array(
      select distinct (p.value->>'batch_id')::uuid
      from jsonb_array_elements(pairs) p(value)
    )),
    'exchange_version'$replacement$);
  if updated !~ summary_boundary then
    raise exception 'The complete receipt summary could not be added.';
  end if;

  previous_hash := md5(previous);
  execute updated;
  updated_hash := md5(pg_get_functiondef(reader));

  update greenloop_private.gl4_installation
    set hash=updated_hash where to_regprocedure(identity)=reader and hash=previous_hash;
  update greenloop_private.return_details_sync_installation
    set hash=updated_hash where to_regprocedure(identity)=reader and hash=previous_hash;
  update greenloop_private.exchange_pairs_installation
    set hash=updated_hash where to_regprocedure(identity)=reader and hash=previous_hash;

  if public.get_supplier_exchange_pairs_version() is distinct from '20261113-exchange-pairs-1'
    or public.get_return_details_sync_version() is distinct from '20261113-return-details-sync-1' then
    raise exception 'The updated supplier exchange report could not be verified.';
  end if;
end;
$patch$;

commit;
