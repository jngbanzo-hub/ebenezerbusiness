import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import vm from 'node:vm';
function load(file,deps={}) {
  const src=readFileSync(new URL(file,import.meta.url),'utf8');
  const code=ts.transpile(src,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022});
  const out={};new Function('exports','require',code)(out,k=>{if(!(k in deps))throw Error(k);return deps[k]});return out;
}
const match=load('./agent-collected-payment-match.ts');
const arrival='12345678-0000-0000-0000-000000000001';
function fixture(agency){
  const code='TEST123',p={parcel_id:'p',agency,tracking_code:code,forwarding_id:null,delivered_event_id:'e',delivered_by:'u',weight_source_reference:'arrival:'+arrival,delivery_status:'DELIVERED',canonical_weight_kg:3};
  const payment={id:'COO:2',paymentRequestId:'id',reference:'',poidsKg:3,montantPaye:20,montantAttendu:20,soldeRestant:0,statutPaiement:'SOLDÉ',agenceEncaissement:'COO',destinationCode:agency,codeColis:code,dateTime:'2026-01-01T09:00:00Z'};
  const e={event_id:'e',event_type:'CONFIRMED_DELIVERY_RECORDED',agency,tracking_code:code,source_request_id:p.weight_source_reference,occurred_at:'2026-01-05T09:00:00Z',actor_role:'AGENT',actor_id:'u',parcel_count_delta:-1,weight_kg_delta:-3,metadata:{physicalDeliveryConfirmed:true,paymentSnapshot:{checked:true,totalPaid:20,references:['COO:2']}}};
  const rows={stockage_parcels:[p],stockage_events:[e,{request_id:arrival,event_id:'a',agency,event_type:'MANUAL_ARRIVAL_RECORDED',occurred_at:'2026-01-04T09:00:00Z',metadata:{parcels:[{trackingCode:code,weightKg:3}]}}],
    qr_labels:[{qr_id:'q',display_number:5,agency,tracking_code:code,status:'ASSIGNED',assigned_at:'2026-01-02T09:00:00Z'}],
    qr_audit_events:[{qr_id:'q',action:'INITIAL_ASSIGNMENT',new_agency:agency,new_tracking_code:code}],stockage_payment_orchestrations:[]};
  const db={rpc:(name,args)=>{assert.equal(name,'read_native_coo_qr_proof');assert.deepEqual(args,{p_agency:agency,p_code:code});return {data:rows.qr_audit_events.length===1?rows.qr_labels:[]}},from:t=>{let r=rows[t];const chain={select:()=>chain,contains:(k,v)=>{r=r.filter(x=>x[k]?.parcels?.some(p=>p.trackingCode===v.parcels[0].trackingCode));return chain},eq:(k,v)=>{r=r.filter(x=>x[k]===v);return chain},is:(k,v)=>chain.eq(k,v),not:(k)=>{r=r.filter(x=>x[k]!=null);return chain},in:(k,vs)=>{r=r.filter(x=>vs.includes(x[k]));return chain},limit:n=>({data:r.slice(0,n)}),maybeSingle:()=>({data:r.length===1?r[0]:null,error:r.length>1})};return chain}};
  const m=load('./native-coo-manifest-certificate.ts',{'server-only':{},'@supabase/supabase-js':{createClient:()=>({schema:()=>db})},
    '@/server/agent-collected-payment-match':match,'@/server/admin-payments-sheets':{readAdminPayments:()=>[payment],readCanonicalPaymentsByRequestIds:()=>new Map([['id',{status:'FOUND',payment}]])}});
  return {rows,p,e,payment,read:()=>m.readNativeCooCertificate(agency,code)};
}
for(const agency of ['FIH','LSHI','KLZ'])test(agency+' — lecture de bout en bout avec services isolés',async()=>{
  const f=fixture(agency);const c=await f.read();assert.equal(c.state,'CERTIFIED');assert.equal(c.arrivalId,arrival);assert.equal(c.qr,'5');assert.equal(c.eventId,'e');
  assert.deepEqual(await f.read(),c);assert.equal(c.paidCents,2000);assert.equal(c.actor_id,undefined);
  const gas=vm.createContext({Date,Utilities:{formatDate:v=>v.toISOString().slice(0,10)}});
  vm.runInContext(readFileSync(new URL('../../local-preparation/manifest/NativeCooHandoverRelay.gs',import.meta.url),'utf8'),gas);
  const date=new Date('2026-01-01T00:00:00Z'),row=[date,'TEST123','','',3,20,'',5,'🏢 Arrivé'];
  const pay=[date,'TEST123',3,20,20,0,'COO',agency,'SOLDÉ','','','',date,'','','id'];
  const plan=gas.nativeCooPlan_(c,agency,'TEST123',[row],[pay],'Africa/Porto-Novo');
  assert.equal(plan.row,2);assert.match(gas.nativeCooFormula_(plan,'=OLD()'),/;OLD\(\)\)$/);
  row[8]='✅ Livré';assert.equal(gas.nativeCooPlan_(c,agency,'TEST123',[row],[pay],'Africa/Porto-Novo'),null);
  assert.throws(()=>gas.nativeCooPlan_(c,agency,'TEST123',[row,row],[pay],'Africa/Porto-Novo'),/CONFLICT/);
  for(const mutate of [v=>v.e.metadata.physicalDeliveryConfirmed=false,v=>v.payment.soldeRestant=1,v=>v.rows.stockage_parcels.push({...v.p,parcel_id:'homonyme'}),v=>v.p.weight_source_reference='arrival:00000000-0000-0000-0000-000000000000',v=>v.rows.stockage_events.push({target_event_id:'e'}),v=>v.rows.qr_audit_events.push({...v.rows.qr_audit_events[0]}),v=>v.rows.stockage_payment_orchestrations.push({request_id:'id',forwarding_id:'f'})]){
    const next=fixture(agency);mutate(next);assert.equal((await next.read()).state,'CONFLICT');
  }
  f.p.delivery_status='AVAILABLE';f.p.delivered_event_id=null;assert.equal((await f.read()).state,'NO_HANDOVER');
});
