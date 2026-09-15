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

  /*
   * ── ENVIRONMENT PROVENANCE ────────────────────────────────────────────────────────────────────
   *
   * Added because the tables above recorded WHAT a balance was and WHEN, but not WHICH SYSTEM
   * answered. Without that, a sandbox balance and a production balance are the same row shape, and a
   * deployment that spent its validation period against `sandbox.vtpass.com` would leave rows that a
   * later production reconciliation would happily anchor on. That is the exact failure mode of
   * treating test data as financial evidence, and no amount of care at the call site fixes it once
   * the rows are indistinguishable.
   *
   * `environment` is the EFFECTIVE environment: `live` only when the deployment declares
   * `PROVIDER_ENV=live` AND the host it actually called is the live host. Anything else is
   * `sandbox`, or `unknown` when it cannot be established.
   *
   * ## Why the default is `unknown` and not `sandbox`
   *
   * Rows written before this column existed have no recorded environment. Defaulting them to
   * `sandbox` would be an assertion about money we cannot support — those rows may well be
   * production. `unknown` is the truthful value, and it is treated as NOT production evidence, so an
   * unlabelled row can never anchor a production reconciliation while still remaining visible.
   */
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'unknown'`,
  /** What `PROVIDER_ENV` claimed, kept separate so a declaration/host contradiction stays visible. */
  `ALTER TABLE vas_provider_balance_snapshot
     ADD COLUMN IF NOT EXISTS declared_environment text`,
  /** The host that actually answered. The evidence behind the `environment` verdict. */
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
  /*
   * The provider's own reply, stored verbatim. For an automatically captured opening position this IS
   * the evidence — there is no bank reference and no operator attestation behind it, so the raw
   * response is what makes the figure defensible later. Kept as jsonb rather than text so it stays
   * queryable, and it is never the source of a recomputed amount.
   */
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS provider_response jsonb`,
  /** A digest of that response, so tampering with a stored figure is detectable. */
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS evidence_digest text`,
  /*
   * When the figure was READ from the provider, as distinct from `occurred_at` (when the money moved)
   * and `recorded_at` (when the row was written). An opening position has all three, and they are
   * genuinely different instants: the float was funded before we looked, we looked at capture time,
   * and the row landed a moment later.
   */
  `ALTER TABLE vas_provider_topup
     ADD COLUMN IF NOT EXISTS captured_at timestamptz`,

  /*
   * ONE opening position per provider per environment, enforced by the database.
   *
   * The unique index on (provider, provider_reference) already stops the same reference being entered
   * twice, but it would happily accept two opening positions under two different references — and an
   * opening position is the one row where that is catastrophic rather than merely untidy: it would
   * double the float's declared starting point, and because the figure is credited to
   * `equity:opening_balance` there is no external statement that would contradict it.
   *
   * A partial unique index is the right shape because the constraint applies to exactly one value of
   * `source` and must not restrict real top-ups, which legitimately recur.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS vas_provider_topup_opening_idx
     ON vas_provider_topup (provider, environment)
     WHERE source = 'OPENING_POSITION'`,

  /*
   * ── A ZERO OPENING POSITION IS A REAL STATEMENT ────────────────────────────────────────────────
   *
   * The original CHECK was `amount_minor > 0`, which is right for a top-up: money that did not move is
   * not a top-up. It is WRONG for an opening position, and the difference matters at exactly the
   * moment this code runs.
   *
   * If the production float is empty when the cutover happens, the honest opening position is zero —
   * and recording it PINS that fact. Without a pinned zero, the capture stays eligible, and the next
   * sweep after somebody funds the float would capture that funding as the "opening position": a real
   * top-up, credited to `equity:opening_balance` instead of the operating account, permanently
   * misattributed and invisible to the top-up attestation trail.
   *
   * So zero is permitted for `OPENING_POSITION` alone. Dropped-then-added rather than created inline,
   * because the constraint already exists in deployed databases; `DROP CONSTRAINT IF EXISTS`
   * immediately before the `ADD` is what keeps the pair idempotent across re-runs.
   */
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

/**
 * The name of the unique constraint a query violated, or null if that is not what went wrong.
 *
 * Walks the error CHAIN rather than reading `e.message`, because drizzle wraps the driver error: the
 * outer message is a generic "Failed query: …" with the SQL and parameters, and the PostgreSQL fields
 * that actually identify the constraint — `code` 23505 and `constraint` — survive only on the cause.
 * Matching on the outer message text would therefore never fire, which is precisely the failure this
 * function was written in response to.
 *
 * Depth-limited so a self-referencing cause cannot spin.
 */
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
  /**
   * The provider's own reply, when the figure came from one. Stored verbatim and digested.
   *
   * For an automatically captured opening position this is the ONLY evidence — there is no bank
   * reference and no human attestation behind it — so it is what makes the figure defensible later.
   * Omitted for a manual entry, where the attestation and the provider reference are the evidence.
   */
  providerResponse?: unknown;
  /** When the figure was READ from the provider, as distinct from when the money moved. */
  capturedAt?: Date | null;
  /**
   * Which system the figure describes. Resolved from the deployment's cutover posture when omitted,
   * which is what makes every row environment-attributed without each call site remembering to do it.
   */
  environment?: EvidenceEnvironment;
  /**
   * The rest of the posture, supplied together with `environment` or not at all.
   *
   * These exist because a caller that resolved its posture from an INJECTED environment — the cutover
   * does, so it can be tested — would otherwise get `environment` from its own resolution and
   * `declared_environment`/`provider_host` from `process.env`. The row would then claim to be live
   * evidence while naming a sandbox host: internally contradictory provenance, which is worse than
   * none, because it looks complete.
   */
  declaredEnvironment?: string;
  providerHost?: string | null;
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
  /*
   * Zero is permitted for an opening position and nothing else — see the CHECK in the DDL. An empty
   * float at cutover is a fact worth pinning; a zero-kobo "top-up" is not a movement.
   */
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

  /*
   * Environment provenance, stamped here rather than at each call site. A row that reaches this
   * function without an environment gets the deployment's resolved posture — never a default of
   * `live`, and never a default that would make a sandbox figure look like production evidence.
   */
  const posture = cutoverPosture(input.provider);
  const environment: EvidenceEnvironment = input.environment ?? posture.effective;
  /*
   * Taken from the caller when it supplied them, so a row's environment, declaration and host always
   * describe the SAME resolution. Falling back to this process's posture for the other two fields
   * while honouring an injected `environment` would produce a row that claims to be live evidence
   * from a sandbox host.
   */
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

    /*
     * Posted AFTER the row is committed rather than inside it, and deliberately.
     *
     * `postPlatformPair` is idempotent on the ref, so a failure here leaves the attestation recorded
     * and the journal short — which the reconciliation reports as a disagreement and a later pass can
     * close. The opposite ordering would risk a journal entry with no attestation behind it, which is
     * the one shape this whole table exists to prevent.
     */
    /*
     * A zero opening position is recorded as the anchor but NOT journalled: `DR 0 / CR 0` moves
     * nothing, and the journal's position for an empty float is already zero. The row exists to pin
     * the fact, so a later increase is treated as a top-up needing attestation rather than being
     * captured as a second "opening" balance.
     */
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
    /*
     * The partial unique index on (provider, environment) WHERE source = 'OPENING_POSITION' is a
     * SEPARATE constraint from the one the ON CONFLICT clause names, so a second opening position
     * entered under a different reference arrives here as a raw unique violation rather than as a
     * quiet no-op. Translated into the reason it actually is: a float has one starting point, and the
     * database is refusing to let it have two.
     */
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
  /** Overrides the resolved posture. Tests use it; production never needs to. */
  environment?: EvidenceEnvironment;
}): Promise<{ ok: boolean; environment: EvidenceEnvironment; id: number | null }> {
  if (!Number.isFinite(args.balanceMinor)) {
    return { ok: false, environment: "unknown", id: null };
  }

  /*
   * Every snapshot carries which system answered it. Without this a balance read from
   * `sandbox.vtpass.com` and one read from `vtpass.com` are the same row, and a production
   * reconciliation would anchor on whichever was most recent.
   */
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
