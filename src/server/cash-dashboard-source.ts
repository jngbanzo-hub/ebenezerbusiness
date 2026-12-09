import "server-only";

import { resolveCashOpeningBalance } from "@/features/daily-report/cash-period";
import { readAllCashLedgerPages } from "@/server/cash-ledger-pagination";
import { countRows, logDirectionSubread, measureDirectionSubread } from "@/server/direction-subread-telemetry";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import {
  CASH_AGENCIES,
  type AdminCashDashboard,
  type CashAgency,
  type CashDashboard,
  type CashHistoryEntry
} from "@/features/cash/cash-dashboard";

export class CashDashboardSourceError extends Error {}

type QueryClient = Pick<SupabaseClient, "schema">;

export class CashDashboardSource {
  constructor(private readonly client: QueryClient) {}

  async readAgent(agency: CashAgency, businessDate: string): Promise<CashDashboard> {
    return this.readAgency(agency, businessDate);
  }

  async readAdmin(businessDate: string): Promise<AdminCashDashboard> {
    const agencies = await Promise.all(CASH_AGENCIES.map((agency) => this.readAgency(agency, businessDate)));
    const [cooRows, auditRows] = await Promise.all([
      this.select("cash_coo_revenue_outside_cash", "business_date,actor_user_id,actor_name_snapshot,payment_count,amount_collected", { business_date: businessDate }),
      this.selectAll("cash_admin_audit", "audit_id,agency,action,reason,admin_name_snapshot,occurred_at", {}, "audit_id")
    ]);
    const byAgent = cooRows.map((row) => ({
      actorUserId: text(row.actor_user_id), actorName: text(row.actor_name_snapshot),
      paymentCount: integer(row.payment_count), amountCollected: money(row.amount_collected)
    }));
    return Object.freeze({
      businessDate,
      agencies,
      cooOutsideCash: Object.freeze({
        businessDate,
        paymentCount: byAgent.reduce((sum, item) => sum + item.paymentCount, 0),
        paymentsTotal: cents(byAgent.reduce((sum, item) => sum + item.amountCollected, 0)),
        expensesTotal: 0,
        byAgent: Object.freeze(byAgent)
      }),
      audit: Object.freeze(auditRows.map((row) => Object.freeze({
        auditId: text(row.audit_id), agency: cashAgency(row.agency), action: text(row.action),
        reason: text(row.reason), adminName: text(row.admin_name_snapshot), occurredAt: text(row.occurred_at)
      }))),
      actions: Object.freeze({ openingBalance: "AVAILABLE", adjustment: "UNAVAILABLE", correction: "UNAVAILABLE", closeDay: "UNAVAILABLE", reopenDay: "UNAVAILABLE" })
    });
  }

  async readDirectionBalances(businessDate: string): Promise<Readonly<Record<CashAgency, Readonly<{ openingBalance: number; currentBalance: number }>>>> {
    let historyPages = 0;
    const [accounts, opening, daily, ...closures] = await Promise.all([
      measureDirectionSubread("cash_accounts", () => this.select("cash_accounts", "agency,status"), countRows),
      measureDirectionSubread("cash_events", () => this.select("cash_events", "agency,amount", { event_type: "OPENING_BALANCE_RECORDED" }), countRows),
      measureDirectionSubread("cash_current_day_history", () => readAllCashLedgerPages(async (from, to) => {
        historyPages += 1;
        return measureDirectionSubread(`cash_current_day_page_${historyPages}`, async () => {
        const { data, error } = await this.client.schema("public").from("cash_current_day")
          .select("agency,business_date,payments_total,expenses_total,corrections_net")
          .lte("business_date", businessDate).order("business_date", { ascending: true }).order("agency", { ascending: true }).range(from, to);
        if (error || !Array.isArray(data)) throw new CashDashboardSourceError("CASH_READ_FAILED");
        return data as Record<string, unknown>[];
        }, countRows);
      }, (row) => `${text(row.agency)}:${text(row.business_date)}`), (rows) => ({ pages: historyPages, rows: rows.length })),
      ...CASH_AGENCIES.map(async (agency) => {
        return measureDirectionSubread(`derniere_cloture_${agency}`, async () => {
        const { data, error } = await this.client.schema("public").from("cash_daily_closures")
          .select("business_date,closing_balance").eq("agency", agency).eq("status", "CLOSED")
          .lt("business_date", businessDate).order("business_date", { ascending: false }).order("version", { ascending: false }).limit(1);
        if (error || !Array.isArray(data)) throw new CashDashboardSourceError("CASH_READ_FAILED");
        return data[0] as Record<string, unknown> | undefined;
        }, (row) => ({ rows: row ? 1 : 0 }));
      })
    ]);
    const aggregationStartedAt = Date.now();
    const result = Object.freeze(Object.fromEntries(CASH_AGENCIES.map((agency, index) => {
      const accountRows = accounts.filter((row) => row.agency === agency);
      if (accountRows.length !== 1) throw new CashDashboardSourceError("CASH_ACCOUNT_NOT_FOUND");
      accountStatus(accountRows[0].status);
      const previous = closures[index];
      const previousClosedDay = previous ? { businessDate: text(previous.business_date), closingBalance: money(previous.closing_balance) } : undefined;
      const firstOpening = opening.find((row) => row.agency === agency);
      const initialBalance = firstOpening ? money(firstOpening.amount) : null;
      const days = daily.filter((row) => row.agency === agency);
      const ledger = days.flatMap((row) => {
        const date = text(row.business_date);
        const corrections = money(row.corrections_net);
        return [
          { eventType: "PAYMENT_CREDIT_RECORDED", businessDate: date, amount: money(row.payments_total), direction: "CREDIT" as const },
          { eventType: "EXPENSE_DEBIT_RECORDED", businessDate: date, amount: money(row.expenses_total), direction: "DEBIT" as const },
          { eventType: "ADMIN_ADJUSTMENT_RECORDED", businessDate: date, amount: Math.abs(corrections), direction: corrections >= 0 ? "CREDIT" as const : "DEBIT" as const }
        ];
      });
      const openingBalance = resolveCashOpeningBalance({ businessDate, initialBalance, previousClosedDay, ledger });
      const current = days.find((row) => row.business_date === businessDate);
      const paymentsTotal = money(current?.payments_total ?? 0);
      const expensesTotal = money(current?.expenses_total ?? 0);
      const correctionsNet = money(current?.corrections_net ?? 0);
      return [agency, Object.freeze({ openingBalance, currentBalance: cents(openingBalance + paymentsTotal - expensesTotal + correctionsNet) })];
    }))) as Readonly<Record<CashAgency, Readonly<{ openingBalance: number; currentBalance: number }>>>;
    logDirectionSubread("aggregation_finale", aggregationStartedAt, "SUCCESS", { rows: daily.length });
    return result;
  }

  private async readAgency(agency: CashAgency, businessDate: string): Promise<CashDashboard> {
    const [accounts, currentDay, totals, agents, history, anomalies, opening, ledger] = await Promise.all([
      this.select("cash_accounts", "agency,currency,status", { agency }),
      this.select("cash_current_day", "agency,business_date,payments_total,expenses_total,corrections_net", { agency, business_date: businessDate }),
      this.select("cash_agency_totals", "agency,business_date,payment_count,payments_total,expenses_total", { agency, business_date: businessDate }),
      this.select("cash_agent_payment_details", "agency,business_date,actor_user_id,actor_name_snapshot,payment_count,amount_collected", { agency, business_date: businessDate }),
      this.selectAll("cash_daily_closures", "closure_id,agency,business_date,opening_balance,payments_total,expenses_total,corrections_net,closing_balance,status,version,closed_at,reopened_at", { agency }, "closure_id"),
      this.select("cash_anomalies", "agency,business_date,anomaly_type", { agency }),
      this.select("cash_events", "amount", { agency, event_type: "OPENING_BALANCE_RECORDED" })
      ,this.selectAll("cash_events", "event_type,direction,amount,business_date,event_id", { agency }, "event_id")
    ]);
    if (accounts.length !== 1) throw new CashDashboardSourceError("CASH_ACCOUNT_NOT_FOUND");
    const day = currentDay[0];
    const total = totals[0];
    const historyEntries = history.map(decodeHistory).sort((a, b) => b.businessDate.localeCompare(a.businessDate) || b.version - a.version);
    const previous = historyEntries.find((entry) => entry.businessDate < businessDate && entry.status === "CLOSED");
    const initialBalance = opening.length ? money(opening[0].amount) : null;
    const openingBalance = resolveCashOpeningBalance({
      businessDate,
      initialBalance,
      previousClosedDay: previous,
      ledger: ledger.map((row) => ({ eventType: text(row.event_type), businessDate: text(row.business_date), amount: money(row.amount), direction: text(row.direction) === "CREDIT" ? "CREDIT" : "DEBIT" }))
    });
    const paymentsTotal = money(day?.payments_total ?? total?.payments_total ?? 0);
    const expensesTotal = money(day?.expenses_total ?? total?.expenses_total ?? 0);
    const correctionsNet = money(day?.corrections_net ?? 0);
    return Object.freeze({
      agency,
      businessDate,
      currency: "USD",
      accountStatus: accountStatus(accounts[0].status),
      openingBalance,
      initialBalance,
      paymentCount: integer(total?.payment_count ?? 0),
      paymentsTotal,
      expensesTotal,
      correctionsNet,
      currentBalance: cents(openingBalance + paymentsTotal - expensesTotal + correctionsNet),
      byAgent: Object.freeze(agents.map((row) => Object.freeze({ actorUserId: text(row.actor_user_id), actorName: text(row.actor_name_snapshot), paymentCount: integer(row.payment_count), amountCollected: money(row.amount_collected) }))),
      history: Object.freeze(historyEntries),
      closures: Object.freeze(historyEntries),
      anomalies: Object.freeze(anomalies.map((row) => Object.freeze({ businessDate: text(row.business_date), type: text(row.anomaly_type) })))
    });
  }

  private async select(table: string, columns: string, filters: Record<string, string> = {}) {
    let query = this.client.schema("public").from(table).select(columns);
    for (const [column, value] of Object.entries(filters)) query = query.eq(column, value);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) throw new CashDashboardSourceError("CASH_READ_FAILED");
    return data as unknown as Record<string, unknown>[];
  }

  private async selectAll(table: string, columns: string, filters: Record<string, string>, orderColumn: string) {
    return readAllCashLedgerPages(async (from, to) => {
      let query = this.client.schema("public").from(table).select(columns);
      for (const [column, value] of Object.entries(filters)) query = query.eq(column, value);
      const { data, error } = await query.order(orderColumn, { ascending: true }).range(from, to);
      if (error || !Array.isArray(data)) throw new CashDashboardSourceError("CASH_READ_FAILED");
      return data as unknown as Record<string, unknown>[];
    }, (row) => text(row[orderColumn]));
  }
}

export function createServerCashDashboardSource(transport?: typeof fetch) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new CashDashboardSourceError("CASH_SOURCE_NOT_CONFIGURED");
  return new CashDashboardSource(createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: transport ?? noStoreFetch }
  }));
}

export async function readCashReportMetadata(from: string, to: string, transport?: typeof fetch) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new CashDashboardSourceError("CASH_SOURCE_NOT_CONFIGURED");
  const client = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: transport ?? noStoreFetch }
  });
  const [events, audit] = await Promise.all([
    readAllCashLedgerPages(async (start, end) => { const result = await client.schema("public").from("cash_events").select("event_id,agency,direction,amount,reason,actor_name_snapshot,occurred_at,business_date").eq("event_type", "ADMIN_ADJUSTMENT_RECORDED").gte("business_date", from).lte("business_date", to).order("event_id").range(start, end); if (result.error) throw new CashDashboardSourceError("CASH_READ_FAILED"); return result.data ?? []; }, (row) => row.event_id),
    readAllCashLedgerPages(async (start, end) => { const result = await client.schema("public").from("cash_admin_audit").select("audit_id,agency,action,new_value,admin_name_snapshot,occurred_at,metadata").eq("action", "DAILY_REPORT_NOTE").order("audit_id").range(start, end); if (result.error) throw new CashDashboardSourceError("CASH_READ_FAILED"); return result.data ?? []; }, (row) => row.audit_id)
  ]);
  return Object.freeze({
    adjustments: Object.freeze(events.map((row) => Object.freeze({
      eventId: text(row.event_id), agency: cashAgency(row.agency),
      direction: row.direction === "DEBIT" ? "DEBIT" as const : "CREDIT" as const,
      amount: money(row.amount), reason: text(row.reason), admin: text(row.actor_name_snapshot),
      occurredAt: text(row.occurred_at)
    }))),
    notes: Object.freeze(audit.map((row) => {
      const value = row.new_value && typeof row.new_value === "object" ? row.new_value as Record<string, unknown> : {};
      const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata as Record<string, unknown> : {};
      return Object.freeze({ auditId: text(row.audit_id), agency: cashAgency(row.agency), content: text(value.content), admin: text(row.admin_name_snapshot), occurredAt: text(row.occurred_at), visibleToAgents: metadata.visibleToAgents === true, reportFrom: text(metadata.from), reportTo: text(metadata.to) });
    }))
  });
}

function decodeHistory(row: Record<string, unknown>): CashHistoryEntry { return Object.freeze({ businessDate: text(row.business_date), openingBalance: money(row.opening_balance), paymentsTotal: money(row.payments_total), expensesTotal: money(row.expenses_total), correctionsNet: money(row.corrections_net), closingBalance: money(row.closing_balance), status: row.status === "REOPENED" ? "REOPENED" : "CLOSED", version: integer(row.version), closedAt: text(row.closed_at), reopenedAt: row.reopened_at === null ? null : text(row.reopened_at) }); }
function cashAgency(value: unknown): CashAgency { if (!CASH_AGENCIES.includes(value as CashAgency)) throw new CashDashboardSourceError("CASH_ROW_INVALID"); return value as CashAgency; }
function accountStatus(value: unknown) { if (!["ACTIVE", "SUSPENDED", "CLOSED"].includes(String(value))) throw new CashDashboardSourceError("CASH_ROW_INVALID"); return value as "ACTIVE" | "SUSPENDED" | "CLOSED"; }
function text(value: unknown) { if (typeof value !== "string" || !value.trim()) throw new CashDashboardSourceError("CASH_ROW_INVALID"); return value; }
function money(value: unknown) { const number = typeof value === "number" ? value : Number(value); if (!Number.isFinite(number)) throw new CashDashboardSourceError("CASH_ROW_INVALID"); return cents(number); }
function integer(value: unknown) { const number = Number(value); if (!Number.isInteger(number) || number < 0) throw new CashDashboardSourceError("CASH_ROW_INVALID"); return number; }
function cents(value: number) { return Math.round(value * 100) / 100; }
function noStoreFetch(input: RequestInfo | URL, init?: RequestInit) {
  return fetch(input, { ...init, cache: "no-store" });
}
