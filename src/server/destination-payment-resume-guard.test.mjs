import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { certifyDestinationResume } from "./destination-payment-resume-guard.ts";

const requestId = "c3e47de2-956c-4147-b60f-363ae5742b40";
const parcelId = "8ad13a88-2790-482c-ab0e-53a42bccff33";
const fingerprint = "a".repeat(64);

for (const [id,code,native,kg,amount,sibling,forwarding,otherKg] of [
  ["c0122bfa-141d-4c53-8b57-329a3d623932","OT21726","ed9b52e2-6ece-43bf-828b-f5d4ee8e9216",7,70,"b4af7abf-4441-422e-aec0-83390fd61053","1dd0ce44-6aa3-471c-a2a2-8d82af5fa981",2],
  ["5d35cb98-9318-40fb-ac5d-131d664e9abd","OT06626","7b03ef54-bdf2-44cc-ad5a-ffbf6dbc2dbd",5,50,"dce7649c-f905-436e-80f1-747f62b14d12","f5ed7d3a-9a68-4929-a79b-a57f8018d40d",4]
]) test(code+": seule la preuve certifiée complète autorise la reprise",()=>{
  const e=fixture("LSHI"), arrival="322503ab-1619-4e23-a5eb-893858c286e1";
  Object.assign(e,{trackingCode:code,parcelId:native,sameCodeParcels:[{parcel_id:native,forwarding_id:null},{parcel_id:sibling,forwarding_id:forwarding,canonical_weight_kg:otherKg}],
    relatedForwardings:[{forwarding_id:forwarding}],matchingArrivalEvents:[{request_id:arrival}],
    arrivalEvent:{request_id:arrival,agency:"LSHI",event_type:"MANUAL_ARRIVAL_RECORDED",occurred_at:"2026-10-01T00:00:00Z",metadata:{parcels:[{trackingCode:code,weightKg:kg}]}}});
  Object.assign(e.parcel,{parcel_id:native,tracking_code:code,canonical_weight_kg:kg,weight_source_reference:"arrival:"+arrival});
  Object.assign(e.canonical,{paymentRequestId:id,codeColis:code,montantPaye:amount,montantAttendu:amount,poidsKg:kg});
  Object.assign(e.orchestration,{request_id:id,parcel_id:null,created_at:"2026-11-01T00:00:00Z",tracking_code:code,paid_amount:amount,expected_amount:amount,payment_created:true,payment_response:{codeColis:code,destinationCode:"LSHI",montantPaye:amount,nouveauSolde:0,statutPaiement:"SOLDE"}});
  assert.equal(certifyDestinationResume(e),true);
  for(const mutate of [x=>x.sameCodeParcels.push({parcel_id:"third"}),x=>x.sameCodeParcels[1].forwarding_id=null,x=>x.parcelId=sibling,x=>x.canonical.agent="different",x=>x.sameCodePayments.push(x.canonical),x=>x.arrivalEvent.metadata.parcels[0].weightKg=otherKg,x=>x.orchestration.parcel_id=sibling,x=>x.cashRows.push({}),x=>x.orchestration.request_id=requestId]){
    const changed=structuredClone(e);mutate(changed);assert.equal(certifyDestinationResume(changed),false);
  }
});

function fixture(agency) {
  const payment = {
    paymentRequestId: requestId, codeColis: "OT12926", agenceEncaissement: agency,
    destinationCode: agency, statutPaiement: "SOLDÉ", soldeRestant: 0,
    montantPaye: 72, montantAttendu: 72, poidsKg: 8, agent: "Agent vérifié",
    modePaiement: "ESPECES", reference: "", observation: ""
  };
  return {
    agency, trackingCode: "OT12926", parcelId,
    orchestration: {
      request_id: requestId, command_fingerprint: fingerprint, tracking_code: "OT12926", agency,
      actor_name: "Agent vérifié", expected_amount: 72, paid_amount: 72,
      payment_created: false, payment_response: null, cash_event_id: null,
      stockage_event_id: null, state: "PENDING", parcel_id: parcelId, forwarding_id: null
    },
    otherOrchestrations: [],
    parcel: { parcel_id: parcelId, tracking_code: "OT12926", agency, forwarding_id: null, canonical_weight_kg: 8, delivery_status: "AVAILABLE" },
    sameCodeParcels: [{ parcel_id: parcelId }],
    account: { status: "ACTIVE", current_parcel_count: 1, current_weight_kg: 8 },
    canonical: payment, sameCodePayments: [payment], cashRows: [], fingerprintCashRows: [],
    storageRows: [], storageExitRows: [], relatedForwardings: []
  };
}

for (const agency of ["FIH", "LSHI", "KLZ"]) {
  test(`${agency}: eligible only with exact native, paid, pending identity`, () => {
    const evidence = fixture(agency);
    assert.equal(certifyDestinationResume(evidence), true);
    evidence.orchestration.state = "COMPLETED";
    assert.equal(certifyDestinationResume(evidence), false);
  });
  test(`${agency}: existing Cash Event is reused, duplicates and exit are refused`, () => {
    const evidence = fixture(agency);
    const cash = { event_id: "cash-one", source_request_id: requestId, agency, amount: 72, direction: "CREDIT", metadata: { commandFingerprint: fingerprint } };
    evidence.cashRows = [cash];
    evidence.fingerprintCashRows = [{ event_id: cash.event_id, source_request_id: requestId }];
    evidence.orchestration.cash_event_id = cash.event_id;
    assert.equal(certifyDestinationResume(evidence), true);
    evidence.cashRows.push({ ...cash, event_id: "cash-two" });
    assert.equal(certifyDestinationResume(evidence), false);
    evidence.cashRows.pop();
    evidence.storageExitRows = [{ event_id: "exit-one" }];
    assert.equal(certifyDestinationResume(evidence), false);
  });
  test(`${agency}: mismatched agency, parcel and ambiguous canonical refuse`, () => {
    const evidence = fixture(agency);
    evidence.parcel.agency = agency === "FIH" ? "LSHI" : "FIH";
    assert.equal(certifyDestinationResume(evidence), false);
    evidence.parcel.agency = agency;
    evidence.orchestration.parcel_id = "2cf02533-6474-4ada-bf20-ff8e4811c102";
    assert.equal(certifyDestinationResume(evidence), false);
    evidence.orchestration.parcel_id = parcelId;
    evidence.sameCodePayments.push({ ...evidence.canonical, paymentRequestId: "f4378f70-4368-4131-8675-6f39ecbc663b" });
    assert.equal(certifyDestinationResume(evidence), false);
  });
  test(`${agency}: checkpointed payment is accepted only when its response matches`, () => {
    const evidence = fixture(agency);
    evidence.orchestration.payment_created = true;
    evidence.orchestration.payment_response = {
      codeColis: "OT12926", destinationCode: agency, montantPaye: 72,
      nouveauSolde: 0, statutPaiement: "SOLDE"
    };
    assert.equal(certifyDestinationResume(evidence), true);
    evidence.orchestration.payment_response.montantPaye = 73;
    assert.equal(certifyDestinationResume(evidence), false);
  });
}

test("forwarding, missing original request and concurrent orchestration fail closed", () => {
  const evidence = fixture("FIH");
  evidence.parcel.forwarding_id = "forwarding-one";
  assert.equal(certifyDestinationResume(evidence), false);
  evidence.parcel.forwarding_id = null;
  evidence.relatedForwardings.push({ forwarding_id: "forwarding-one" });
  assert.equal(certifyDestinationResume(evidence), false);
  evidence.relatedForwardings = [];
  evidence.canonical.paymentRequestId = undefined;
  assert.equal(certifyDestinationResume(evidence), false);
  evidence.canonical.paymentRequestId = requestId;
  evidence.otherOrchestrations = [{ request_id: "other", parcel_id: parcelId, state: "PENDING" }];
  assert.equal(certifyDestinationResume(evidence), false);
});

for (const agency of ["FIH", "LSHI", "KLZ"]) {
  test(`${agency}: historical null-parcel resume requires one exact pre-payment arrival`, () => {
    const evidence = fixture(agency);
    const arrivalRequestId = "507d8e6c-da96-48c5-9eb6-d010c816855c";
    evidence.orchestration.parcel_id = null;
    evidence.orchestration.created_at = "2026-11-02T09:00:00.000Z";
    evidence.parcel.weight_source_reference = `arrival:${arrivalRequestId}`;
    evidence.arrivalEvent = {
      request_id: arrivalRequestId, agency, event_type: "MANUAL_ARRIVAL_RECORDED",
      occurred_at: "2026-10-26T10:00:00.000Z",
      metadata: { parcels: [{ trackingCode: "OT12926", weightKg: 8 }] }
    };
    evidence.matchingArrivalEvents = [{ request_id: arrivalRequestId }];
    assert.equal(certifyDestinationResume(evidence), true);
    evidence.arrivalEvent.occurred_at = "2026-11-02T10:00:00.000Z";
    assert.equal(certifyDestinationResume(evidence), false, "new cycle after orchestration");
    evidence.arrivalEvent.occurred_at = "2026-10-26T10:00:00.000Z";
    evidence.matchingArrivalEvents.push({ request_id: "f4378f70-4368-4131-8675-6f39ecbc663b" });
    assert.equal(certifyDestinationResume(evidence), false, "multiple arrivals");
    evidence.matchingArrivalEvents.pop();
    evidence.parcel.weight_source_reference = "arrival:f4378f70-4368-4131-8675-6f39ecbc663b";
    assert.equal(certifyDestinationResume(evidence), false, "contradictory cycle reference");
    evidence.parcel.weight_source_reference = `arrival:${arrivalRequestId}`;
    evidence.cashRows = [{ event_id: "cash-one", source_request_id: requestId, agency, amount: 72, direction: "CREDIT", metadata: { commandFingerprint: fingerprint } }];
    assert.equal(certifyDestinationResume(evidence), false, "legacy path cannot double-credit cash");
    evidence.cashRows = [];
    evidence.canonical = null;
    assert.equal(certifyDestinationResume(evidence), false, "missing canonical payment");
    evidence.canonical = { ...fixture(agency).canonical, montantPaye: 73 };
    assert.equal(certifyDestinationResume(evidence), false, "contradictory canonical amount");
    evidence.canonical = fixture(agency).canonical;
    evidence.sameCodePayments.push({ ...evidence.canonical, paymentRequestId: "f4378f70-4368-4131-8675-6f39ecbc663b" });
    assert.equal(certifyDestinationResume(evidence), false, "multiple paid lines");
  });
}

test("route cannot enter new-payment path; UI locks double clicks and COO is excluded", () => {
  const server = readFileSync(fileURLToPath(new URL("../app/api/agent/encaissements/resume/route.ts", import.meta.url)), "utf8");
  const ui = readFileSync(fileURLToPath(new URL("../features/agent/agent-workspace.tsx", import.meta.url)), "utf8");
  assert.match(server, /resumePendingPaidDestination\(/);
  assert.doesNotMatch(server, /recordDestinationPayment\(/);
  assert.match(server, /auth\.identity\.site === "COO"/);
  assert.match(server, /row\.agency !== auth\.identity\.site/);
  assert.match(server, /process\.env\.VERCEL_ENV === "preview"/);
  assert.match(server, /resumed_parcel_id/);
  assert.match(server, /storage\.data\[0\]\.metadata\?\.parcelId === completedParcelId/);
  assert.match(ui, /resumeDestinationLockRef\.current/);
  assert.match(ui, /Finalisation en cours…/);
  assert.match(ui, /Finaliser la reprise — sans nouveau paiement/);
  assert.doesNotMatch(ui, /resume-ot12926|Finaliser la reprise OT12926/);
});
