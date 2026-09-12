/**
 * A card charge is refunded back onto the CARD (at the issuer), exactly once.
 *
 * These prove the money-safety properties of `refundCardTransactionToCard` against a real
 * Postgres transaction (PGlite), with the issuer adapter mocked:
 *   - it instructs the issuer to fund the card, and records a CREDIT carrying the issuer's
 *     transaction id (so the funding webhook dedupes);
 *   - two racing refunds (or a double-click) credit the card once;
 *   - if the issuer does not confirm, NOTHING is recorded and the charge is left refundable;
 *   - if the issuer says SETTLED but names no transaction id, the refund still FAILS and the card
 *     balance is untouched — and the provider's evidence is kept, as a PENDING observation plus a
 *     CARD_REFUND reconciliation row, so the settlement is not invisible;
 *   - a terminated card cannot be refunded to (there is nowhere to receive it);
 *   - only a real DEBIT/FEE can be refunded.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

// The issuer adapter is mocked so we control settlement without a network call.
const fundCardAtIssuer = vi.fn();
vi.mock("../../card_provider_adapter", () => ({
  fundCardAtIssuer: (...args: any[]) => fundCardAtIssuer(...args),
}));

const cardRefund = await import("../cardRefund");
const { fundingProviderIdentity, observeFundingTransaction } = await import(
  "../fundingTransactionIdentity"
);
/*
 * The customer-facing label is asserted against the rows this module actually writes, rather than
 * against a hand-built object: the whole defect was that the row's TYPE said funding and the label
 * was derived from it, so a fixture agreeing with the label would have proved nothing.
 */
const { customerCardOperationLabel } = await import("../transactionActivity");
const { MANUAL_REVIEW_STATUS, SWEEPABLE_STATUSES } = await import("../fundingReconciler");

const USER = "u1";
const CARD = "card_swerv_1";
const ADMIN_A = "admin-a";
const ADMIN_B = "admin-b";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      card_id text NOT NULL UNIQUE,
      user_id varchar NOT NULL,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      status text NOT NULL DEFAULT 'active',
      provider text
    );
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      amount numeric(10,4) NOT NULL,
      currency text NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS',
      description text,
      provider_ref text,
      provider_name text, provider_transaction_id text, provider_reference text, provider_event_type text,
      merchant_name text, merchant_key text, merchant_mcc text, merchant_mid text,
      merchant_city text, merchant_country text,
      provider_category text, is_recurring boolean NOT NULL DEFAULT FALSE, recurring_reason text,
      source_amount_ngn numeric(14,2), fx_rate numeric(14,4), fx_base_rate numeric(14,4),
      fx_markup_rate numeric(10,6), fx_spread_ngn numeric(14,2),
      funding_settled_at timestamp, funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      reversed_at timestamp, reversed_by text,
      created_at timestamp DEFAULT now()
    );
    /*
     * The reconciliation queue, because the settled-without-id branch now writes its evidence
     * here in the same transaction as the ledger observation. Mirrors the shape in
     * lib/db/src/schema/schema.ts: amount_ngn is NULLABLE (a card refund has no naira leg) and
     * operation_kind defaults to CUSTOMER_FUNDING so a refund row has to say what it is.
     */
    CREATE TABLE card_funding_reconciliation (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      provider text,
      operation_kind text NOT NULL DEFAULT 'CUSTOMER_FUNDING',
      amount numeric(14,4) NOT NULL,
      currency text NOT NULL,
      amount_ngn numeric(14,2),
      wallet_transaction_id integer,
      observation_card_transaction_id integer,
      source_card_transaction_id integer,
      requested_by varchar,
      pending_fx_spread_ngn numeric(14,2),
      provider_transaction_id text,
      provider_reference text,
      provider_status_at_call text,
      reason_at_call text,
      status text NOT NULL DEFAULT 'PENDING',
      provider_verdict text,
      verdict_reason text,
      attempts integer NOT NULL DEFAULT 0,
      next_attempt_at timestamp NOT NULL DEFAULT now(),
      last_checked_at timestamp,
      last_error text,
      sla_breached_at timestamp,
      security_event_id integer,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now(),
      resolved_at timestamp,
      resolved_by varchar,
      resolution_note text
    );
    /*
     * One row per issuer transaction id, partial so the several rows that legitimately have none
     * can coexist — which is the whole case under test here.
     */
    CREATE UNIQUE INDEX card_funding_recon_provider_txn_idx
      ON card_funding_reconciliation (provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;
    /* The critical alert on the evidence-write failure path lands here. */
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text NOT NULL,
      severity text NOT NULL,
      user_id varchar,
      ip_address text,
      endpoint text,
      details text,
      created_at timestamp DEFAULT now(),
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text
    );
    CREATE UNIQUE INDEX card_transactions_funding_provider_txn_idx
      ON card_transactions (card_id, (COALESCE(provider_transaction_id, provider_ref)))
      WHERE
        (provider_event_type = 'FUNDING' AND provider_transaction_id IS NOT NULL)
        OR (
          provider_event_type IS NULL
          AND provider_name IS NULL
          AND provider_transaction_id IS NULL
          AND provider_ref IS NOT NULL
          AND (
            source_amount_ngn IS NOT NULL
            OR description LIKE 'Refund of tx #% to card:%'
          )
          AND type = 'CREDIT'
        );
  `);
});

let debitId: number;

beforeEach(async () => {
  fundCardAtIssuer.mockReset();
  fundCardAtIssuer.mockResolvedValue({
    card: {},
    providerTransactionId: "swerv_txn_1",
    providerReference: "ref_1",
    providerStatus: "COMPLETED",
  });
  await client.exec(`
    DELETE FROM card_transactions; DELETE FROM virtual_cards;
    DELETE FROM card_funding_reconciliation; DELETE FROM security_events;
    INSERT INTO virtual_cards (card_id, user_id, balance, status, provider)
      VALUES ('${CARD}', '${USER}', '0.00', 'active', 'swerv');
  `);
  const row: any = await client.query(`
    INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, description)
      VALUES ('${CARD}', '${USER}', '10.0000', 'USD', 'DEBIT', 'SUCCESS', 'Merchant charge')
      RETURNING id
  `);
  debitId = row.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function cardBalance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM virtual_cards WHERE card_id = '${CARD}'`);
  return parseFloat(r.rows[0].balance);
}
async function creditRows(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT id, amount, currency, status, provider_ref, provider_name, provider_transaction_id,
            provider_reference, provider_event_type, provider_category, funding_settled_at,
            funding_balance_applied_at, description
       FROM card_transactions WHERE type = 'CREDIT' AND card_id = '${CARD}'`,
  );
  return r.rows;
}

/** The label a customer would see for a persisted row, resolved exactly as the route resolves it. */
function customerLabel(row: any): string | null {
  return customerCardOperationLabel({
    providerName: row.provider_name,
    providerTransactionId: row.provider_transaction_id,
    providerReference: row.provider_reference,
    providerEventType: row.provider_event_type,
    providerRef: row.provider_ref,
    providerCategory: row.provider_category,
    description: row.description,
  });
}
async function reconciliationRows(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT id, card_id, user_id, provider, operation_kind, amount, currency, amount_ngn,
            wallet_transaction_id, observation_card_transaction_id, source_card_transaction_id,
            requested_by, pending_fx_spread_ngn, provider_transaction_id, provider_reference,
            provider_status_at_call, reason_at_call, status
       FROM card_funding_reconciliation ORDER BY id`,
  );
  return r.rows;
}

describe("refund to card via the issuer", () => {
  it("funds the card at the issuer and records a CREDIT carrying the issuer's transaction id", async () => {
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "duplicate charge" });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected success");

    // The issuer was instructed to credit THIS card, in the card's own currency.
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(fundCardAtIssuer).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: CARD, amount: 10, currency: "USD", issuedBy: "swerv" }),
    );

    // Balance reflected, and the CREDIT carries the issuer's id so the webhook dedupes.
    expect(await cardBalance()).toBe(10);
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].provider_ref).toBe("swerv_txn_1");
    expect(credits[0].provider_name).toBe("swerv");
    expect(credits[0].provider_transaction_id).toBe("swerv_txn_1");
    expect(credits[0].provider_reference).toBe("ref_1");
    expect(credits[0].provider_event_type).toBe("FUNDING");
    expect(credits[0].funding_balance_applied_at).toBeTruthy();
    expect(credits[0].currency).toBe("USD");

    /*
     * The event type is FUNDING — it is the webhook channel and the uniqueness discriminator, and it
     * must stay that way — but the OPERATION is a refund, and that is what the customer is told. A
     * refund of a charge shown as a top-up says the customer paid money in that they did not.
     */
    expect(credits[0].provider_category).toBe("CARD_REFUND");
    expect(customerLabel(credits[0])).toBe("Refund to card");
    expect(customerLabel(credits[0])).not.toBe("Card Top-Up");

    // The later no-snapshot funding webhook observes the same typed row and cannot credit again.
    const replay = await testDb.transaction((dtx) =>
      observeFundingTransaction(
        dtx,
        fundingProviderIdentity({
          providerName: "swerv",
          providerTransactionId: "swerv_txn_1",
          providerReference: "ref_1",
        }),
        {
          cardId: CARD,
          userId: USER,
          amount: "10.0000",
          currency: "USD",
          type: "CREDIT",
          status: "SUCCESS",
          description: "Funding webhook",
          providerRef: "swerv_txn_1",
          providerCategory: "FUNDING",
        },
      ),
    );
    expect(replay.balanceApplicationClaimed).toBe(false);
    expect(await cardBalance()).toBe(10);
    const afterWebhook = await creditRows();
    expect(afterWebhook).toHaveLength(1);
    /*
     * And the issuer's own funding webhook, which carries the generic channel category, does not turn
     * the refund back into a top-up. The specific operation kind wins over the generic one.
     */
    expect(afterWebhook[0].provider_category).toBe("CARD_REFUND");
    expect(customerLabel(afterWebhook[0])).toBe("Refund to card");
  });

  it("adopts a proven historical card-refund credit without applying it again", async () => {
    await client.exec(`
      UPDATE virtual_cards SET balance = '10.00' WHERE card_id = '${CARD}';
      INSERT INTO card_transactions (
        card_id, user_id, amount, currency, type, status, description, provider_ref
      ) VALUES (
        '${CARD}', '${USER}', '10.0000', 'USD', 'CREDIT', 'SUCCESS',
        'Refund of tx #${debitId} to card: historical refund', 'txn_historical_refund'
      );
    `);

    const observed = await testDb.transaction((dtx) =>
      observeFundingTransaction(
        dtx,
        fundingProviderIdentity({
          providerName: "swerv",
          providerTransactionId: "txn_historical_refund",
          providerReference: "ref_historical_refund",
        }),
        {
          cardId: CARD,
          userId: USER,
          amount: "10.0000",
          currency: "USD",
          type: "CREDIT",
          status: "SUCCESS",
          description: "Funding webhook",
          providerRef: "txn_historical_refund",
          providerCategory: "FUNDING",
        },
      ),
    );

    expect(observed.legacyRouteMatch).toBe(true);
    expect(observed.balanceApplicationClaimed).toBe(false);
    expect(await cardBalance()).toBe(10);
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].provider_transaction_id).toBe("txn_historical_refund");
    expect(credits[0].funding_balance_applied_at).toBeTruthy();
  });

  it("credits the card exactly once when two admins race the same refund", async () => {
    const [a, b] = await Promise.all([
      cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "dupe" }),
      cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_B, reason: "dupe" }),
    ]);
    const ok = [a, b].filter((r) => r.ok);
    const failed = [a, b].filter((r) => !r.ok);
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as any).failure.code).toBe("ALREADY_REVERSED");
    // The issuer was called once, and the card credited once.
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(await cardBalance()).toBe(10);
    expect(await creditRows()).toHaveLength(1);
  });

  /*
   * A SETTLED response with no transaction id: still a failure, and now with evidence.
   *
   * This used to assert that nothing at all was written — zero credit rows, zero anything — which
   * pinned the defect rather than the safety property. The safety property is that no IDENTITY is
   * invented and no balance is applied. Discarding the issuer's own reference and status was not
   * part of it: it left `reversed_at` on the source charge as the only durable trace of a credit
   * the issuer said it had made, and told an operator to reconcile by hand with nothing to
   * reconcile against.
   *
   * So the assertions changed deliberately, and what they now require is stricter, not looser:
   * the failure code, the untouched balance, the retained claim and the un-retried issuer are all
   * still asserted, PLUS the observation must be PENDING with a null transaction id and no
   * balance application, and the reconciliation row must say which charge is being held and who
   * asked for it.
   */
  it("keeps the provider evidence, fails closed, and holds the claim when settlement has no transaction id", async () => {
    fundCardAtIssuer.mockResolvedValueOnce({
      card: {},
      providerTransactionId: null,
      providerReference: "ref_evidence_only",
      providerStatus: "COMPLETED",
    });

    const result = await cardRefund.refundCardTransactionToCard({
      txId: debitId,
      adminId: ADMIN_A,
      reason: "missing id",
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.failure.code).toBe("PROVIDER_ID_MISSING");

    // The money side is unchanged: no relative balance may be applied without an exact id.
    expect(await cardBalance()).toBe(0);

    // The observation exists, and is visibly UNSETTLED rather than a settlement.
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].status).toBe("PENDING");
    expect(credits[0].provider_transaction_id).toBeNull();
    expect(credits[0].provider_reference).toBe("ref_evidence_only");
    expect(credits[0].provider_ref).toBe("ref_evidence_only");
    expect(credits[0].provider_name).toBe("swerv");
    expect(credits[0].provider_event_type).toBe("FUNDING");
    expect(credits[0].funding_settled_at).toBeNull();
    expect(credits[0].funding_balance_applied_at).toBeNull();
    expect(credits[0].description).toBe(`Refund of tx #${debitId} to card: missing id`);
    // The unidentified refund is labelled as a refund too — both paths, not just the identified one.
    expect(credits[0].provider_category).toBe("CARD_REFUND");
    expect(customerLabel(credits[0])).toBe("Refund to card");
    expect(customerLabel(credits[0])).not.toBe("Card Top-Up");

    // And the durable reconciliation record carries the whole receipt.
    const rows = await reconciliationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      card_id: CARD,
      user_id: USER,
      provider: "swerv",
      // Never swept as a customer funding: nobody paid naira for this and nobody is waiting.
      operation_kind: "CARD_REFUND",
      currency: "USD",
      // No naira leg at all, so nothing is invented for one.
      amount_ngn: null,
      wallet_transaction_id: null,
      pending_fx_spread_ngn: null,
      observation_card_transaction_id: credits[0].id,
      source_card_transaction_id: debitId,
      requested_by: ADMIN_A,
      // Reference and status are kept as EVIDENCE; neither is an identity.
      provider_transaction_id: null,
      provider_reference: "ref_evidence_only",
      provider_status_at_call: "COMPLETED",
      /*
       * MANUAL_REVIEW, not PENDING — and this assertion changed deliberately.
       *
       * PENDING is a SWEEPABLE status. Excluding refunds by `operation_kind` is only true of the
       * deployed sweep, and during a rolling deploy the previous one is still serving: it selects
       * `status IN ('PENDING','NEEDS_REVIEW')`, has no kind predicate, and this row falls due sixty
       * seconds after it is written. That old instance could have settled it — pushing "your card has
       * been funded" for a refund the customer never asked for, with a null naira figure — or set
       * REFUND_REQUIRED against naira nobody debited. A status no sweep's IN list contains makes that
       * impossible for every release at once, instead of depending on the drain finishing first.
       */
      status: MANUAL_REVIEW_STATUS,
    });
    expect(SWEEPABLE_STATUSES as readonly string[]).not.toContain(rows[0].status);
    expect(parseFloat(rows[0].amount)).toBe(10);
    expect(rows[0].reason_at_call).toContain(`Admin refund of card transaction #${debitId}`);
    expect(rows[0].reason_at_call).toMatch(/must NOT be retried/);

    // The anti-retry claim is NOT released after the issuer said settled.
    const claim: any = await client.query(
      `SELECT reversed_at, reversed_by FROM card_transactions WHERE id = ${debitId}`,
    );
    expect(claim.rows[0].reversed_at).toBeTruthy();
    expect(claim.rows[0].reversed_by).toBe(ADMIN_A);
    const retry = await cardRefund.refundCardTransactionToCard({
      txId: debitId,
      adminId: ADMIN_B,
      reason: "must not retry issuer",
    });
    expect(retry).toMatchObject({ ok: false, failure: { code: "ALREADY_REVERSED" } });
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    // A retry adds no second row of either kind, and still moves no money.
    expect(await creditRows()).toHaveLength(1);
    expect(await reconciliationRows()).toHaveLength(1);
    expect(await cardBalance()).toBe(0);
  });

  /*
   * A failing queue insert must not take the observation down with it.
   *
   * ## What changed here, and why the assertion is stronger rather than looser
   *
   * This test used to require that the observation was GONE when the reconciliation insert failed —
   * one transaction, so the rollback discarded both, leaving the alert as the only record. That was
   * describing the bug. The queue row needs columns from `runCardReconciliationMigrations()`, which
   * `app.ts` deliberately catches and boots past, so on an instance where that migration had not run
   * every settled-without-id refund lost its ledger observation: the more valuable record, destroyed
   * by the more fragile one.
   *
   * The observation now commits FIRST, in its own transaction. It is safe alone — PENDING, no
   * transaction id, no balance claimed — so what this test now requires is everything it required
   * before (failure code, untouched balance, retained claim, full receipt in the alert) PLUS the
   * observation surviving.
   */
  it("keeps the committed observation, and still alerts, when the queue row cannot be written", async () => {
    fundCardAtIssuer.mockResolvedValueOnce({
      card: {},
      providerTransactionId: null,
      providerReference: "ref_evidence_only",
      providerStatus: "COMPLETED",
    });
    await client.exec(`ALTER TABLE card_funding_reconciliation RENAME TO card_funding_reconciliation_hidden`);
    let result: Awaited<ReturnType<typeof cardRefund.refundCardTransactionToCard>>;
    try {
      result = await cardRefund.refundCardTransactionToCard({
        txId: debitId,
        adminId: ADMIN_A,
        reason: "missing id",
      });
    } finally {
      await client.exec(`ALTER TABLE card_funding_reconciliation_hidden RENAME TO card_funding_reconciliation`);
    }

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected failure");
    expect(result.failure.code).toBe("PROVIDER_ID_MISSING");
    expect(await cardBalance()).toBe(0);

    /*
     * The observation SURVIVED the queue failure, and is still the thing it must be: an unsettled
     * observation that claims nothing. This is the record that used to be discarded.
     */
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].status).toBe("PENDING");
    expect(credits[0].provider_transaction_id).toBeNull();
    expect(credits[0].provider_reference).toBe("ref_evidence_only");
    expect(credits[0].funding_balance_applied_at).toBeNull();
    expect(credits[0].description).toBe(`Refund of tx #${debitId} to card: missing id`);
    expect(customerLabel(credits[0])).toBe("Refund to card");

    const events: any = await client.query(
      `SELECT type, severity, user_id, endpoint, details FROM security_events`,
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].severity).toBe("critical");
    expect(events.rows[0].user_id).toBe(USER);
    const details: string = events.rows[0].details;
    for (const fragment of [
      CARD,
      `#${debitId}`,
      ADMIN_A,
      "missing id",
      "swerv",
      "ref_evidence_only",
      "COMPLETED",
      "$10.00",
      "REMAINS CLAIMED",
      // Which write failed, and where the surviving observation is, so the alert is actionable.
      "could NOT be written",
      `card transaction #${credits[0].id}`,
    ]) {
      expect(details, `the alert must name ${fragment}`).toContain(fragment);
    }

    // The claim is still held, so nobody can retry the issuer.
    const claim: any = await client.query(
      `SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`,
    );
    expect(claim.rows[0].reversed_at).toBeTruthy();
  });

  /*
   * A queue insert that completes WITHOUT producing a row is the same failure as one that throws.
   *
   * `recordIndeterminateFunding` inserts with `onConflictDoNothing()`, so it can return null. The
   * refund caller used to ignore the result entirely, which meant a silently dropped record of a
   * settled-but-unidentified credit — the exact thing this branch exists to make visible — would have
   * been invisible. Simulated with a pre-existing conflicting row, which is how it happens in reality.
   */
  it("alerts when the queue row is silently not recorded rather than failing", async () => {
    fundCardAtIssuer.mockResolvedValueOnce({
      card: {},
      providerTransactionId: null,
      providerReference: "ref_evidence_only",
      providerStatus: "COMPLETED",
    });
    /*
     * A unique index that every insert collides with, so `onConflictDoNothing()` returns no row while
     * raising nothing. The partial provider-transaction-id index cannot do this — these rows have no
     * transaction id, which is the point — so the conflict is forced on the card id instead.
     */
    await client.exec(`
      CREATE UNIQUE INDEX card_funding_recon_one_per_card_tmp
        ON card_funding_reconciliation (card_id);
      INSERT INTO card_funding_reconciliation (card_id, user_id, amount, currency, reason_at_call)
        VALUES ('${CARD}', '${USER}', '1.0000', 'USD', 'pre-existing row');
    `);

    let result: Awaited<ReturnType<typeof cardRefund.refundCardTransactionToCard>>;
    try {
      result = await cardRefund.refundCardTransactionToCard({
        txId: debitId,
        adminId: ADMIN_A,
        reason: "missing id",
      });
    } finally {
      await client.exec(`DROP INDEX card_funding_recon_one_per_card_tmp`);
    }

    expect(result).toMatchObject({ ok: false, failure: { code: "PROVIDER_ID_MISSING" } });
    // No new queue row appeared, and the drop was NOT allowed to pass unnoticed.
    const rows = await reconciliationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_at_call).toBe("pre-existing row");

    const events: any = await client.query(`SELECT severity, details FROM security_events`);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].severity).toBe("critical");
    expect(events.rows[0].details).toContain("silently NOT recorded");
    expect(events.rows[0].details).toContain("REMAINS CLAIMED");

    // And the observation still exists, still claims nothing, and the money side is untouched.
    const credits = await creditRows();
    expect(credits).toHaveLength(1);
    expect(credits[0].status).toBe("PENDING");
    expect(credits[0].funding_balance_applied_at).toBeNull();
    expect(await cardBalance()).toBe(0);
    const claim: any = await client.query(
      `SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`,
    );
    expect(claim.rows[0].reversed_at).toBeTruthy();
  });

  it("records nothing and leaves the charge refundable when the issuer does not confirm", async () => {
    fundCardAtIssuer.mockRejectedValueOnce(new Error("issuer declined"));
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("PROVIDER_FAILED");
    // No credit, balance untouched, and the claim released so a retry is possible.
    expect(await cardBalance()).toBe(0);
    expect(await creditRows()).toHaveLength(0);
    const claim: any = await client.query(`SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`);
    expect(claim.rows[0].reversed_at).toBeNull();

    // A retry now succeeds.
    fundCardAtIssuer.mockResolvedValueOnce({ card: {}, providerTransactionId: "swerv_txn_retry", providerReference: null, providerStatus: "COMPLETED" });
    const retry = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "retry" });
    expect(retry.ok).toBe(true);
    expect(await cardBalance()).toBe(10);
  });

  it("refuses to refund to a terminated card (nowhere to receive it)", async () => {
    await client.query(`UPDATE virtual_cards SET status = 'terminated' WHERE card_id = '${CARD}'`);
    const res = await cardRefund.refundCardTransactionToCard({ txId: debitId, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("CARD_NOT_ACTIVE");
    expect(fundCardAtIssuer).not.toHaveBeenCalled();
  });

  it("refuses to refund a CREDIT/REVERSAL row", async () => {
    const credit: any = await client.query(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
        VALUES ('${CARD}', '${USER}', '5.0000', 'USD', 'CREDIT', 'SUCCESS') RETURNING id
    `);
    const res = await cardRefund.refundCardTransactionToCard({ txId: credit.rows[0].id, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("NOT_REFUNDABLE");
  });

  it("reports a missing transaction as not found", async () => {
    const res = await cardRefund.refundCardTransactionToCard({ txId: 999999, adminId: ADMIN_A, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.failure.code).toBe("NOT_FOUND");
  });
});
