import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
function load(path) {
  const src=readFileSync(new URL(path,import.meta.url),"utf8");
  const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const out={};new Function("exports","require",js)(out,()=>({}));return out;
}
const {AdminDailyTrace,DailySourceFailure}=load("./admin-daily-trace.ts");
const {verifyExpensePages}=load("./daily-report-source.ts");
const {beginReportFlight}=load("../features/daily-report/report-flight.ts");
const page=(n,total)=>({pagination:{page:n,pageSize:100,total,totalPages:Math.ceil(total/100)},depenses:Array.from({length:Math.min(100,total-100*(n-1))},(_,i)=>({agence:"KLZ",expenseRequestId:String((n-1)*100+i)}))});
test("zéro attesté, 101 dépenses et refus des lectures tronquées, doubles ou autre agence",()=>{
  verifyExpensePages([page(1,0)],"KLZ");
  verifyExpensePages([page(1,101),page(2,101)],"KLZ");
  assert.throws(()=>verifyExpensePages([page(1,101)],"KLZ"));
  assert.throws(()=>verifyExpensePages([page(1,101),page(2,102)],"KLZ"));
  const dup=page(2,101);dup.depenses[0].expenseRequestId="0";
  assert.throws(()=>verifyExpensePages([page(1,101),dup],"KLZ"));
  assert.throws(()=>verifyExpensePages([page(1,1)],"COO"));
});
test("erreur de source attribuée sans données individuelles, logger non bloquant",async()=>{
 const err=new Error("SECRET_MOCK");const lines=[];const t=new AdminDailyTrace("test",s=>lines.push(s));
 for(const stage of ["cash","storage","P1","metadata","expenses.KLZ"]){
  await assert.rejects(t.read(stage,async()=>{throw err}),e=>e instanceof DailySourceFailure && e.stage===stage && e.cause===err);
 }
 assert.ok(lines.every(s=>!s.includes("SECRET_MOCK")));
 assert.equal(await new AdminDailyTrace("test",()=>{throw err}).read("P1",async()=>42),42);
});
test("une ancienne réponse ne remplace pas la nouvelle même si le transport ignore abort",async()=>{
 const slot={current:null};let resolve;const slow=new Promise(r=>{resolve=r});let shown;
 const a=beginReportFlight(slot);const late=slow.then(()=>{if(a.current())shown="hier"});
 const b=beginReportFlight(slot);if(b.current())shown="aujourdhui";
 resolve();await late;assert.equal(shown,"aujourdhui");assert.ok(a.signal.aborted);
});
