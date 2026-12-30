import test from "node:test";
import assert from "node:assert/strict";
import {reserveExpense} from "./pending-expense.ts";

function setup() {
  const data = new Map();
  const storage = {
    getItem:k=>data.get(k) ?? null, setItem:(k,v)=>data.set(k,v), removeItem:k=>data.delete(k)
  };
  let chain = Promise.resolve();
  const locks = { request(_, work) {
    const result = chain.then(work);
    chain = result.catch(()=>{});
    return result;
  }};
  return {data,storage,open:(user="test",body="fictif")=>
    reserveExpense(user,body,()=>crypto.randomUUID(),storage,locks)};
}

test("expiration, rechargement, deux onglets, réponse tardive", async()=>{
  const {open,data}=setup();
  const initial=await open();
  const [a,b]=await Promise.all([open(),open()]);
  assert.equal(a.requestId,initial.requestId);
  assert.equal(a.requestId,b.requestId);
  assert.equal(data.size,1);
  assert.ok(!JSON.stringify([...data]).includes("fictif"));
  await assert.rejects(a.confirm(crypto.randomUUID()),/non concordante/);
  assert.equal((await open()).requestId,a.requestId);
  await b.confirm(b.requestId);
  const later=await open();
  assert.notEqual(later.requestId,a.requestId);
  await a.confirm(a.requestId);
  assert.equal((await open()).requestId,later.requestId);
});

test("autre agent, saisie différente et retour à la saisie initiale",async()=>{
  const {open}=setup();
  const a=await open();
  assert.notEqual((await open("autre")).requestId,a.requestId);
  assert.notEqual((await open("test","autre")).requestId,a.requestId);
  assert.equal((await open()).requestId,a.requestId);
});

test("stockage indisponible ou corrompu : aucun nouvel identifiant utilisable",async()=>{
  const {open,data,storage}=setup();
  await open();
  data.set([...data.keys()][0],"corrompu");
  await assert.rejects(open(),/invalide/);
  storage.setItem=()=>{throw Error("quota")};
  await assert.rejects(open("autre"),/quota/);
});
