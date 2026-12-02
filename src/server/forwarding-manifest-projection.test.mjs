import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const helper=await readFile(new URL("./forwarding-manifest-projection.ts",import.meta.url),"utf8");
const route=await readFile(new URL("../app/api/internal/forwarding-manifest/traces/route.ts",import.meta.url),"utf8");

test("source strictement read-only, registre et identités exactes",()=>{
  for(const table of ["stockage_forwarding_manifest_registry","stockage_payment_orchestrations","stockage_forwardings","cash_events"])
    assert.match(helper,new RegExp(`\\.from\\("${table}"\\)`));
  assert.doesNotMatch(helper,/\.insert\(|\.update\(|\.delete\(|\.rpc\(/);
  assert.match(helper,/identityIndexComplete|readForwardingPaymentIdentities/);
  assert.match(helper,/source_request_id === registry\.payment_request_id/);
  assert.match(helper,/cash\.currency === "USD"/);
});
test("seuls les paiements certifiés et complets sont projetables",()=>{for(const token of ["CERTIFIED","payment_request_id","cash_event_id","payment_datetime","amount_paid","amount_expected"])assert.match(helper,new RegExp(token));});
test("ordre canonique date puis forwarding",()=>{assert.ok(helper.indexOf('.order("payment_datetime"')<helper.indexOf('.order("forwarding_id"'));});
test("route protégée sans cache ni secret en réponse",()=>{assert.match(route,/FORWARDING_MANIFEST_SYNC_TOKEN/);assert.match(route,/timingSafeEqual/);assert.match(route,/private, no-store/);assert.doesNotMatch(route,/SUPABASE_SERVICE_ROLE_KEY|sourceParcelId/);});
test("réponse identitaire complète ou erreur, sans plafond fixe de 5000",()=>{
  assert.match(route,/identityIndexComplete: true, forwardingPaymentIdentities, traces/);
  assert.match(helper,/count: "exact"/);
  assert.match(helper,/orchestrations\.length !== expectedCount/);
  assert.match(helper,/allRows\.length !== expectedCount/);
  assert.doesNotMatch(helper,/\.limit\(5000\)/);
});
