/**
 * Provider failure diagnostics.
 *
 * Upstream provider failures were reported to the caller as a fixed sentence
 * ("Card service pre-registration failed. Please try again in a moment.") with
 * the real cause written only to the server console. Anyone without log access
 * — including the operator of a hosted deployment — could not tell an expired
 * credential from a rejected BVN from a provider outage, so every distinct
 * failure looked like the same transient glitch worth retrying.
 *
 * This keeps the last few provider failures in memory so an admin can read the
 * actual cause over HTTP. Deliberately in-memory and bounded: this is a
 * diagnostic aid, not an audit trail (security_events remains the durable log),
 * and it must not add a database write to an already-failing request path.
 */

export interface ProviderFailure {
  provider: string;
  operation: string;
  at: string;
  /** HTTP status from the provider, when the failure was an HTTP response. */
  status?: number;
  /** Provider error code, when one was returned. */
  code?: string;
  message: string;
  /**
   * Field-level detail from the provider body.
   *
   * Kept separate from `message` because the top-level message is often a
   * summary with no diagnostic value at all — one issuer answered "Validation
   * failed" and names the offending field only here — and because this is the
   * part most likely to echo request data, so it gets the same scrubbing.
   */
  detail?: string;
}

const MAX_ENTRIES = 25;
const failures: ProviderFailure[] = [];

/**
 * Strip anything that could be sensitive before it is stored.
 *
 * Provider error bodies routinely echo the request that caused them, so a
 * rejected card or KYC call can carry a PAN or a BVN in its message. Storing
 * that would turn a debugging aid into a place cardholder data lives, which is
 * exactly what the PCI work removed elsewhere. Long digit runs are replaced
 * with their length, which is all a diagnosis needs ("an 11-digit value was
 * rejected"), and bearer tokens are dropped outright.
 */
export function scrubProviderMessage(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/("?(?:api[_-]?key|secret|token|password)"?\s*[:=]\s*"?)[^",\s}]+/gi, "$1[redacted]")
    .replace(/\d[\d\s-]{9,}\d/g, (match) => {
      const digits = match.replace(/\D/g, "");
      return `[redacted:${digits.length}-digits]`;
    })
    .slice(0, 600);
}

export function recordProviderFailure(
  provider: string,
  operation: string,
  err: unknown,
): void {
  const anyErr = err as any;
  failures.unshift({
    provider,
    operation,
    at: new Date().toISOString(),
    status: typeof anyErr?.status === "number" ? anyErr.status : undefined,
    code: typeof anyErr?.code === "string" ? anyErr.code : undefined,
    // Not every rejection arrives as an Error instance — provider SDKs and
    // `throw { ... }` both happen — so prefer any message the value carries
    // over stringifying it into "[object Object]".
    message: scrubProviderMessage(
      typeof anyErr?.message === "string" && anyErr.message
        ? anyErr.message
        : String(err ?? "unknown"),
    ),
    detail: anyErr?.detail
      ? scrubProviderMessage(
          typeof anyErr.detail === "string" ? anyErr.detail : JSON.stringify(anyErr.detail),
        )
      : undefined,
  });
  if (failures.length > MAX_ENTRIES) failures.length = MAX_ENTRIES;
}

export function recentProviderFailures(): ProviderFailure[] {
  return [...failures];
}

/** Test seam — the buffer is process-global. */
export function resetProviderFailures(): void {
  failures.length = 0;
}
