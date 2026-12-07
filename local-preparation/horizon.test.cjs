const ts = require('typescript'), fs = require('node:fs'), test = require('node:test'), assert = require('node:assert/strict');
require.extensions['.ts'] = (mod,path) => mod._compile(ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,path);
const {missingCohorts}=require('./cohort-horizon.ts'),{resolveCatalogCohort}=require('../src/features/admin/bilan/cohort-catalog.ts');
const {calculateMonthlyFixedCosts}=require('../src/features/admin/bilan/fixed-cost-aggregations.ts');
const {buildDailyCashProjection}=require('./cash/cash-projection.ts');
const {finalizedTransfers}=require('../src/features/transferts/agent-transfer-history.ts');
const {parseShipmentStatistics}=require('../src/features/admin/shipment-statistics.ts');
const {resolveDirectionScope}=require('../src/server/direction-summary-scope.ts');
const base=[{id:'2026-12',year:2026,month:12,prefix:'DC',label:'Décembre 2026',active:true}];
const planned=missingCohorts(base).map(row=>({...row,active:true})), all=[...base,...planned];
test('48 mois, seconde préparation vide, conflit et inactivité bloquants',()=>{
  assert.equal(planned.length,48); assert.deepEqual(missingCohorts(all),[]);
  assert.throws(()=>missingCohorts([...base,{...planned[0],active:false}]));
  assert.throws(()=>missingCohorts([...base,{...planned[0],prefix:'FEB'}]));
  assert.equal(resolveDirectionScope('2028-02-29',all).analysisPeriod.to,'2028-02-29');
});
for(let year=2026;year<=2030;year++)test(year+' → '+(year+1)+': dates, cohorte, trésorerie, charges et transfert',()=>{
  const before=year+'-12-31', after=(year+1)+'-01-01', date=Date.parse(before)/86400000+25569;
  const shipment=parseShipmentStatistics([[],[date+0.99,'DHL','FIH',1,3,'DC123 : 3kg',1,3,'3 kg','','',date+1]]);
  assert.equal(shipment.shipments[0].date,before);assert.equal(shipment.shipments[0].arrivalDate,after);
  assert.equal(resolveCatalogCohort('DC123'+String(year).slice(-2),all).definition.id,before.slice(0,7));
  for(const agency of ['FIH','LSHI','KLZ']){
    const dec=buildDailyCashProjection({agency,businessDate:before,yesterdayBalance:87,events:[]});
    assert.equal(buildDailyCashProjection({agency,businessDate:after,yesterdayBalance:dec.currentBalance,events:[]}).currentBalance,87);
  }
  assert.throws(()=>buildDailyCashProjection({agency:'COO',businessDate:after,yesterdayBalance:0,events:[]}));
  const costs=calculateMonthlyFixedCosts(after.slice(0,7));assert.equal(costs.byAgency.KLZ,230);assert.equal(costs.totalUsd,2490);
  const t={transferId:'fake',agencyFrom:'COO',agencyTo:'KLZ',status:'CONFIRME',fundsWithdrawnBy:'test',confirmedBy:'test',fundsWithdrawnAt:before+'T20:00Z',confirmedAt:after+'T10:00Z'};
  const filter={period:'CUSTOM',from:after,to:after,circuit:'',currency:''};
  assert.deepEqual(finalizedTransfers([t],'KLZ',filter).dated,[t]);
});
