import { z } from "zod";
import type { ReportAgency,ReportExpense } from "@/features/daily-report/daily-report";
// Non-secret source coordinates verified on the container of Apps Script v8.
const tabs={COO:382212463,FIH:1360620276,LSHI:635164676,KLZ:687215911} as const;
const sites=Object.keys(tabs) as ReportAgency[];
const headers=["Date et heure","Expense Request ID","Agence","Catégorie","Description","Montant","Devise","Mode de paiement","Référence","Agent","Observation","Statut courant"];
type Cell={effectiveValue?:{numberValue?:number;stringValue?:string;boolValue?:boolean;errorValue?:unknown};effectiveFormat?:{numberFormat?:{type?:string}}};
type Grid={properties?:{timeZone?:string};sheets?:{properties?:{title?:string;sheetId?:number};data?:{startRow?:number;startColumn?:number;rowData?:{values?:Cell[]}[]}[]}[]};
function fail():never{throw Error("EXPENSE_GRID_INCOMPLETE");}
function val(c?:Cell){const v=c?.effectiveValue;if(v?.errorValue)fail();return v?.numberValue??v?.stringValue??v?.boolValue??"";}
const normalize=(v:unknown)=>String(v||"").normalize("NFC").trim().replace(/\s+/g," ").toUpperCase();
function stamp(c:Cell):number{
 const a=val(c);
 if(typeof a==="number" && ["DATE","DATE_TIME"].includes(c.effectiveFormat?.numberFormat?.type??""))return Date.UTC(1899,11,30)+Math.round(a*86400000);
 const m=typeof a==="string"&&/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(a.trim());if(!m)return fail();
 const [d,mo,y,h,min,s]=m.slice(1).map(x=>Number(x||0));const dt=new Date(Date.UTC(y,mo-1,d,h,min,s));
 if(y<2000||y>2100||dt.getUTCMonth()!==mo-1||dt.getUTCDate()!==d||h>23||min>59||s>59)return fail();
 return dt.getTime(); // local wall clock, for sorting and business date (not an instant).
}
const currency=z.enum(["USD","FCFA","CDF"]),status=z.enum(["ACTIVE","CORRECTION_DEMANDEE","CORRIGEE","ANNULEE"]);
export function parseReportExpenseGrid(g:Grid,from:string,to:string):ReportExpense[]{
 if(g.properties?.timeZone!=="Africa/Porto-Novo"||g.sheets?.length!==sites.length)fail();
 const rows:{date:number;row:ReportExpense}[]=[],ids=new Set<string>();
 for(const agence of sites){
  const matching=g.sheets.filter(s=>s.properties?.title===agence&&s.properties.sheetId===tabs[agence]);if(matching.length!==1)fail();
  const chunks=matching[0].data;if(chunks?.length!==1)fail();const chunk=chunks[0],data=chunk.rowData;
  if((chunk.startRow??0)!==0||(chunk.startColumn??0)!==0||!data?.length||headers.some((h,i)=>val(data[0].values?.[i])!==h))fail();
  for(const line of data.slice(1)){
    const c=line.values??[];if(!c.some(x=>val(x)!==""))continue;
    const date=stamp(c[0]);const day=new Date(date).toISOString().slice(0,10);if(day<from||day>to)continue;
    const id=z.string().uuid().parse(String(val(c[1])).trim().toLowerCase()),raw=val(c[5]);
    const price=typeof raw==="number"?raw:String(raw).trim().replace(/\s+/g,"").replace(",",".");
    if(typeof price==="string"&&!/^\d+(?:\.\d{1,2})?$/.test(price))fail();
    const montant=Number(price);if(!Number.isFinite(montant)||montant<=0)fail();
    const key=agence+":"+id;if(ids.has(key))fail();ids.add(key);
    const text=(i:number)=>String(val(c[i])||"");const st=status.parse(normalize(val(c[11])));
    rows.push({date,row:{id,agence,montant,annulee:st==="ANNULEE",categorie:text(3),devise:currency.parse(normalize(val(c[6]))),description:text(4),observation:text(10),agent:text(9),reference:text(8)}});
  }
 }
 return rows.sort((a,b)=>b.date-a.date||a.row.id.localeCompare(b.row.id)).map(x=>x.row);
}
export async function readReportExpenseGrid(token:string,from:string,to:string,send:typeof fetch=fetch){
 const params=new URLSearchParams({fields:"properties(timeZone),sheets(properties(title,sheetId),data(startRow,startColumn,rowData(values(effectiveValue,effectiveFormat(numberFormat(type))))))"});
 for(const tab of sites)params.append("ranges",tab+"!A1:L");
 const response=await send("https://sheets.googleapis.com/v4/spreadsheets/19auM-cZL4cYGfnXmnzbBiTmQ-eMVmWy4S4hOqMFYabw?"+params,{headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(30000),cache:"no-store",redirect:"error"});
 if(!response.ok)throw Error("EXPENSE_GRID_HTTP_"+response.status);
 return parseReportExpenseGrid(await response.json(),from,to);
}
