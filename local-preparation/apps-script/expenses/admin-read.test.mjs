import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("./canonical/Code.gs", import.meta.url), "utf8");
const rows = {
  COO: [expenseRow("10000000-0000-4000-8000-000000000001", "2026-08-01T08:00:00Z", "Transport", 100, "FCFA", "Agent COO", "ACTIVE", "REF-COO")],
  FIH: [expenseRow("10000000-0000-4000-8000-000000000002", "2026-08-01T09:00:00Z", "Loyer", 20, "USD", "Agent A", "ACTIVE", "REF-A")],
  LSHI: [expenseRow("10000000-0000-4000-8000-000000000003", "2026-07-31T09:00:00Z", "Transport", 30, "USD", "Agent B", "CORRIGEE", "REF-B")],
  KLZ: []
};

function expenseRow(id, date, category, amount, currency, agent, status, reference) {
  return [new Date(date), id, "", category, `Description ${category}`, amount, currency, "ESPÈCES", reference, agent, "Observation", status, amount, category, `Description ${category}`, "", "", "", "", "", ""];
}

function createRuntime() {
  const writes = [];
  const sheets = Object.fromEntries(Object.entries(rows).map(([name, values]) => [name, {
    getLastRow: () => values.length + 1,
    getRange: () => ({
      getValues: () => values,
      setValue: (...args) => writes.push(args),
      setValues: (...args) => writes.push(args)
    })
  }]));
  const context = vm.createContext({
    Date, Error, JSON, Map, Math, Number, Object, RegExp, Set, String,
    isNaN,
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (name) => sheets[name] ?? null }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => "server-key" }) },
    Utilities: { formatDate: (date, _zone, format) => format === "yyyy-MM-dd" ? date.toISOString().slice(0, 10) : date.toISOString() },
    ContentService: { MimeType: { JSON: "JSON" }, createTextOutput: (text) => ({ text, setMimeType() { return this; } }) }
  });
  vm.runInContext(source, context);
  return { context, writes };
}

function invoke(context, { apiKey = "server-key", role = "ADMIN", data = {},parameter } = {}) {
  const body = { apiKey, action: "LISTER_DEPENSES_ADMIN", acteur: { id: "20000000-0000-4000-8000-000000000001", nom: "Admin", role, actif: true, agence: "COO" }, donnees: data };
  return JSON.parse(context.doPost({parameter, postData: { contents: JSON.stringify(body) } }).text);
}
test("les jalons du rapport sont techniques, isolés, consultables sans seconde lecture métier",()=>{
 const {context,writes}=createRuntime(),cache=new Map();
 context.CacheService={getScriptCache:()=>({put:(k,v)=>cache.set(k,v),get:k=>cache.get(k)})};
 const trace="aaaaaaaa-bbbb-4000-8000-111111111111",opts={data:{agence:"FIH"},parameter:{adminDailyTrace:trace}};
 const ordinary=invoke(context,{data:opts.data});assert.equal(cache.size,0);
 const result=invoke(context,opts);assert.equal(result.adminDailyTrace,trace);delete result.adminDailyTrace;assert.deepEqual(result,ordinary);
 context.SpreadsheetApp=null;
 const lookup={parameter:{adminDailyTrace:trace,traceLookup:"1"}};
 const diag=invoke(context,lookup);assert.deepEqual(diag.marks.map(m=>m[0]),["entered","sheet_read_start","sheet_read_end","response_ready"]);
 assert.ok(diag.marks.every(m=>m.length===2&&Number.isFinite(m[1])));
 assert.equal(invoke(context,{...lookup,role:"AGENT"}).code,"ROLE_INTERDIT");assert.equal(writes.length,0);
});

test("rapport consolidé : mêmes lignes par agence que les quatre lectures, onglet absent refusé",()=>{
 const {context}=createRuntime();const data={dateDebut:"2026-07-01",dateFin:"2026-08-31",pageSize:100};
 const parameter={adminDailyTrace:"bbbbbbbb-bbbb-4000-8000-111111111111"};
 const report=invoke(context,{parameter,data});
 for(const agence of Object.keys(rows))assert.deepEqual(report.depenses.filter(r=>r.agence===agence),invoke(context,{data:{...data,agence}}).depenses);
 const sheet=context.SpreadsheetApp.getActiveSpreadsheet();
 context.SpreadsheetApp.getActiveSpreadsheet=()=>({getSheetByName:n=>n==="KLZ"?null:sheet.getSheetByName(n)});
 assert.equal(invoke(context,{parameter,data}).code,"LECTURE_INCOMPLETE");
});
test("refuse une requête non signée et un Agent", () => {
  const { context } = createRuntime();
  assert.equal(invoke(context, { apiKey: "wrong-key" }).code, "NON_AUTORISE");
  assert.equal(invoke(context, { role: "AGENT" }).code, "ROLE_INTERDIT");
});

test("filtre, pagine et sépare les totaux par devise sans écriture", () => {
  const { context, writes } = createRuntime();
  const result = invoke(context, { data: { dateDebut: "2026-08-01", dateFin: "2026-08-01", page: 1, pageSize: 1 } });
  assert.equal(result.success, true);
  assert.equal(result.lectureSeule, true);
  assert.equal(result.depenses.length, 1);
  assert.deepEqual(result.pagination, { page: 1, pageSize: 1, total: 2, totalPages: 2 });
  assert.deepEqual(result.totaux.parDevise, { FCFA: 100, USD: 20 });
  assert.equal(writes.length, 0);
});

test("applique les filtres agence, catégorie, devise, Agent, statut et référence", () => {
  const { context } = createRuntime();
  const result = invoke(context, { data: { agence: "FIH", categorie: "Loyer", devise: "USD", agent: "agent a", statut: "ACTIVE", reference: "ref-a" } });
  assert.equal(result.pagination.total, 1);
  assert.equal(result.depenses[0].agence, "FIH");
});

test("refuse dates, agence, devise et pageSize invalides", () => {
  const { context } = createRuntime();
  assert.equal(invoke(context, { data: { dateDebut: "2026-02-30" } }).code, "DATE_DEBUT_INVALIDE");
  assert.equal(invoke(context, { data: { agence: "PARIS" } }).code, "AGENCE_INVALIDE");
  assert.equal(invoke(context, { data: { devise: "EUR" } }).code, "DEVISE_INVALIDE");
  assert.equal(invoke(context, { data: { pageSize: 101 } }).code, "PAGE_SIZE_INVALIDE");
});

test("préserve les actions d'écriture historiques sans les appeler", () => {
  assert.match(source, /action === 'ENREGISTRER_DEPENSE'/);
  assert.match(source, /action === 'DEMANDER_CORRECTION'/);
  assert.match(source, /action === 'DECIDER_CORRECTION'/);
  assert.match(source, /action === 'ANNULER_DEPENSE'/);
  const body = source.match(/function listerDepensesAdmin_\([\s\S]*?\n}\n\nfunction validerFiltresDepensesAdmin_/)?.[0] ?? "";
  assert.doesNotMatch(body, /setValue|setValues|appendRow|deleteRow|insertRow|LockService/);
});

test("diagnostic Admin : mêmes résultats métier, 12 durées techniques, aucune écriture", () => {
  const { context, writes } = createRuntime();
  const data = { agence: "FIH", dateDebut: "2026-08-01", dateFin: "2026-08-01", page: 1, pageSize: 1 };
  const normal = invoke(context, { data });
  const measured = invoke(context, { data: { ...data, diagnostic: true } });
  const { diagnostic, ...businessResult } = measured;
  assert.deepEqual(businessResult, normal);
  assert.equal(normal.diagnostic, undefined);
  assert.equal(diagnostic.complete, true);
  assert.equal(diagnostic.agency, "FIH");
  assert.equal(diagnostic.rowsRead, 1);
  assert.equal(diagnostic.rowsRetained, 1);
  assert.equal(diagnostic.columnsRead, 21);
  assert.deepEqual(Object.keys(diagnostic.steps), [
    "openSpreadsheet", "openSheet", "getLastRow", "buildRange", "getValues",
    "parseNormalize", "filter", "sort", "totals", "pagination", "responseBuild", "total"
  ]);
  assert.equal(Object.values(diagnostic.steps).every((ms) => Number.isInteger(ms) && ms >= 0), true);
  assert.equal(writes.length, 0);
  assert.equal(JSON.stringify(diagnostic).includes("Agent A"), false);
  assert.equal(JSON.stringify(diagnostic).includes("REF-A"), false);
});

test("diagnostic interdit aux Agents et aux valeurs non booléennes", () => {
  const { context } = createRuntime();
  assert.equal(invoke(context, { role: "AGENT", data: { agence: "FIH", diagnostic: true } }).code, "ROLE_INTERDIT");
  assert.equal(invoke(context, { data: { agence: "FIH", diagnostic: "true" } }).code, "DIAGNOSTIC_INVALIDE");
  assert.equal(invoke(context, { data: { diagnostic: true } }).code, "DIAGNOSTIC_AGENCE_REQUISE");
});

test("le résultat métier reste identique en diagnostic pour FIH, LSHI et KLZ", () => {
  const { context, writes } = createRuntime();
  for (const agence of ["FIH", "LSHI", "KLZ"]) {
    const data = { agence, page: 1, pageSize: 1 };
    const normal = invoke(context, { data });
    const measured = invoke(context, { data: { ...data, diagnostic: true } });
    const { diagnostic, ...businessResult } = measured;
    assert.deepEqual(businessResult, normal);
    assert.equal(diagnostic.agency, agence);
    assert.equal(diagnostic.complete, true);
    if (agence === "KLZ") {
      assert.equal(diagnostic.rowsRead, 0);
      assert.equal(diagnostic.steps.getValues, null);
      assert.equal(diagnostic.steps.parseNormalize, null);
    }
  }
  assert.equal(writes.length, 0);
});
