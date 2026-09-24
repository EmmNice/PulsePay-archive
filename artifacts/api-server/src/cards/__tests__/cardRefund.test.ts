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

const fundCardAtIssuer = vi.fn();
vi.mock("../../card_provider_adapter", () => ({
  fundCardAtIssuer: (...args: any[]) => fundCardAtIssuer(...args),
}));

const cardRefund = await import("../cardRefund");
const { fundingProviderIdentity, observeFundingTransaction } = await import(
  "../fundingTransactionIdentity"
);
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

    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(fundCardAtIssuer).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: CARD, amount: 10, currency: "USD", issuedBy: "swerv" }),
    );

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

    expect(credits[0].provider_category).toBe("CARD_REFUND");
    expect(customerLabel(credits[0])).toBe("Refund to card");
    expect(customerLabel(credits[0])).not.toBe("Card Top-Up");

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
    expect(fundCardAtIssuer).toHaveBeenCalledTimes(1);
    expect(await cardBalance()).toBe(10);
    expect(await creditRows()).toHaveLength(1);
  });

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

    expect(await cardBalance()).toBe(0);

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
    expect(credits[0].provider_category).toBe("CARD_REFUND");
    expect(customerLabel(credits[0])).toBe("Refund to card");
    expect(customerLabel(credits[0])).not.toBe("Card Top-Up");

    const rows = await reconciliationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      card_id: CARD,
      user_id: USER,
      provider: "swerv",
      operation_kind: "CARD_REFUND",
      currency: "USD",
      amount_ngn: null,
      wallet_transaction_id: null,
      pending_fx_spread_ngn: null,
      observation_card_transaction_id: credits[0].id,
      source_card_transaction_id: debitId,
      requested_by: ADMIN_A,
      provider_transaction_id: null,
      provider_reference: "ref_evidence_only",
      provider_status_at_call: "COMPLETED",
      status: MANUAL_REVIEW_STATUS,
    });
    expect(SWEEPABLE_STATUSES as readonly string[]).not.toContain(rows[0].status);
    expect(parseFloat(rows[0].amount)).toBe(10);
    expect(rows[0].reason_at_call).toContain(`Admin refund of card transaction #${debitId}`);
    expect(rows[0].reason_at_call).toMatch(/must NOT be retried/);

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
    expect(await creditRows()).toHaveLength(1);
    expect(await reconciliationRows()).toHaveLength(1);
    expect(await cardBalance()).toBe(0);
  });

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
      "could NOT be written",
      `card transaction #${credits[0].id}`,
    ]) {
      expect(details, `the alert must name ${fragment}`).toContain(fragment);
    }

    const claim: any = await client.query(
      `SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`,
    );
    expect(claim.rows[0].reversed_at).toBeTruthy();
  });

  it("alerts when the queue row is silently not recorded rather than failing", async () => {
    fundCardAtIssuer.mockResolvedValueOnce({
      card: {},
      providerTransactionId: null,
      providerReference: "ref_evidence_only",
      providerStatus: "COMPLETED",
    });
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
    const rows = await reconciliationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].reason_at_call).toBe("pre-existing row");

    const events: any = await client.query(`SELECT severity, details FROM security_events`);
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].severity).toBe("critical");
    expect(events.rows[0].details).toContain("silently NOT recorded");
    expect(events.rows[0].details).toContain("REMAINS CLAIMED");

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
    expect(await cardBalance()).toBe(0);
    expect(await creditRows()).toHaveLength(0);
    const claim: any = await client.query(`SELECT reversed_at FROM card_transactions WHERE id = ${debitId}`);
    expect(claim.rows[0].reversed_at).toBeNull();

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
