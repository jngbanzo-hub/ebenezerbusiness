// Dedicated hourly trigger. Only append blank rows to the verified tracking workbook.
function verifierCapaciteSuiviPublic() {
  const book = SpreadsheetApp.openById('TRACKING_BOOK_ID');
  if (book.getName() !== 'SUIVI PUBLIC') throw new Error('TRACKING_WORKBOOK_MISMATCH');
  const tabs = {FIH:0, LSHI:1883314575, KLZ:816072199};
  let free = 10000000 - book.getSheets().reduce((n,s)=>n+s.getMaxRows()*s.getMaxColumns(),0);
  const issues = [];
  Object.keys(tabs).forEach(site=>{
    try {
      const s = book.getSheetByName(site);
      if (!s || s.getSheetId() !== tabs[site] || s.getRange('A1').getValue() !== 'Tracking ID' ||
          !s.getRange('A2').getFormula().includes(site+'!B2:I')) throw new Error('SCHEMA');
      const max = s.getMaxRows();
      const last = s.getLastRow();
      const first = String(s.getRange('A2').getDisplayValue()).trim();
      let used = last;
      if (!first || first.startsWith('#')) {
        // The spill disappeared: never enlarge on a formula error alone.
        const source = SpreadsheetApp.openById('SOURCE_BOOK_ID').getSheetByName(site);
        used = 1 + source.getRange(2,2,source.getLastRow()-1,1).getValues()
          .filter(r=>String(r[0]).trim()!=='').length;
        if (used <= max) throw new Error('PROJECTION');
      }
      const cols = s.getMaxColumns();
      const add = max-used < 1000 ? Math.min(used+3000-max,Math.floor(free/cols)) : 0;
      if (add > 0) {
        if (s.getMaxRows() !== max) throw new Error('CONCURRENT_RESIZE');
        s.insertRowsAfter(max,add);
        free -= add*cols;
      }
      console.log(JSON.stringify({site,used,capacity:max+add,added:add}));
      if (max+add-used < 1000) throw new Error('CAPACITY');
    } catch(e) { issues.push(site); }
  });
  if (issues.length) throw new Error('TRACKING_CAPACITY_CHECK_FAILED: '+issues.join(','));
}
