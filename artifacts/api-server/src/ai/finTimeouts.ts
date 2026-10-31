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

/**
 * A plain (non-streaming) request goes through CloudFront, whose origin read timeout is 60 seconds
 * (infra/lib/environment-stack.ts). An answer later than that never reaches the phone: CloudFront
 * returns its own 504 page, which the app used to report as "check your connection". So a plain
 * request is answered within 55 seconds, with the honest "taking longer than expected" reply if
 * needed. Streaming requests are kept alive by pings and keep the longer budget above.
 */
export const CLOUDFRONT_ORIGIN_READ_TIMEOUT_MS = 60_000;
export const FIN_PLAIN_ROUTE_DEADLINE_MS = 48_000;
export const FIN_PLAIN_RESPONSE_WATCHDOG_MS = 55_000;

/** Ping interval on a streamed answer: well inside CloudFront's 60 s and the phone's 25 s stall detector. */
export const FIN_STREAM_PING_MS = 8_000;
