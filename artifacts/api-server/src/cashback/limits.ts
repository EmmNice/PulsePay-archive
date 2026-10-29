/** Shared cashback limits, kept dependency-free so controls.ts and billerDiscounts.ts can import them. */

/** No airtime or data cashback rate may exceed this, whichever control or rule sets it. */
export const CASHBACK_MAX_PERCENT = 20;
/** Hard ceiling on a flat data cashback amount. */
export const CASHBACK_MAX_FLAT_NGN = 50_000;
/** The commission controls that now set cashback rates, and therefore carry the cashback ceiling. */
export const CASHBACK_RATE_CONTROLS = ["airtime_commission_percent", "data_commission_percent"] as const;
