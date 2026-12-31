begin;

-- The database administrator records the explicitly authorized change in the
-- same transaction as the receipt update. App staff cannot write this audit.
create table if not exists greenloop_private.receipt_channel_audit (
  request_id uuid not null,
  batch_id uuid not null,
  executed_by name not null default session_user,
  transaction_id xid8 not null default pg_current_xact_id(),
  corrected_at timestamptz not null default statement_timestamp(),
  reason text not null check (length(btrim(reason)) between 12 and 1000),
  before_receipt jsonb not null check ((before_receipt->>'id')::uuid is not distinct from batch_id),
  new_channel_id uuid not null,
  new_channel_name text not null check (btrim(new_channel_name)<>''),
  primary key (request_id,batch_id)
);
alter table greenloop_private.receipt_channel_audit enable row level security;
revoke all on table greenloop_private.receipt_channel_audit from public,anon,authenticated,service_role;

do $install$
declare
  target constant regprocedure := 'greenloop_private.supplier_return_receipt_guard()'::regprocedure;
  anchor constant text := $anchor$begin
 if tg_op='UPDATE'and greenloop_private.rss_permitted_receipt(to_jsonb(old),to_jsonb(new))then return new;end if;$anchor$;
  channel_rule constant text := $rule$
 -- An administrator can correct the saved channel under an exact transaction
 -- audit. The original receipt quantity, supplier and return data stay frozen.
 if tg_op='UPDATE' and session_user='postgres' and auth.uid() is null
   and new.stock_channel_id is distinct from old.stock_channel_id
   and (to_jsonb(new)-array['stock_channel_id','receiving_source','updated_at'])
       is not distinct from (to_jsonb(old)-array['stock_channel_id','receiving_source','updated_at'])
   and exists (
     select 1
     from greenloop_private.receipt_channel_audit audit
     join public.stock_channels channel on channel.id=audit.new_channel_id and channel.is_active
     where audit.batch_id=old.id
       and audit.transaction_id=pg_current_xact_id()
       and audit.executed_by=session_user
       and audit.before_receipt=to_jsonb(old)
       and audit.new_channel_id=new.stock_channel_id
       and audit.new_channel_name=new.receiving_source
       and audit.new_channel_name=channel.channel_name
   ) then return new;end if;
$rule$;
  baseline text := pg_get_functiondef(target);
  updated text := replace(baseline,chr(13),'');
  new_hash text;
begin
  if strpos(updated,channel_rule)>0 then return;end if;
  if public.get_stock_receipt_correction_version() is distinct from '20261109-stock-receipt-correction-1'
    or public.get_receipt_supplier_correction_version() is distinct from '20261119-receipt-supplier-correction-1'
    or cardinality(string_to_array(updated,anchor))<>2 then
    raise exception 'The saved receipt protection has changed. No channel correction rule was installed.';
  end if;
  execute replace(updated,anchor,anchor||channel_rule);
  new_hash:=md5(pg_get_functiondef(target));

  update greenloop_private.supplier_return_installation set definition_hash=new_hash
    where object_kind='function' and object_identity='greenloop_private.supplier_return_receipt_guard()'
      and definition_hash in(md5(baseline),md5(updated));
  update greenloop_private.receipt_correction_installation set hash=new_hash
    where identity='greenloop_private.supplier_return_receipt_guard()' and hash in(md5(baseline),md5(updated));
  update greenloop_private.receipt_supplier_installation set hash=new_hash
    where identity='greenloop_private.supplier_return_receipt_guard()' and hash in(md5(baseline),md5(updated));

  if public.get_stock_receipt_correction_version() is distinct from '20261109-stock-receipt-correction-1'
    or public.get_receipt_supplier_correction_version() is distinct from '20261119-receipt-supplier-correction-1' then
    raise exception 'The saved receipt protection no longer verifies. No channel correction rule was installed.';
  end if;
end;
$install$;

commit;
