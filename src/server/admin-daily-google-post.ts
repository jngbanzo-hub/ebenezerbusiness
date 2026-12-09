import {request} from "node:https";

/** Only the signed read POST is sent on this dedicated connection. The
 * ContentService redirect is fetched without the signed body or credentials. */
export function contentRedirect(location:string,base:URL) {
  const u=new URL(location,base);
  if(u.origin!=="https://script.googleusercontent.com" || u.username || u.password)throw Error("EXPENSE_REDIRECT_REJECTED");
  return u;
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
  return fetch(redirect,{method:"GET",signal:init.signal,cache:"no-store",redirect:"error",credentials:"omit"});
};
