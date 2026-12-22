const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs");
const script=fs.readFileSync("tools/tracking-capacity.gs","utf8");
function fixture(last, broken=false, budget=500000) {
 const tabs={FIH:0,LSHI:1883314575,KLZ:816072199}, writes=[];
 const sheets=Object.entries(tabs).map(([name,id])=>{
  let size=2161;
  return {name,getSheetId:()=>id,getMaxRows:()=>size,getMaxColumns:()=>26,getLastRow:()=>broken?2:last,
    getRange:()=>({getValue:()=>"Tracking ID",getFormula:()=>name+"!B2:I",getDisplayValue:()=>broken?"#REF!":"X"}),
    insertRowsAfter:(at,n)=>{assert.equal(at,size);assert.ok(n>0);size+=n;writes.push([name,n])}};
 });
 const book={getName:()=>"SUIVI PUBLIC",getSheets:()=>[...sheets,{getMaxRows:()=>10000000-budget-3*2161*26,getMaxColumns:()=>1}],getSheetByName:name=>sheets.find(s=>s.name===name)};
 const source={getSheetByName:()=>({getLastRow:()=>last,getRange:()=>({getValues:()=>Array(last-1).fill(["X"])})})};
 const run=()=>vm.runInNewContext(script+"\nverifierCapaciteSuiviPublic()",{SpreadsheetApp:{openById:id=>id==="TRACKING_BOOK_ID"?book:source}});
 return {run,writes};
}
test("Marge suffisante : aucune écriture",()=>{const f=fixture(1000);f.run();assert.deepEqual(f.writes,[])});
test("Trois extensions en fin de grille sans répétition",()=>{const f=fixture(2100);f.run();f.run();assert.equal(f.writes.length,3)});
test("Débordement de 88 lignes : récupération sans modifier les formules",()=>{const f=fixture(2249,true);f.run();assert.deepEqual(f.writes.map(x=>x[1]),[3088,3088,3088])});
test("Erreur sans saturation ou budget épuisé : blocage",()=>{for(const f of [fixture(1000,true),fixture(2100,false,0)]){assert.throws(f.run,/CHECK_FAILED/);assert.equal(f.writes.length,0)}});
