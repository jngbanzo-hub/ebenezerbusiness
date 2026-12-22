const test=require("node:test"),assert=require("node:assert/strict"),ts=require("typescript"),vm=require("node:vm"),fs=require("node:fs"),crypto=require("node:crypto");
test("Suivi public : années conservées, trois homonymes, lecture après la 1035e ligne, erreur distincte",async()=>{
 const dates=["2026-12-31","2027-12-31","2028-02-29","2029-12-31","2030-12-31","2031-01-01"];
 const env={GOOGLE_SHEETS_SPREADSHEET_ID:"fixture",GOOGLE_SHEETS_CLIENT_EMAIL:"test@example.org",GOOGLE_SHEETS_PRIVATE_KEY:crypto.generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"})};
 let unavailable=false,duplicate=false;
 const context={exports:{},require,Buffer,process:{env},URLSearchParams,fetch:async url=>{
  if(url==="https://oauth2.googleapis.com/token")return {ok:true,json:async()=>({access_token:"fixture",expires_in:3600})};
  const agency=decodeURIComponent(new URL(url).pathname).match(/\/(FIH|LSHI|KLZ)!A:H$/)[1];
  const headers=["Tracking ID","NomClient","Site","Poids","Montant","Statut","Destination","DateLivraisonPrevue"];
  const filler=Array.from({length:1100},(_,i)=>["OLD"+i,"",agency,"1","10","Arrivé",agency]);
  return {ok:!unavailable,json:async()=>unavailable?{error:{message:"fixture unavailable"}}:{values:[headers,...filler,...(duplicate?[...dates,dates[0]]:dates).map(d=>["FX"+d.replaceAll("-",""),"", agency, agency+" témoin","10","Arrivé",agency,d])]}};
 }};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync("src/server/google-sheets.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,context);
 const find=context.exports.findPublicTrackingRecordByCode;
 for(const d of dates)for(const a of ["FIH","LSHI","KLZ"]){
  const row=await find("FX"+d.replaceAll("-",""),a);assert.equal(row.weight,a+" témoin");assert.equal(row.expectedDeliveryDate,d);
 }
 await assert.rejects(find("FX20261231"),context.exports.AmbiguousTrackingRecordError);
 duplicate=true;await assert.rejects(find("FX20261231","LSHI"),context.exports.AmbiguousTrackingRecordError);
 assert.equal(await find("ABSENT","FIH"),null);unavailable=true;await assert.rejects(find("ABSENT","FIH"),/fixture unavailable/);
});
