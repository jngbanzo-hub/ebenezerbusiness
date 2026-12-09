import type {AdminExpenseListResponse} from "./agent-expenses-apps-script";
export async function allExpensePages(agencies:readonly string[],read:(page:number)=>Promise<AdminExpenseListResponse>){
  const first=await read(1),total=first.pagination.total,n=Math.ceil(total/100);
  const rows:typeof first.depenses=[],ids=new Set<string>();
  for(let i=1;i<=Math.max(1,n);i++){
    const p=i===1?first:await read(i);
    if(p.pagination.page!==i||p.pagination.total!==total||p.pagination.totalPages!==n||p.pagination.pageSize!==100||p.totaux.nombreDepenses!==total||p.depenses.length!==Math.min(100,total-100*(i-1)))throw Error("EXPENSE_PAGES_INCOMPLETE");
    for(const r of p.depenses){
      const key=r.agence+":"+r.expenseRequestId;
      if(!agencies.includes(r.agence)||ids.has(key))throw Error("EXPENSE_ROWS_INCOMPLETE");
      ids.add(key);rows.push(r);
    }
  }
  return rows;
}
