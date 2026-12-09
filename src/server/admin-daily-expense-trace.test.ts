import test from "node:test";
import assert from "node:assert/strict";
import {reportExpenseTransport} from "./admin-daily-expense-trace";
test("réponse du même appel, aucun détail métier dans les traces",async()=>{
 const lines:string[]=[];
 const send:typeof fetch=async u=>Response.json({adminDailyTrace:new URL(String(u)).searchParams.get("adminDailyTrace"),description:"PRIVATE"});
 const r=await reportExpenseTransport("KLZ",1,send,x=>lines.push(x))("https://example.org/",{method:"POST"});
 assert.equal((await r.json()).description,"PRIVATE");assert.ok(!lines.join("").includes("PRIVATE"));assert.deepEqual(lines.map(s=>JSON.parse(s).stage),["depart","headers","received"]);
});
test("refus d’une réponse non corrélée ou illisible",async()=>{
 for(const r of [Response.json({adminDailyTrace:"another"}),new Response("invalid")]){
  await assert.rejects(reportExpenseTransport("FIH",1,async()=>r,()=>{})("https://example.org/"));
 }
});
test("expiration : aucune répétition métier, seule la trace technique est consultée",async()=>{
 const a=new AbortController();let calls=0;const lines:string[]=[];
 const send:typeof fetch=async (u,i)=>{
   if(++calls===1){a.abort();throw Error("timeout");}
   const url=new URL(String(u));assert.equal(url.searchParams.get("traceLookup"),"1");assert.deepEqual(JSON.parse(String(i?.body)).donnees,{traceLookupOnly:true});
   return Response.json({trace:url.searchParams.get("adminDailyTrace"),marks:[["entered",123],["injected",456]]});
 };
 await assert.rejects(reportExpenseTransport("FIH",1,send,s=>lines.push(s))("https://example.org/",{method:"POST",body:"{}",signal:a.signal}),/timeout/);
 assert.equal(calls,2);assert.deepEqual(lines.map(s=>JSON.parse(s).stage),["depart","expired","google.entered"]);
});
