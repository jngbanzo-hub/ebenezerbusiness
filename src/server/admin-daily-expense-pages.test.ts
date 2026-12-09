import test from "node:test";
import assert from "node:assert/strict";
import {allExpensePages} from "./admin-daily-expense-pages";
import {contentRedirect,googleReportPost,readProducedContent} from "./admin-daily-google-post";
import {currentAdminRead} from "../features/daily-report/current-read";
import type {AdminExpenseListResponse} from "./agent-expenses-apps-script";
const sites=["COO","FIH","LSHI","KLZ"];
function page(i:number,n:number):AdminExpenseListResponse{return {pagination:{page:i,pageSize:100,total:n,totalPages:Math.ceil(n/100)},totaux:{nombreDepenses:n},depenses:Array.from({length:Math.max(0,Math.min(100,n-100*(i-1)))},(_,j)=>({agence:sites[j%4],expenseRequestId:String((i-1)*100+j)}))} as AdminExpenseListResponse;}
test("101 lignes réparties sur 4 agences ; zéro seulement sur réponse complète",async()=>{
 assert.equal((await allExpensePages(sites,async i=>page(i,101))).length,101);
 assert.deepEqual(await allExpensePages(sites,async i=>page(i,0)),[]);
});
test("aucune donnée partielle sur page absente, tronquée, doublon ou total incohérent",async()=>{
 for(const kind of ["exception","manquante","doublon","total"]){
 await assert.rejects(allExpensePages(sites,async i=>{const p=page(i,101);if(i===2){
 if(kind==="exception")throw Error();if(kind==="manquante")p.depenses=[];if(kind==="doublon")p.depenses[0].expenseRequestId="0";if(kind==="total")p.pagination.total=100;}return p;}));}
});
test("pas de POST ni de clé vers une redirection ; cible invalide refusée avant tout envoi",async()=>{
 const base=new URL("https://script.google.com/macros/s/example/exec");
 assert.equal(contentRedirect("https://script.googleusercontent.com/macros/echo",base).hostname,"script.googleusercontent.com");
 for(const href of ["https://example.org","http://script.googleusercontent.com/","https://user@script.googleusercontent.com/"])assert.throws(()=>contentRedirect(href,base));
 await assert.rejects(googleReportPost("https://example.org",{method:"POST",body:"mock"}),/TARGET_INVALID/);
});
test("filtre remplacé rapidement : ancienne réponse tardive et requête annulée écartées",async()=>{
 const latest={current:1};const old=Promise.resolve().then(()=>currentAdminRead(latest,1));
 latest.current=2;assert.ok(currentAdminRead(latest,2));assert.equal(await old,false);assert.equal(currentAdminRead(latest,2,AbortSignal.abort()),false);
});
test("une perte de réponse ne répète que le GET du même contenu, jamais le POST ni le rapport",async()=>{
 const url=new URL("https://script.googleusercontent.com/macros/echo?mock=1");
 for(const kind of ["exception","503"]){
   const calls:string[]=[];const marks:string[]=[];
   const res=await readProducedContent(url,undefined,async u=>{calls.push(u.href);if(calls.length===1){if(kind==="exception")throw Error();return new Response(null,{status:503});}return Response.json({ok:true});},s=>marks.push(s));
   assert.deepEqual(await res.json(),{ok:true});assert.deepEqual(calls,[url.href,url.href]);assert.deepEqual(marks,["content_get","content_get_repeat"]);
 }
 let called=false;await assert.rejects(readProducedContent(url,AbortSignal.abort(),async()=>{called=true;return Response.json({});},()=>{}));assert.equal(called,false);
});
