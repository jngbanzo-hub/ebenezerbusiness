function build(s,y){
const requests=[], ag=['FIH','LSHI','KLZ'],cs='ABCDEF';
const rect=(a,b,c,d)=>({sheetId:s,startRowIndex:a-1,endRowIndex:b,startColumnIndex:c-1,endColumnIndex:d});
const set=(r,c,fs)=>requests.push({updateCells:{start:{sheetId:s,rowIndex:r-1,columnIndex:c-1},rows:[{values:fs.map(formulaValue=>({userEnteredValue:{formulaValue}}))}],fields:"userEnteredValue"}});
for(const r of [81,65]){
requests.push({insertDimension:{range:{sheetId:s,dimension:'ROWS',startIndex:r-1,endIndex:r+1},inheritFromBefore:false}});
requests.push({copyPaste:{source:rect(r+2,r+2,1,9),destination:rect(r,r+1,1,9),pasteType:'PASTE_FORMAT'}})}
for(const [start,type,n] of [[11,'kg',3],[29,'grp',4],[47,'exp',4],[65,'col',4],[83,'man',3]]){
for(let i=0;i<12;i++){let r=start+i,a='$A'+r,fs=['=DATE('+y+';'+(i+1)+';1)'];
for(let j=0;j<n;j++){let h="$G$"+(2+j),site=ag[j],sh="'EXPÉDITION'!",date=sh+'A$2:A',co=sh+'B$2:B',bounds=d=>d+';">="&'+a+';'+d+';"<"&EDATE('+a+';1)';
if(type==='kg')fs.push('=SUMIFS('+site+'!E$2:E;'+bounds(site+'!A$2:A')+')');
if(type==='man')fs.push('=COUNTIFS('+bounds(site+'!A$2:A')+';'+site+'!B$2:B;"<>")');
if(type==='grp'||type==='exp'){let k=type==='grp'?'D':'E';fs.push('=SUMIFS('+sh+k+'$2:'+k+';'+co+';'+h+';'+bounds(date)+')')}
if(type==='col'){let crit=co+';'+h+';'+bounds(date);fs.push('=IF(COUNTIFS('+crit+')=0;0;SUM(MAP(FILTER('+sh+'F$2:F;'+co+'='+h+';'+date+'>='+a+';'+date+'<EDATE('+a+';1));LAMBDA(bloc;IF(bloc="";0;SUM(ARRAYFORMULA(N(REGEXMATCH(LOWER(SPLIT(bloc;CHAR(10))); "^\\s*[^:\\n]+:\\s*[0-9]+\\s*(?:kgs?)?\\s*$"))*(1-N(REGEXMATCH(LOWER(SPLIT(bloc;CHAR(10)));"^\\s*groupage"))))))))))')}
}
fs.push('=SUM(B'+r+':'+cs[n]+r+')');set(r,1,fs);
}
let t=start+13;set(t,2,Array.from({length:n+1},(_,j)=>'=SUM('+cs[1+j]+start+':'+cs[1+j]+(start+11)+')'));
requests.push({repeatCell:{range:rect(start,start+11,1,1),cell:{userEnteredFormat:{numberFormat:{type:'DATE',pattern:'mmmm yyyy'}}},fields:'userEnteredFormat.numberFormat'}})
}
for(let j=0;j<3;j++){let site=ag[j]+'!',d=site+'A$2:A';set(j+2,2,['E','F','E','F'].map((k,i)=>'=IF(YEAR(TODAY())<>'+y+';0;SUMIFS('+site+k+'$2:'+k+';'+d+';">="&'+(i<2?'TODAY()':'EOMONTH(TODAY();-1)+1')+';'+d+';"<"&'+(i<2?'(TODAY()+1)':'(EOMONTH(TODAY();0)+1)')+'))'))}
for(let i=2;i<=5;i++)set(i,8,['D','E'].map(k=>"=SUMIFS('EXPÉDITION'!"+k+"$2:"+k+";'EXPÉDITION'!B$2:B;$G"+i+";'EXPÉDITION'!A$2:A;\">=\"&$A$11;'EXPÉDITION'!A$2:A;\"<\"&EDATE($A$11;12))"));
return requests}
// For a duplicate of the verified five-by-twelve template: never reinsert rows.
function retargetCorrected(sheetId,year) {
  if (!Number.isInteger(year) || year<2028 || year>2030) throw Error("Année hors préparation");
  return build(sheetId,year).filter(x=>x.updateCells);
}
module.exports = { build, retargetCorrected };
