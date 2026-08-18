/**
 * Idempotency.
 *
 * A merchant retries a request; the platform must not act twice. That is easy to say
 * and the interesting part is the state that neither succeeded nor failed.
 *
 * WHY `indeterminate` IS NEVER RELEASED
 *
 *   When a provider call times out, the request may well have moved money — a
 *   timeout is our client giving up, not the provider declining. So the record is
 *   marked `indeterminate` and the key is NOT freed. A retry on that key does not
 *   re-execute; it is told the outcome is unknown and is being verified.
 *
 *   Releasing the key would look like resilience and would be the mechanism by which
 *   one payout becomes two. It is the specific bug that "just retry it" produces.
 *
 * WHY AN `indeterminate` RECORD DOES NOT EXPIRE INTO REUSABILITY
 *
 *   The one that is easy to get wrong. Idempotency records have a TTL so the table
 *   does not grow forever, and if that TTL applied to `indeterminate` records the
 *   double-charge would simply come back on a delay: retry after the window and the
 *   key is free again. Reclamation therefore skips `indeterminate` entirely. Such a
 *   record is cleared only by a resolution that establishes what actually happened —
 *   the reconciliation sweep, or a human with the provider's answer in hand.
 *
 * WHY THE FINGERPRINT IS CANONICALISED
 *
 *   Same key with a different body is a client bug and must be a 409, never a replay
 *   of the first response — otherwise a merchant who reuses a key by accident is told
 *   their second, different payment succeeded. But JSON key order is not semantic,
 *   and an HTTP client that reserialises a retry with different ordering would then
 *   get a spurious 409 on a genuinely identical request. So the body is canonicalised
 *   before hashing: key order is normalised, values are not.
 */
import { createHash } from "node:crypto";
import { ApiError, errors } from "../http/errors.js";

export const IDEMPOTENCY_STATES = ["in_progress", "completed", "indeterminate"] as const;
export type IdempotencyState = (typeof IDEMPOTENCY_STATES)[number];

/** An existing record, as the repository returns it. */
export interface IdempotencyRecord {
  readonly scope: string;
  readonly requestKey: string;
  readonly requestFingerprint: string;
  readonly state: IdempotencyState;
  readonly responseStatus: number | null;
  readonly responseBody: unknown;
  readonly indeterminateReason: string | null;
  readonly lockedAt: Date;
  readonly expiresAt: Date;
}

export type IdempotencyDecision =
  /** No usable record. Execute the work and record the outcome. */
  | { readonly kind: "execute"; readonly reclaiming: boolean }
  /** A completed record with the same fingerprint. Return the stored response. */
  | { readonly kind: "replay"; readonly status: number; readonly body: unknown }
  /** Another request holds the key right now. */
  | { readonly kind: "in_progress" }
  /** The outcome is unknown. MUST NOT be re-executed. */
  | { readonly kind: "indeterminate"; readonly reason: string }
  /** Same key, different request. A client bug, and never a replay. */
  | { readonly kind: "fingerprint_conflict" };

/**
 * Canonical JSON: object keys sorted recursively, arrays left in order.
 *
 * Array order IS semantic — a split of [merchant, platform] is not the same request
 * as [platform, merchant] — so arrays are never sorted. Only object key order, which
 * carries no meaning in JSON, is normalised.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    // `undefined` members disappear under JSON.stringify, so they are dropped here
    // too; otherwise the fingerprint would depend on a distinction the wire cannot
    // carry.
    .filter(([, member]) => member !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
}

/**
 * Fingerprint a request.
 *
 * Method and path are included because the same key used against a different route
 * is a different operation, and `scope` alone would not catch a caller that reuses
 * one key across two endpoints in the same scope.
 */
export function fingerprintRequest(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()}\n${path}\n${canonicalJson(body)}`)
    .digest("hex");
}

/**
 * Decide what to do about an incoming request.
 *
 * Pure, so every branch is testable without a database and without a provider. The
 * caller supplies `now` rather than reading a clock here, which keeps expiry
 * behaviour deterministic in tests.
 */
export function decideIdempotency(
  existing: IdempotencyRecord | null,
  fingerprint: string,
  now: Date,
): IdempotencyDecision {
  if (!existing) return { kind: "execute", reclaiming: false };

  /*
   * `indeterminate` is checked FIRST, before the fingerprint and before expiry.
   *
   * Both of the checks below it can release a key, and neither is allowed to release
   * this one. Putting the expiry check first would reintroduce the double-charge on a
   * delay; putting the fingerprint check first would let a caller free an
   * indeterminate key by retrying with a slightly different body, which is worse
   * because it is trivially discoverable.
   */
  if (existing.state === "indeterminate") {
    return {
      kind: "indeterminate",
      reason:
        existing.indeterminateReason ??
        "A previous request with this key reached the provider and its outcome is not yet known.",
    };
  }

  if (existing.requestFingerprint !== fingerprint) {
    // Checked before expiry so a stale record still catches the client bug rather
    // than silently accepting a different request under the same key.
    return { kind: "fingerprint_conflict" };
  }

  if (existing.expiresAt.getTime() <= now.getTime()) {
    // Safe to reclaim: the fingerprint matches and the state is not indeterminate, so
    // re-executing repeats an operation whose outcome we already know how to record.
    return { kind: "execute", reclaiming: true };
  }

  if (existing.state === "completed") {
    if (existing.responseStatus === null) {
      /*
       * A record marked completed with no stored response is a defect in whatever
       * wrote it, and re-executing on that basis could act twice. Treated as
       * indeterminate: refuse, and make the inconsistency visible rather than
       * guessing which way it went.
       */
      return {
        kind: "indeterminate",
        reason:
          "A previous request with this key is recorded as completed but stored no response. " +
          "Refusing to re-execute; this needs manual resolution.",
      };
    }
    return { kind: "replay", status: existing.responseStatus, body: existing.responseBody };
  }

  return { kind: "in_progress" };
}

/**
 * Turn a decision into the error the API surface should raise.
 *
 * `execute` and `replay` are not errors and are not handled here; passing one is a
 * programming mistake and says so.
 */
export function idempotencyError(decision: IdempotencyDecision): ApiError {
  switch (decision.kind) {
    case "in_progress":
      return errors.conflict(
        "A request with this Idempotency-Key is currently in progress. " +
          "Retry once it completes; do not change the request body.",
      );
    case "fingerprint_conflict":
      return errors.conflict(
        "This Idempotency-Key was already used with a different request body. " +
          "A key identifies one specific request; use a new key for a new request.",
      );
    case "indeterminate":
      /*
       * 202, not 409 and not 500.
       *
       * The operation may have succeeded. A 4xx would tell the merchant it did not,
       * and a 5xx invites the automatic retry that charges twice. `providerStatusUnknown`
       * is non-retryable and its message is checked by the error-taxonomy tests to
       * contain no word implying failure.
       */
      return errors.providerStatusUnknown(decision.reason);
    default:
      return errors.internal(
        `idempotencyError was called with a "${decision.kind}" decision, which is not an error.`,
      );
  }
}

/**
 * How a completed unit of work should be recorded.
 *
 * `indeterminate` carries a reason because the reason is what a human needs in order
 * to resolve it, and reconstructing it later from logs is exactly the work that does
 * not get done.
 */
export type WorkOutcome<T> =
  | { readonly kind: "completed"; readonly status: number; readonly body: T }
  | { readonly kind: "indeterminate"; readonly reason: string };

/**
 * What `classifyFailure` can conclude.
 *
 * A narrower type than `WorkOutcome` on purpose. Classifying a FAILURE can never
 * produce `completed`, and the first version of this reused `WorkOutcome<never>`,
 * which meant every caller had to narrow away a variant that could not occur — and
 * the compiler correctly refused to let them read `.reason` without doing so. A
 * signature that admits impossible values makes the caller do work to rule them out.
 */
export type FailureClassification =
  | { readonly kind: "indeterminate"; readonly reason: string }
  /** The request provably did nothing. The key may be reused. */
  | { readonly kind: "release" };

/**
 * Classify a thrown error into an outcome.
 *
 * THE DEFAULT IS `indeterminate`, and that is the whole point. An unrecognised
 * failure on a money-moving operation is not known to have failed — only known not
 * to have reported success. Defaulting to "failed" would release the key and invite
 * the retry.
 *
 * `safeToRetry` is passed explicitly by the caller because only the caller knows
 * whether the work had reached the provider yet. A validation error raised before any
 * outbound call genuinely did nothing; the same error class raised after does not.
 */
export function classifyFailure(error: unknown, safeToRetry: boolean): FailureClassification {
  if (safeToRetry) {
    // Nothing reached the provider, so the key may be released and the caller may
    // retry freely. Used for request validation and authorisation failures.
    return { kind: "release" };
  }
  const detail =
    error instanceof Error ? `${error.name}: ${error.message}` : `Non-error thrown: ${String(error)}`;
  return {
    kind: "indeterminate",
    reason:
      `The operation failed after reaching the provider, so its outcome is unknown. ${detail}. ` +
      "The key is held until reconciliation establishes what happened.",
  };
}
