import assert from "node:assert/strict";
import test from "node:test";
import { withBilanCohorts } from "./cohort-registry";
import { adaptManifestParcelRows, adaptShipmentRows, adaptOfficialTransitRows, reconcileOfficialTransit, readBilanManifestParcels } from "./manifest-readers";
import { calculateTransitDirectCosts, calculateLshiDhlDeclarantDirectCosts } from "./shipment-aggregations";
import { certifiedCostProjection } from "./shipment-cost-projection";

test("confirmation métier F820 : une seule imputation, graphie historique ou source corrigée", () => {
  withBilanCohorts([{prefix:"NV",year:2026,month:11,id:"2026-11",label:"Novembre 2026"}],()=>{
    const rows=adaptManifestParcelRows([["2026-11-04","NV01426","","",3],["2026-11-04","NV10126","","",35]],"KLZ",1218).rows;
    const run=(last:string,sourceRow=820,manifest=rows)=>{
      const input=[["2026-11-06","DHL","LSHI",1,35,"GROUPAGE 12 KLZ\nNV10126klz : 35 kg\n"+last]];
      const shipments=adaptShipmentRows(input,sourceRow).rows;
      const matches=reconcileOfficialTransit(adaptOfficialTransitRows(input,sourceRow).rows,shipments).matches;
      const project=certifiedCostProjection(manifest,shipments);
      return [...calculateLshiDhlDeclarantDirectCosts(matches,project),...calculateTransitDirectCosts(matches,project)].map(c=>[c.cohortId,c.amountCents]);
    };
    const old="NV01426kkz : 3 kg", corrected="NV01426klz : 3 kg";
    const expected=[["2026-11",9800],["2026-11",5950]];
    const pending=[["2026-11",9026],[null,774],["2026-11",5480],[null,470]];
    for(const detail of [old,old,old+"\n"+old,corrected]) assert.deepEqual(run(detail),expected);
    assert.deepEqual(run(old,821),pending);
    assert.deepEqual(run(old,820,[...rows,rows[0]]),pending);
    assert.deepEqual(run(old,820,[{...rows[0],date:"2026-11-05"},rows[1]]),pending);
    const collision=run(old+"\n"+corrected);
    assert.ok(collision.some(([id])=>id===null));
    assert.equal(collision.reduce((sum,item)=>sum+Number(item[1]),0),15750);
  });
});

test("QR 1618 : rattachement analytique unique et conditionnel, jamais un colis natif synthétique", async () => {
  const raw: unknown[][] = Array.from({length:984},()=>[]);
  raw[0]=["2026-09-01","SE10126","","",68];
  raw[983]=["2026-09-24","","","",5,"","","1618"];
  const read=()=>readBilanManifestParcels({mode:"READ_ONLY",read:async({range})=>{
    assert.equal(range,"KLZ!A2:H"); return raw;
  }},"KLZ");
  const native=await read();
  assert.equal(native.rows.length,1);
  assert.equal(native.qr1618SourceVerified,true);
  raw[1]=[...raw[983]];
  assert.equal((await read()).qr1618SourceVerified,false);
  raw[1]=[];
  for(const [i,value] of [[0,"2026-09-25"],[1,"AUTRE"],[4,4],[7,"1619"]] as const){
    const original=raw[983][i];raw[983][i]=value;
    assert.equal((await read()).qr1618SourceVerified,false);raw[983][i]=original;
  }
  withBilanCohorts([{prefix:"SE",year:2026,month:9,id:"2026-09",label:"Septembre 2026"}],()=>{
    const row=["2026-09-29","DHL","LSHI",1,70,"GROUPAGE 151 KLZ SAC 2\nSE10126klz : 68kgs\nSE17626klz : 5kgs\nSE17626klz : 5kgs"];
    const shipments=adaptShipmentRows([row],484).rows;
    const matches=reconcileOfficialTransit(adaptOfficialTransitRows([row]).rows,shipments).matches;
    const run=(verified:boolean)=>{
      const p=certifiedCostProjection(native.rows,shipments,verified);
      return [...calculateLshiDhlDeclarantDirectCosts(matches,p),...calculateTransitDirectCosts(matches,p)];
    };
    assert.deepEqual(run(false).filter(c=>!c.cohortId).map(c=>c.amountCents),[1342,815]);
    assert.deepEqual(run(true).map(c=>[c.cohortId,c.amountCents]),[["2026-09",19600],["2026-09",11900]]);
    assert.deepEqual(run(true),run(true));
    const moved=adaptShipmentRows([row],485).rows;
    for(const list of [moved,[...shipments,...moved]]){
      assert.equal(certifiedCostProjection(native.rows,list,true)(list[0].groups[0].parcels[1]),null);
    }
  });
});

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
