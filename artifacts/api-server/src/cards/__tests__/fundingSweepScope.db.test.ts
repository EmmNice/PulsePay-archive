/**
 * What the funding sweep is allowed to claim, and what it must decide once it has.
 *
 * Two distinct hazards, both about a verdict reaching the wrong row or the wrong conclusion.
 *
 * ## 1. A refund row must be unclaimable by ANY release of the sweep
 *
 * Every verdict this sweep reaches is a statement about a customer's naira: `SETTLE_SUCCESS` pushes
 * "your card has been funded", `FLAG_FOR_REFUND` asks a person to give naira back. An
 * administrator's refund of a card charge has no naira leg and no customer waiting, so neither
 * applies to it.
 *
 * Filtering on `operation_kind` says that, but only for code that is deployed. During a rolling
 * deploy the PREVIOUS sweep is still serving: `status IN ('PENDING','NEEDS_REVIEW')`, no
 * `operation_kind` predicate, and a `provider_reference` match still accepted. A refund row is due
 * sixty seconds after it is written — inside the drain window — so that old instance could have
 * settled it (notifying a customer about a top-up they never made, with a null naira amount in the
 * copy) or set `REFUND_REQUIRED` for naira nobody debited.
 *
 * So the row is BORN in `MANUAL_REVIEW`, a status outside every sweep's `IN (...)` list. The test
 * below runs the old selection verbatim as well as the current one, because "no sweep can claim it"
 * is the actual claim being made.
 *
 * ## 2. A funding that settled must not be refunded because of a JSON type
 *
 * `verifyWithIssuer` compares the issuer's own transaction id and nothing else. When that comparison
 * required `typeof === "string"`, an issuer that sends `"id": 918273` as a NUMBER produced neither a
 * match nor a difference — the entry became invisible, the funding read as provably absent, and past
 * the grace window absence becomes `FLAG_FOR_REFUND`. Money that landed, queued to be returned.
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

/** The issuer's own ledger, controlled per test. */
const getCardTransactions = vi.fn();
vi.mock("../../card_provider_adapter", () => ({
  getCardTransactions: (...args: any[]) => getCardTransactions(...args),
}));

const notifyUser = vi.fn(async (..._args: any[]) => ({ ok: true }));
vi.mock("../../notifications/notifyUser", () => ({
  notifyUser: (...args: any[]) => notifyUser(...args),
}));

const logSecurityEvent = vi.fn(async (..._args: any[]) => undefined);
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: (...args: any[]) => logSecurityEvent(...args),
}));

const {
  reconcileIndeterminateFundings,
  recordIndeterminateFunding,
  initialReconciliationStatus,
  MANUAL_REVIEW_STATUS,
  SWEEPABLE_STATUSES,
} = await import("../fundingReconciler.js");

const USER = "u1";
const CARD = "card_swerv_1";

beforeAll(async () => {
  await client.exec(`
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
    CREATE UNIQUE INDEX card_funding_recon_provider_txn_idx
      ON card_funding_reconciliation (provider_transaction_id)
      WHERE provider_transaction_id IS NOT NULL;
  `);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  getCardTransactions.mockReset();
  notifyUser.mockClear();
  logSecurityEvent.mockClear();
  await client.exec(`DELETE FROM card_funding_reconciliation`);
});

afterAll(async () => {
  await client.close();
});

/** A row the sweep should see, aged so a NOT_FOUND would be past its grace window. */
async function customerFunding(over: {
  providerTransactionId?: string | null;
  ageMinutes?: number;
} = {}): Promise<number> {
  const row = await recordIndeterminateFunding({
    cardId: CARD,
    userId: USER,
    provider: "swerv",
    amount: 10,
    currency: "USD",
    amountNgn: 16_750,
    walletTransactionId: 5,
    /* `in` rather than `??`: an explicit null is the "we were never given an id" case under test. */
    providerTransactionId:
      "providerTransactionId" in over ? over.providerTransactionId ?? null : "swerv_txn_numeric",
    providerReference: "ref_1",
    providerStatusAtCall: "PROCESSING",
    reasonAtCall: "the issuer did not state an outcome",
  });
  if (!row) throw new Error("the funding row was not recorded");
  const age = over.ageMinutes ?? 30;
  await client.exec(
    `UPDATE card_funding_reconciliation
        SET created_at = now() - interval '${age} minutes', next_attempt_at = now() - interval '1 minute'
      WHERE id = ${row.id}`,
  );
  return row.id;
}

/** The admin refund row, written exactly as `cards/cardRefund.ts` writes it. */
async function cardRefundRow(): Promise<number> {
  const row = await recordIndeterminateFunding({
    cardId: CARD,
    userId: USER,
    provider: "swerv",
    operationKind: "CARD_REFUND",
    amount: 10,
    currency: "USD",
    amountNgn: null,
    walletTransactionId: null,
    sourceCardTransactionId: 41,
    requestedBy: "admin-a",
    providerTransactionId: null,
    providerReference: "ref_evidence_only",
    providerStatusAtCall: "COMPLETED",
    reasonAtCall: "settled at the issuer without a transaction id; must NOT be retried",
  });
  if (!row) throw new Error("the refund row was not recorded");
  /* Aged and due, so nothing about this test depends on the sixty-second delay. */
  await client.exec(
    `UPDATE card_funding_reconciliation
        SET created_at = now() - interval '120 minutes', next_attempt_at = now() - interval '60 minutes'
      WHERE id = ${row.id}`,
  );
  return row.id;
}

async function readRow(id: number): Promise<any> {
  const r: any = await client.query(
    `SELECT status, attempts, provider_verdict, verdict_reason, resolved_by, sla_breached_at
       FROM card_funding_reconciliation WHERE id = ${id}`,
  );
  return r.rows[0];
}

describe("a CARD_REFUND row is outside every sweep's reach", () => {
  it("is written in a status no sweep selects", async () => {
    const id = await cardRefundRow();
    const row = await readRow(id);
    expect(row.status).toBe(MANUAL_REVIEW_STATUS);
    expect(SWEEPABLE_STATUSES as readonly string[]).not.toContain(row.status);
    // Stated by the kind, not by the caller — any future caller recording a refund gets this too.
    expect(initialReconciliationStatus("CARD_REFUND")).toBe(MANUAL_REVIEW_STATUS);
    expect(initialReconciliationStatus("CUSTOMER_FUNDING")).toBe("PENDING");
  });

  it("is not selected by the OLD sweep's query either — status alone, no operation_kind", async () => {
    /*
     * The previous release's selection, run verbatim: this is the instance still serving during the
     * drain, and the whole point of the status is that it cannot see the row. `force` is irrelevant
     * to it, because the status predicate is what excludes the row.
     */
    const id = await cardRefundRow();
    const old: any = await client.query(
      `SELECT id FROM card_funding_reconciliation
        WHERE status IN ('PENDING','NEEDS_REVIEW') AND next_attempt_at <= now()`,
    );
    expect(old.rows.map((r: any) => r.id)).not.toContain(id);
    expect(old.rows).toHaveLength(0);
  });

  it("survives a sweep untouched: no verdict, no attempt, no notification, no refund flag", async () => {
    const id = await cardRefundRow();
    const before = await readRow(id);

    // `force: true` removes the due-time defence, leaving only the structural ones.
    const summary = await reconcileIndeterminateFundings({ force: true });

    expect(summary.examined).toBe(0);
    expect(getCardTransactions).not.toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
    expect(logSecurityEvent).not.toHaveBeenCalled();

    const after = await readRow(id);
    expect(after).toEqual(before);
    expect(after.status).toBe(MANUAL_REVIEW_STATUS);
    expect(after.attempts).toBe(0);
    expect(after.provider_verdict).toBeNull();
  });

  it("does not hide a customer funding sitting beside it", async () => {
    const refundId = await cardRefundRow();
    const fundingId = await customerFunding({ providerTransactionId: "swerv_txn_beside" });
    getCardTransactions.mockResolvedValue([
      { providerTransactionId: "swerv_txn_beside", status: "COMPLETED", amount: 10 },
    ]);

    const summary = await reconcileIndeterminateFundings();

    expect(summary.examined).toBe(1);
    expect((await readRow(fundingId)).status).toBe("SETTLED_SUCCESS");
    expect((await readRow(refundId)).status).toBe(MANUAL_REVIEW_STATUS);
  });
});

describe("the issuer's transaction id, whatever type it arrives as", () => {
  it("settles on a NUMERIC issuer id instead of queueing a refund", async () => {
    const id = await customerFunding({ providerTransactionId: "918273" });
    /* The issuer sends the id as a JSON number. Same movement, different wire type. */
    getCardTransactions.mockResolvedValue([
      { providerTransactionId: 918273, id: 918273, status: "COMPLETED", amount: 10 },
    ]);

    const summary = await reconcileIndeterminateFundings();

    expect(summary.settled).toBe(1);
    expect(summary.refundRequired).toBe(0);
    const row = await readRow(id);
    expect(row.status).toBe("SETTLED_SUCCESS");
    expect(row.provider_verdict).toBe("SUCCESS");
    expect(row.resolved_by).toBe("SYSTEM");
    // And the customer is told, in naira, exactly as an identified settlement always was.
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][0]).toMatchObject({ userId: USER, title: "Card funded" });
  });

  it("also matches a numeric id on an adapter that has no dedicated field yet", async () => {
    const id = await customerFunding({ providerTransactionId: "918274" });
    getCardTransactions.mockResolvedValue([{ id: 918274, status: "COMPLETED", amount: 10 }]);

    await reconcileIndeterminateFundings();

    expect((await readRow(id)).status).toBe("SETTLED_SUCCESS");
  });

  it("NEVER matches a ledger row that carries only a reference equal to our id", async () => {
    /*
     * The Swerv DTO's `id` is `t.id ?? t.reference ?? ""`, so a row with no transaction id arrives
     * with a reference in `id`. A reference is not unique to one issuer event, so it can never settle
     * a funding — the row reads as absent from the issuer's history, which past the grace window is
     * the fail-closed outcome: a person is asked to return the naira, and nothing is settled on
     * evidence that cannot identify the movement.
     */
    const id = await customerFunding({ providerTransactionId: "shared_value" });
    getCardTransactions.mockResolvedValue([
      {
        providerTransactionId: null,
        id: "shared_value",
        reference: "shared_value",
        status: "COMPLETED",
        amount: 10,
      },
    ]);

    const summary = await reconcileIndeterminateFundings();

    expect(summary.settled).toBe(0);
    expect(summary.refundRequired).toBe(1);
    const row = await readRow(id);
    expect(row.status).toBe("REFUND_REQUIRED");
    expect(row.provider_verdict).toBe("NOT_FOUND");
    expect(notifyUser).not.toHaveBeenCalled();
  });

  it("leaves a row with no transaction id of our own UNKNOWN, asking nobody for money", async () => {
    const id = await customerFunding({ providerTransactionId: null, ageMinutes: 5 });
    getCardTransactions.mockResolvedValue([{ providerTransactionId: "anything", status: "COMPLETED" }]);

    const summary = await reconcileIndeterminateFundings();

    // The issuer is not even asked: with no id of our own there is nothing to compare.
    expect(getCardTransactions).not.toHaveBeenCalled();
    expect(summary.retried).toBe(1);
    expect(summary.refundRequired).toBe(0);
    const row = await readRow(id);
    expect(row.status).toBe("PENDING");
    expect(row.provider_verdict).toBe("UNKNOWN");
  });

  it("treats an empty issuer id as absent rather than as a match for an empty one", async () => {
    const id = await customerFunding({ providerTransactionId: "swerv_txn_real" });
    getCardTransactions.mockResolvedValue([
      { providerTransactionId: "", id: "", status: "COMPLETED", amount: 10 },
      { providerTransactionId: "   ", id: "   ", status: "COMPLETED", amount: 10 },
    ]);

    const summary = await reconcileIndeterminateFundings();

    expect(summary.settled).toBe(0);
    expect((await readRow(id)).provider_verdict).toBe("NOT_FOUND");
  });
});
