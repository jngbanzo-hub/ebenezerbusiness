import assert from "node:assert/strict";
import test from "node:test";
import { completePaymentSites } from "@/server/admin-payments-sheets";

test("P1 : quatre plages explicites même vides ; onglet absent, doublé ou tronqué refusé", () => {
  const all = ["FIH","LSHI","KLZ","COO"].map(site => ({range: `'${site}'!A2:P1000`}));
  assert.equal(completePaymentSites(all),true);
  assert.equal(completePaymentSites([]),false);
  assert.equal(completePaymentSites(all.slice(1)),false);
  assert.equal(completePaymentSites([...all.slice(1),all[1]]),false);
  assert.equal(completePaymentSites([{range:"'FIH'!A2:N1000"},...all.slice(1)]),false);
});
