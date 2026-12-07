import "server-only";

import type { AdminAuthorizationResult } from "@/server/admin-authorization";
import { readCanonicalManifestRange, readAdminManifestRange } from "@/server/admin-manifest-sheets";
import { readAdminPayments } from "@/server/admin-payments-sheets";
import { readAdminExpenses } from "@/server/agent-expenses-apps-script";

import { aggregateCohortActivity } from "./activity-aggregations";
import { aggregateAirFreight } from "./air-freight-aggregations";
import type { BilanApiQuery } from "./bilan-api-query";
import type { AggregatedQualityIssue, CohortDirectCost } from "./bilan-aggregation-contracts";
import type { BilanRangeRead, BilanRangeReader } from "./bilan-readers-contracts";
import { aggregatePeriodExpenses, calculateDirectMargin, resultOperationalPeriodUsd } from "./expense-aggregations";
import { combineExpensePages } from "./expense-pagination";
import { calculateMonthlyFixedCosts } from "./fixed-cost-aggregations";
import { IncompleteBilanExpensesError, readBilanExpenses, readBilanPayments } from "./financial-readers";
import { readBilanAirFreight, readBilanFihDhlOfficial, readBilanManifestParcels, readBilanOfficialTransit, readBilanShipments, reconcileFihDhlOfficial, reconcileOfficialTransit } from "./manifest-readers";
import { aggregateMonthlyAgentBonuses, applyMonthlyBonuses } from "./monthly-bonus-aggregations";
import { readMonthlyAgentBonuses } from "./monthly-bonus-reader";
import { aggregateCohortPayments, aggregatePeriodReceiptsUsd } from "./payment-aggregations";
import { aggregateReadAnomalies } from "./quality-aggregations";
import { calculateAgencyProfits, calculateAutomaticKlzShipmentCost, calculateCertifiedCohortRevenue, calculateRealProfit, calculateTheoreticalReceivable } from "./revenue-aggregations";
import { calculateDeclarantDirectCosts, calculateFihDhlDeclarantDirectCosts, calculateLshiDhlDeclarantDirectCosts, calculateTransitDirectCosts, summarizeOfficialTransit, summarizeShipmentStructure } from "./shipment-aggregations";
import { certifiedCostProjection } from "./shipment-cost-projection";
import { aggregateShipmentByAgency } from "./shipment-by-agency";
import { getBilanCohorts } from "./cohort-registry";
import { countRows, logDirectionSubread, measureDirectionSubread } from "@/server/direction-subread-telemetry";

type AuthorizedAdmin = Extract<AdminAuthorizationResult, { authorized: true }>;

const sheetsSource: BilanRangeReader = Object.freeze({
  mode: "READ_ONLY",
  read: (request: BilanRangeRead) => request.spreadsheet === "MANIFESTE_PUBLIC"
    ? readAdminManifestRange(request.range)
    : readCanonicalManifestRange(request.range)
});

export async function buildAdminBilan(query: BilanApiQuery, admin: AuthorizedAdmin) {
  const official = getBilanCohorts().find(item => item.id === query.cohort.id);
  if (!official || official.id !== query.cohort.id || official.year !== query.cohort.year || official.month !== query.cohort.month) throw new Error("BILAN_REGISTRY_INVALID");
  const [fih, lshi, klz, shipmentsRead, officialRead, fihDhlOfficialRead, airFreightRead, paymentsRead, expensesRead, bonusRows] = await Promise.all([
    measureDirectionSubread("FIH", () => readBilanManifestParcels(sheetsSource, "FIH"), countRows),
    measureDirectionSubread("LSHI", () => readBilanManifestParcels(sheetsSource, "LSHI"), countRows),
    measureDirectionSubread("KLZ", () => readBilanManifestParcels(sheetsSource, "KLZ"), countRows),
    measureDirectionSubread("expeditions", () => readBilanShipments(sheetsSource), countRows),
    measureDirectionSubread("transit_officiel", () => readBilanOfficialTransit(sheetsSource), countRows),
    measureDirectionSubread("fih_dhl_officiel", () => readBilanFihDhlOfficial(sheetsSource), countRows),
    measureDirectionSubread("fret_aerien", () => readBilanAirFreight(sheetsSource), countRows),
    measureDirectionSubread("encaissements", () => readBilanPayments(() => readAdminPayments(undefined, true)), countRows),
    query.period ? measureDirectionSubread("depenses", () => readBilanExpenses(() => readAllExpenses(admin, query.period!)), countRows) : Promise.resolve({ rows: [], anomalies: [], readStatus: "COMPLETE" } as const),
    measureDirectionSubread("primes", () => readMonthlyAgentBonuses(`${query.cohort.year}-${String(query.cohort.month).padStart(2, "0")}`), countRows)
  ]);
  const aggregationStartedAt = Date.now();
  if ([fih, lshi, klz, shipmentsRead, officialRead, fihDhlOfficialRead, airFreightRead, paymentsRead, expensesRead].some((read) => read.anomalies.some((anomaly) => anomaly.code === "SOURCE_INDISPONIBLE"))) {
    throw new Error("BILAN_SOURCE_UNAVAILABLE");
  }
  if (expensesRead.readStatus === "INCOMPLETE") throw new IncompleteBilanExpensesError();
  const manifestRows = [...fih.rows, ...lshi.rows, ...klz.rows];
  const activity = aggregateCohortActivity(manifestRows, query.cohort.id, query.period);
  const shipment = aggregateShipmentByAgency(manifestRows, shipmentsRead.rows, query.cohort.id);
  const revenue = calculateCertifiedCohortRevenue({ FIH: shipment.FIH.registeredWeightKg, LSHI: shipment.LSHI.registeredWeightKg, KLZ: shipment.KLZ.registeredWeightKg });
  const shipmentStructure = summarizeShipmentStructure(shipmentsRead.rows, query.cohort.id);
  const airFreight = aggregateAirFreight(airFreightRead.rows, shipmentsRead.rows, query.cohort.id);
  const payments = aggregateCohortPayments(paymentsRead.rows, query.cohort.id);
  const reconciliation = reconcileOfficialTransit(officialRead.rows, shipmentsRead.rows);
  const fihDhlReconciliation = reconcileFihDhlOfficial(fihDhlOfficialRead.rows, shipmentsRead.rows);
  const transit = summarizeOfficialTransit(officialRead.rows);
  const project = certifiedCostProjection(manifestRows, shipmentsRead.rows, klz.qr1618SourceVerified);
  const directCosts = [...calculateDeclarantDirectCosts(shipmentsRead.rows), ...calculateFihDhlDeclarantDirectCosts(fihDhlReconciliation.matches), ...calculateLshiDhlDeclarantDirectCosts(reconciliation.matches, project), ...calculateTransitDirectCosts(reconciliation.matches, project), calculateAutomaticKlzShipmentCost(shipment.KLZ.registeredWeightKg, query.cohort.id)];
  const periodExpenses = query.period ? aggregatePeriodExpenses(expensesRead.rows, query.period) : null;
  const quality = collectQuality(query, { fih, lshi, klz, shipmentsRead, officialRead, fihDhlOfficialRead, airFreightRead, paymentsRead, expensesRead }, activity.anomalies, shipment.qualityIssues, payments.anomalies, periodExpenses?.anomalies ?? []);
  const cohortCosts = directCosts.filter((cost) => cost.cohortId === query.cohort.id);
  const unallocated = [...directCosts.filter((cost) => cost.status === "NON IMPUTÉ"), ...(periodExpenses?.directCostsUnallocated ?? [])];
  const globalStatus = reconciliation.missing.length || reconciliation.ambiguous.length || fihDhlReconciliation.missing.length || fihDhlReconciliation.ambiguous.length || fihDhlReconciliation.unmatchedShipments.length ? "PARTIEL" : "PROVISOIRE";
  const receivedPeriodUsd = query.period ? aggregatePeriodReceiptsUsd(paymentsRead.rows, query.period) : null;
  const directCostsSummary = summarizeDirectCosts(cohortCosts, unallocated);
  const fixedCosts = calculateMonthlyFixedCosts(`${query.cohort.year}-${String(query.cohort.month).padStart(2, "0")}`);
  const allocatedOperationalUsd = (["FIH", "LSHI", "KLZ", "COO"] as const).reduce((total, agency) => total + (periodExpenses?.deductibleOperationalByAgencyAndCurrency[agency]?.USD ?? 0), 0);
  const unallocatedOperationalUsd = periodExpenses?.deductibleOperationalUnallocatedByCurrency.USD ?? 0;
  const realProfit = calculateRealProfit(revenue.totalUsd, directCostsSummary.totalAllocatedUsd, fixedCosts.totalUsd, allocatedOperationalUsd, unallocated.length > 0 || unallocatedOperationalUsd > 0);
  const agencyProfits = calculateAgencyProfits({
    revenueByAgency: revenue.byAgency,
    directCostsByAgency: directCostsByAgency(directCostsSummary),
    fixedCostsByAgency: { FIH: fixedCosts.byAgency.FIH, LSHI: fixedCosts.byAgency.LSHI, KLZ: fixedCosts.byAgency.KLZ },
    operationalExpensesByAgency: { FIH: periodExpenses?.deductibleOperationalByAgencyAndCurrency.FIH?.USD ?? 0, LSHI: periodExpenses?.deductibleOperationalByAgencyAndCurrency.LSHI?.USD ?? 0, KLZ: periodExpenses?.deductibleOperationalByAgencyAndCurrency.KLZ?.USD ?? 0 },
    centralCooFixedCostUsd: fixedCosts.byAgency.COO,
    centralCooOperationalExpensesUsd: periodExpenses?.deductibleOperationalByAgencyAndCurrency.COO?.USD ?? 0,
    unallocatedCostsByAgency: unallocatedDirectCostsByAgency(unallocated),
    unallocatedCostsUsd: directCostsSummary.totalUnallocatedUsd + unallocatedOperationalUsd
  });
  const monthlyBonuses = aggregateMonthlyAgentBonuses(`${query.cohort.year}-${String(query.cohort.month).padStart(2, "0")}`, bonusRows);
  const profitAfterBonuses = applyMonthlyBonuses(agencyProfits, monthlyBonuses);
  const finalProfit = calculateFinalProfit(profitAfterBonuses, airFreight);
  const result = deepFreeze({
    meta: {
      cohort: query.cohort.prefix, cohortId: query.cohort.id, cohortYear: query.cohort.year, cohortMonth: query.cohort.month,
      period: query.period, calculatedAt: new Date().toISOString(), status: globalStatus,
      sources: ["MANIFESTE D’EXPÉDITION COO", "MANIFESTE PUBLIC / STATISTIQUES DES EXPÉDITIONS", "ENCAISSEMENTS", ...(query.period ? ["DÉPENSES"] : [])]
    },
    activity: {
      FIH: exposeAgency(activity.agencies.FIH), LSHI: exposeAgency(activity.agencies.LSHI), KLZ: exposeAgency(activity.agencies.KLZ),
      totalCohortWeightKg: activity.cohortWeightKg, periodRegisteredWeightKg: activity.periodWeightKg, cohortPeriodDifferenceKg: activity.scopeDifferenceKg
    },
    shipment: {
      registeredCohortWeightKg: shipment.total.registeredWeightKg,
      certifiedShippedWeightKg: shipment.total.certifiedShippedWeightKg,
      remainingWeightKg: shipment.total.remainingWeightKg,
      status: shipment.total.status,
      anomalies: shipment.total.anomalies,
      byAgency: {
        FIH: { ...shipment.FIH, ...shipmentStructure.FIH },
        LSHI: { ...shipment.LSHI, ...shipmentStructure.LSHI },
        KLZ: { ...shipment.KLZ, ...shipmentStructure.KLZ }
      }
    },
    payments: { ...payments, remainingAmount: payments.collectionRate === null ? null : round(payments.recordedExpectedAmount - payments.receivedAmount) },
    directCosts: directCostsSummary,
    fixedCosts,
    monthlyBonuses,
    airFreight,
    transit: { ...transit, rateUsdPerKg: 1.7, cohortAllocatedAmountUsd: cents(cohortCosts.filter((cost) => cost.kind === "TRANSIT_FIH_LSHI")), status: reconciliation.missing.length || reconciliation.ambiguous.length ? "PARTIEL" : "CERTIFIE", additionalFihProofRequired: false },
    periodExpenses: periodExpenses ? { byCategoryAndCurrency: periodExpenses.operationalByCategoryAndCurrency, byCurrency: periodExpenses.operationalByCurrency, deductibleByCategoryAndCurrency: periodExpenses.deductibleOperationalByCategoryAndCurrency, deductibleByCurrency: periodExpenses.deductibleOperationalByCurrency, deductibleByAgencyAndCurrency: periodExpenses.deductibleOperationalByAgencyAndCurrency, deductibleConnectionByAgencyAndCurrency: periodExpenses.deductibleConnectionByAgencyAndCurrency, deductibleUnallocatedByCurrency: periodExpenses.deductibleOperationalUnallocatedByCurrency, deductibleExpenseLines: periodExpenses.deductibleExpenseLines, deductibleReconciliationComplete: periodExpenses.deductibleReconciliationComplete, excludedFromProfitByCategoryAndCurrency: periodExpenses.excludedFromProfitByCategoryAndCurrency } : null,
    treasury: periodExpenses ? { tfBeninByCurrency: periodExpenses.tfBeninByCurrency, tfBeninByAgencyUsd: periodExpenses.tfBeninByAgencyUsd, tfBeninAgencyBreakdownComplete: periodExpenses.tfBeninAgencyBreakdownComplete, revenue: false, deductibleExpense: false, treasury: true, remainingToTransfer: null } : null,
    results: {
      realRevenue: revenue,
      theoreticalReceivableUsd: calculateTheoreticalReceivable(revenue.totalUsd, payments.receivedAmount),
      realProfit,
      agencyProfits,
      profitAfterBonuses,
      finalProfit,
      RESULTAT_OPERATIONNEL_PERIODE_USD: periodExpenses && receivedPeriodUsd !== null ? resultOperationalPeriodUsd(receivedPeriodUsd, periodExpenses) : null,
      directMargin: calculateDirectMargin({ historicalRevenueUsd: null, certifiedDirectCostsUsd: cents(cohortCosts), hasUnallocatedDirectCosts: unallocated.length > 0 })
    },
    dataQuality: quality
  });
  logDirectionSubread("aggregation_finale", aggregationStartedAt, "SUCCESS");
  return result;
}

function calculateFinalProfit(
  afterBonus: ReturnType<typeof applyMonthlyBonuses>,
  airFreight: ReturnType<typeof aggregateAirFreight>
) {
  const byAgency = Object.freeze(Object.fromEntries((['FIH', 'LSHI', 'KLZ'] as const).map((agency) => [agency, Object.freeze({
    beforeAirFreightUsd: afterBonus.byAgency[agency].afterBonusUsd,
    airFreightUsd: airFreight.byAgency[agency],
    amountUsd: round(afterBonus.byAgency[agency].afterBonusUsd - airFreight.byAgency[agency])
  })])) as Record<'FIH' | 'LSHI' | 'KLZ', { beforeAirFreightUsd: number; airFreightUsd: number; amountUsd: number }>);
  const consolidatedUsd = round(afterBonus.afterBonusUsd - airFreight.totalUsd);
  const centralCostsUsd = round(Object.values(afterBonus.byAgency).reduce((sum, item) => sum + item.afterBonusUsd, 0) - afterBonus.afterBonusUsd);
  return Object.freeze({ status: airFreight.status, byAgency, consolidatedUsd, reconciliationDifferenceUsd: round(consolidatedUsd - (Object.values(byAgency).reduce((sum, item) => sum + item.amountUsd, 0) - centralCostsUsd)) });
}

async function readAllExpenses(admin: AuthorizedAdmin, period: { from: string; to: string }) {
  const identity = { userId: admin.userId, email: admin.email, agency: admin.agency };
  const first = await measureDirectionSubread("depenses_bilan_page_1", () => readAdminExpenses(identity, { dateDebut: period.from, dateFin: period.to, page: 1, pageSize: 100 }), (value) => ({ pages: 1, rows: value.depenses.length }));
  if (first.pagination.totalPages <= 1) return combineExpensePages([first]);
  const rest = await Promise.all(Array.from({ length: first.pagination.totalPages - 1 }, (_, index) => measureDirectionSubread(`depenses_bilan_page_${index + 2}`, () => readAdminExpenses(identity, { dateDebut: period.from, dateFin: period.to, page: index + 2, pageSize: 100 }), (value) => ({ pages: 1, rows: value.depenses.length }))));
  return combineExpensePages([first, ...rest]);
}

function collectQuality(query: BilanApiQuery, reads: Record<string, { anomalies: readonly { code: string; source: string; rowNumber?: number; message: string }[] }>, ...aggregated: readonly (readonly AggregatedQualityIssue[])[]) {
  const readIssues = Object.values(reads).flatMap((read) => aggregateReadAnomalies(read.anomalies as never, { cohortId: query.cohort.id, impact: "Résultat BILAN partiel ou non calculable." }));
  return [...readIssues, ...aggregated.flat()];
}
function exposeAgency(value: { occurrences: number; certifiedUniqueIdentities: number; cohortWeightKg: number }) { return { occurrences: value.occurrences, uniqueIdentities: value.certifiedUniqueIdentities, cohortWeightKg: value.cohortWeightKg }; }
function summarizeDirectCosts(allocated: readonly CohortDirectCost[], unallocated: readonly CohortDirectCost[]) {
  const byKind = (kind: CohortDirectCost["kind"]) => cents(allocated.filter((cost) => cost.kind === kind));
  return { declarantLshiUsd: byKind("DECLARANT_LSHI_GROUP"), declarantLshiDhlUsd: byKind("DECLARANT_LSHI_DHL_WEIGHT"), declarantFihStandardUsd: byKind("DECLARANT_FIH_STANDARD_GROUP"), declarantFihDhlUsd: byKind("DECLARANT_FIH_DHL_WEIGHT"), transitFihLshiUsd: byKind("TRANSIT_FIH_LSHI"), expeditionKlzUsd: byKind("EXPEDITION_KLZ"), otherCertifiedUsd: 0, totalAllocatedUsd: cents(allocated), totalUnallocatedUsd: cents(unallocated), allocated, unallocated };
}
function directCostsByAgency(summary: ReturnType<typeof summarizeDirectCosts>) {
  return {
    FIH: round(summary.declarantFihStandardUsd + summary.declarantFihDhlUsd),
    LSHI: round(summary.declarantLshiUsd + summary.declarantLshiDhlUsd + summary.transitFihLshiUsd),
    KLZ: round(summary.expeditionKlzUsd + summary.otherCertifiedUsd)
  };
}
function unallocatedDirectCostsByAgency(costs: readonly CohortDirectCost[]) {
  const amount = (kinds: readonly CohortDirectCost["kind"][]) => cents(costs.filter((cost) => kinds.includes(cost.kind)));
  return {
    FIH: amount(["DECLARANT_FIH_STANDARD_GROUP", "DECLARANT_FIH_DHL_WEIGHT"]),
    LSHI: amount(["DECLARANT_LSHI_GROUP", "DECLARANT_LSHI_DHL_WEIGHT", "TRANSIT_FIH_LSHI"]),
    KLZ: amount(["EXPEDITION_KLZ"])
  };
}
function cents(costs: readonly CohortDirectCost[]) { return round(costs.reduce((sum, cost) => sum + cost.amountCents / 100, 0)); }
function round(value: number) { return Math.round((value + Number.EPSILON) * 100) / 100; }
function deepFreeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value)) deepFreeze(child); } return value; }
