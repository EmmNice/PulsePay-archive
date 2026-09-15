/**
 * The VTpass prepaid float: authoritative balance snapshots.
 * ═════════════════════════════════════════════════════════════════════════════
 * Idempotent, and registered NON-FATALLY in app.ts alongside the other findings tables. This holds
 * observations ABOUT money, not money.
 *
 * ## Why the balance has to be persisted at all
 *
 * VTpass is prepaid, and `vtpass.walletBalance()` is the ONLY call in this entire codebase that asks
 * a provider what OUR balance is. Until now its answer was used for one readiness warning and thrown
 * away — so the single authoritative figure in the whole VAS pipeline existed for the duration of one
 * HTTP response and was never comparable against anything.
 *
 * A reconciliation needs two observations to say anything. One snapshot tells you the balance; two
 * tell you the movement, and movement is what can be checked against our own recorded drawdown. So
 * every snapshot is kept, with the time it was taken.
 *
 * ## What is deliberately NOT stored here
 *
 * A derived or inferred balance. Every row is a figure VTpass returned, and `source` records which
 * call produced it. Nothing in this table is computed by us, because the moment a reconciliation
 * anchor is partly our own arithmetic it stops being an independent check.
 *
 * ## Top-ups: recorded by a person, never inferred by us
 *
 * `vas_provider_topup` is the other half of the movement. Until it existed, `asset:vas_prepaid` only
 * ever went DOWN — customers draw it down on every vend and the bank transfers that fund it were
 * invisible — so the account trended monotonically negative and the reconciliation could only report
 * an unexplained delta.
 *
 * The distinction that keeps this honest: a top-up row is an OPERATOR'S ATTESTATION, carrying who
 * recorded it, when the money actually moved, where it came from and the provider's own reference. It
 * is evidence a human is accountable for. What is still forbidden is US deriving the figure —
 * computing "the float must have been topped up by X because the numbers do not add up" would be a
 * balancing entry dressed as a fact, and it would destroy the only account that can be checked
 * against an external source.
 *
 * `OPENING_POSITION` is the one row that looks like an inference and is not. The float held money
 * before any of this existed, and that opening figure has to enter the books somehow. An operator
 * reads it from VTpass and attests to it, against `equity:opening_balance` — the same account and the
 * same reasoning the historical backfill uses for a balance it cannot source. It is labelled, it names
 * who declared it, and it is reported separately from real top-ups for the whole life of the account.
 */
import { sql } from "drizzle-orm";

import { db } from "./db";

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

  /*
   * Money INTO the provider float, with the provenance to defend every row.
   *
   * `occurred_at` and `recorded_at` are separate on purpose. A top-up is usually entered after the
   * fact, and a reconciliation that used the entry time would attribute the money to the wrong day —
   * which matters precisely when somebody is trying to explain a delta between two balance snapshots.
   *
   * `recorded_by` is NOT NULL. Every row here is somebody's attestation that real money moved, so an
   * unattributed one would be indistinguishable from the invented entry this table exists to avoid.
   */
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
  /*
   * Idempotency, in the database. The provider's reference is the natural key — a bank transfer has
   * one, and re-entering it must not double-count the float. Two operators reconciling the same
   * statement is the normal case, not the exception.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_ref_idx
     ON vas_provider_topup (provider, provider_reference)`,
  `CREATE INDEX IF NOT EXISTS vas_provider_topup_occurred_idx
     ON vas_provider_topup (provider, occurred_at DESC)`,
];

export async function runVasPrepaidMigration(): Promise<void> {
  for (const statement of VAS_PREPAID_DDL) {
    await db.execute(sql.raw(statement));
  }
  console.log("[Migrate] VAS provider balance snapshot + top-up tables ready");
}

/** Where a top-up came from. Decides which account the money is credited out of. */
export type VasTopupSource =
  | "MANUAL_BANK_TRANSFER"
  | "PROVIDER_CREDIT"
  | "OPENING_POSITION"
  | "ADJUSTMENT";

export interface VasTopupInput {
  provider: string;
  /** Exact kobo. Callers get this from `parseCustomerAmount`, never from their own parsing. */
  amountMinor: number;
  providerReference: string;
  source: VasTopupSource;
  /** When the money actually moved, not when it was typed in. */
  occurredAt: Date;
  recordedBy: string;
  note?: string | null;
  observedBalanceMinor?: number | null;
}

export type VasTopupResult =
  | { ok: true; id: number; journalRef: string; duplicate: false }
  | { ok: true; id: number; journalRef: string; duplicate: true }
  | { ok: false; reason: string };

/**
 * Record a top-up and journal it, so `asset:vas_prepaid` reflects money in as well as money out.
 *
 * ## The two accounts money can be credited out of, and why it is not one
 *
 * A real top-up is PulsePay's own funds leaving PulsePay's own bank: `cash:operating:bank`. That
 * account has no other feed yet, so it trends negative and is reported by
 * `ledgerVerify.unbackedAssetPositions` — which is the truthful statement that we do not journal the
 * operating account, rather than a number pretending otherwise.
 *
 * An `OPENING_POSITION` is credited to `equity:opening_balance` instead. It is not money moving; it is
 * an operator declaring what the float already held when recording began. Putting it in the same
 * account as real transfers would misstate both.
 *
 * ## Idempotency and failure
 *
 * The unique index on (provider, provider_reference) is the guarantee, not a check-then-insert: two
 * operators working the same bank statement is normal. A duplicate is reported as success with
 * `duplicate: true`, because the desired state is already true and an error would invite a retry that
 * cannot help.
 *
 * The journal posting uses a deterministic ref derived from the same natural key, so the row and the
 * ledger entry cannot diverge, and a re-run posts nothing.
 */
export async function recordVasTopup(input: VasTopupInput): Promise<VasTopupResult> {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    return { ok: false, reason: "amount must be a positive whole number of kobo" };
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

  try {
    const inserted: any = await db.execute(sql`
      INSERT INTO vas_provider_topup
        (provider, amount_minor, provider_reference, source, occurred_at, recorded_by, note,
         observed_balance_minor, journal_ref)
      VALUES (${input.provider}, ${input.amountMinor}::bigint, ${reference}, ${input.source},
              ${input.occurredAt.toISOString()}::timestamptz, ${input.recordedBy},
              ${input.note ?? null},
              ${input.observedBalanceMinor ?? null}, ${journalRef})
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

    /*
     * Posted AFTER the row is committed rather than inside it, and deliberately.
     *
     * `postPlatformPair` is idempotent on the ref, so a failure here leaves the attestation recorded
     * and the journal short — which the reconciliation reports as a disagreement and a later pass can
     * close. The opposite ordering would risk a journal entry with no attestation behind it, which is
     * the one shape this whole table exists to prevent.
     */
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
      },
    });

    return { ok: true, id: Number(rows[0]!.id), journalRef, duplicate: false };
  } catch (e: any) {
    console.error(`[VasPrepaid] could not record top-up ${reference}: ${e?.message}`);
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

/**
 * Record a balance the provider reported. Returns false if it could not be stored.
 *
 * Never throws: a missing snapshot degrades the reconciliation to "no anchor available", which it
 * reports honestly, and that is strictly better than failing whatever called this.
 */
export async function recordProviderBalance(args: {
  provider: string;
  balanceMinor: number;
  source: string;
}): Promise<boolean> {
  if (!Number.isFinite(args.balanceMinor)) return false;
  try {
    await db.execute(sql`
      INSERT INTO vas_provider_balance_snapshot (provider, balance_minor, source)
      VALUES (${args.provider}, ${Math.round(args.balanceMinor)}::bigint, ${args.source})
    `);
    return true;
  } catch (e: any) {
    console.error(`[VasPrepaid] could not record ${args.provider} balance: ${e?.message}`);
    return false;
  }
}
