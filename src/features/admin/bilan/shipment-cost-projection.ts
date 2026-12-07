import { analyticalProjection } from "./shipment-by-agency";
import { resolveCohort } from "./cohort-registry";
import { codeBusinessYear } from "./cohort-catalog";
import type { BilanManifestParcel, BilanShipment } from "./bilan-readers-contracts";
import type { ShipmentParcel } from "./bilan-contracts";

export function certifiedCostProjection(rows: readonly BilanManifestParcel[], shipments: readonly BilanShipment[]) {
  const sources = new Map<string, BilanManifestParcel[]>();
  const nativeCodes = new Set<string>();
  for (const row of rows) {
    if (row.sourceSheet === "KLZ") nativeCodes.add(row.code);
    const key = analyticalProjection(row.sourceSheet, row.code);
    if (key) sources.set(key, [...(sources.get(key) ?? []), row]);
  }
  const groups = new Map<string, Set<string>>();
  for (const shipment of shipments) for (const group of shipment.groups) for (const p of group.parcels) {
    if (p.identity.agency !== "KLZ") continue;
    const key = p.identity.canonicalCode;
    const keys = groups.get(key) ?? new Set<string>();
    keys.add(group.identityKey);
    groups.set(key, keys);
  }
  return (parcel: ShipmentParcel) => {
    const code = parcel.identity.canonicalCode;
    const hits = sources.get(code);
    if (parcel.identity.agency !== "KLZ" || nativeCodes.has(code) || hits?.length !== 1 || groups.get(code)?.size !== 1) return null;
    const [row] = hits;
    if (row.weightKg !== parcel.weightKg || groups.has(row.code) || codeBusinessYear(row.code) !== Number(row.date.slice(0,4))) return null;
    const cohort = resolveCohort(row.code);
    return cohort.state === "RESOLVED" ? cohort.definition.id : null;
  };
}
