-- Allow two concurrent Grade detail reads and leave the rest of the API pool
-- available to office verification, sign-in and normal workflow requests.
begin;
set local lock_timeout = '2s';
do $install$
declare
  target constant regprocedure := 'public.get_stock_grade_phone_details_v1(jsonb,text,integer,text,text)';
  original text := pg_get_functiondef(target);
  before_hash text := md5(original);
  old_gate text := $old$if not pg_try_advisory_xact_lock(1131743568, 427) then
   raise exception 'Stock Grade phone details are busy. Try again shortly.' using errcode='55P03';
 end if;$old$;
  new_gate text := $new$if not pg_try_advisory_xact_lock(1131743568, 427) then
   if not pg_try_advisory_xact_lock(1131743568, 428) then
     raise exception 'Stock Grade phone details are busy. Try again shortly.' using errcode='55P03';
   end if;
 end if;$new$;
begin
  if not exists(select 1 from greenloop_private.grade_phone_details_installation
    where to_regprocedure(identity)=target and hash=before_hash)
     or strpos(original,'greenloop_private.require_office_network()')=0
     or strpos(original,$check$greenloop_private.rp_require('stock_grade_analysis','search')$check$)=0
     or has_function_privilege('anon',target,'EXECUTE')
     or not has_function_privilege('authenticated',target,'EXECUTE') then
    raise exception 'Verified grade detail access and pool recovery are required.';
  end if;

  original := replace(original,chr(13),'');
  old_gate := replace(old_gate,chr(13),'');
  new_gate := replace(new_gate,chr(13),'');
  if strpos(original,new_gate)>0 then return; end if;
  if cardinality(string_to_array(original,old_gate))<>2 then
    raise exception 'The current grade detail connection guard differs.';
  end if;
  execute replace(original,old_gate,new_gate);
  update greenloop_private.grade_phone_details_installation
    set hash=md5(pg_get_functiondef(target))
    where to_regprocedure(identity)=target and hash=before_hash;
end;
$install$;
commit;
