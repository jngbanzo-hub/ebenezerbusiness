import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const src = readFileSync(new URL('./forwarding-manifest-projection.ts',import.meta.url),'utf8');
const js = ts.transpileModule(src.replace(/^import .*;$/gm,''),{compilerOptions:{
  module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022
}}).outputText;

async function read({size=16, visible=size, paid=size, expected=size, duplicate=false}={}) {
  const links=Array.from({length:size},(_,i)=>({
    request_id:'req'+i, forwarding_id:'f'+i,
    original_tracking_code:'TEST'+i, origin_agency:'KLZ',destination_agency:'LSHI'
  }));
  const tables={
    stockage_payment_orchestrations:links.slice(0,visible),
    stockage_forwardings:links,
    stockage_forwarding_manifest_registry:links.slice(0,paid).map(x=>({
      ...x,payment_request_id:x.request_id,tracking_code:x.original_tracking_code
    }))
  };
  if(duplicate)tables.stockage_forwarding_manifest_registry[1]=tables.stockage_forwarding_manifest_registry[0];
  const db={from(table){
    const data=tables[table];
    return {
      select(_,opts){return opts?.head?{not:async()=>({count:expected})}:this},
      not(){return this}, order(){return this},
      range(start,end){return {count:data.length,data:data.slice(start,end+1)}},
      in(key,ids){return {data:data.filter(x=>ids.includes(x[key]))}}
    };
  }};
  const exports={};
  vm.runInNewContext(js,{exports,process:{env:{NEXT_PUBLIC_SUPABASE_URL:'local',SUPABASE_SERVICE_ROLE_KEY:'fake'}},
    createClient:()=>({schema:()=>db})});
  return exports.readForwardingPaymentIdentities();
}
test('14/14 orchestration rows cannot cover 16 registry identities',async()=>{
  await assert.rejects(read({visible:14}),/FORWARDING_PAYMENT_IDENTITY/);
});
test('two stale 14-row lists cannot cover a fresh 16-row count',async()=>{
  await assert.rejects(read({visible:14,paid:14}),/FORWARDING_PAYMENT_IDENTITY/);
});
test('duplicated registry pair is not evidence for a missing identity',async()=>{
  await assert.rejects(read({duplicate:true}),/FORWARDING_PAYMENT_IDENTITY/);
});
test('all 16 pairs, including the two most recent, are retained',async()=>{
  const result=await read();
  assert.equal(result.length,16);
  assert.equal(result[14].paymentRequestId,'req14');
  assert.equal(result[15].forwardingId,'f15');
});
test('pagination keeps pending identities before registry certification',async()=>{
  assert.equal((await read({size:501,paid:499})).length,501);
});
test('server forces a fresh upstream read, not just no-store downstream',()=>{
  let options;
  {
    const scope={exports:{},process:{env:{NEXT_PUBLIC_SUPABASE_URL:'local',SUPABASE_SERVICE_ROLE_KEY:'fake'}},
      fetch:(_,init)=>{options=init}, createClient:(_url,_key,config)=>({schema:()=>config.global})};
    vm.runInNewContext(js+';client().fetch("local",{method:"GET"})',scope);
    assert.equal(options.cache,'no-store');
  }
});
