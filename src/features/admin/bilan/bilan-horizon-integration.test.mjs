import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

// Run the production service, replacing only external readers and telemetry.
const dir = path.resolve("src/features/admin/bilan");
function fixture() {
  const f = { manifests: {}, expenses: [], payments: [], bonuses: [], shipments: [] };
  const read = async range => {
    if (range.startsWith("EXPÉDITION!")) return f.shipments;
    if (range.includes("STATISTIQUES DES EXPÉDITIONS")) return f.official ?? [];
    const agency = range.split("!")[0];
    assert.ok(["FIH", "LSHI", "KLZ"].includes(agency));
    return f.manifests[agency] ?? [];
  };
  const stubs = {
    "node:async_hooks": createRequire(import.meta.url)("node:async_hooks"),
    "server-only": {},
    "@/server/admin-manifest-sheets": { readAdminManifestRange: read, readCanonicalManifestRange: read },
    "@/server/admin-payments-sheets": { readAdminPayments: async () => f.payments },
    "@/server/agent-expenses-apps-script": { readAdminExpenses: async () => {
      if(f.down) throw Error("offline");
      return {depenses:f.expenses,pagination:{page:1,pageSize:100,total:f.expenses.length+(f.partial?1:0),totalPages:f.expenses.length || f.partial ? 1 : 0}};
    }},
    "./monthly-bonus-reader": {readMonthlyAgentBonuses:async month=>f.bonuses.filter(b=>b.monthOrigin===month)},
    "@/server/direction-subread-telemetry": {measureDirectionSubread:(_,fn)=>fn(),logDirectionSubread:()=>{},countRows:()=>0}
  };
  const cache = new Map();
  function load(r) {
    if(Object.hasOwn(stubs,r))return stubs[r];
    assert.match(r,/^\.\/[\w-]+$/);
    if(cache.has(r))return cache.get(r).exports;
    const m={exports:{}}; cache.set(r,m);
    const js=ts.transpileModule(readFileSync(path.join(dir,r+".ts"),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    new Function("require","exports","module",js)(load,m.exports,m);
    return m.exports;
  }
  const defs=[];
  for(let year=2026;year<=2031;year++) for(const [i,prefix] of "JA FE MR AV MA JN JL AT SE OT NV DC".split(" ").entries()){
    defs.push({year,month:i+1,prefix,id:year+"-"+String(i+1).padStart(2,"0"),label:prefix+" "+year});
  }
  const build=id=>load("./cohort-registry").withBilanCohorts(defs,()=>{
    const q=load("./bilan-query-validation").parseBilanQuery("https://fixture.invalid/?cohortId="+id,defs);
    assert.equal(q.state,"VALID");
    return load("./bilan-service").buildAdminBilan(q.query,{authorized:true,agency:"COO",userId:"fixture"});
  });
  return {f,defs,build};
}

test("48 mois : comptes vides puis actifs, dates indépendantes, charges uniques et bénéfice",async()=>{
  const {f,defs,build}=fixture();
  for(const d of defs.filter(d=>d.year>=2027&&d.year<=2030)){
    const id=d.id, day=id+"-01", end=new Date(Date.UTC(d.year,d.month,0)).toISOString().slice(0,10);
    Object.assign(f,{manifests:{},payments:[],bonuses:[],expenses:[],shipments:[],official:[]});
    const empty=await build(id);
    assert.deepEqual(empty.meta.period,{from:day,to:end});
    assert.deepEqual(empty.fixedCosts.byAgency,{COO:770,FIH:540,LSHI:1000,KLZ:230});
    assert.equal(empty.fixedCosts.totalUsd,2540);
    assert.equal(empty.fixedCosts.definitions.LSHI.components.filter(x=>x==="Loyer").length,1);
    assert.equal(empty.results.finalProfit.consolidatedUsd,-2540);
    assert.equal(empty.monthlyBonuses.status,"A_DEFINIR");
    const code=d.prefix+"123"+String(d.year).slice(-2);
    for(const [a,kg] of Object.entries({FIH:2,LSHI:3,KLZ:5}))f.manifests[a]=[[day,code,"","",kg,kg*10]];
    const next=new Date(Date.UTC(d.year,d.month,1)).toISOString().slice(0,10);
    // 00:30 on the first of the next business month, still the previous UTC day.
    const paid={id:"source",paymentRequestId:"r",codeColis:code,dateTime:end+"T23:30:00Z",montantAttendu:12,montantPaye:12,destinationCode:"FIH",agenceEncaissement:"FIH",statutPaiement:"SOLDÉ"};
    f.payments=[paid,{...paid}];
    for(const [a,categories] of Object.entries({COO:["Salaire","Loyer"],FIH:["Salaire"],LSHI:["Loyer","Chauffeur"],KLZ:["Loyer","Expédition KLZ"]})){
      for(const category of [...categories,"Transport","TF Bénin","Prime","Déclarant"]){
        const ref=a+category;f.expenses.push({id:ref,expenseRequestId:ref,date:end,agence:a,categorie:category,montant:category==="Transport"?2:7,devise:"USD",description:"",reference:ref,statut:"ACTIVE",annulee:false,corrigee:false});
      }
    }
    f.bonuses=[{agency:"LSHI",monthOrigin:id,amountUsd:5,status:"CERTIFIEE"},{agency:"FIH",monthOrigin:id,amountUsd:0,status:"CERTIFIEE"},{agency:"KLZ",monthOrigin:id,amountUsd:null,status:"A_DEFINIR"}];
    const b=await build(id);
    assert.equal(b.payments.receivedAmount,12);
    assert.deepEqual(b.results.realRevenue.byAgency,{FIH:18,LSHI:30,KLZ:55});
    assert.equal(b.directCosts.totalAllocatedUsd,3);
    assert.equal(b.treasury.tfBeninByCurrency.USD,28);
    assert.equal(b.periodExpenses.deductibleByCurrency.USD,8);
    assert.equal(b.periodExpenses.deductibleExpenseLines.length,4);
    assert.equal(b.results.realProfit.amountUsd,-2448); // 103 - 3 - 2540 - 8
    assert.equal(b.results.agencyProfits.centralCoo.totalCostsUsd,772);
    assert.deepEqual(Object.values(b.results.finalProfit.byAgency).map(x=>x.amountUsd),[-524,-977,-180]);
    assert.equal(b.results.finalProfit.consolidatedUsd,-2453);
    assert.equal(b.results.finalProfit.reconciliationDifferenceUsd,0);
    assert.equal(b.monthlyBonuses.status,"PARTIELLEMENT_CERTIFIE");
    f.expenses=[];
    assert.equal((await build(next.slice(0,7))).results.RESULTAT_OPERATIONNEL_PERIODE_USD,12);
    f.payments.push({...paid,id:"source2",paymentRequestId:"r2",destinationCode:"KLZ",agenceEncaissement:"KLZ"});
    assert.equal((await build(next.slice(0,7))).results.RESULTAT_OPERATIONNEL_PERIODE_USD,24);
    const group=[next,"ETHIOPIAN","LSHI",1,3,`GROUPAGE 001\n${code} : 3kgs`];
    f.shipments=[group];f.official=[[...group,4,12]];
    const shipped=await build(id);
    assert.equal(shipped.directCosts.declarantLshiUsd,58);
    assert.equal(shipped.airFreight.laterMonthUsd,12);
    assert.equal(shipped.airFreight.byAgency.LSHI,12);
    assert.equal(shipped.results.finalProfit.consolidatedUsd,-2515); // -2453 + 8 cleared expenses - 58 - 12
  }
  f.down=true;await assert.rejects(build("2030-12"),/BILAN_SOURCE_UNAVAILABLE/);
  f.down=false;f.partial=true;await assert.rejects(build("2030-12"),/incomplète/);
});
