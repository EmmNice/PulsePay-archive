/**
 * THE PRODUCTION CUTOVER — capturing a float's opening position from the provider itself.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * A float that already holds money cannot be journalled from its movement alone. Every vend draws it
 * down, so an account that starts at zero and only ever records drawdown goes monotonically negative
 * and stays that way for the life of the system — which is precisely the state `asset:vas_prepaid` was
 * in. The account needs a STARTING POINT before its movement means anything.
 *
 * That starting point used to require an operator to read the balance off VTpass and type it in. This
 * captures it from the provider instead, and the difference is not convenience — it is provenance. A
 * typed figure is a human's claim about what a screen said. A captured figure is the provider's own
 * reply, stored verbatim, digested, and attributed to the host that sent it.
 *
 * ## The four gates, and why an automatic capture is safe only behind all of them
 *
 *   1. **The provider must report its own balance.** `providerFloatEvidence` decides this, and it is a
 *      permanent property, not a configuration. 9PSB and the card issuer report per-customer and
 *      per-card figures respectively; neither reports the pooled position we hold. For them the
 *      opening position stays BLOCKED — not estimated, not summed from customer wallets, not derived
 *      from movement.
 *   2. **The deployment must be unambiguously production.** `cutoverPosture` requires the declaration
 *      and the host to agree. A sandbox balance is a real number that would be a fabrication as a
 *      production opening position, and the two are indistinguishable once stored — which is why the
 *      environment is stamped on the row rather than assumed from context.
 *   3. **The balance call must have succeeded.** A null, a NaN or a thrown request produces nothing.
 *      There is no fallback figure, because every candidate fallback is something we made up.
 *   4. **No opening position may already exist for the provider, in ANY environment.** See below.
 *
 * ## Why an existing opening position blocks capture even in a different environment
 *
 * The narrow guarantee — one opening position per provider per environment — is enforced by a partial
 * unique index, and that is the backstop. But the JOURNAL has no environment dimension: a sandbox
 * opening position was posted to `asset:vas_prepaid` and `equity:opening_balance` exactly like a
 * production one would be. Capturing a second one after a sandbox validation period would leave the
 * float debited twice for a starting point it has once, with nothing external to contradict it.
 *
 * So a pre-existing row of any environment refuses the capture and reports what it found. Reconciling
 * a mixed history is a person's decision about real money; it is not something to resolve by inserting
 * another row.
 *
 * ## What this module will never do
 *
 * Compute the opening position. Not from the movement we recorded, not from the difference between the
 * provider's balance and our journal, not from a sandbox figure scaled or copied across. If the
 * provider will not say, the answer is BLOCKED and a person supplies attested evidence.
 */
import { sql } from "drizzle-orm";

import { db } from "../db";
import { recordVasTopup } from "../migrate_vas_prepaid";
import { logSecurityEvent } from "../securityTelemetry";
import {
  openingCaptureEligibility,
  type CutoverPosture,
  type EvidenceEnvironment,
} from "./providerCutover";

/**
 * The outcome of a capture attempt. Every value is a statement about evidence, and none of them
 * involves a figure this module produced.
 *
 * · `CAPTURED`        — the provider's balance is now the float's pinned opening position.
 * · `ALREADY_PINNED`  — an opening position exists. Nothing was written. Idempotent success.
 * · `CONFLICTING`     — an opening position exists in a DIFFERENT environment. Needs a person.
 * · `BLOCKED`         — the provider cannot report its balance, or this deployment is not production.
 * · `NO_BALANCE`      — the provider did not return a usable figure this pass.
 * · `FAILED`          — the write itself failed. Nothing was pinned; a later pass retries safely.
 */
export type OpeningCaptureStatus =
  | "CAPTURED"
  | "ALREADY_PINNED"
  | "CONFLICTING"
  | "BLOCKED"
  | "NO_BALANCE"
  | "FAILED";

export interface OpeningCaptureOutcome {
  status: OpeningCaptureStatus;
  provider: string;
  posture: CutoverPosture;
  /** The pinned figure, when one exists — captured now or found already present. */
  openingMinor: number | null;
  /** Which environment the pinned position belongs to. */
  environment: EvidenceEnvironment | null;
  /** The deterministic reference the row carries, so the caller can name it in a log. */
  reference: string | null;
  reason: string;
}

/**
 * The reference for a captured opening position. Deterministic, and deliberately NOT derived from the
 * balance.
 *
 * A reference containing the amount would change if the float moved between two attempts, so a retry
 * after a partial failure would present a NEW natural key — and the unique index that makes this
 * idempotent would not recognise it. The constant form means the second attempt is a clean no-op
 * regardless of what the balance did in between. The figure's own integrity is covered by
 * `evidence_digest` over the stored provider reply.
 */
export function openingPositionReference(
  provider: string,
  environment: EvidenceEnvironment,
): string {
  return `OPENING:${provider}:${environment}`;
}

/** Any opening position already pinned for this provider, in any environment. */
export async function findPinnedOpeningPosition(provider: string): Promise<{
  id: number;
  amountMinor: number;
  environment: EvidenceEnvironment;
  reference: string;
  recordedBy: string;
  recordedAt: string | null;
} | null> {
  const result: any = await db.execute(sql`
    SELECT id, amount_minor, environment, provider_reference, recorded_by, recorded_at
      FROM vas_provider_topup
     WHERE provider = ${provider} AND source = 'OPENING_POSITION'
     ORDER BY id ASC
     LIMIT 1
  `);
  const row = ((result?.rows ?? result) as any[])[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    amountMinor: Number(row.amount_minor),
    environment: String(row.environment ?? "unknown") as EvidenceEnvironment,
    reference: String(row.provider_reference),
    recordedBy: String(row.recorded_by),
    recordedAt: row.recorded_at ? new Date(row.recorded_at).toISOString() : null,
  };
}

/**
 * Capture the opening position if — and only if — all four gates pass.
 *
 * `balanceMinor` is passed in rather than fetched here so this stays testable without a network and so
 * the sweep, which has just taken a snapshot, does not call the provider twice for the same figure.
 * `providerResponse` should be the raw reply that produced that balance; it becomes the row's evidence.
 *
 * Never throws. A cutover that crashes the sweep would take the reconciliation down with it, and the
 * reconciliation is what reports that the cutover has not happened.
 */
export async function captureOpeningPosition(args: {
  provider: string;
  balanceMinor: number | null;
  providerResponse?: unknown;
  capturedAt?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<OpeningCaptureOutcome> {
  const provider = String(args.provider ?? "").trim().toLowerCase();
  const eligibility = openingCaptureEligibility(provider, args.env ?? process.env);
  const posture = eligibility.posture;
  const capturedAt = args.capturedAt ?? new Date();

  const base = { provider, posture, openingMinor: null, environment: null, reference: null };

  /*
   * Gates 1 and 2. Checked before the existence query, because a sandbox deployment has no business
   * reading production rows to decide anything, and because the reason it is blocked does not depend
   * on what is stored.
   */
  if (!eligibility.eligible) {
    return { ...base, status: "BLOCKED", reason: eligibility.reason };
  }

  // Gate 3. No usable figure, no capture, and nothing invented in its place.
  if (
    args.balanceMinor === null ||
    args.balanceMinor === undefined ||
    !Number.isFinite(args.balanceMinor)
  ) {
    return {
      ...base,
      status: "NO_BALANCE",
      reason:
        `${provider} did not return a usable balance on this pass, so no opening position was ` +
        "captured. Nothing is derived in its place — the next pass tries again.",
    };
  }

  const environment = posture.effective;
  const reference = openingPositionReference(provider, environment);

  try {
    // Gate 4. A starting point that already exists is never replaced or supplemented.
    const pinned = await findPinnedOpeningPosition(provider);
    if (pinned) {
      if (pinned.environment === environment) {
        return {
          ...base,
          status: "ALREADY_PINNED",
          openingMinor: pinned.amountMinor,
          environment: pinned.environment,
          reference: pinned.reference,
          reason:
            `The ${environment} opening position for ${provider} is already pinned at ` +
            `${pinned.amountMinor} kobo (recorded by ${pinned.recordedBy}` +
            `${pinned.recordedAt ? ` at ${pinned.recordedAt}` : ""}). Nothing was written.`,
        };
      }

      /*
       * A starting point pinned against a different environment — typically a sandbox validation
       * period, or a row predating environment attribution. Reported, never resolved here: the journal
       * already carries that entry, so adding a production one would debit the float twice for one
       * starting point.
       */
      return {
        ...base,
        status: "CONFLICTING",
        openingMinor: pinned.amountMinor,
        environment: pinned.environment,
        reference: pinned.reference,
        reason:
          `${provider} already has an opening position of ${pinned.amountMinor} kobo pinned against ` +
          `the "${pinned.environment}" environment, but this deployment is "${environment}". No ` +
          "second position was captured: the journal has no environment dimension, so that entry " +
          `already debits asset:vas_prepaid and crediting equity:opening_balance again would double ` +
          "the float's starting point with nothing external to contradict it. A person must decide " +
          "whether the existing row describes this float — reversing it if it does not — before a " +
          "production position can be pinned.",
      };
    }

    const balanceMinor = Math.round(args.balanceMinor);
    if (balanceMinor < 0) {
      /*
       * A negative provider balance is possible (an overdrawn prepaid account) and is NOT an opening
       * position: the row would have to be a credit to the float, which is a liability, not an asset
       * starting point. Refused rather than clamped to zero, because clamping would silently discard a
       * real debt.
       */
      return {
        ...base,
        status: "BLOCKED",
        reason:
          `${provider} reports a NEGATIVE balance of ${balanceMinor} kobo. That is a debt to the ` +
          "provider, not an opening asset position, and it is not captured automatically — clamping " +
          "it to zero would discard a real liability. Finance must record it explicitly.",
      };
    }

    const result = await recordVasTopup({
      provider,
      amountMinor: balanceMinor,
      providerReference: reference,
      source: "OPENING_POSITION",
      /*
       * `occurred_at` is the capture instant, and that is the most defensible claim available: the
       * float was funded at some unknown set of earlier moments, and inventing a date for money whose
       * movement we cannot see would be a fabrication of exactly the kind this avoids. The opening
       * position enters the books when we first observed it, which is what `captured_at` records too.
       */
      occurredAt: capturedAt,
      capturedAt,
      recordedBy: "system:cutover",
      /*
       * The whole posture, not just the environment. `recordVasTopup` would otherwise resolve the
       * declaration and host from `process.env` while honouring the environment passed here, and the
       * row would claim to be live evidence while naming a sandbox host.
       */
      environment,
      declaredEnvironment: posture.declared,
      providerHost: posture.host,
      providerResponse: args.providerResponse ?? null,
      observedBalanceMinor: balanceMinor,
      note:
        `Opening position captured automatically from the provider's own reported balance at ` +
        `${posture.host ?? "the configured host"} during the ${environment} cutover. No operator ` +
        "figure and no derived amount.",
    });

    if (!result.ok) {
      return { ...base, status: "FAILED", environment, reference, reason: result.reason };
    }

    if (result.duplicate) {
      return {
        ...base,
        status: "ALREADY_PINNED",
        openingMinor: balanceMinor,
        environment,
        reference,
        reason:
          `The ${environment} opening position for ${provider} was already recorded under ` +
          `${reference}. Nothing was double-counted.`,
      };
    }

    /*
     * The sandbox-to-production transition, written to the security trail. This is the one event in
     * the system where a figure becomes financial evidence without a human entering it, so it is
     * logged as a discrete auditable act rather than only appearing as a row.
     */
    logSecurityEvent("vas_float_cutover_captured", {
      severity: "high",
      endpoint: "vas/openingPosition",
      details:
        `${provider} ${environment} opening position pinned at ${balanceMinor} kobo ` +
        `(${(balanceMinor / 100).toFixed(2)} NGN) from ${posture.host ?? "the configured host"}, ` +
        `reference ${reference}, journal ${result.journalRef}. Captured from the provider's own ` +
        "reported balance — not entered by an operator and not derived. From this point the float " +
        "reconciles as opening position + attested top-ups − provider-reported drawdown.",
    }).catch(() => {});

    console.log(
      `[VasCutover] ${provider} ${environment} opening position pinned at ${balanceMinor} kobo ` +
        `from ${posture.host}.`,
    );

    return {
      ...base,
      status: "CAPTURED",
      openingMinor: balanceMinor,
      environment,
      reference,
      reason:
        `${provider}'s ${environment} opening position is pinned at ${balanceMinor} kobo, captured ` +
        `from ${posture.host ?? "the configured host"} and evidenced by the stored provider reply.`,
    };
  } catch (e: any) {
    console.error(`[VasCutover] ${provider} opening capture failed: ${e?.message}`);
    return {
      ...base,
      status: "FAILED",
      environment,
      reference,
      reason: String(e?.message ?? e),
    };
  }
}
