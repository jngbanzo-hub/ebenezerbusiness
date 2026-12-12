begin;
create function public.read_native_coo_qr_proof(p_agency text,p_code text)
returns table(display_number bigint,assigned_at timestamptz)
language sql stable security definer set search_path=pg_catalog
as $proof$
  select q.display_number::bigint,q.assigned_at
  from public.qr_labels q join public.qr_audit_events a on a.qr_id=q.qr_id
  where p_agency in ('FIH','LSHI','KLZ') and q.agency=p_agency and q.tracking_code=p_code
    and q.status='ASSIGNED' and q.version=2 and q.assigned_at is not null and q.revoked_at is null
    and a.action='INITIAL_ASSIGNMENT' and a.old_status='UNASSIGNED' and a.new_status='ASSIGNED'
    and a.old_agency is null and a.old_tracking_code is null
    and a.new_agency=q.agency and a.new_tracking_code=q.tracking_code
    and a.version_before=1 and a.version_after=q.version and a.occurred_at<=q.assigned_at
    and (select count(*) from public.qr_audit_events h where h.qr_id=q.qr_id)=1
    and not exists(select 1 from public.qr_labels other where other.qr_id<>q.qr_id
                   and other.agency=p_agency and other.tracking_code=p_code)
    and not exists(select 1 from public.qr_audit_events h where h.qr_id<>q.qr_id
                   and ((h.old_agency=p_agency and h.old_tracking_code=p_code)
                   or (h.new_agency=p_agency and h.new_tracking_code=p_code)));
$proof$;
revoke all on function public.read_native_coo_qr_proof(text,text) from public,anon,authenticated,service_role;
grant execute on function public.read_native_coo_qr_proof(text,text) to service_role;
commit;
