import { analyticalProjection } from "./shipment-by-agency";
import { resolveCohort } from "./cohort-registry";
import { codeBusinessYear } from "./cohort-catalog";
import type { BilanManifestParcel, BilanShipment } from "./bilan-readers-contracts";
import type { ShipmentParcel } from "./bilan-contracts";

export function certifiedCostProjection(rows: readonly BilanManifestParcel[], shipments: readonly BilanShipment[], qr1618SourceVerified = false) {
  const sources = new Map<string, BilanManifestParcel[]>();
  const nativeCodes = new Set<string>();
  for (const row of rows) {
    if (row.sourceSheet === "KLZ") nativeCodes.add(row.code);
    const key = analyticalProjection(row.sourceSheet, row.code);
    if (key) sources.set(key, [...(sources.get(key) ?? []), row]);
  }
  const groups = new Map<string, Set<string>>();
  // EEBQR001618: audited INITIAL_ASSIGNMENT to KLZ + SE17626 on 2026-09-24.
  const qr1618Parcels = new Set<ShipmentParcel>();
  // Confirmation métier : la mention historique F820 désigne KLZ!B1218.
  // Autorisation analytique pour le seul groupage 12 ; aucun alias opérationnel.
  const confirmedG12 = new Set<ShipmentParcel>();
  const historicalGroups = new Set<string>();
  for (const shipment of shipments) for (const group of shipment.groups) for (const p of group.parcels) {
    if (p.identity.canonicalCode === "NV01426KKZ") {
      historicalGroups.add(group.identityKey);
      if (shipment.sourceSheet === "EXPÉDITION" && shipment.sourceRow === 820
        && shipment.date === "2026-11-06" && shipment.company === "DHL" && shipment.destination === "LSHI"
        && group.canonicalLabel === "GROUPAGE 12" && p.weightKg === 3) confirmedG12.add(p);
    }
    if (p.identity.agency !== "KLZ") continue;
    const key = p.identity.canonicalCode;
    const keys = groups.get(key) ?? new Set<string>();
    keys.add(group.identityKey);
    groups.set(key, keys);
    if (qr1618SourceVerified && shipment.sourceSheet === "EXPÉDITION" && shipment.sourceRow === 484
      && shipment.date === "2026-09-29" && shipment.company === "DHL" && shipment.destination === "LSHI"
      && group.canonicalLabel === "GROUPAGE 151" && key === "SE17626KLZ" && p.weightKg === 5) {
      qr1618Parcels.add(p);
    }
  }
  return (parcel: ShipmentParcel) => {
    const code = parcel.identity.canonicalCode;
    if (code.endsWith("KKZ")) {
      const native = sources.get("NV01426KLZ");
      if (!confirmedG12.has(parcel) || historicalGroups.size !== 1 || groups.has("NV01426KLZ")
        || groups.has("NV01426") || nativeCodes.has("NV01426KLZ") || native?.length !== 1) return null;
      const [row] = native;
      if (row.sourceRow !== 1218 || row.date !== "2026-11-04" || row.weightKg !== 3) return null;
      const cohort = resolveCohort(row.code);
      return cohort.state === "RESOLVED" && cohort.definition.id === "2026-11" ? cohort.definition.id : null;
    }
    const hits = sources.get(code);
    if (qr1618Parcels.has(parcel) && groups.get(code)?.size === 1 && !groups.has("SE17626")
      && !hits && !nativeCodes.has(code)) {
      const cohort = resolveCohort("SE17626");
      return cohort.state === "RESOLVED" && cohort.definition.id === "2026-09" ? cohort.definition.id : null;
    }
    if (parcel.identity.agency !== "KLZ" || nativeCodes.has(code) || hits?.length !== 1 || groups.get(code)?.size !== 1) return null;
    const [row] = hits;
    if (row.weightKg !== parcel.weightKg || groups.has(row.code) || codeBusinessYear(row.code) !== Number(row.date.slice(0,4))) return null;
    const cohort = resolveCohort(row.code);
    return cohort.state === "RESOLVED" ? cohort.definition.id : null;
  };
}
