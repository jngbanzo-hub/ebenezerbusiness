-- Production: install only after the two-phase reader is available. No backfill.
begin;
create function public.claim_forwarding_manifest_sync_jobs(
  p_worker_id text, p_since timestamptz,
  p_batch_size integer default 10,
  p_lease_seconds integer default 600
) returns setof public.stockage_forwarding_manifest_registry
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if nullif(btrim(p_worker_id),'') is null
    or p_batch_size not between 1 and 25
    or p_lease_seconds not between 60 and 900 then
    raise exception 'INVALID_WORKER_CLAIM';
  end if;
  return query
  with eligible as (
    select registry_id
    from public.stockage_forwarding_manifest_registry
    where created_at>=p_since and sync_state in ('PENDING','RETRY','AWAITING_MANIFEST_IDENTITY')
      and not (sync_state='RETRY' and sync_attempt_count>=8 and next_retry_at is null)
      and (next_retry_at is null or next_retry_at<=clock_timestamp())
      and (lease_until is null or lease_until<=clock_timestamp())
    order by coalesce(next_retry_at,updated_at),registry_id
    for update skip locked
    limit p_batch_size
  )
  update public.stockage_forwarding_manifest_registry r
  set claimed_at=clock_timestamp(),claimed_by=p_worker_id,
      lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),
      last_sync_attempt_at=clock_timestamp(),updated_at=clock_timestamp()
  from eligible e where r.registry_id=e.registry_id
  returning r.*;
end $$;

revoke all on function public.claim_forwarding_manifest_sync_jobs(text,timestamptz,integer,integer) from public,anon,authenticated;
grant execute on function public.claim_forwarding_manifest_sync_jobs(text,timestamptz,integer,integer) to service_role;
create or replace function public.check_forwarding_source(
  p_registry uuid, p_worker text, p_row integer default null,
  p_day date default null, p_qr integer default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog as $$
declare
  r public.stockage_forwarding_manifest_registry;
  proof record;
  fp text;
begin
  select * into strict r from public.stockage_forwarding_manifest_registry
    where registry_id=p_registry and claimed_by=p_worker and lease_until>clock_timestamp()
      and sync_state in ('PENDING','RETRY','AWAITING_MANIFEST_IDENTITY')
      and resolution_state in ('PENDING','CERTIFIED')
      and origin_agency=manifest_sheet and tracking_code=manifest_source_tracking_code
      and canonical_weight_kg=manifest_source_weight and source_parcel_id=destination_parcel_id
      and amount_expected=amount_paid and amount_paid>0 and payment_datetime is not null
    for update;
  select q.display_number, q.assigned_at, f.created_at, o.created_at started, o.completed_at finished,
    o.payment_response->>'datePaiement' paid
    into strict proof
    from public.stockage_forwardings f
    join public.stockage_payment_orchestrations o on o.forwarding_id=f.forwarding_id
    join public.stockage_parcels p on p.parcel_id=o.parcel_id and p.forwarding_id=f.forwarding_id
    join public.stockage_events d on d.request_id=f.creation_request_id
    join public.stockage_events a on a.event_id=f.arrival_event_id
    join public.stockage_events e on e.event_id=f.delivery_event_id
    join public.cash_events c on c.event_id=f.cash_event_id
    cross join lateral public.read_native_coo_qr_proof(r.origin_agency,r.tracking_code) q
    where f.forwarding_id=r.forwarding_id and f.status='DELIVERED'
      and f.original_tracking_code=r.tracking_code and f.origin_agency=r.origin_agency
      and f.destination_agency=r.destination_agency and f.canonical_weight_kg=r.canonical_weight_kg
      and f.metadata->>'parcelId'=r.source_parcel_id::text and q.assigned_at<=f.created_at
      and f.amount_expected=r.amount_expected and f.amount_paid=r.amount_paid and f.currency='USD'
      and not exists(select 1 from public.stockage_forwardings x where x.origin_agency=f.origin_agency
        and x.original_tracking_code=f.original_tracking_code and x.forwarding_id<>f.forwarding_id
        and (x.status<>'CANCELLED_BY_COMPENSATION' or x.metadata->>'parcelId' is distinct from f.metadata->>'parcelId'))
      and d.source_request_id::text=f.forwarding_id::text and d.agency=f.origin_agency
      and d.event_type='SORTIE_POUR_ACHEMINEMENT' and d.weight_kg_delta=-r.canonical_weight_kg
      and d.tracking_code=r.tracking_code and d.parcel_count_delta=-1
      and a.source_request_id::text=f.forwarding_id::text and a.agency=f.destination_agency
      and a.event_type='ARRIVAGE_ACHEMINEMENT' and a.weight_kg_delta=r.canonical_weight_kg
      and a.parcel_count_delta=1 and d.occurred_at<=a.occurred_at and a.occurred_at<=e.occurred_at
      and o.request_id=r.payment_request_id and o.state='COMPLETED' and o.payment_created
      and o.agency=f.destination_agency and o.stockage_event_id=e.event_id and o.cash_event_id=c.event_id
      and (o.payment_response->>'nouveauSolde')::numeric=0
      and (o.payment_response->>'montantPaye')::numeric=r.amount_paid
      and o.payment_response->>'codeColis'=r.tracking_code
      and o.payment_response->>'destinationCode'=r.destination_agency
      and p.parcel_id=r.destination_parcel_id and p.delivery_status='DELIVERED'
      and p.agency=f.destination_agency and p.delivered_event_id=e.event_id
      and p.canonical_weight_kg=r.canonical_weight_kg
      and e.request_id=r.payment_request_id and e.source_request_id::text=f.forwarding_id::text
      and e.agency=f.destination_agency and e.event_type='SORTIE_APRES_PAIEMENT_TOTAL_DESTINATION'
      and e.parcel_count_delta=-1 and e.weight_kg_delta=-r.canonical_weight_kg
      and c.event_id=r.cash_event_id and c.amount=r.amount_paid and c.currency='USD'
      and c.agency=r.destination_agency and c.direction='CREDIT' and c.source_type='PAYMENT_ENGINE'
      and c.event_type='PAYMENT_CREDIT_RECORDED' and c.source_request_id=r.payment_request_id::text
      and c.source_id='payment-request:'||r.payment_request_id::text
      and not exists(select 1 from public.cash_events x where x.corrected_event_id=c.event_id)
      and not exists(select 1 from public.stockage_events x where x.target_event_id in (e.event_id,d.event_id,a.event_id))
    for share of f,o,p,d,a,e,c;
  if p_row is not null then
    if p_row<2 or p_qr is distinct from proof.display_number or p_day is null
       or p_day>(proof.created_at at time zone 'Africa/Porto-Novo')::date then
      raise exception 'SOURCE_DATE_OR_QR_CONFLICT';
    end if;
    fp:=encode(sha256(convert_to('v1|sheet='||r.origin_agency||'|tracking='||r.tracking_code||
      '|weight='||r.canonical_weight_kg::numeric(16,3)::text||'|date='||to_char(p_day,'YYYY-MM-DD'),'UTF8')),'hex');
    if r.resolution_state='PENDING' and r.manifest_source_row is null and r.manifest_source_date is null
       and r.manifest_source_fingerprint is null then
      update public.stockage_forwarding_manifest_registry set manifest_source_row=p_row,
        manifest_source_date=p_day,manifest_source_fingerprint=fp,resolution_state='CERTIFIED',
        updated_at=clock_timestamp() where registry_id=p_registry and lease_until>clock_timestamp()
        returning * into strict r;
    elsif (r.manifest_source_row,r.manifest_source_date,r.manifest_source_fingerprint)
        is distinct from (p_row,p_day,fp) then raise exception 'SOURCE_DRIFT'; end if;
  end if;
  return jsonb_build_object('qr',proof.display_number,'paidAt',proof.paid,'parcel',r.source_parcel_id,
    'started',proof.started,'finished',proof.finished,
    'forwarding',r.forwarding_id,'payment',r.payment_request_id,'fingerprint',fp,
    'row',r.manifest_source_row,'day',r.manifest_source_date);
end $$;
revoke all on function public.check_forwarding_source(uuid,text,integer,date,integer) from public,anon,authenticated;
grant execute on function public.check_forwarding_source(uuid,text,integer,date,integer) to service_role;
commit;
