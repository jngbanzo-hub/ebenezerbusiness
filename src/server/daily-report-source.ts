import "server-only";

import { buildDailyAgencyReport, REPORT_AGENCIES, type DailyAgencyReport, type ReportAgency } from "@/features/daily-report/daily-report";
import { readAdminExpenses, type AdminExpenseListResponse } from "@/server/agent-expenses-apps-script";
import { AdminDailyTrace } from "./admin-daily-trace";
import { readAdminPayments } from "@/server/admin-payments-sheets";
import { createServerCashDashboardSource, readCashReportMetadata } from "@/server/cash-dashboard-source";
import { readStorageReportEvents } from "@/server/stockages-v2";
import { enumerateReportDates } from "@/features/daily-report/report-period";
import { buildStoragePeriodSummary } from "@/features/daily-report/storage-period";

export async function readDailyReport(input: { from: string; to: string; agencies: readonly ReportAgency[]; actor: { userId: string; email: string; agency: ReportAgency | null }; includePrivateNotes: boolean }, trace?: AdminDailyTrace) {
  const read = <T,>(stage: string, fn: () => Promise<T>, count?: (value: T) => number) => trace ? trace.read(stage, fn, count) : fn();
  const dates = enumerateReportDates(input.from, input.to);
  const cashSource = createServerCashDashboardSource(trace?.transport("cash.http"));
  const expensesFor = (agency: ReportAgency) => read("expenses."+agency, () => readAllExpenses(input.actor, input.from, input.to, agency, trace), rows => rows.length);
  const [allPayments, storageEvents, cashDays, metadata, adminExpenses] = await Promise.all([
    read("P1", () => readAdminPayments(undefined, Boolean(trace),trace), rows => rows.length),
    read("storage", () => readStorageReportEvents("2000-01-01", input.to,undefined,trace?.transport("storage.http")), rows => rows.length),
    read("cash", () => Promise.all(dates.map((date, i) => read("cash.day."+i, () => cashSource.readAdmin(date)))), rows => rows.length),
    read("metadata", () => readCashReportMetadata(input.from, input.to,trace?.transport("meta.http")), value => value.notes.length + value.adjustments.length),
    trace ? read("expenses", () => readInOrder(input.agencies, expensesFor)) : Promise.resolve(null)
  ]);
  const payments = allPayments.filter((row) => row.dateKey >= input.from && row.dateKey <= input.to);
  const periodStorageEvents = storageEvents.filter((row) => String(row.business_date) >= input.from);
  const expensesByAgency = adminExpenses ?? await Promise.all(input.agencies.map(expensesFor));
  const aggregateStart = performance.now();
  const expenses = expensesByAgency.flat();
  const firstCash = cashDays[0];
  const lastCash = cashDays[cashDays.length - 1];
  const reports = input.agencies.map((agency) => {
    const first = firstCash?.agencies.find((row) => row.agency === agency);
    const last = lastCash?.agencies.find((row) => row.agency === agency);
    const rows = cashDays.flatMap((day) => day.agencies.filter((row) => row.agency === agency));
    const paymentsTotal = cents(rows.reduce((sum, row) => sum + row.paymentsTotal, 0));
    const expensesTotal = cents(rows.reduce((sum, row) => sum + row.expensesTotal, 0));
    const correctionsNet = cents(rows.reduce((sum, row) => sum + row.correctionsNet, 0));
    if (trace && agency !== "COO" && rows.length !== dates.length) throw new Error("INCOMPLETE_CASH_REPORT");
    const cashSummary: DailyAgencyReport["cash"] = agency === "COO" || !first || !last ? null : Object.freeze({ status: last.accountStatus, openingBalance: first.openingBalance, paymentsTotal, expensesTotal, correctionsNet, currentBalance: cents(first.openingBalance + paymentsTotal - expensesTotal + correctionsNet) });
    const agencyLedger = storageEvents.filter((row) => row.agency === agency);
    const storageSummary: DailyAgencyReport["storage"] = agency === "COO" ? null : buildStoragePeriodSummary(agencyLedger, input.from, input.to);
    const notes = metadata.notes.filter((row) => row.agency === agency && row.reportFrom === input.from && row.reportTo === input.to && (input.includePrivateNotes || row.visibleToAgents));
    return buildDailyAgencyReport({ agency, payments, expenses, storageEvents: periodStorageEvents, cash: cashSummary, storage: storageSummary, adjustments: metadata.adjustments.filter((row) => row.agency === agency), notes });
  });
  trace?.event("aggregation", {ms: Math.round(performance.now()-aggregateStart), payments: payments.length, events: periodStorageEvents.length, days: dates.length});
  return Object.freeze({ from: input.from, to: input.to, agencies: Object.freeze(reports) });
}

export function allReportAgencies() { return REPORT_AGENCIES; }

async function readAllExpenses(actor: { userId: string; email: string; agency: ReportAgency | null }, from: string, to: string, agency: ReportAgency, trace?: AdminDailyTrace) {
  const pageRead = (page: number) => {
    const filters = {dateDebut:from,dateFin:to,agence:agency,page,pageSize:100};
    if (!trace) return readAdminExpenses(actor, filters);
    const stage = "expenses."+agency+".page."+page;
    return trace.read(stage, async () => {
      const observed: typeof fetch = async (url, init) => {
        const start = performance.now();
        try { const res = await fetch(url, init); trace.event(stage+".headers",{ms:Math.round(performance.now()-start),status:res.status}); return res; }
        catch(e) { trace.event(stage+".transport",{ms:Math.round(performance.now()-start),aborted:init?.signal?.aborted === true}); throw e; }
      };
      if (agency === "COO") return readAdminExpenses(actor, filters, observed);
      const result = await readAdminExpenses(actor, filters, observed, true);
      trace.event(stage+".script",{...result.diagnostic.steps,rowsRead:result.diagnostic.rowsRead,rowsRetained:result.diagnostic.rowsRetained});
      if (result.diagnostic.steps.getLastRow === null) throw new Error("EXPENSE_SHEET_NOT_READ");
      return result;
    }, value=>value.depenses.length);
  };
  const first = await pageRead(1);
  const remaining = Array.from({length:Math.max(0,first.pagination.totalPages-1)}, (_,i)=>i+2);
  const rest = trace ? await readInOrder(remaining,pageRead) : await Promise.all(remaining.map(pageRead));
  const pages = [first,...rest];
  const rows = pages.flatMap(p=>p.depenses);
  if (trace) await trace.read("expenses."+agency+".verify",async()=>verifyExpensePages(pages, agency));
  return rows;
}
export async function readInOrder<T,R>(items: readonly T[], read:(item:T)=>Promise<R>) {
  const results:R[]=[];
  for(const item of items) results.push(await read(item));
  return results;
}
export function verifyExpensePages(pages: AdminExpenseListResponse[], agency: ReportAgency) {
  const {total,totalPages}=pages[0].pagination;
  const rows=pages.flatMap(p=>p.depenses);
  if (totalPages!==Math.ceil(total/100) || pages.length!==Math.max(1,totalPages) ||
    pages.some((p,i)=>p.pagination.page!==i+1 || p.pagination.pageSize!==100 || p.pagination.total!==total || p.pagination.totalPages!==totalPages || p.depenses.length!==Math.min(100,total-100*i)) ||
    rows.some(r=>r.agence!==agency) || new Set(rows.map(r=>r.expenseRequestId)).size!==total) throw new Error("INCOMPLETE_EXPENSE_REPORT");
}
function cents(value: number) { return Math.round(value * 100) / 100; }
