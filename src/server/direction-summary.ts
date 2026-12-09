import "server-only";

import type { AdminAuthorizationResult } from "@/server/admin-authorization";
import { createServerCashDashboardSource } from "@/server/cash-dashboard-source";
import { readAdminExpenses, type AdminExpenseListResponse } from "@/server/agent-expenses-apps-script";
import { businessDatePortoNovo, readAdminStorage } from "@/server/stockages-v2";
import { buildDailyAgencyReport, REPORT_AGENCIES, type ReportAgency } from "@/features/daily-report/daily-report";
import { buildAdminBilan } from "@/features/admin/bilan/bilan-service";
import { withBilanCohorts } from "@/features/admin/bilan/cohort-registry";
import { readBilanOriginMonths } from "@/server/bilan-origin-months";
import type { BilanApiQuery } from "@/features/admin/bilan/bilan-api-query";
import { resolveDirectionScope } from "@/server/direction-summary-scope";
import { DIRECTION_EXPENSES_TODAY_TIMEOUT_MS, observeDirectionSource } from "@/server/direction-summary-diagnostics";
import { countRows, logDirectionSubread, measureDirectionSubread, traceDirectionSource } from "@/server/direction-subread-telemetry";

const CASH_AGENCIES = ["FIH", "LSHI", "KLZ"] as const;
const SERVICE_ACTOR: Extract<AdminAuthorizationResult, { authorized: true }> = Object.freeze({
  authorized: true,
  userId: "7d8f3b22-2b50-4b00-ba53-8b268d17ef5e",
  email: "whatsapp-direction-reader@internal.eeb",
  role: "ADMIN",
  agency: null
});

type Availability = "AVAILABLE" | "UNAVAILABLE";
type CurrencyTotals = Readonly<Record<string, number>>;
type CashValue = Readonly<{ status: Availability; balance: number | null; currency: "USD" }>;
type ExpenseValue = Readonly<{ status: Availability; count: number | null; byCurrency: CurrencyTotals }>;
type ProfitValue = Readonly<{ status: Availability; amountUsd: number | null; certification?: string }>;
type StockValue = Readonly<{ status: Availability; parcels: number | null; weightKg: number | null }>;

export type DirectionSummary = Readonly<{
  generatedAt: string;
  timezone: "Africa/Porto-Novo";
  scope: Readonly<{
    businessDate: string;
    cohort: Readonly<{ prefix: string; label: string }> | null;
    analysisPeriod: Readonly<{ from: string; to: string }>;
  }>;
  agencies: Record<ReportAgency, Readonly<{
    cash: Readonly<{ status: Availability | "NOT_APPLICABLE"; balance: number | null; currency: "USD" | null }>;
    expensesToday: Readonly<{ status: Availability; count: number | null; byCurrency: CurrencyTotals }>;
    profit: Readonly<{ status: Availability | "NOT_APPLICABLE"; amountUsd: number | null; certification?: string }>;
    stock: Readonly<{ status: Availability | "NOT_APPLICABLE"; parcels: number | null; weightKg: number | null }>;
  }>>;
  totals: Readonly<{
    expensesToday: Readonly<{ status: Availability; byCurrency: CurrencyTotals }>;
    profit: Readonly<{ status: Availability; amountUsd: number | null; source: "BILAN_FINAL_PROFIT_CONSOLIDATED"; certification?: string }>;
    stock: Readonly<{ status: Availability; parcels: number | null; weightKg: number | null }>;
  }>;
  sources: Readonly<{ cash: Availability; expenses: Availability; bilan: Availability; storageV2: Availability }>;
}>;

export async function readDirectionSummary(now = new Date(), deadline?: string | null): Promise<DirectionSummary> {
  const businessDate = businessDatePortoNovo(now);
  let scope = resolveDirectionScope<import("@/features/admin/bilan/bilan-contracts").CohortDefinition>(businessDate, []);

  const remaining = deadline && /^\d{13}$/.test(deadline) ? Number(deadline) - Date.now() : NaN;
  // Only authenticated Direction clients provide this deadline. Older clients use 5 s.
  const expensesBudget = Number.isFinite(remaining) && remaining <= 6_000
    ? Math.max(0, remaining - 550) : 5_000;
  const [cash, expenses, profit, storage] = await Promise.all([
    observeDirectionSource("CAISSE", () => traceDirectionSource("CAISSE", () => readCash(businessDate))),
    expensesBudget === 0 ? null : observeDirectionSource("DEPENSES", () => traceDirectionSource("DEPENSES", () => readExpenses(businessDate)), { timeoutMs: Math.min(expensesBudget, DIRECTION_EXPENSES_TODAY_TIMEOUT_MS) }),
    observeDirectionSource("BENEFICE", () => traceDirectionSource("BENEFICE", async () => {
      const definitions = await measureDirectionSubread("bilan_origin_months", () => readBilanOriginMonths(), countRows);
      scope = resolveDirectionScope(businessDate, definitions);
      const { cohort, analysisPeriod: period } = scope;
      return cohort ? withBilanCohorts(definitions, () => readProfit({ cohort, period })) : null;
    })),
    observeDirectionSource("STOCK", () => traceDirectionSource("STOCK", readStorage))
  ]);
  const { cohort, analysisPeriod: period } = scope;

  const agencies = Object.fromEntries(REPORT_AGENCIES.map((agency) => [agency, Object.freeze({
    cash: agency === "COO" ? notApplicableCash() : cash?.[agency] ?? unavailableCash(),
    expensesToday: expenses?.[agency] ?? unavailableExpenses(),
    profit: agency === "COO" ? notApplicableProfit() : profit?.byAgency[agency] ?? unavailableProfit(),
    stock: agency === "COO" ? notApplicableStock() : storage?.[agency] ?? unavailableStock()
  })])) as DirectionSummary["agencies"];

  return Object.freeze({
    generatedAt: now.toISOString(),
    timezone: "Africa/Porto-Novo",
    scope: Object.freeze({ businessDate, cohort: cohort ? Object.freeze({ prefix: cohort.prefix, label: cohort.label }) : null, analysisPeriod: Object.freeze(period) }),
    agencies,
    totals: Object.freeze({
      expensesToday: expenses ? Object.freeze({ status: "AVAILABLE" as const, byCurrency: sumCurrencies(Object.values(expenses).map((item) => item.byCurrency)) }) : Object.freeze({ status: "UNAVAILABLE" as const, byCurrency: Object.freeze({}) }),
      profit: profit ? Object.freeze({ status: "AVAILABLE" as const, amountUsd: profit.consolidatedUsd, source: "BILAN_FINAL_PROFIT_CONSOLIDATED" as const, certification: profit.status }) : Object.freeze({ status: "UNAVAILABLE" as const, amountUsd: null, source: "BILAN_FINAL_PROFIT_CONSOLIDATED" as const }),
      stock: storage ? Object.freeze({ status: "AVAILABLE" as const, parcels: CASH_AGENCIES.reduce((sum, agency) => sum + storage[agency].parcels!, 0), weightKg: CASH_AGENCIES.reduce((sum, agency) => sum + storage[agency].weightKg!, 0) }) : Object.freeze({ status: "UNAVAILABLE" as const, parcels: null, weightKg: null })
    }),
    sources: Object.freeze({ cash: cash ? "AVAILABLE" : "UNAVAILABLE", expenses: expenses ? "AVAILABLE" : "UNAVAILABLE", bilan: profit ? "AVAILABLE" : "UNAVAILABLE", storageV2: storage ? "AVAILABLE" : "UNAVAILABLE" })
  });
}

async function readCash(businessDate: string) {
  const balances = await createServerCashDashboardSource().readDirectionBalances(businessDate);
  return Object.fromEntries(CASH_AGENCIES.map((agency) => {
    return [agency, Object.freeze({ status: "AVAILABLE" as const, balance: balances[agency].currentBalance, currency: "USD" as const })];
  })) as Record<(typeof CASH_AGENCIES)[number], CashValue>;
}

async function readExpenses(businessDate: string) {
  const rows = await readAllExpenses(businessDate);
  const startedAt = Date.now();
  const result = Object.fromEntries(REPORT_AGENCIES.map((agency) => {
    const report = buildDailyAgencyReport({ agency, payments: [], expenses: rows, storageEvents: [], cash: null });
    return [agency, Object.freeze({ status: "AVAILABLE" as const, count: report.expenseCount, byCurrency: report.expensesByCurrency })];
  })) as Record<ReportAgency, ExpenseValue>;
  logDirectionSubread("aggregation_finale", startedAt, "SUCCESS", { rows: rows.length });
  return result;
}

async function readAllExpenses(businessDate: string) {
  const filters = { dateDebut: businessDate, dateFin: businessDate, page: 1, pageSize: 100 } as const;
  const first = await measureDirectionSubread("depenses_page_1", () => readAdminExpenses(SERVICE_ACTOR, filters), (value) => ({ pages: 1, rows: value.depenses.length }));
  if (first.pagination.totalPages <= 1) return first.depenses;
  const rest = await Promise.all(Array.from({ length: first.pagination.totalPages - 1 }, (_, index) => measureDirectionSubread(`depenses_page_${index + 2}`, () => readAdminExpenses(SERVICE_ACTOR, { ...filters, page: index + 2 }), (value) => ({ pages: 1, rows: value.depenses.length }))));
  return [...first.depenses, ...rest.flatMap((page: AdminExpenseListResponse) => page.depenses)];
}

async function readProfit(query: BilanApiQuery) {
  const payload = await buildAdminBilan(query, SERVICE_ACTOR) as unknown as Record<string, unknown>;
  const results = record(payload.results); const finalProfit = record(results?.finalProfit); const byAgency = record(finalProfit?.byAgency);
  if (!finalProfit || !byAgency || typeof finalProfit.consolidatedUsd !== "number" || typeof finalProfit.status !== "string") throw new Error("BILAN_CONTRACT_INVALID");
  const values = Object.fromEntries(CASH_AGENCIES.map((agency) => {
    const row = record(byAgency[agency]);
    if (!row || typeof row.amountUsd !== "number") throw new Error("BILAN_CONTRACT_INVALID");
    return [agency, Object.freeze({ status: "AVAILABLE" as const, amountUsd: row.amountUsd, certification: finalProfit.status as string })];
  })) as Record<(typeof CASH_AGENCIES)[number], ProfitValue>;
  return Object.freeze({ byAgency: values, consolidatedUsd: finalProfit.consolidatedUsd, status: finalProfit.status });
}

async function readStorage() {
  const payload = await readAdminStorage();
  if (!Array.isArray(payload.accounts)) throw new Error("STORAGE_CONTRACT_INVALID");
  const startedAt = Date.now();
  const result = Object.fromEntries(CASH_AGENCIES.map((agency) => {
    const row = payload.accounts.find((item: Record<string, unknown>) => item.agency === agency) as Record<string, unknown> | undefined;
    const parcels = row?.current_parcel_count; const weightKg = row?.current_weight_kg;
    if (typeof parcels !== "number" || typeof weightKg !== "number") throw new Error("STORAGE_CONTRACT_INVALID");
    return [agency, Object.freeze({ status: "AVAILABLE" as const, parcels, weightKg })];
  })) as Record<(typeof CASH_AGENCIES)[number], StockValue>;
  logDirectionSubread("aggregation_compteurs", startedAt, "SUCCESS", { rows: payload.accounts.length });
  return result;
}

function sumCurrencies(rows: readonly CurrencyTotals[]) { const totals: Record<string, number> = {}; for (const row of rows) for (const [currency, amount] of Object.entries(row)) totals[currency] = (totals[currency] ?? 0) + amount; return Object.freeze(totals); }
function record(value: unknown) { return value && typeof value === "object" ? value as Record<string, unknown> : null; }
function notApplicableCash() { return Object.freeze({ status: "NOT_APPLICABLE" as const, balance: null, currency: null }); }
function unavailableCash() { return Object.freeze({ status: "UNAVAILABLE" as const, balance: null, currency: "USD" as const }); }
function unavailableExpenses() { return Object.freeze({ status: "UNAVAILABLE" as const, count: null, byCurrency: Object.freeze({}) }); }
function notApplicableProfit() { return Object.freeze({ status: "NOT_APPLICABLE" as const, amountUsd: null }); }
function unavailableProfit() { return Object.freeze({ status: "UNAVAILABLE" as const, amountUsd: null, certification: undefined as string | undefined }); }
function notApplicableStock() { return Object.freeze({ status: "NOT_APPLICABLE" as const, parcels: null, weightKg: null }); }
function unavailableStock() { return Object.freeze({ status: "UNAVAILABLE" as const, parcels: null, weightKg: null }); }
