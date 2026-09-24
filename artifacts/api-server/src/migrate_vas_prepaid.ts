import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { db } from "./db";
import { cutoverPosture, type EvidenceEnvironment } from "./vas/providerCutover";

export const VAS_PREPAID_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS vas_provider_balance_snapshot (
     id           serial PRIMARY KEY,
     provider     text NOT NULL,
     balance_minor bigint NOT NULL,
     source       text NOT NULL,
     taken_at     timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS vas_provider_balance_snapshot_idx
     ON vas_provider_balance_snapshot (provider, taken_at DESC)`,

  `CREATE TABLE IF NOT EXISTS vas_provider_topup (
     id                 serial PRIMARY KEY,
     provider           text NOT NULL,
     amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
     provider_reference text NOT NULL,
     source             text NOT NULL CHECK (source IN
                          ('MANUAL_BANK_TRANSFER','PROVIDER_CREDIT','OPENING_POSITION','ADJUSTMENT')),
     occurred_at        timestamptz NOT NULL,
     recorded_at        timestamptz NOT NULL DEFAULT now(),
     recorded_by        text NOT NULL,
     note               text,
     /** The float balance the operator observed just after it landed, when they recorded one. */
     observed_balance_minor bigint,
     /** The journal transaction this produced, so the row and the entry are mutually traceable. */
     journal_ref        text
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_ref_idx
     ON vas_provider_topup (provider, provider_reference)`,
  `CREATE INDEX IF NOT EXISTS vas_provider_topup_occurred_idx
     ON vas_provider_topup (provider, occurred_at DESC)`,

  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'unknown'`,
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS declared_environment text`,
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS provider_host text`,
  `CREATE INDEX IF NOT EXISTS vas_provider_balance_snapshot_env_idx
     ON vas_provider_balance_snapshot (provider, environment, taken_at DESC)`,

  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'unknown'`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS declared_environment text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS provider_host text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS provider_response jsonb`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS evidence_digest text`,
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS captured_at timestamptz`,

  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_opening_idx
     ON vas_provider_topup (provider, environment)
     WHERE source = 'OPENING_POSITION'`,

  `ALTER TABLE vas_provider_topup
     DROP CONSTRAINT IF EXISTS vas_provider_topup_amount_minor_check`,
  `ALTER TABLE vas_provider_topup
     DROP CONSTRAINT IF EXISTS vas_provider_topup_amount_check`,
  `ALTER TABLE vas_provider_topup
     ADD CONSTRAINT vas_provider_topup_amount_check
     CHECK (amount_minor > 0 OR (amount_minor = 0 AND source = 'OPENING_POSITION'))`,
];

export async function runVasPrepaidMigration(): Promise<void> {
  for (const statement of VAS_PREPAID_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] VAS provider balance snapshot + top-up tables ready");
}

function violatedConstraint(error: unknown): string | null {
  let current: any = error;
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (String(current.code ?? "") === "23505" && current.constraint) {
      return String(current.constraint);
    }
    current = current.cause;
  }
  return null;
}

export type VasTopupSource =
  | "MANUAL_BANK_TRANSFER"
  | "PROVIDER_CREDIT"
  | "OPENING_POSITION"
  | "ADJUSTMENT";

export interface VasTopupInput {
  provider: string;
  amountMinor: number;
  providerReference: string;
  source: VasTopupSource;
  occurredAt: Date;
  recordedBy: string;
  note?: string | null;
  observedBalanceMinor?: number | null;
  providerResponse?: unknown;
  capturedAt?: Date | null;
  environment?: EvidenceEnvironment;
  declaredEnvironment?: string;
  providerHost?: string | null;
}

export type VasTopupResult =
  | { ok: true; id: number; journalRef: string; duplicate: false }
  | { ok: true; id: number; journalRef: string; duplicate: true }
  | { ok: false; reason: string };

export async function recordVasTopup(input: VasTopupInput): Promise<VasTopupResult> {
  const zeroAllowed = input.source === "OPENING_POSITION";
  if (
    !Number.isInteger(input.amountMinor) ||
    input.amountMinor < 0 ||
    (input.amountMinor === 0 && !zeroAllowed)
  ) {
    return {
      ok: false,
      reason: zeroAllowed
        ? "amount must be a whole number of kobo, zero or more"
        : "amount must be a positive whole number of kobo",
    };
  }
  const reference = String(input.providerReference ?? "").trim();
  if (!reference) return { ok: false, reason: "a provider reference is required" };
  if (!String(input.recordedBy ?? "").trim()) {
    return { ok: false, reason: "recordedBy is required — every top-up is somebody's attestation" };
  }
  if (!(input.occurredAt instanceof Date) || Number.isNaN(input.occurredAt.getTime())) {
    return { ok: false, reason: "occurredAt must be a valid date" };
  }

  const journalRef = `vas:topup:${input.provider}:${reference}`;

  const posture = cutoverPosture(input.provider);
  const environment: EvidenceEnvironment = input.environment ?? posture.effective;
  const declaredEnvironment = input.declaredEnvironment ?? posture.declared;
  const providerHost = input.providerHost !== undefined ? input.providerHost : posture.host;
  const responseJson =
    input.providerResponse === undefined || input.providerResponse === null
      ? null
      : JSON.stringify(input.providerResponse);
  const evidenceDigest = responseJson
    ? createHash("sha256").update(responseJson).digest("hex")
    : null;

  try {
    const inserted: any = await db.execute(sql`
      INSERT INTO vas_provider_topup
        (provider, amount_minor, provider_reference, source, occurred_at, recorded_by, note,
         observed_balance_minor, journal_ref, environment, declared_environment, provider_host,
         provider_response, evidence_digest, captured_at)
      VALUES (${input.provider}, ${input.amountMinor}::bigint, ${reference}, ${input.source},
              ${input.occurredAt.toISOString()}::timestamptz, ${input.recordedBy},
              ${input.note ?? null},
              ${input.observedBalanceMinor ?? null}, ${journalRef},
              ${environment}, ${declaredEnvironment}, ${providerHost},
              ${responseJson}::jsonb, ${evidenceDigest},
              ${input.capturedAt ? input.capturedAt.toISOString() : null}::timestamptz)
      ON CONFLICT (provider, provider_reference) DO NOTHING
      RETURNING id
    `);
    const rows = (inserted?.rows ?? inserted) as Array<{ id: number }>;

    if (!rows || rows.length === 0) {
      const existing: any = await db.execute(sql`
        SELECT id FROM vas_provider_topup
         WHERE provider = ${input.provider} AND provider_reference = ${reference}
      `);
      const found = ((existing?.rows ?? existing) as Array<{ id: number }>)[0];
      if (!found) return { ok: false, reason: "top-up could not be stored" };
      return { ok: true, id: Number(found.id), journalRef, duplicate: true };
    }

    if (input.amountMinor === 0) {
      return { ok: true, id: Number(rows[0]!.id), journalRef, duplicate: false };
    }

    const { postPlatformPair } = await import("./ledgerPost.js");
    await postPlatformPair({
      ref: journalRef,
      kind: input.source === "OPENING_POSITION" ? "vas_opening_position" : "vas_topup",
      debitCode: "asset:vas_prepaid",
      creditCode:
        input.source === "OPENING_POSITION" ? "equity:opening_balance" : "cash:operating:bank",
      amountMinor: input.amountMinor,
      sourceTable: "vas_provider_topup",
      sourceId: String(rows[0]!.id),
      metadata: {
        provider: input.provider,
        source: input.source,
        provider_reference: reference,
        recorded_by: input.recordedBy,
        occurred_at: input.occurredAt.toISOString(),
        environment,
        declared_environment: declaredEnvironment,
        provider_host: providerHost,
        evidence_digest: evidenceDigest,
      },
    });

    return { ok: true, id: Number(rows[0]!.id), journalRef, duplicate: false };
  } catch (e: any) {
    const message = String(e?.message ?? e);
    if (violatedConstraint(e) === "vas_provider_topup_opening_idx") {
      return {
        ok: false,
        reason:
          `An opening position already exists for ${input.provider} in the ${environment} ` +
          "environment. A float has exactly one starting point, and recording a second under a new " +
          "reference would double its declared opening balance against equity:opening_balance, where " +
          "no external statement would contradict it. Correct the existing row instead.",
      };
    }
    console.error(`[VasPrepaid] could not record top-up ${reference}: ${message}`);
    return { ok: false, reason: message };
  }
}

export async function recordProviderBalance(args: {
  provider: string;
  balanceMinor: number;
  source: string;
  environment?: EvidenceEnvironment;
}): Promise<{ ok: boolean; environment: EvidenceEnvironment; id: number | null }> {
  if (!Number.isFinite(args.balanceMinor)) {
    return { ok: false, environment: "unknown", id: null };
  }

  const posture = cutoverPosture(args.provider);
  const environment: EvidenceEnvironment = args.environment ?? posture.effective;

  try {
    const result: any = await db.execute(sql`
      INSERT INTO vas_provider_balance_snapshot
        (provider, balance_minor, source, environment, declared_environment, provider_host)
      VALUES (${args.provider}, ${Math.round(args.balanceMinor)}::bigint, ${args.source},
              ${environment}, ${posture.declared}, ${posture.host})
      RETURNING id
    `);
    const rows = (result?.rows ?? result) as Array<{ id: number }>;
    return { ok: true, environment, id: rows?.[0] ? Number(rows[0].id) : null };
  } catch (e: any) {
    console.error(`[VasPrepaid] could not record ${args.provider} balance: ${e?.message}`);
    return { ok: false, environment, id: null };
  }
}
