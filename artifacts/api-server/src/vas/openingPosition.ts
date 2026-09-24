import { sql } from "drizzle-orm";

import { db } from "../db";
import { recordVasTopup } from "../migrate_vas_prepaid";
import { logSecurityEvent } from "../securityTelemetry";
import {
  openingCaptureEligibility,
  type CutoverPosture,
  type EvidenceEnvironment,
} from "./providerCutover";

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
  openingMinor: number | null;
  environment: EvidenceEnvironment | null;
  reference: string | null;
  reason: string;
}

export function openingPositionReference(
  provider: string,
  environment: EvidenceEnvironment,
): string {
  return `OPENING:${provider}:${environment}`;
}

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

  if (!eligibility.eligible) {
    return { ...base, status: "BLOCKED", reason: eligibility.reason };
  }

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
      occurredAt: capturedAt,
      capturedAt,
      recordedBy: "system:cutover",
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
