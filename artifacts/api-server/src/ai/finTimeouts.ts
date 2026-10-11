/**
 * Fin's end-to-end timing contract.
 *
 * Financial context is assembled before inference, so Fin has a larger budget than ordinary API
 * reads. The provider budget fits two default 30-second attempts plus scheduling overhead; the
 * route deadline leaves time to persist; the watchdog still answers before the mobile client aborts.
 */
export const FIN_PROVIDER_BUDGET_MS = 65_000;
export const FIN_FALLBACK_RESERVE_MS = 32_000;
export const FIN_ROUTE_DEADLINE_MS = 95_000;
export const FIN_RESPONSE_WATCHDOG_MS = 105_000;
