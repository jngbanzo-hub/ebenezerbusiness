import {request} from "node:https";

/** Only the signed read POST is sent on this dedicated connection. The
 * ContentService redirect is fetched without the signed body or credentials. */
export function contentRedirect(location:string,base:URL) {
  const u=new URL(location,base);
  if(u.origin!=="https://script.googleusercontent.com" || u.username || u.password)throw Error("EXPENSE_REDIRECT_REJECTED");
  return u;
}
/** The second attempt may only fetch the same Google-generated content URL.
 * This GET never invokes the Apps Script read action. */
export async function readProducedContent(url:URL,signal:AbortSignal|undefined,read:(u:URL,s:AbortSignal)=>Promise<Response>,mark:(s:string)=>void){
  const deadline=signal??AbortSignal.timeout(30000);
  for(let i=0;i<2;i++){
    deadline.throwIfAborted();mark(i===0?"content_get":"content_get_repeat");
    try{
      const result=await read(url,i===0?AbortSignal.any([deadline,AbortSignal.timeout(5000)]):deadline);
      if(i===0&&[502,503,504].includes(result.status))continue;
      return result;
    }catch(e){if(i===1||deadline.aborted)throw e;}
  }
  throw Error("EXPENSE_CONTENT_UNAVAILABLE");
}
function readContent(url:URL,signal:AbortSignal):Promise<Response>{
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:"GET",agent:false,signal,headers:{"Connection":"close"}},res=>{
      const chunks:Buffer[]=[];let size=0;res.on("error",reject);
      res.on("data",(b:Buffer)=>{size+=b.length;if(size>8*1024*1024){res.destroy(Error("EXPENSE_RESPONSE_TOO_LARGE"));return;}chunks.push(b);});
      res.on("end",()=>resolve(new Response(Buffer.concat(chunks).toString("utf8"),{status:res.statusCode??502})));
    });req.on("error",reject);req.end();
  });
}
export const googleReportPost:typeof fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:input.toString());
  if(url.origin!=="https://script.google.com"||!/^\/macros\/s\/[\w-]+\/exec$/.test(url.pathname)||url.username||url.password||init?.method!=="POST"||typeof init.body!=="string")throw Error("EXPENSE_TARGET_INVALID");
  const body=Buffer.from(init.body);
  const first=await new Promise<Response>((resolve,reject)=>{
    const req=request(url,{method:"POST",agent:false,signal:init.signal??undefined,headers:{"Content-Type":"application/json","Content-Length":body.byteLength,"Connection":"close"}},res=>{
      res.on("error",reject);
      const status=res.statusCode??502;
      if([302,303].includes(status)&&res.headers.location){res.resume();resolve(new Response(null,{status,headers:{location:res.headers.location}}));return;}
      const chunks:Buffer[]=[];let size=0;
      res.on("data",(b:Buffer)=>{size+=b.length;if(size>8*1024*1024){res.destroy(Error("EXPENSE_RESPONSE_TOO_LARGE"));return;}chunks.push(b);});
      res.on("end",()=>resolve(new Response(Buffer.concat(chunks).toString("utf8"),{status})));
    });
    req.on("error",reject);req.end(body);
  });
  if(first.status!==302&&first.status!==303)return first;
  const redirect=contentRedirect(first.headers.get("location")!,url);
  const mark=(stage:string)=>{try{console.info(JSON.stringify({component:"admin-daily-expenses",trace:url.searchParams.get("adminDailyTrace"),stage,at:Date.now(),probe:url.searchParams.has("traceLookup")}));}catch{}};
  mark("content_redirect");
  return readProducedContent(redirect,init.signal??undefined,readContent,mark);
};
