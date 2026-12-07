// Pure preflight. No database client, persistence or implicit activation.
import { MONTH_BY_PREFIX, validateCohortDefinitions, type OriginMonth } from "../src/features/admin/bilan/cohort-catalog";
import { planOriginYear } from "../src/features/admin/bilan/origin-month-planning";

export function missingCohorts(live: readonly OriginMonth[], first = 2027, last = 2030) {
  validateCohortDefinitions(live);
  const missing = [];
  for (let year=first; year<=last; year++) {
    for (const slot of planOriginYear(year,live)) {
      const prefix = Object.entries(MONTH_BY_PREFIX).find(([,month])=>month===slot.month)![0];
      if (slot.configured) {
        if (!slot.configured.active) throw new Error("Cohorte inactive : "+slot.configured.id);
        if (slot.configured.prefix!==prefix) throw new Error("Identité existante à examiner : "+slot.configured.id);
        continue; // Never replace an existing identity, including a nonstandard one.
      }
      missing.push({prefix,year,month:slot.month,label:slot.label,id:`${year}-${String(slot.month).padStart(2,"0")}` as const});
    }
  }
  validateCohortDefinitions([...live,...missing]);
  return missing;
}
