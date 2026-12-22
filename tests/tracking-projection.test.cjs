const test=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"),vm=require("node:vm"),ts=require("typescript");
const env={NODE_ENV:"production",GOOGLE_SHEETS_SPREADSHEET_ID:"fixture",GOOGLE_SHEETS_CLIENT_EMAIL:"test@example.org",GOOGLE_SHEETS_PRIVATE_KEY:"fixture"};
const header=["Tracking ID","NomClient","Site","Poids","Montant","Statut","Destination","DateLivraisonPrevue"];
const valid=s=>[header,["CODE26","",s,"2 kg","18","En attente",s]];
function routes(fih){
 const deps={"server-only":{},crypto:{createSign:()=>({update(){},end(){},sign:()=>Buffer.from("fixture")})},
  "@/features/tracking/tracking-data":{createTrackingResultFromPublicRecord:x=>x}};
 function load(path){
  const exports={};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync("src/"+path+".ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{
   exports,process:{env},Buffer,URL,URLSearchParams,require:n=>deps[n]??require(n),
   fetch:async url=>{
    if(url.endsWith("/token"))return {ok:true,json:async()=>({access_token:"fixture",expires_in:3600})};
    const site=decodeURIComponent(url).match(/(FIH|LSHI|KLZ)!A:H/)[1];
    if(site==="FIH" && fih instanceof Error)throw fih;
    return {ok:true,json:async()=>({values:site==="FIH"?fih:valid(site)})};
   }
  });return exports;
 }
 deps["@/features/tracking/tracking-validation"]=load("features/tracking/tracking-validation");
 const reader=deps["@/server/google-sheets"]=load("server/google-sheets");
 const resolvePublicQr=load("server/public-qr-resolver").createPublicQrResolver({
  readRegistry:async qrId=>({qrId,status:"ASSIGNED",agency:"FIH",trackingCode:"CODE26"}),
  findTracking:reader.findPublicTrackingRecordByCode});
 deps["@/server/public-qr-resolver"]={resolvePublicQr};
 const manual=load("app/api/tracking/[code]/route").GET,scan=load("app/api/qr/[qrId]/route").GET;
 return {lookup:(site="",code="CODE26")=>manual(new Request("https://example.org/?site="+site),{params:{code}}),
  qr:()=>scan(null,{params:{qrId:"EEBQR123456"}})};
}
for(const [name,data] of Object.entries({spill:[header,["#REF!"]],empty:[],headerOnly:[header],schema:[["X"],valid("FIH")[1]],missing:undefined,
 wrongSite:valid("KLZ"),brokenTail:[...valid("FIH"),["#N/A"]],timeout:new Error("timeout")})){
 test("503 sans homonyme de secours : "+name,async()=>{
  const {lookup,qr}=routes(data);
  for(const site of ["FIH",""]){const r=await lookup(site);assert.equal(r.status,503);assert.match((await r.json()).message,/actuellement/)}
  const r=await qr();assert.equal(r.status,503);assert.equal((await r.json()).state,"UNAVAILABLE");
  assert.equal((await lookup("LSHI")).status,200);
 });
}
test("Projection valide : trouvé, absence réelle et ambiguïté",async()=>{
 const {lookup,qr}=routes(valid("FIH"));
 assert.equal((await lookup("fih"," code26 ")).status,200);
 assert.equal((await qr()).status,200);
 assert.equal((await lookup("FIH","ABSENT")).status,404);
 assert.equal((await lookup()).status,409);
 const absent=routes([header,["OTHER","","FIH","1","9","Arrivé","FIH"]]);
 const r=await absent.qr();assert.equal(r.status,404);assert.equal((await r.json()).state,"TRACKING_NOT_FOUND");
});
