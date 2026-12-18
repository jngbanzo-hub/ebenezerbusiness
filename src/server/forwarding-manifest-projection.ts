import "server-only";

import { createClient } from "@supabase/supabase-js";

type RegistryRow = Readonly<{
  forwarding_id: string;
  tracking_code: string;
  origin_agency: string;
  destination_agency: string;
  canonical_weight_kg: number | string;
  rate_usd_per_kg: number | string;
  amount_expected: number | string;
  amount_paid: number | string;
  payment_request_id: string;
  cash_event_id: string;
  payment_datetime: string;
  manifest_sheet: string;
  manifest_source_row: number;
  manifest_source_tracking_code: string;
  manifest_source_weight: number | string;
  manifest_source_fingerprint: string;
  resolution_state: string;
  sync_state: string;
}>;

type ForwardingRow = Readonly<{
  forwarding_id: string;
  original_tracking_code: string;
  origin_agency: string;
  destination_agency: string;
  status: string;
  cash_event_id: string | null;
  delivery_event_id: string | null;
}>;
type OrchestrationRow = Readonly<{
  request_id: string;
  forwarding_id: string | null;
  parcel_id: string | null;
  agency: string;
  state: string;
  payment_created: boolean;
  cash_event_id: string | null;
  stockage_event_id: string | null;
}>;
type ParcelRow = Readonly<{
  parcel_id: string;
  forwarding_id: string | null;
  agency: string;
  delivery_status: string;
  delivered_event_id: string | null;
}>;
type StorageEventRow = Readonly<{
  event_id: string;
  request_id: string;
  event_type: string;
  agency: string;
  parcel_count_delta: number;
  source_request_id: string | null;
}>;
type CashEventRow = Readonly<{
  event_id: string;
  agency: string;
  amount: number | string;
  currency: string;
  event_type: string;
  direction: string;
  source_type: string;
  source_id: string;
  source_request_id: string;
}>;
type ForwardingPaymentOrchestrationIdentity = Readonly<{
  request_id: string;
  forwarding_id: string;
}>;

const READ_PAGE_SIZE = 500;

// A missing forwarding link is not proof of a native payment.
export async function readNativeProjectionProofs() {
  // Native proof is required regardless of the P1 date; no date-based fallback.
  const db=client();
  const native = [];
  let total: number|undefined;
  for(let offset=0;;offset+=READ_PAGE_SIZE){
    const {data,error,count}=await db.from("stockage_payment_orchestrations")
      .select("request_id,tracking_code,agency,paid_amount",{count:"exact"})
      .is("forwarding_id",null).eq("state","COMPLETED").eq("payment_created",true)
      .order("request_id").range(offset,offset+READ_PAGE_SIZE-1);
    if(error||!data||count==null||(total!==undefined && total!==count))
      throw new Error("NATIVE_INDEX_INCOMPLETE");
    total=count;
    native.push(...data);
    if(native.length===total)break;
    if(data.length!==READ_PAGE_SIZE)throw new Error("NATIVE_INDEX_INCOMPLETE");
  }
  return {version:2,native};
}

/** All forwarding request IDs, including uncertified/cancelled cycles, are needed to protect native homonyms. */
export async function readForwardingPaymentIdentities() {
  const db = client();
  const orchestrations: ForwardingPaymentOrchestrationIdentity[] = [];
  let expectedCount: number | null = null;
  for (let offset = 0; ; offset += READ_PAGE_SIZE) {
    const { data, error, count } = await db.from("stockage_payment_orchestrations")
      .select("request_id,forwarding_id", { count: "exact" })
      .not("forwarding_id", "is", null)
      .order("request_id", { ascending: true })
      .range(offset, offset + READ_PAGE_SIZE - 1);
    if (error || count == null || (expectedCount != null && count !== expectedCount)) {
      throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
    }
    expectedCount = count;
    orchestrations.push(...((data ?? []) as ForwardingPaymentOrchestrationIdentity[]));
    if (orchestrations.length >= count) break;
    if (!data?.length) throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
  }
  if (orchestrations.length !== expectedCount) throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
  const ids = Array.from(new Set(orchestrations.map((row) => row.forwarding_id)));
  const forwardings = new Map<string, ForwardingRow>();
  for (let offset = 0; offset < ids.length; offset += 100) {
    const { data, error } = await db.from("stockage_forwardings")
      .select("forwarding_id,original_tracking_code,origin_agency,destination_agency,status,cash_event_id,delivery_event_id")
      .in("forwarding_id", ids.slice(offset, offset + 100));
    if (error) throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
    ((data ?? []) as ForwardingRow[]).forEach((row) => forwardings.set(row.forwarding_id, row));
  }
  if (forwardings.size !== ids.length) throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
  const identities = orchestrations.map((row) => {
    const forwarding = forwardings.get(row.forwarding_id);
    if (!forwarding || !row.request_id || !forwarding.original_tracking_code ||
      !["FIH", "LSHI", "KLZ"].includes(forwarding.origin_agency) ||
      !["FIH", "LSHI", "KLZ"].includes(forwarding.destination_agency) ||
      forwarding.origin_agency === forwarding.destination_agency) {
      throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
    }
    return Object.freeze({
      paymentRequestId: row.request_id,
      forwardingId: row.forwarding_id,
      originAgency: forwarding.origin_agency,
      destinationAgency: forwarding.destination_agency,
      trackingCode: forwarding.original_tracking_code
    });
  });
  // A paid registry row must never silently fall through to the native index.
  const index = new Map(identities.map(x => [x.paymentRequestId, x]));
  if (index.size !== identities.length) throw new Error("FORWARDING_PAYMENT_IDENTITY_DUPLICATE");
  const checked = new Set<string>();
  let total: number | undefined;
  for (let offset = 0; ; offset += READ_PAGE_SIZE) {
    const {data,error,count} = await db.from("stockage_forwarding_manifest_registry")
      .select("payment_request_id,forwarding_id,origin_agency,destination_agency,tracking_code",{count:"exact"})
      .not("payment_request_id","is",null).order("registry_id").range(offset,offset+READ_PAGE_SIZE-1);
    if (error || !data || count == null || (total !== undefined && count !== total))
      throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
    total = count;
    for (const row of data) {
      const x = index.get(row.payment_request_id);
      if (checked.has(row.payment_request_id) || !x || x.forwardingId !== row.forwarding_id || x.originAgency !== row.origin_agency ||
          x.destinationAgency !== row.destination_agency || x.trackingCode !== row.tracking_code)
        throw new Error("FORWARDING_PAYMENT_IDENTITY_CONTRADICTORY");
      checked.add(row.payment_request_id);
    }
    if (offset + data.length === count) break;
    if (data.length !== READ_PAGE_SIZE) throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
  }
  // Independent HEAD after both paginated reads; a concurrent addition invalidates this snapshot.
  const last = await db.from("stockage_payment_orchestrations")
    .select("request_id", { head: true, count: "exact" }).not("forwarding_id", "is", null);
  if (last.error || last.count !== index.size || checked.size !== total)
    throw new Error("FORWARDING_PAYMENT_IDENTITY_INDEX_INCOMPLETE");
  return Object.freeze(identities);
}

export async function readForwardingManifestProjectionTraces() {
  const db = client();
  const allRows: RegistryRow[] = [];
  let expectedCount: number | null = null;
  for (let offset = 0; ; offset += READ_PAGE_SIZE) {
    const { data, error, count } = await db
      .from("stockage_forwarding_manifest_registry")
      .select("forwarding_id,tracking_code,origin_agency,destination_agency,canonical_weight_kg,rate_usd_per_kg,amount_expected,amount_paid,payment_request_id,cash_event_id,payment_datetime,manifest_sheet,manifest_source_row,manifest_source_tracking_code,manifest_source_weight,manifest_source_fingerprint,resolution_state,sync_state", { count: "exact" })
      .eq("resolution_state", "CERTIFIED")
      .not("payment_request_id", "is", null)
      .not("cash_event_id", "is", null)
      .not("payment_datetime", "is", null)
      .order("payment_datetime", { ascending: true })
      .order("forwarding_id", { ascending: true })
      .range(offset, offset + READ_PAGE_SIZE - 1);
    if (error || count == null || (expectedCount != null && count !== expectedCount)) {
      throw new Error("FORWARDING_MANIFEST_PROJECTION_UNAVAILABLE");
    }
    expectedCount = count;
    allRows.push(...((data ?? []) as RegistryRow[]));
    if (allRows.length >= count) break;
    if (!data?.length) throw new Error("FORWARDING_MANIFEST_PROJECTION_UNAVAILABLE");
  }
  if (allRows.length !== expectedCount) throw new Error("FORWARDING_MANIFEST_PROJECTION_UNAVAILABLE");
  const rows = allRows.filter(isProjectable);
  const evidence = await readDeliveryEvidence(db, rows);
  return Object.freeze(rows.map((row) => {
    const forwarding = evidence.forwardings.get(row.forwarding_id);
    return project(row, forwarding, isDeliveryCertified(
      row,
      forwarding,
      evidence.orchestrations.get(row.payment_request_id),
      evidence.parcels.get(evidence.orchestrations.get(row.payment_request_id)?.parcel_id ?? ""),
      evidence.events.get(evidence.orchestrations.get(row.payment_request_id)?.stockage_event_id ?? ""),
      evidence.cashEvents.get(row.cash_event_id)
    ), evidence.cashEvents.get(row.cash_event_id));
  }));
}

async function readDeliveryEvidence(db: ReturnType<typeof client>, rows: RegistryRow[]) {
  const empty = {
    forwardings: new Map<string, ForwardingRow>(),
    orchestrations: new Map<string, OrchestrationRow>(),
    parcels: new Map<string, ParcelRow>(),
    events: new Map<string, StorageEventRow>(),
    cashEvents: new Map<string, CashEventRow>()
  };
  if (!rows.length) return empty;
  const [forwardingRows, orchestrationRows] = await Promise.all([
    readBatches<ForwardingRow>(rows.map((row) => row.forwarding_id), (ids) => db.from("stockage_forwardings")
      .select("forwarding_id,original_tracking_code,origin_agency,destination_agency,status,cash_event_id,delivery_event_id")
      .in("forwarding_id", ids)),
    readBatches<OrchestrationRow>(rows.map((row) => row.payment_request_id), (ids) => db.from("stockage_payment_orchestrations")
      .select("request_id,forwarding_id,parcel_id,agency,state,payment_created,cash_event_id,stockage_event_id")
      .in("request_id", ids))
  ]);
  // A technical read failure must not create a false delivery certificate.
  if (!forwardingRows || !orchestrationRows) return empty;
  const forwardings = new Map(forwardingRows.map((row) => [row.forwarding_id, row]));
  const orchestrations = new Map(orchestrationRows.map((row) => [row.request_id, row]));
  const parcelIds = Array.from(new Set(Array.from(orchestrations.values()).map((row) => row.parcel_id).filter((id): id is string => Boolean(id))));
  const eventIds = Array.from(new Set(Array.from(orchestrations.values()).map((row) => row.stockage_event_id).filter((id): id is string => Boolean(id))));
  const cashIds = Array.from(new Set(rows.map((row) => row.cash_event_id).filter(Boolean)));
  if (!parcelIds.length || !eventIds.length) return { ...empty, forwardings, orchestrations };
  const [parcelRows, eventRows, cashRows] = await Promise.all([
    readBatches<ParcelRow>(parcelIds, (ids) => db.from("stockage_parcels")
      .select("parcel_id,forwarding_id,agency,delivery_status,delivered_event_id")
      .in("parcel_id", ids)),
    readBatches<StorageEventRow>(eventIds, (ids) => db.from("stockage_events")
      .select("event_id,request_id,event_type,agency,parcel_count_delta,source_request_id")
      .in("event_id", ids)),
    readBatches<CashEventRow>(cashIds, (ids) => db.from("cash_events")
      .select("event_id,agency,amount,currency,event_type,direction,source_type,source_id,source_request_id")
      .in("event_id", ids))
  ]);
  if (!parcelRows || !eventRows || !cashRows) return { ...empty, forwardings, orchestrations };
  return {
    forwardings,
    orchestrations,
    parcels: new Map(parcelRows.map((row) => [row.parcel_id, row])),
    events: new Map(eventRows.map((row) => [row.event_id, row])),
    cashEvents: new Map(cashRows.map((row) => [row.event_id, row]))
  };
}

async function readBatches<T>(
  identifiers: string[],
  query: (ids: string[]) => PromiseLike<{ data: unknown; error: unknown }>
): Promise<T[] | null> {
  const uniqueIds = Array.from(new Set(identifiers));
  const all: T[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    const result = await query(uniqueIds.slice(offset, offset + 100));
    if (result.error || !Array.isArray(result.data)) return null;
    all.push(...(result.data as T[]));
  }
  return all;
}

function isDeliveryCertified(
  registry: RegistryRow,
  forwarding?: ForwardingRow,
  orchestration?: OrchestrationRow,
  parcel?: ParcelRow,
  event?: StorageEventRow,
  cash?: CashEventRow
) {
  return Boolean(forwarding && orchestration && parcel && event && cash &&
    forwarding.forwarding_id === registry.forwarding_id &&
    forwarding.origin_agency === registry.origin_agency &&
    forwarding.destination_agency === registry.destination_agency &&
    ["FIH", "LSHI", "KLZ"].includes(forwarding.destination_agency) &&
    forwarding.status === "DELIVERED" &&
    forwarding.cash_event_id === registry.cash_event_id &&
    orchestration.request_id === registry.payment_request_id &&
    orchestration.forwarding_id === forwarding.forwarding_id &&
    orchestration.parcel_id === parcel.parcel_id &&
    orchestration.agency === forwarding.destination_agency &&
    orchestration.state === "COMPLETED" && orchestration.payment_created === true &&
    orchestration.cash_event_id === registry.cash_event_id &&
    parcel.forwarding_id === forwarding.forwarding_id &&
    parcel.agency === forwarding.destination_agency &&
    parcel.delivery_status === "DELIVERED" &&
    forwarding.delivery_event_id === event.event_id &&
    parcel.delivered_event_id === event.event_id &&
    orchestration.stockage_event_id === event.event_id &&
    event.request_id === registry.payment_request_id &&
    event.event_type === "SORTIE_APRES_PAIEMENT_TOTAL_DESTINATION" &&
    event.agency === forwarding.destination_agency &&
    event.parcel_count_delta === -1 &&
    event.source_request_id === forwarding.forwarding_id &&
    cash.event_id === registry.cash_event_id &&
    cash.agency === forwarding.destination_agency &&
    cash.amount != null && Number(cash.amount) === Number(registry.amount_paid) &&
    cash.currency === "USD" && cash.event_type === "PAYMENT_CREDIT_RECORDED" &&
    cash.direction === "CREDIT" && cash.source_type === "PAYMENT_ENGINE" &&
    cash.source_id === `payment-request:${registry.payment_request_id}` &&
    cash.source_request_id === registry.payment_request_id);
}

function isProjectable(row: RegistryRow) {
  return row.manifest_sheet === row.origin_agency &&
    ["FIH", "LSHI", "KLZ"].includes(row.origin_agency) &&
    ["FIH", "LSHI", "KLZ"].includes(row.destination_agency) &&
    row.origin_agency !== row.destination_agency &&
    Number(row.amount_paid) > 0 &&
    Number(row.amount_paid) === Number(row.amount_expected) &&
    /^[0-9a-f]{64}$/.test(row.manifest_source_fingerprint);
}

function project(row: RegistryRow, forwarding: ForwardingRow | undefined, deliveryCertified: boolean, cash?: CashEventRow) {
  return Object.freeze({
    forwardingId: row.forwarding_id,
    trackingCode: row.tracking_code,
    originAgency: row.origin_agency,
    destinationAgency: forwarding?.destination_agency === row.destination_agency
      ? forwarding.destination_agency : row.destination_agency,
    deliveryCertified,
    canonicalWeightKg: Number(row.canonical_weight_kg),
    rateUsdPerKg: Number(row.rate_usd_per_kg),
    amountExpected: Number(row.amount_expected),
    amountPaid: Number(row.amount_paid),
    paymentRequestId: row.payment_request_id,
    cashEventId: row.cash_event_id,
    currency: deliveryCertified ? cash?.currency ?? null : null,
    paymentDatetime: row.payment_datetime,
    manifestSheet: row.manifest_sheet,
    manifestSourceRow: row.manifest_source_row,
    manifestSourceTrackingCode: row.manifest_source_tracking_code,
    manifestSourceWeight: Number(row.manifest_source_weight),
    manifestSourceFingerprint: row.manifest_source_fingerprint,
    resolutionState: row.resolution_state,
    syncState: row.sync_state
  });
}

function client() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("FORWARDING_MANIFEST_PROJECTION_NOT_CONFIGURED");
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store" }) }
  }).schema("public");
}
