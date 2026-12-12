import "server-only";
import { createClient } from "@supabase/supabase-js";
import { readAdminPayments, readCanonicalPaymentsByRequestIds } from "@/server/admin-payments-sheets";
import { confirmedCooPaymentSnapshot, confirmedDeliveryEvidence } from "@/server/agent-collected-payment-match";

// The bearer remains the manifest relay's credential. No DB credential, actor,
// contact, raw ledger, or arbitrary database selection is exposed to Sheets.
export async function readNativeCooCertificate(agency:"FIH"|"LSHI"|"KLZ",code:string) {
  const db=createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!,process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {auth:{autoRefreshToken:false,persistSession:false}}).schema("public");
  const conflict={state:"CONFLICT"} as const;
  const {data:ps,error}=await db.from("stockage_parcels")
    .select("parcel_id,forwarding_id,tracking_code,agency,canonical_weight_kg,weight_source_reference,delivery_status,delivered_event_id,delivered_by")
    .eq("agency",agency).eq("tracking_code",code).is("forwarding_id",null).limit(2);
  if(error)throw error;
  if(!ps?.length)return {state:"NO_HANDOVER"};
  if(ps.length!==1)return conflict;
  const p=ps[0];
  if(p.delivery_status==="AVAILABLE" && !p.delivered_event_id)return {state:"NO_HANDOVER"};
  const ref=String(p.weight_source_reference??""), kg=Number(p.canonical_weight_kg);
  if(p.delivery_status!=="DELIVERED"||!p.delivered_event_id||!p.parcel_id||!(kg>0)||
     !/^arrival:[0-9a-f-]{36}$/i.test(ref))return conflict;
  const [delivery,arrival,labels]=await Promise.all([
    db.from("stockage_events").select("event_id,event_type,tracking_code,agency,actor_id,actor_role,occurred_at,source_request_id,metadata,parcel_count_delta,weight_kg_delta")
      .eq("agency",agency).eq("tracking_code",code).eq("source_request_id",ref).eq("event_type","CONFIRMED_DELIVERY_RECORDED").limit(2),
    db.from("stockage_events").select("event_id,occurred_at,metadata").eq("agency",agency).eq("request_id",ref.slice(8)).eq("event_type","MANUAL_ARRIVAL_RECORDED").maybeSingle(),
    db.from("qr_labels").select("qr_id,display_number,status,assigned_at").eq("agency",agency).eq("tracking_code",code).limit(2)]);
  if(delivery.error||arrival.error||labels.error)throw new Error("NATIVE_SOURCE_UNAVAILABLE");
  const e=delivery.data?.[0],a=arrival.data,q=labels.data?.[0];
  if(delivery.data?.length!==1||!e||!a||labels.data?.length!==1||!q||q.status!=="ASSIGNED" ||
      !q.assigned_at||!(Date.parse(q.assigned_at)<=Date.parse(a.occurred_at)&&Date.parse(a.occurred_at)<=Date.parse(e.occurred_at))||
      e.metadata?.physicalDeliveryConfirmed!==true||e.parcel_count_delta!==-1||Number(e.weight_kg_delta)!==-kg ||
      !Array.isArray(a.metadata?.parcels))return conflict;
  const members=a.metadata.parcels.filter((v:{trackingCode?:string})=>v?.trackingCode===code);
  if(members.length!==1||Number(members[0].weightKg)!==kg)return conflict;
  const identity={parcelId:p.parcel_id,forwardingId:null,trackingCode:code,agency,deliveredEventId:p.delivered_event_id};
  if(!confirmedDeliveryEvidence({...identity,deliveryStatus:p.delivery_status,deliveredBy:p.delivered_by},
    {eventId:e.event_id,eventType:e.event_type,trackingCode:e.tracking_code,agency:e.agency,actorId:e.actor_id,actorRole:e.actor_role,actorName:null,occurredAt:e.occurred_at}))return conflict;
  const [corr,history,cycles]=await Promise.all([
    db.from("stockage_events").select("event_id").in("target_event_id",[a.event_id,e.event_id]).limit(1),
    db.from("qr_audit_events").select("action,new_agency,new_tracking_code").eq("qr_id",q.qr_id).not("new_tracking_code","is",null).limit(2),
    db.from("stockage_events").select("event_id").eq("agency",agency).eq("event_type","MANUAL_ARRIVAL_RECORDED")
      .contains("metadata",{parcels:[{trackingCode:code}]}).limit(2)]);
  if(corr.error||history.error||cycles.error)throw new Error("NATIVE_HISTORY_UNAVAILABLE");
  if(cycles.data?.length!==1||cycles.data[0].event_id!==a.event_id)return conflict;
  if(corr.data?.length||history.data?.length!==1||history.data[0].action!=="INITIAL_ASSIGNMENT"||
     history.data[0].new_agency!==agency||history.data[0].new_tracking_code!==code)return conflict;
  const payments=await readAdminPayments(undefined,true);
  const snap=e.metadata.paymentSnapshot;
  if(!confirmedCooPaymentSnapshot(snap,payments,identity,e.occurred_at))return conflict;
  const linked=payments.filter(v=>snap.references.includes(v.reference||v.id));
  const ids=linked.map(v=>v.paymentRequestId??"");
  if(linked.some(v=>v.poidsKg!==kg||v.montantAttendu!==snap.totalPaid)||ids.some(id=>!id)||new Set(ids).size!==ids.length)return conflict;
  const canonical=await readCanonicalPaymentsByRequestIds(ids);
  if(linked.some(v=>{const lookup=canonical.get(v.paymentRequestId!);return lookup?.status!=="FOUND" ||
    lookup.payment.id!==v.id||lookup.payment.codeColis!==code||lookup.payment.destinationCode!==agency||
    lookup.payment.agenceEncaissement!=="COO"||lookup.payment.montantPaye!==v.montantPaye||
    lookup.payment.soldeRestant!==v.soldeRestant||lookup.payment.dateTime!==v.dateTime;}))return conflict;
  const fw=await db.from("stockage_payment_orchestrations").select("request_id").in("request_id",ids).not("forwarding_id","is",null).limit(1);
  if(fw.error)throw fw.error;
  if(fw.data?.length)return conflict;
  return {state:"CERTIFIED",agency,code,parcelId:p.parcel_id,arrivalId:ref.slice(8),eventId:e.event_id,
    deliveredAt:e.occurred_at,qr:String(q.display_number),kg,paidCents:Math.round(snap.totalPaid*100),
    payments:linked.map(v=>({rowRef:v.id,requestId:v.paymentRequestId}))};
}
