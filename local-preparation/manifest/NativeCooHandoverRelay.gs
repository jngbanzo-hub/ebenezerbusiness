// Native COO handovers only. The existing synchronization calls the automatic
// path while it holds its document lock. No payment/stock/notification writes.
function nativeCooReadCertificate_(agency,code) {
  const props=PropertiesService.getScriptProperties();
  const url=props.getProperty('FORWARDING_MANIFEST_SYNC_URL');
  const token=props.getProperty('FORWARDING_MANIFEST_SYNC_TOKEN');
  if(!url||!token||!/^https:\/\//.test(url))throw Error('RELAY_UNAVAILABLE');
  const res=UrlFetchApp.fetch(url+(url.indexOf('?')<0?'?':'&')+'view=native-coo-handover&agency='+encodeURIComponent(agency)+'&code='+encodeURIComponent(code),
    {headers:{Authorization:'Bearer '+token},muteHttpExceptions:true,followRedirects:false});
  if(res.getResponseCode()!==200)throw Error('RELAY_UNAVAILABLE');
  const body=JSON.parse(res.getContentText());
  if(body.success!==true||!body.certificate)throw Error('CERTIFICATE_MISSING');
  return body.certificate;
}
function nativeCooPlan_(cert,agency,code,rows,payments,tz) {
  if(cert.state==='NO_HANDOVER')return null;
  if(cert.state!=='CERTIFIED'||cert.agency!==agency||cert.code!==code||!cert.eventId||!cert.arrivalId||!cert.parcelId||
    !Array.isArray(cert.payments)||!cert.payments.length)throw Error('IDENTITY_CONFLICT');
  const indices=rows.map((r,i)=>String(r[1]).trim().toUpperCase()===code?i:-1).filter(i=>i>=0);
  const qr=rows.filter(r=>String(r[7]).trim()===cert.qr);
  if(indices.length!==1||qr.length!==1||qr[0]!==rows[indices[0]])throw Error('MANIFEST_ROW_CONFLICT');
  const idx=indices[0],row=rows[idx];
  const date=v=>v instanceof Date?Utilities.formatDate(v,tz,'yyyy-MM-dd'):'';
  if(!date(row[0])||row[4]!==cert.kg||typeof row[5]!=='number'||Math.round(row[5]*100)!==cert.paidCents)throw Error('MANIFEST_SOURCE_CONFLICT');
  let total=0;
  cert.payments.forEach(link=>{
    if(!/^COO:[1-9][0-9]*$/.test(link.rowRef)||!link.requestId)throw Error('P1_IDENTITY');
    const p=payments[Number(link.rowRef.slice(4))-2];
    if(!p||p[15]!==link.requestId||p[1]!==code||p[2]!==cert.kg||p[3]!==row[5]||typeof p[4]!=='number'||p[4]<=0||
      p[6]!=='COO'||String(p[7]).split('/')[0].trim()!==agency||date(p[12])!==date(row[0])) throw Error('P1_SOURCE_CONFLICT');
    total+=Math.round(p[4]*100);
  });
  if(total!==cert.paidCents)throw Error('P1_AMOUNT_CONFLICT');
  if(row[8]==='✅ Livré')return null;
  if(row[8]!=='🏢 Arrivé')throw Error('MANIFEST_STATUS_CONFLICT');
  return {agency:agency,code:code,row:idx+2,qr:cert.qr,kg:cert.kg,price:row[5],serialDay:date(row[0]),parcelId:cert.parcelId,eventId:cert.eventId,arrivalId:cert.arrivalId};
}
function nativeCooFormula_(p,original) {
  if(!original||original[0]!=='='||original.indexOf('EEB_COO_HANDOVER')!==-1||
      !/^[A-Z0-9._/-]+$/.test(p.code)||!/^\d+$/.test(p.qr)||!/^\d{4}-\d{2}-\d{2}$/.test(p.serialDay))throw Error('FORMULA_CONFLICT');
  const r=p.row,parts=p.serialDay.split('-').map(Number);
  return '=IF(AND(N("EEB_COO_HANDOVER")=0;EXACT(B'+r+';"'+p.code+'");TO_TEXT(H'+r+')="'+p.qr+'";A'+r+'=DATE('+parts.join(';')+');E'+r+'='+String(p.kg).replace('.',',')+';F'+r+'='+String(p.price).replace('.',',')+');"✅ Livré";'+original.slice(1)+')';
}
function nativeCooInputs_(book,source,agency) {
  const sheet=book.getSheetByName(agency),p1=source.getSheetByName('COO');
  if(!sheet||!p1||sheet.getLastRow()<2||p1.getLastRow()<2)throw Error('SOURCE_INCOMPLETE');
  return {sheet:sheet,rows:sheet.getRange(2,1,sheet.getLastRow()-1,9).getValues(),
    payments:p1.getRange(2,1,p1.getLastRow()-1,16).getValues(),tz:book.getSpreadsheetTimeZone()};
}
function nativeCooOne_(data,agency,code) {
  const c=nativeCooReadCertificate_(agency,code);
  return {certificate:c,plan:nativeCooPlan_(c,agency,code,data.rows,data.payments,data.tz)};
}
function nativeCooHistorical_(write) {
  const lock=LockService.getDocumentLock();lock.waitLock(30000);
  try {
    const book=SpreadsheetApp.getActiveSpreadsheet(),source=SpreadsheetApp.openById(P1_PAIEMENTS_SPREADSHEET_ID);
    const ids={DC05626:'494013b5-71fe-4141-9dce-da1d097fda3c',DC05826:'76668df1-0897-4d89-8765-f02f461dd06d'};
    const positions={DC05626:2114,DC05826:2116,DC05926:2117,DC06026:2118};
    const data=nativeCooInputs_(book,source,'FIH'),changes=[];
    Object.keys(positions).forEach(code=>{
      const result=nativeCooOne_(data,'FIH',code),r=positions[code],row=data.rows[r-2];
      if(!row||row[1]!==code)throw Error('ROW_MOVED');
      if(!ids[code]){
        if(result.certificate.state!=='NO_HANDOVER'||row[8]!=='🏢 Arrivé')throw Error('CONTROL_CHANGED');
        return;
      }
      if(result.certificate.parcelId!==ids[code])throw Error('PARCEL_CHANGED');
      if(!result.plan)return;
      if(result.plan.row!==r)throw Error('ROW_MOVED');
      const cell=data.sheet.getRange(r,9),original=cell.getFormula();
      changes.push({cell:cell,original:original,next:nativeCooFormula_(result.plan,original),code:code});
    });
    if(write)changes.forEach(c=>{
      const fresh=nativeCooInputs_(book,source,'FIH');
      const p=nativeCooOne_(fresh,'FIH',c.code).plan;
      if(!p||p.parcelId!==ids[c.code]||p.row!==positions[c.code]||
        c.cell.getFormula()!==c.original||nativeCooFormula_(p,c.original)!==c.next)throw Error('SOURCE_CHANGED');
      c.cell.setFormula(c.next);
    });
    const out=changes.map(c=>'FIH!'+c.cell.getA1Notation());
    console.log(JSON.stringify({write:write,changes:out}));return out;
  } finally {lock.releaseLock();}
}
function previewNativeCooHistorical(){return nativeCooHistorical_(false);}
function applyNativeCooHistorical(){return nativeCooHistorical_(true);}
// Call once after live acceptance. Never move the historical boundary on retry.
function enableFutureNativeCooProjection(){
  const p=PropertiesService.getDocumentProperties();
  if(!p.getProperty('NATIVE_COO_SINCE'))p.setProperty('NATIVE_COO_SINCE',new Date().toISOString());
}
// Called inside the existing locked sync, after its ordinary projections. Do
// not propagate an unavailable optional relay into the ordinary payment path.
function nativeCooFuture_(context){
  try{
    const props=PropertiesService.getDocumentProperties(),since=Date.parse(props.getProperty('NATIVE_COO_SINCE')||'');
    if(!Number.isFinite(since))return;
    const candidates=Object.keys(context.paiements).filter(k=>{
      const p=context.paiements[k];return p.derniereAgence==='COO' && Array.isArray(p.agences)&&p.agences.length===1;
    }).sort();
    if(!candidates.length)return;
    const after=props.getProperty('NATIVE_COO_CURSOR')||'';
    const i=candidates.findIndex(k=>k>after),start=i<0?0:i;
    for(let n=0;n<Math.min(2,candidates.length);n++){
      const key=candidates[(start+n)%candidates.length],[agency,code]=key.split('|');
      try{
        if(!['FIH','LSHI','KLZ'].includes(agency)||!code)throw Error('IDENTITY_CONFLICT');
        const cert=nativeCooReadCertificate_(agency,code);
        if(cert.state==='CONFLICT')throw Error('CERTIFICATE_CONFLICT');
        if(cert.state==='CERTIFIED'&&Date.parse(cert.deliveredAt)>=since){
          const d=nativeCooInputs_(context.cible,context.source,agency);
          const plan=nativeCooPlan_(cert,agency,code,d.rows,d.payments,d.tz);
          if(plan){
            const cell=d.sheet.getRange(plan.row,9),base=cell.getFormula();
            if(cell.getDisplayValue()!=='🏢 Arrivé')throw Error('STATUS_CHANGED');
            cell.setFormula(nativeCooFormula_(plan,base));
          }
        }
      }catch(err){console.warn('NATIVE_COO_PROJECTION_BLOCKED '+agency+' '+code);}
      props.setProperty('NATIVE_COO_CURSOR',key);
    }
  }catch(err){console.warn('NATIVE_COO_PROJECTION_UNAVAILABLE');}
}
