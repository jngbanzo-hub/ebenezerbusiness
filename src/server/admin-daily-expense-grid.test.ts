import {strict as assert} from "node:assert";
import {test} from "node:test";
import {parseReportExpenseGrid,readReportExpenseGrid} from "./admin-daily-expense-grid";
const headings="Date et heure|Expense Request ID|Agence|Catégorie|Description|Montant|Devise|Mode de paiement|Référence|Agent|Observation|Statut courant".split("|");
const ids={COO:382212463,FIH:1360620276,LSHI:635164676,KLZ:687215911};
const line=(...cells:(number|string)[])=>({values:cells.map(value=>typeof value==="number"?{effectiveValue:{numberValue:value},effectiveFormat:{numberFormat:{type:"DATE_TIME"}}}:{effectiveValue:{stringValue:value}})});
const fixture=()=>({properties:{timeZone:"Africa/Porto-Novo"},sheets:Object.entries(ids).map(([title,sheetId])=>({properties:{title,sheetId},data:[{rowData:[line(...headings)]}]}))});
const day="2026-12-09";
const row=(i:number,date:number|string="09/12/2026 00:00:00",status="ACTIVE")=>line(date,`00000000-0000-4000-8000-${String(i).padStart(12,"0")}`,"","Divers","exemple","1,25","USD","","","","",status);
test("toutes les lignes, sans plafond, date métier locale et statuts",()=>{
 const g=fixture();for(const s of g.sheets){const rows=s.data[0].rowData; rows.push(row(1100,"08/12/2026 23:59:59"),row(1101,"10/12/2026 00:00:00"));for(let i=0;i<1002;i++)rows.push(row(i));rows.push(row(2000,(Date.UTC(2026,11,9,23,59,59)-Date.UTC(1899,11,30))/86400000,"ANNULEE"));}
 const result=parseReportExpenseGrid(g,day,day);assert.equal(result.length,4012);
 for(const a of Object.keys(ids)){const active=result.filter(x=>x.agence===a&&!x.annulee);assert.equal(active.length,1002);assert.equal(active.reduce((s,x)=>s+x.montant,0),1252.5);}
});
test("vide distinct de source manquante, tronquée, doublonnée ou en erreur",async()=>{
 assert.deepEqual(parseReportExpenseGrid(fixture(),day,day),[]);
 const missing=fixture();missing.sheets.pop();assert.throws(()=>parseReportExpenseGrid(missing,day,day));
 const damaged=fixture();damaged.sheets[2].data[0].rowData[0]=line("inattendu");assert.throws(()=>parseReportExpenseGrid(damaged,day,day));
 const dup=fixture();dup.sheets[0].data[0].rowData.push(row(1),row(1));assert.throws(()=>parseReportExpenseGrid(dup,day,day));
 await assert.rejects(readReportExpenseGrid("test",day,day,async()=>new Response(null,{status:403})),/HTTP_403/);
});
