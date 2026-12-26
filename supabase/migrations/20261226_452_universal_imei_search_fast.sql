-- Narrow Universal IMEI Search to relevant records before classifying or ranking them. Apply after SQL451.
begin;
set local search_path=pg_catalog,public;
set local lock_timeout='5s';

do $preflight$
begin
  perform pg_advisory_xact_lock(hashtextextended('greenloop.universal_imei_search.452',0));
  if to_regprocedure('public.get_universal_imei_search_version()') is null then
    raise exception 'Install Universal IMEI Search SQL451 before this update.';
  end if;
  if coalesce(public.get_universal_imei_search_version(),'') not in
    ('20261224-universal-imei-search-1','20261226-universal-imei-search-2') then
    raise exception 'The installed Universal IMEI Search could not be verified.';
  end if;
end;
$preflight$;

-- Use the Ready Stock eligibility and latest pass rule for RMA devices only.
-- Include other jobs on those devices to retain the original winning-job rule.
create or replace function greenloop_private.uis_ready_cases(p_devices uuid[])
returns table(job_id uuid, device_id uuid, final_grade text, passed_at timestamptz)
language sql stable set search_path = pg_catalog, public
as $ready$
  select distinct on (d.id) j.id, d.id,
    coalesce(nullif(btrim(pass.final_grade), ''), 'Unspecified'), pass.inspected_at
  from public.jobs j
  join public.devices d on d.id = j.device_id and d.deleted_at is null
  cross join lateral (
    select q.final_grade, q.inspected_at from greenloop_private.qdr_ready_outcomes q
    where q.job_id = j.id and q.result = 'pass'
    order by q.inspected_at desc
    limit 1
  ) pass
  where j.device_id=any(p_devices) and j.deleted_at is null
    and (
      j.current_status in ('qc_passed','production_pending','production_completed','ready_for_packing','ready_for_shipment')
      or (
        j.current_status in ('box_entry','accounts_pending')
        and exists (
          select 1 from public.export_box_items i
          join greenloop_private.box_workflow w on w.box_id = i.box_id
          where i.job_id = j.id and i.device_id = d.id and w.state in ('draft','accounts','recheck')
        )
      )
    )
    and not exists (
      select 1 from public.export_box_items i
      join greenloop_private.box_workflow w on w.box_id = i.box_id
      where i.job_id = j.id and i.device_id = d.id and w.state in ('exported','legacy')
    )
    and not exists (
      select 1 from greenloop_private.chaman_lines c
      where c.device_id = d.id and c.voided_at is null and c.phase <> 'company'
    )
    and not exists (
      select 1 from public.supplier_returns r
      where (r.job_id = j.id or (r.job_id is null and r.device_id = j.device_id))
        and r.archived_at is null and r.status in ('requested','approved','returned')
    )
  order by d.id, pass.inspected_at desc, j.id;
$ready$;
-- Map exact receiving batches to original receipts without reading stock returns
-- or calculating received/returned quantities for every search keystroke.
create or replace function greenloop_private.uis_receipts(p_names boolean)
returns table(batch_id uuid,root_id uuid,batch_label text,invoice_number text,
  supplier_label text,safe_name text,received_at timestamptz)
language sql stable set search_path=pg_catalog,public as $fn$
  with recursive edges as materialized (
    select e.original_batch_id parent,e.replacement_batch_id child
    from greenloop_private.srp_receipts e join public.receiving_batches b on b.id=e.replacement_batch_id
  ), family as (
    select b.id root,b.id batch,array[b.id] path
    from public.receiving_batches b
    where not exists(select 1 from edges e where e.child=b.id) and to_jsonb(b)->>'deleted_at' is null
    union all
    select f.root,e.child,f.path||e.child from family f join edges e on e.parent=f.batch
    where not e.child=any(f.path)
  ), mapped as (
    select distinct on(batch) batch,root from family order by batch,(batch=root) desc,root
  )
  select m.batch,m.root,
    case when b.planned_quantity is not null then b.batch_number||'-('||b.planned_quantity||')' else b.batch_number end,
    b.invoice_number,
    case when b.planned_quantity is not null and s.supplier_code is not null
      then s.supplier_code||'-('||b.planned_quantity||')' else s.supplier_code end,
    case when p_names then s.company_name end,b.received_at
  from mapped m join public.receiving_batches b on b.id=m.root
  left join public.suppliers s on s.id=b.supplier_id
$fn$;

create or replace function greenloop_private.uis_rma(p_names boolean)
returns table(kind text,id uuid,caption text,detail text,device_id uuid,imei text,fields jsonb)
language sql stable set search_path=pg_catalog,public as $fn$
  with access as materialized (select greenloop_private.uis_scope('rma_case') allowed),
  cases as materialized (
    select r.*,b.received_on,b.receipt_no,b.id receipt_id,c.customer_code,case when p_names then c.company_name end customer_name
    from access a join greenloop_private.customer_rma_cases r on a.allowed
    left join greenloop_private.rma_receipt_entries e on e.case_id=r.id and e.device_id=r.device_id
    left join greenloop_private.rma_receipts b on b.id=e.receipt_id
    left join public.customers c on c.id=coalesce(r.customer_id,b.customer_id)
  ), ready as materialized (
    select q.job_id,q.device_id
    from greenloop_private.uis_ready_cases(array(select distinct device_id from cases)) q
  ), receipts as (
    select b.id, 'RMA-'||extract(year from b.received_on)||'-'
      ||lpad(b.receipt_no::text,greatest(4,length(b.receipt_no::text)),'0') receipt_number,
      b.received_on,b.quantity,b.entered_quantity,c.customer_code,case when p_names then c.company_name end customer_name
    from access a join greenloop_private.rma_receipts b on a.allowed left join public.customers c on c.id=b.customer_id
  ), classified as (
    select r.*,d.imei_1,d.model,d.storage_gb,d.color,
      case when exported.verified then 'Re-exported'
        when j.id is null or d.id is null or j.deleted_at is not null or d.deleted_at is not null then 'Record unavailable'
        when ready.job_id is not null and greenloop_private.rma_ready_after_qc(r.job_id,r.opening_stock,r.recorded_at) then 'RMA Ready'
        when j.current_status in ('received','initial_qc_pending') then 'Received'
        else 'In Repair' end status,exported.box_number reexport_box,rn.receipt_number
    from cases r
    left join public.jobs j on j.id=r.job_id and j.device_id=r.device_id
    left join public.devices d on d.id=r.device_id
    left join ready on ready.job_id=r.job_id and ready.device_id=r.device_id
    left join receipts rn on rn.id=r.receipt_id
    left join lateral (
      select true verified,b.box_number from public.export_box_items i
      join greenloop_private.box_workflow w on w.box_id=i.box_id and w.state='exported'
      left join public.export_boxes b on b.id=i.box_id
      where i.job_id=r.job_id and i.device_id=r.device_id
      order by w.verified_at desc nulls last,i.box_id limit 1
    ) exported on true
  )
  select 'rma_case',r.id,coalesce(r.imei_1::text,r.receipt_number,'RMA case'),
    concat_ws(' · ',r.status,r.model,r.receipt_number,r.customer_code,r.customer_name),
    r.device_id,case when r.status<>'Record unavailable' then r.imei_1::text end,jsonb_build_object('Record type','RMA case','IMEI',r.imei_1,'Status',r.status,
      'Model / GB',concat_ws(' ',r.model,r.storage_gb,r.color),'Receipt number',r.receipt_number,'Customer code',r.customer_code,
      'Customer',r.customer_name,'Original box',r.original_box_number,'Re-export box',r.reexport_box,'Return reason',case when p_names then r.reason end,
      'UAE date',coalesce(r.received_on,(r.recorded_at at time zone 'Asia/Dubai')::date))
  from classified r
  union all
  select 'rma_receipt',r.id,r.receipt_number,
    concat_ws(' · ',r.customer_code,r.customer_name,r.received_on::text,r.entered_quantity||' of '||r.quantity||' entered'),
    null::uuid,null::text,jsonb_build_object('Record type','RMA receipt','Receipt number',r.receipt_number,
      'Customer code',r.customer_code,'Customer',r.customer_name,'UAE receipt date',r.received_on)
  from receipts r
$fn$;

create or replace function greenloop_private.uis_work_filtered(p_kind text,p_patterns text[])
returns table(kind text,work_key text,label text,device_id uuid)
language sql stable set search_path=pg_catalog,public as $fn$
  with grants as materialized (
    select greenloop_private.uis_scope('technician') and (p_kind is null or p_kind='technician') tech,
      greenloop_private.uis_scope('part') and (p_kind is null or p_kind='part') parts,
      greenloop_private.uis_scope('service') and (p_kind is null or p_kind='service') services
  ), qc_services as materialized (
    select f.check_item from (
      select distinct f.check_item from grants g join public.initial_qc_findings f on g.services and f.issue_found
    ) f where public.is_initial_qc_service(f.check_item)
  ), facts as materialized (
    select 'technician' kind,coalesce(nullif(btrim(s.assigned_technician_name),''),t.full_name) label,w.device_id,j.id job_id
    from grants g join public.job_work_order_steps s on g.tech
    join public.job_work_orders w on w.id=s.work_order_id join public.jobs j on j.id=w.job_id
    left join public.technician_roster t on t.id=s.assigned_technician_roster_id
    union all
    select 'technician',t.technician_name,t.device_id,t.job_id from grants g join public.technician_job_timers t on g.tech
    union all
    select 'technician',h.previous_timer->>'technician_name',h.device_id,h.job_id
    from grants g join greenloop_private.technician_timer_handovers h on g.tech
    union all
    select 'part',p.part_name,q.device_id,q.job_id
    from grants g join public.initial_qc_part_requirements p on g.parts
    join public.initial_qc_inspections q on q.id=p.inspection_id and q.job_id=p.job_id
    union all
    select 'part',r.part_name,r.device_id,r.job_id from grants g join public.job_part_requests r on g.parts
    union all
    select 'part',m.part_name,m.device_id,m.job_id from grants g join public.lab_manual_part_installations m on g.parts
    union all
    select 'service',f.check_item,q.device_id,q.job_id
    from qc_services n join public.initial_qc_findings f on f.check_item=n.check_item and f.issue_found
    join public.initial_qc_inspections q on q.id=f.inspection_id
    union all
    select 'service',s.service_name,j.device_id,j.id from grants g
    join public.lab_service_reviews s on g.services and s.is_required join public.jobs j on j.id=s.job_id
    union all
    select 'service',n.name,j.device_id,j.id from grants g join greenloop_private.lab_only_services s on g.services
    join public.jobs j on j.id=s.job_id cross join lateral jsonb_array_elements_text(s.names)n(name)
    union all
    select 'service',case jsonb_typeof(n.item) when 'string' then n.item#>>'{}' else n.item->>'name' end,o.device_id,o.job_id
    from grants g join greenloop_private.parts_flow_orders o on g.services
    cross join lateral jsonb_array_elements(o.services)n(item)
  ), labels as materialized (
    select kind,label,btrim(label) trimmed,greenloop_private.pp_key(label) work_key
    from (select distinct kind,label from facts where nullif(btrim(label),'') is not null) raw
    where p_patterns is null
      or greenloop_private.uis_normalize(concat_ws(' ',raw.kind,raw.label)) like all(p_patterns)
  )
  select distinct f.kind,l.work_key,l.trimmed,f.device_id
  from labels l join facts f on f.kind=l.kind and f.label=l.label
  join public.jobs j on j.id=f.job_id and j.device_id=f.device_id and j.deleted_at is null
  join public.devices d on d.id=f.device_id and d.deleted_at is null
$fn$;

-- Retain the related-phone reader contract and saved association rules.
create or replace function greenloop_private.uis_work(p_kind text default null)
returns table(kind text,work_key text,label text,device_id uuid)
language sql stable set search_path=pg_catalog,public as $fn$
  select * from greenloop_private.uis_work_filtered(p_kind,null)
$fn$;

create or replace function public.search_greenloop_universal_v1(p_query text,p_offset integer default 0)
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
  term:=greenloop_private.uis_normalize(p_query);
  if term='' then return jsonb_build_object('items','[]'::jsonb,'has_more',false,'next_offset',null,'exact_match',false); end if;
  tokens:=string_to_array(term,' ');
  names:=coalesce(public.get_my_partner_name_access(),false);

  patterns:=array(select '%'||token||'%' from unnest(tokens) token);
  with mapping as materialized (
    select * from greenloop_private.uis_receipts(names)
  ), latest_job as materialized (
    select distinct on(j.device_id) j.device_id,j.job_number,j.receiving_batch_id,j.customer_id,j.supplier_id
    from public.jobs j where j.deleted_at is null order by j.device_id,j.created_at desc nulls last,j.id desc
  ), visible_states as materialized (
    select state from (values ('draft'),('accounts'),('recheck'),('exported'),('legacy')) states(state)
    where greenloop_private.imei_box_visible(state)
  ), work_groups as materialized (
    select kind,work_key,min(label) label,count(distinct device_id) phones
    from greenloop_private.uis_work_filtered(null,patterns)
    group by kind,work_key
  ), candidates as (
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
        c.customer_code,case when names then c.company_name end,'Phone IMEI Device')) like all(patterns)
    union all
    select 'receipt',r.batch_id::text,r.batch_label,concat_ws(' · ',r.invoice_number,r.supplier_label,r.safe_name),
      jsonb_build_object('invoice_number',r.invoice_number),jsonb_build_object('Record type','Stock receipt batch invoice',
        'Batch',r.batch_label,'Invoice',r.invoice_number,'Supplier code',r.supplier_label,'Supplier',r.safe_name,
        'UAE receipt date',(r.received_at at time zone 'Asia/Dubai')::date)
    from mapping r where r.batch_id=r.root_id
    union all
    select 'box',b.id::text,b.box_number,concat_ws(' · ',initcap(w.state::text),w.customer_code,case when names then w.customer_name end),
      jsonb_build_object('box_number',b.box_number,'state',w.state,'first_verified_at',w.first_verified_at,'saved_at',w.saved_at),
      jsonb_build_object('Box number',b.box_number,'Status',case when w.state in ('exported','legacy') then 'Exported' else w.state::text end,
        'Customer code',w.customer_code,'Customer',case when names then w.customer_name end,
        'UAE export date',(w.first_verified_at at time zone 'Asia/Dubai')::date,'Record type','Box')
    from visible_states s join greenloop_private.box_workflow w on w.state::text=s.state join public.export_boxes b on b.id=w.box_id
    union all
    select r.kind,r.id::text,r.caption,r.detail,jsonb_build_object('imei_1',r.imei),r.fields
    from greenloop_private.uis_rma(names) r
    union all
    select w.kind,w.work_key,w.label,w.phones||' matching phones','{}'::jsonb,
      jsonb_build_object(initcap(w.kind),w.label,'Record type',w.kind)
    from work_groups w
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
  select jsonb_build_object('items',coalesce(jsonb_agg(
    jsonb_build_object('kind',kind,'id',key,'identifier',caption,'title',caption,'detail',detail,'matched_field',matched_field)
      ||target order by n) filter(where n<=12),'[]'),
    'has_more',count(*)>12,'next_offset',case when count(*)>12 then p_offset+12 end,
    'exact_match',count(*)=1 and min(score)=0)
  into result from numbered;
  return result;
end;
$fn$;

revoke all on function greenloop_private.uis_ready_cases(uuid[]),greenloop_private.uis_receipts(boolean),
  greenloop_private.uis_work_filtered(text,text[]),greenloop_private.uis_work(text),
  greenloop_private.uis_rma(boolean),public.search_greenloop_universal_v1(text,integer) from public,anon,authenticated;
grant execute on function public.search_greenloop_universal_v1(text,integer) to authenticated;

insert into greenloop_private.universal_imei_search_installation
select sig,md5(replace(pg_get_functiondef(sig::regprocedure),chr(13),'')) from unnest(array[
  'greenloop_private.uis_ready_cases(uuid[])','greenloop_private.uis_receipts(boolean)',
  'greenloop_private.uis_work_filtered(text,text[])','greenloop_private.uis_work(text)',
  'greenloop_private.uis_rma(boolean)','public.search_greenloop_universal_v1(text,integer)'
]) sig on conflict(identity) do update set hash=excluded.hash;

create or replace function public.get_universal_imei_search_version()
returns text language sql stable security definer set search_path=pg_catalog,public as $fn$
  select case when public.get_imei_box_steps_version()='20261211-imei-box-steps-1'
    and (select count(*)=12 and bool_and(coalesce(hash=md5(replace(pg_get_functiondef(to_regprocedure(identity)),chr(13),'')),false))
      from greenloop_private.universal_imei_search_installation)
    and not exists(select 1 from greenloop_private.universal_imei_search_installation
      where has_function_privilege('anon',to_regprocedure(identity),'EXECUTE')
        or has_function_privilege('authenticated',to_regprocedure(identity),'EXECUTE') is distinct from (identity like 'public.%'))
    and (select count(*)=2 from greenloop_private.capability_rpc_rules
      where rpc_name in ('search_greenloop_universal_v1','get_universal_imei_matches_v1')
        and rule='{"page":"imei_search","capability":"search","read":true}'::jsonb)
    then '20261226-universal-imei-search-2' end
$fn$;
revoke all on function public.get_universal_imei_search_version() from public,anon,authenticated;
grant execute on function public.get_universal_imei_search_version() to anon,authenticated;

do $verify$
begin
  if public.get_universal_imei_search_version() is distinct from '20261226-universal-imei-search-2' then
    raise exception 'Universal IMEI Search installation failed verification.';
  end if;
end;
$verify$;
notify pgrst,'reload schema';
commit;
select public.get_universal_imei_search_version() as installed_universal_imei_search_version;
