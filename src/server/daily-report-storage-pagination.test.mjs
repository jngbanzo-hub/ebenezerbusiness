import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./stockages-v2.ts", import.meta.url), "utf8");
const reportReader = source.slice(
  source.indexOf("export async function readStorageReportEvents"),
  source.indexOf("export type ArrivalParcel")
);

test("le Rapport Synthèse pagine tout le registre Stockage au-delà de 1 000 événements", () => {
  const pager=readFileSync(new URL("./exhaustive-pagination.ts",import.meta.url),"utf8");
  assert.match(reportReader,/readExhaustivePages/);
  assert.match(reportReader,/\.range\(offset, end\)/);
  assert.match(pager,/SUPABASE_PAGE_SIZE = 1000/);
  assert.match(pager,/from \+= pageSize/);
  assert.match(pager,/fetchPage\(from, from \+ pageSize - 1\)/);
  assert.match(pager,/rows\.push\(row\)/);
  assert.match(pager,/if \(page\.length < pageSize\) break/);
});

test("la pagination garde une clé d'ordre stable et les filtres métier existants", () => {
  assert.match(reportReader, /\.gte\("business_date", from\)/);
  assert.match(reportReader, /\.lte\("business_date", to\)/);
  assert.match(reportReader, /\.order\("occurred_at", \{ ascending: true \}\)/);
  assert.match(reportReader, /\.order\("event_id", \{ ascending: true \}\)/);
  assert.match(reportReader, /if \(agency\) query = query\.eq\("agency", agency\)/);
});

test("la lecture Rapport Synthèse reste strictement read-only", () => {
  assert.doesNotMatch(reportReader, /\.insert\(|\.update\(|\.upsert\(|\.delete\(|\.rpc\(/);
});
