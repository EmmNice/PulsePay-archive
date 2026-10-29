/** Shared cashback limits, kept dependency-free so controls.ts and billerDiscounts.ts can import them. */

/** No airtime or data cashback percentage set in Biller Settings may exceed this. */
export const CASHBACK_MAX_PERCENT = 20;
