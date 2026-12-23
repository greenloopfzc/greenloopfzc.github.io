-- Independent RMA access and optional phone return reasons.
begin;
set local lock_timeout = '8s';

do $install$
declare
  legacy_signature regprocedure;
  target record;
  stamps record;
  old_ddl text;
  new_ddl text;
  old_hash text;
  new_hash text;
  permission_check text;
  old_check_hash text;
  new_check_hash text;
  allowed_pattern constant text := '(v_allowed_pages[[:space:]]+constant[[:space:]]+text\[\][[:space:]]*:=[[:space:]]*array\[)([^;]*)(\]::text\[\];)';
  read_only_pattern constant text := '(where[[:space:]]+user_id[[:space:]]*=[[:space:]]*p_user_id[[:space:]]+and[[:space:]]+page_key[[:space:]]+in[[:space:]]*\()([^;]*)(\);)';
  role_pattern constant text := $$case[[:space:]]+when[[:space:]]+v_pages[[:space:]]*&&[[:space:]]*array\['stock_received'[[:space:]]*,[[:space:]]*'imei_entry'\]::text\[\][[:space:]]+then[[:space:]]+'receiving'[[:space:]]+end[[:space:]]*,$$;
  rule_names constant text[] := array[
    'get_rma_intake_v1','receive_customer_rma_v1','get_rma_cases_v1',
    'get_rma_receipt_customers_v1','get_rma_receipts_v1','create_rma_receipt_v1',
    'preview_rma_receipt_phone_v1','save_rma_receipt_phone_v1'
  ];
begin
  if to_regprocedure('public.get_rma_user_access_version()') is not null then
    if public.get_rma_user_access_version() is distinct from '20261223-rma-user-access-1' then
      raise exception 'The installed RMA access update could not be verified.';
    end if;
    return;
  end if;

  if public.get_rma_correction_version() is distinct from '20261223-rma-correction-2'
     or public.get_rma_sidebar_badge_version() is distinct from '20261130-rma-sidebar-badge-1' then
    raise exception 'Verify the existing RMA Correction and sidebar updates before installing RMA access.';
  end if;
  if exists(select 1 from greenloop_private.page_capability_catalog where page_key='rma')
     or exists(select 1 from public.user_page_permissions where page_key='rma')
     or (select count(*) from greenloop_private.capability_rpc_rules where rpc_name=any(rule_names)
         and rule->>'page'='stock_received')<>cardinality(rule_names) then
    raise exception 'The previous RMA permission mappings do not match.';
  end if;

  select to_regprocedure(implementation) into strict legacy_signature
    from greenloop_private.capability_routines
    where to_regprocedure(identity)='public.save_user_page_access(uuid,text,text,boolean,text[])'::regprocedure;
  if legacy_signature is null then raise exception 'The legacy User Access validator could not be verified.'; end if;

  for target in select * from (values
    (legacy_signature,allowed_pattern,$$\1\2,'rma'\3$$),
    ('greenloop_private.rma_require_intake(boolean,text)'::regprocedure,
     $$greenloop_private\.pf_cap\([[:space:]]*'stock_received'[[:space:]]*,[[:space:]]*p_capability[[:space:]]*\)$$,
     $$greenloop_private.pf_cap('rma',p_capability)$$),
    ('greenloop_private.rma_sidebar_badge()'::regprocedure,
     $$greenloop_private\.sbn_can\([[:space:]]*'stock_received'[[:space:]]*\)$$,
     $$greenloop_private.sbn_can('rma')$$),
    ('public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid)'::regprocedure,
     $$elsif[[:space:]]+length\(reason\)[[:space:]]*<[[:space:]]*2[[:space:]]+then[[:space:]]+raise[[:space:]]+exception[[:space:]]+'Enter a return reason\.'[[:space:]]+using[[:space:]]+errcode='22023';$$,
     $$elsif length(reason)=1 then
    raise exception 'Enter at least two characters for the return reason, or leave it blank.' using errcode='22023';$$),
    ('public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure,
     $$length\(reason\)[[:space:]]+not[[:space:]]+between[[:space:]]+2[[:space:]]+and[[:space:]]+1000$$,
     $$(length(reason)=1 or length(reason)>1000)$$),
    ('greenloop_private.rmac_review(text,uuid,uuid,jsonb,text)'::regprocedure,
     $$length\(changed_reason\)[[:space:]]+not[[:space:]]+between[[:space:]]+2[[:space:]]+and[[:space:]]+1000$$,
     $$(length(changed_reason)=1 or length(changed_reason)>1000)$$),
    ('public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid)'::regprocedure,
     $$corrected_reason[[:space:]]*:=[[:space:]]*btrim\(p_proposed->>'reason'\);$$,
     $$corrected_reason:=btrim(coalesce(p_proposed->>'reason',''));$$)
  ) changes(signature,pattern,replacement)
  loop
    old_ddl:=pg_get_functiondef(target.signature);
    old_hash:=md5(old_ddl);
    if (select count(*) from regexp_matches(old_ddl,target.pattern,'g'))<>1 then
      raise exception 'Unexpected RMA access boundary in %.',target.signature;
    end if;
    new_ddl:=regexp_replace(old_ddl,target.pattern,target.replacement);
    if target.signature=legacy_signature then
      if (select count(*) from regexp_matches(new_ddl,read_only_pattern,'g'))<>1
         or (select count(*) from regexp_matches(new_ddl,role_pattern,'g'))<>1 then
        raise exception 'The legacy default access level or role assignment boundary changed.';
      end if;
      new_ddl:=regexp_replace(new_ddl,read_only_pattern,$$\1\2,'rma'\3$$);
      new_ddl:=regexp_replace(new_ddl,role_pattern,$$\& case when 'rma' = any(v_pages) then 'rma' end,$$);
      if strpos(new_ddl,$$case when 'rma' = any(v_pages) then 'rma' end$$)=0
         or not ((regexp_match(new_ddl,allowed_pattern))[2] like '%''rma''%')
         or not ((regexp_match(new_ddl,read_only_pattern))[2] like '%''rma''%') then
        raise exception 'The RMA page validator patch could not be verified.';
      end if;
    elsif strpos(new_ddl,target.replacement)=0 then
      raise exception 'The RMA guard patch could not be verified.';
    end if;
    if target.signature='public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure then
      new_ddl:=replace(new_ddl,'Review the IMEI and enter an RMA return reason.','Review the IMEI and any supplied return reason.');
    elsif target.signature='greenloop_private.rmac_review(text,uuid,uuid,jsonb,text)'::regprocedure then
      new_ddl:=replace(new_ddl,'Enter a return reason and a reference of up to 120 characters.',
        'Review the optional return reason and use at most 120 characters for the reference.');
    end if;
    execute new_ddl;
    new_hash:=md5(pg_get_functiondef(target.signature));
    update greenloop_private.capability_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target.signature and original_hash=old_hash;
    update greenloop_private.office_routines set original_hash=new_hash
      where to_regprocedure(implementation)=target.signature and original_hash=old_hash;
    for stamps in
      select i.table_name,i.column_name as identity_column,h.column_name as hash_column
      from information_schema.columns i join information_schema.columns h using(table_schema,table_name)
      where i.table_schema='greenloop_private' and i.table_name like '%\_installation'
        and i.column_name in ('identity','function_identity','object_identity')
        and h.column_name in ('hash','before_hash','definition_hash')
        and i.data_type='text' and h.data_type='text'
    loop
      execute format('update greenloop_private.%I set %I=$1 where replace(replace(%I,'' '',''''),''public.'','''')=replace(replace($2,'' '',''''),''public.'','''') and %I=$3',
        stamps.table_name,stamps.hash_column,stamps.identity_column,stamps.hash_column)
      using new_hash,target.signature::text,old_hash;
    end loop;
  end loop;

  select pg_get_expr(conbin,conrelid),md5(pg_get_constraintdef(oid)||convalidated::text)
    into strict permission_check,old_check_hash
    from pg_constraint where conrelid='public.user_page_permissions'::regclass
      and conname='user_page_permissions_page_key_check' and convalidated;
  if strpos(permission_check,$$'stock_received'$$)=0 then
    raise exception 'The legacy page permission constraint changed.';
  end if;
  alter table public.user_page_permissions drop constraint user_page_permissions_page_key_check;
  execute format('alter table public.user_page_permissions add constraint user_page_permissions_page_key_check check ((%s) or page_key=%L)',
    permission_check,'rma');
  select md5(pg_get_constraintdef(oid)||convalidated::text) into strict new_check_hash
    from pg_constraint where conrelid='public.user_page_permissions'::regclass
      and conname='user_page_permissions_page_key_check' and convalidated;
  for stamps in
    select distinct c.table_name from information_schema.columns c
    where c.table_schema='greenloop_private' and c.table_name like '%\_installation'
      and c.column_name in ('object_kind','object_identity','definition_hash')
    group by c.table_name having count(*)=3
  loop
    execute format('update greenloop_private.%I set definition_hash=$1 where object_kind=''constraint'' and object_identity=''user_page_permissions_page_key_check'' and definition_hash=$2',
      stamps.table_name) using new_check_hash,old_check_hash;
  end loop;

  if not exists(select 1 from pg_constraint where conrelid='greenloop_private.customer_rma_cases'::regclass
      and conname='customer_rma_cases_reason_check' and convalidated
      and pg_get_constraintdef(oid) ~ 'length\(reason\).*>= 2.*<= 1000') then
    raise exception 'The existing RMA reason constraint changed.';
  end if;
  alter table greenloop_private.customer_rma_cases drop constraint customer_rma_cases_reason_check;
  alter table greenloop_private.customer_rma_cases add constraint customer_rma_cases_reason_check
    check (reason='' or length(reason) between 2 and 1000);

  insert into greenloop_private.page_capability_catalog(page_key,capabilities) values
    ('rma','[{"key":"view","label":"View page","write":false},
             {"key":"entry","label":"Receive RMA stock and save RMA phones","write":true}]');

  -- Keep the prior effective read/write access, including view-only users.
  with granted as (
    select p.user_id,p.assigned_by,
      case when p.access_level='edit' and caps.value?'entry' then 'edit' else 'view' end as access_level
    from public.user_page_permissions p
    join public.user_profiles u on u.id=p.user_id
    cross join lateral (select greenloop_private.user_capabilities(p.user_id)->'stock_received' as value) caps
    where p.page_key='stock_received' and p.access_level in ('view','edit') and caps.value?'view'
      and not greenloop_private.damage_tv_only(u.id)
      and exists (select 1 from public.user_roles ur join public.roles r on r.id=ur.role_id
        where ur.user_id=u.id and r.role_key::text in ('owner','super_admin','manager','receiving','rma'))
  ), inserted as (
    insert into public.user_page_permissions(user_id,page_key,access_level,assigned_by)
      select user_id,'rma',access_level,assigned_by from granted
    returning user_id,access_level
  )
  update greenloop_private.user_page_capabilities c
    set capabilities=jsonb_set(c.capabilities,'{rma}',case when a.access_level='edit'
      then '["view","entry"]'::jsonb else '["view"]'::jsonb end)
    from inserted a where c.user_id=a.user_id;

  update greenloop_private.capability_rpc_rules set rule=jsonb_set(rule,'{page}','"rma"')
    where rpc_name=any(rule_names);
  update greenloop_private.page_capability_installation set hash=case identity
    when 'catalog' then (select md5(jsonb_agg(to_jsonb(c) order by page_key)::text) from greenloop_private.page_capability_catalog c)
    when 'rules' then (select md5(jsonb_agg(to_jsonb(r) order by rpc_name)::text) from greenloop_private.capability_rpc_rules r)
    end where identity in ('catalog','rules');
end;
$install$;

create or replace function public.get_rma_user_access_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $version$
  select case when public.get_rma_correction_version()='20261223-rma-correction-2'
    and public.get_rma_sidebar_badge_version()='20261130-rma-sidebar-badge-1'
    and exists(select 1 from greenloop_private.page_capability_catalog where page_key='rma'
      and capabilities @> '[{"key":"view","write":false},{"key":"entry","write":true}]'
      and jsonb_array_length(capabilities)=2)
    and (select count(*)=8 from greenloop_private.capability_rpc_rules
      where rpc_name in ('get_rma_intake_v1','receive_customer_rma_v1','get_rma_cases_v1',
        'get_rma_receipt_customers_v1','get_rma_receipts_v1','create_rma_receipt_v1',
        'preview_rma_receipt_phone_v1','save_rma_receipt_phone_v1')
      and rule->>'page'='rma')
    and exists(select 1 from pg_constraint where conrelid='public.user_page_permissions'::regclass
      and conname='user_page_permissions_page_key_check' and convalidated and strpos(pg_get_constraintdef(oid),$$'rma'$$)>0)
    and exists(select 1 from pg_constraint where conrelid='greenloop_private.customer_rma_cases'::regclass
      and conname='customer_rma_cases_reason_check' and convalidated
      and strpos(pg_get_constraintdef(oid),$$reason = ''::text$$)>0)
    and strpos(pg_get_functiondef('public.save_rma_receipt_phone_v1(uuid,text,text,text,text,boolean,jsonb,uuid)'::regprocedure),
      'length(reason)=1')>0
    and strpos(pg_get_functiondef('public.receive_customer_rma_v1(text,boolean,text,text,text,uuid)'::regprocedure),
      'length(reason)=1 or length(reason)>1000')>0
    and strpos(pg_get_functiondef('greenloop_private.rmac_review(text,uuid,uuid,jsonb,text)'::regprocedure),
      'length(changed_reason)=1 or length(changed_reason)>1000')>0
    and strpos(pg_get_functiondef('public.apply_rma_correction_v1(text,uuid,uuid,jsonb,text,text,uuid)'::regprocedure),
      $$corrected_reason:=btrim(coalesce(p_proposed->>'reason',''));$$)>0
    and strpos(pg_get_functiondef('greenloop_private.rma_require_intake(boolean,text)'::regprocedure),
      $$greenloop_private.pf_cap('rma',p_capability)$$)>0
    and strpos(pg_get_functiondef('greenloop_private.rma_sidebar_badge()'::regprocedure),
      $$greenloop_private.sbn_can('rma')$$)>0
    and exists (select 1 from greenloop_private.capability_routines
      where to_regprocedure(identity)='public.save_user_page_access(uuid,text,text,boolean,text[])'::regprocedure
        and original_hash=md5(pg_get_functiondef(to_regprocedure(implementation)))
        and strpos(pg_get_functiondef(to_regprocedure(implementation)), $$case when 'rma' = any(v_pages) then 'rma' end$$)>0)
  then '20261223-rma-user-access-1' end
$version$;
revoke all on function public.get_rma_user_access_version() from public,anon,authenticated;
grant execute on function public.get_rma_user_access_version() to anon,authenticated;

do $verify$
begin
  if public.get_rma_user_access_version() is distinct from '20261223-rma-user-access-1' then
    raise exception 'RMA User Access installation could not be verified.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_rma_user_access_version() as installed_rma_user_access_version;
