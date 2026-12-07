import assert from "node:assert/strict";
import test from "node:test";
import { withBilanCohorts } from "./cohort-registry";
import { adaptManifestParcelRows, adaptShipmentRows, adaptOfficialTransitRows, reconcileOfficialTransit } from "./manifest-readers";
import { calculateTransitDirectCosts, calculateLshiDhlDeclarantDirectCosts } from "./shipment-aggregations";
import { certifiedCostProjection } from "./shipment-cost-projection";

test("charges DHL : convention KLZ, année du code natif, homonymes et conservation au centime", () => {
  withBilanCohorts([
    {prefix:"AT",year:2026,month:8,label:"Août 2026",id:"2026-08"},
    {prefix:"AT",year:2027,month:8,label:"Août 2027",id:"2027-08"}
  ], () => {
    const detail="GROUPAGE 1\nAT10126klz : 68kg\nAT10226klz : 5kg";
    const rows=[["2027-01-05","DHL","LSHI",1,70,detail]];
    const sh=adaptShipmentRows(rows).rows;
    const matches=reconcileOfficialTransit(adaptOfficialTransitRows(rows).rows,sh).matches;
    assert.equal(matches.length,1);
    const native=["2026-08-02","AT10126","","",68];
    const klz=adaptManifestParcelRows([native],"KLZ").rows;
    const lshi=adaptManifestParcelRows([native,["2026-08-12","AT10226","","",5]],"LSHI").rows;
    const project=certifiedCostProjection([...klz,...lshi],sh);
    const run=()=>[...calculateLshiDhlDeclarantDirectCosts(matches,project),...calculateTransitDirectCosts(matches,project)];
    assert.deepEqual(run().map(r=>[r.cohortId,r.amountCents]),[["2026-08",18258],[null,1342],["2026-08",11085],[null,815]]);
    assert.equal(run().reduce((v,r)=>v+r.amountCents,0),31500);
    assert.deepEqual(run(),run());
    for(const fake of [[],[...klz,...klz],[...klz,...adaptManifestParcelRows([["2026-08-02","AT10126KLZ","","",68]],"KLZ").rows],adaptManifestParcelRows([["2027-08-02",...native.slice(1)]],"KLZ").rows,adaptManifestParcelRows([[...native.slice(0,4),67]],"KLZ").rows]){
      assert.equal(certifiedCostProjection(fake,sh)(sh[0].groups[0].parcels[0]),null);
    }
    for(const [suffix,expected] of [["kkz",null],["klz","2026-08"]] as const){
      const testRows=[["2027-01-05","DHL","LSHI",1,35,`GROUPAGE 12\nAT10126${suffix} : 68kg`]];
      const shipments=adaptShipmentRows(testRows).rows;
      const matching=reconcileOfficialTransit(adaptOfficialTransitRows(testRows).rows,shipments).matches;
      const allocations=calculateTransitDirectCosts(matching,certifiedCostProjection(klz,shipments));
      assert.deepEqual(allocations.map(r=>[r.cohortId,r.amountCents]),[[expected,5950]]);
    }
  });
});

test("groupage mixte : KKZ n'est pas une identité KLZ ; les deux charges gardent sa part", () => {
  withBilanCohorts([2026,2027].map(year=>({prefix:"NV",year,month:11,label:"Novembre "+year,id:`${year}-11` as const})),()=>{
    const rows=[["2027-01-10","DHL","LSHI",1,35,"GROUPAGE 12\nNV10126klz : 35 kg\nNV01426kkz : 3 kg"]];
    const shipments=adaptShipmentRows(rows).rows;
    const matches=reconcileOfficialTransit(adaptOfficialTransitRows(rows).rows,shipments).matches;
    const manifest=adaptManifestParcelRows([["2026-11-01","NV10126","","",35],["2026-11-01","NV01426","","",3]],"KLZ").rows;
    const project=certifiedCostProjection(manifest,shipments);
    const costs=[...calculateLshiDhlDeclarantDirectCosts(matches,project),...calculateTransitDirectCosts(matches,project)];
    assert.deepEqual(costs.map(c=>[c.cohortId,c.amountCents]),[["2026-11",9026],[null,774],["2026-11",5480],[null,470]]);
    const repeated=adaptShipmentRows([...rows,...rows]).rows;
    assert.equal(certifiedCostProjection(manifest,repeated)(repeated[0].groups[0].parcels[0]),null);
  });
});
