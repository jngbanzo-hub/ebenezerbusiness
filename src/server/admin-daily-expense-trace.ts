export function reportExpenseTransport(agency:string,page:number,send:typeof fetch=fetch,log:(line:string)=>void=console.info):typeof fetch {
  return async (input,init)=>{
    const trace=crypto.randomUUID(), start=performance.now();
    const mark=(stage:string,status?:number)=>{try{log(JSON.stringify({component:"admin-daily-expenses",trace,agency,page,stage,status,at:Date.now(),ms:Math.round(performance.now()-start)}));}catch{/* logging must not break a read */}};
    const url=new URL(input instanceof Request?input.url:input.toString());
    url.searchParams.set("adminDailyTrace",trace);
    mark("depart");
    try{
      const r=await send(url,init);mark("headers",r.status);
      if(r.ok){
        const data:unknown=await r.clone().json();
        if(!data || typeof data!=="object" || !("adminDailyTrace" in data) || data.adminDailyTrace!==trace) throw Error("EXPENSE_RESPONSE_UNCORRELATED");
        mark("received");
      }
      return r;
    }catch(e){
      mark(init?.signal?.aborted?"expired":"failed");
      if(init?.signal?.aborted && typeof init.body==="string"){
        // This selector is rejected by pre-trace deployments before any sheet read.
        try {
          const body=JSON.parse(init.body);
          url.searchParams.set("traceLookup","1");
          const probe=await send(url,{...init,signal:AbortSignal.timeout(5000),body:JSON.stringify({...body,donnees:{traceLookupOnly:true}})});
          const data=await probe.json();
          if(data.trace===trace && Array.isArray(data.marks)){
            for(const item of data.marks){
              if(Array.isArray(item)&&["entered","sheet_read_start","sheet_read_end","response_ready","failed"].includes(item[0]) && Number.isSafeInteger(item[1])){
                try{log(JSON.stringify({component:"admin-daily-expenses",trace,stage:"google."+item[0],at:item[1]}));}catch{}
              }
            }
          }else mark("lookup_unavailable");
        }catch{mark("lookup_unavailable");}
      }
      throw e;
    }
  };
}
