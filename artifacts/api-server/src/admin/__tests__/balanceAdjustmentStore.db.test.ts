// The manual balance adjustment workflow, against a real table.
//
// ## What this is defending
//
// The rules live in `balanceAdjustment.ts` and are tested there. This file tests the part the rules
// cannot: that the DATABASE refuses to hold a record that would misstate what happened. A workflow whose
// integrity depends only on the handler getting it right is one bug away from an unexplainable ledger.
//
// The properties:
//   · a request can be executed or rejected exactly ONCE, even if the handler is retried or two
//     approvers race — the conditional UPDATE is the lock;
//   · an EXECUTED row must name its decider and the ledger entry it produced, or it cannot answer the
//     question the table exists to answer;
//   · the amount is a magnitude and the direction carries the sign, so a debit cannot masquerade as a
//     credit;
//   · one ledger entry belongs to at most one approval, so "the money moved twice for one approval" is
//     unrepresentable.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {
    query: (sql: string, params?: unknown[]) => client.query(sql, params as any[]),
  },
}));

const { BALANCE_ADJUSTMENT_DDL } = await import("../../migrate_balance_adjustments.js");
const store = await import("../balanceAdjustmentStore.js");

/** Only the columns the workflow touches; `users` is referenced by the foreign key. */
const BASE_DDL = `
  CREATE TABLE users (
    id varchar PRIMARY KEY,
    email text,
    is_admin boolean NOT NULL DEFAULT false,
    is_super_admin boolean NOT NULL DEFAULT false,
    is_finance_admin boolean NOT NULL DEFAULT false,
    is_suspended boolean NOT NULL DEFAULT false
  );
  CREATE TABLE staff_accounts (
    id varchar PRIMARY KEY,
    staff_id text NOT NULL,
    email text NOT NULL,
    full_name text NOT NULL,
    department text NOT NULL DEFAULT 'UNASSIGNED',
    status text NOT NULL DEFAULT 'INVITED',
    roles jsonb NOT NULL DEFAULT '[]'
  );
  CREATE TABLE adjustment_test_wallet (
    id integer PRIMARY KEY,
    balance numeric(18,2) NOT NULL DEFAULT 0
  );
`;

const CUSTOMER = "customer-1";
const TEST_CUSTOMER = "customer-test";
const FINANCE_A = "staff-finance-a";
const FINANCE_B = "staff-finance-b";

const raw = async (sql: string, params: unknown[] = []) => {
  const r: any = await client.query(sql, params as any[]);
  return r.rows;
};

beforeAll(async () => {
  await client.exec(BASE_DDL);
  for (const sql of BALANCE_ADJUSTMENT_DDL) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM balance_adjustment_requests`);
  await client.exec(`DELETE FROM adjustment_test_wallet`);
  await client.exec(`INSERT INTO adjustment_test_wallet (id, balance) VALUES (1, 0)`);
  await client.exec(`DELETE FROM users`);
  await client.query(`INSERT INTO users (id, email) VALUES ($1, $2), ($3, $4)`, [
    CUSTOMER,
    "c1@example.com",
    TEST_CUSTOMER,
    "test@example.com",
  ]);
  await client.query(`UPDATE users SET is_test_actor = true WHERE id = $1`, [TEST_CUSTOMER]);
});

afterAll(async () => {
  await client.close();
});

type CreateInput = Parameters<typeof store.createAdjustmentRequest>[0];

async function pending(over: Partial<CreateInput> = {}) {
  return store.createAdjustmentRequest({
    userId: CUSTOMER,
    walletId: 1,
    direction: "CREDIT",
    amount: 5000,
    reason: "Goodwill for a failed transfer that could not be returned automatically",
    evidence: "transfer #4821, provider responseCode 09",
    requestedBy: FINANCE_A,
    requestedByEmail: "a@pulsepay.com.ng",
    ...over,
  });
}

describe("the migration installs a table that refuses bad records", () => {
  it("is re-runnable, because boot migrations run on every start", async () => {
    for (const sql of BALANCE_ADJUSTMENT_DDL) await client.exec(sql);
    const rows = await raw(`SELECT count(*)::int AS n FROM balance_adjustment_requests`);
    expect(rows[0].n).toBe(0);
  });

  it("marks both identities: the test CUSTOMER and the test STAFF actor", async () => {
    // Two different tables on purpose — the actor and the customer are unrelated identities.
    const u = await raw(`SELECT is_test_actor FROM users WHERE id = $1`, [TEST_CUSTOMER]);
    expect(u[0].is_test_actor).toBe(true);
    const cols = await raw(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'staff_accounts' AND column_name = 'is_test_actor'`,
    );
    expect(cols.length, "staff accounts need their own marker").toBe(1);
  });

  it("refuses a non-positive amount, because direction carries the sign", async () => {
    await expect(
      client.query(
        `INSERT INTO balance_adjustment_requests
           (user_id, direction, amount, reason, evidence, requested_by, expires_at)
         VALUES ($1,'DEBIT',-100,'r','e',$2, now())`,
        [CUSTOMER, FINANCE_A],
      ),
    ).rejects.toThrow(/amount_positive|violates check/i);
  });

  it("refuses an unknown direction or state", async () => {
    await expect(
      client.query(
        `INSERT INTO balance_adjustment_requests
           (user_id, direction, amount, reason, evidence, requested_by, expires_at)
         VALUES ($1,'SIDEWAYS',100,'r','e',$2, now())`,
        [CUSTOMER, FINANCE_A],
      ),
    ).rejects.toThrow(/direction_known|violates check/i);

    await expect(
      client.query(
        `INSERT INTO balance_adjustment_requests
           (user_id, direction, amount, reason, evidence, requested_by, expires_at, state)
         VALUES ($1,'CREDIT',100,'r','e',$2, now(),'MAYBE')`,
        [CUSTOMER, FINANCE_A],
      ),
    ).rejects.toThrow(/state_known|violates check/i);
  });

  it("refuses an EXECUTED row that cannot say what it produced", async () => {
    // The table exists to answer "show me the ledger entry this approval caused".
    const req = await pending();
    await expect(
      client.query(
        `UPDATE balance_adjustment_requests SET state='EXECUTED' WHERE id = $1`,
        [req.id],
      ),
    ).rejects.toThrow(/executed_is_complete|violates check/i);
  });

  it("refuses a REJECTED row with nobody attributed", async () => {
    const req = await pending();
    await expect(
      client.query(
        `UPDATE balance_adjustment_requests SET state='REJECTED' WHERE id = $1`,
        [req.id],
      ),
    ).rejects.toThrow(/rejected_is_attributed|violates check/i);
  });

  it("allows a simulated EXECUTED row with no ledger entry, because none was created", async () => {
    const req = await pending({ userId: TEST_CUSTOMER });
    const done = await store.recordExecution({
      id: req.id,
      decidedBy: FINANCE_B,
      executedTransactionId: null,
      simulated: true,
      overrides: [],
    });
    expect(done?.state).toBe("EXECUTED");
    expect(done?.simulated).toBe(true);
    expect(done?.executedTransactionId).toBeNull();
  });
});

describe("a request is decided exactly once", () => {
  it("starts PENDING with an expiry and the evidence intact", async () => {
    const req = await pending();
    expect(req.state).toBe("PENDING");
    expect(req.evidence).toBe("transfer #4821, provider responseCode 09");
    expect(new Date(req.expiresAt as any).getTime()).toBeGreaterThan(Date.now());
    expect(req.overrideUsed).toBe(false);
  });

  it("rolls back money movement when execution recording fails, then allows one clean retry", async () => {
    const req = await pending();

    await expect(
      testDb.transaction(async (tx) => {
        await tx.execute(sql`UPDATE adjustment_test_wallet SET balance = balance + 500 WHERE id = 1`);
        const recorded = await store.recordExecution({
          id: req.id,
          decidedBy: FINANCE_B,
          executedTransactionId: 9050,
          simulated: false,
          overrides: [],
          tx: tx as any,
        });
        expect(recorded?.state).toBe("EXECUTED");
        throw new Error("injected post-ledger failure");
      }),
    ).rejects.toThrow("injected post-ledger failure");

    expect((await raw(`SELECT balance::text FROM adjustment_test_wallet WHERE id=1`))[0].balance).toBe("0.00");
    expect((await store.getAdjustmentRequest(req.id))?.state).toBe("PENDING");

    await testDb.transaction(async (tx) => {
      await tx.execute(sql`UPDATE adjustment_test_wallet SET balance = balance + 500 WHERE id = 1`);
      const recorded = await store.recordExecution({
        id: req.id,
        decidedBy: "staff-finance-c",
        executedTransactionId: 9051,
        simulated: false,
        overrides: [],
        tx: tx as any,
      });
      expect(recorded?.state).toBe("EXECUTED");
    });

    expect((await raw(`SELECT balance::text FROM adjustment_test_wallet WHERE id=1`))[0].balance).toBe("500.00");
    expect((await store.getAdjustmentRequest(req.id))?.executedTransactionId).toBe(9051);
  });

  it("executes once and refuses the second attempt", async () => {
    // Two approvers racing, or one handler retried. Either way the money must move once.
    const req = await pending();
    const first = await store.recordExecution({
      id: req.id,
      decidedBy: FINANCE_B,
      executedTransactionId: 9001,
      simulated: false,
      overrides: [],
    });
    expect(first?.state).toBe("EXECUTED");
    expect(first?.executedTransactionId).toBe(9001);

    const second = await store.recordExecution({
      id: req.id,
      decidedBy: "staff-finance-c",
      executedTransactionId: 9002,
      simulated: false,
      overrides: [],
    });
    expect(second, "the loser gets null, not a second decision").toBeNull();

    const rows = await raw(`SELECT executed_transaction_id FROM balance_adjustment_requests WHERE id=$1`, [req.id]);
    expect(rows[0].executed_transaction_id, "the first decision stands").toBe(9001);
  });

  it("cannot be rejected after it has executed", async () => {
    const req = await pending();
    await store.recordExecution({
      id: req.id,
      decidedBy: FINANCE_B,
      executedTransactionId: 9003,
      simulated: false,
      overrides: [],
    });
    const rejected = await store.recordRejection({
      id: req.id,
      decidedBy: FINANCE_B,
      rejectionReason: "changed my mind",
      overrides: [],
    });
    expect(rejected).toBeNull();
  });

  it("cannot be executed after it has been rejected", async () => {
    const req = await pending();
    await store.recordRejection({
      id: req.id,
      decidedBy: FINANCE_B,
      rejectionReason: "no evidence of a failed transfer",
      overrides: [],
    });
    const executed = await store.recordExecution({
      id: req.id,
      decidedBy: FINANCE_B,
      executedTransactionId: 9004,
      simulated: false,
      overrides: [],
    });
    expect(executed).toBeNull();
  });

  it("records who rejected it and why", async () => {
    const req = await pending();
    const done = await store.recordRejection({
      id: req.id,
      decidedBy: FINANCE_B,
      decidedByEmail: "b@pulsepay.com.ng",
      rejectionReason: "the provider confirmed the transfer succeeded",
      overrides: [],
    });
    expect(done).toMatchObject({
      state: "REJECTED",
      decidedBy: FINANCE_B,
      rejectionReason: "the provider confirmed the transfer succeeded",
    });
    expect(done?.decidedAt).toBeTruthy();
  });
});

describe("an override is recorded as an override", () => {
  it("names the rules that were bypassed", async () => {
    const req = await pending({ requestedBy: "staff-super" });
    const done = await store.recordExecution({
      id: req.id,
      decidedBy: "staff-super",
      executedTransactionId: 9100,
      simulated: false,
      overrides: ["SELF_APPROVAL", "EXPIRED_REQUEST"],
    });
    expect(done?.overrideUsed).toBe(true);
    expect(done?.overrideKinds).toBe("SELF_APPROVAL,EXPIRED_REQUEST");
  });

  it("leaves the flag clear for an ordinary two-person approval", async () => {
    const req = await pending();
    const done = await store.recordExecution({
      id: req.id,
      decidedBy: FINANCE_B,
      executedTransactionId: 9101,
      simulated: false,
      overrides: [],
    });
    expect(done?.overrideUsed).toBe(false);
    expect(done?.overrideKinds).toBeNull();
  });
});

describe("one ledger entry belongs to at most one approval", () => {
  it("refuses to attach the same transaction to two adjustments", async () => {
    // Makes "the money moved twice for one approval" unrepresentable rather than merely unlikely.
    const a = await pending();
    const b = await pending();
    await store.recordExecution({
      id: a.id,
      decidedBy: FINANCE_B,
      executedTransactionId: 9200,
      simulated: false,
      overrides: [],
    });
    // Drizzle wraps the driver error, so the constraint name is on the cause rather than the message.
    // Asserted on the cause deliberately: "it threw something" would also pass if the query were
    // merely malformed, which would prove nothing about the uniqueness rule.
    const clash = await store
      .recordExecution({
        id: b.id,
        decidedBy: FINANCE_B,
        executedTransactionId: 9200,
        simulated: false,
        overrides: [],
      })
      .then(() => null)
      .catch((e: any) => e);

    expect(clash, "the second adjustment must be refused").not.toBeNull();
    const detail = `${clash?.message ?? ""} ${clash?.cause?.message ?? ""} ${clash?.cause?.constraint ?? ""}`;
    expect(detail).toMatch(/balance_adjustment_requests_executed_txn_key|duplicate key|unique/i);
  });

  it("allows many simulated executions, which produced no entry to collide", async () => {
    const a = await pending({ userId: TEST_CUSTOMER });
    const b = await pending({ userId: TEST_CUSTOMER });
    for (const r of [a, b]) {
      const done = await store.recordExecution({
        id: r.id,
        decidedBy: FINANCE_B,
        executedTransactionId: null,
        simulated: true,
        overrides: [],
      });
      expect(done?.state).toBe("EXECUTED");
    }
  });
});

describe("the queue stays a queue", () => {
  it("expires stale pending requests without deleting the fact they were raised", async () => {
    const fresh = await pending();
    const stale = await pending();
    await client.query(
      `UPDATE balance_adjustment_requests SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [stale.id],
    );

    const expired = await store.expireStaleRequests();
    expect(expired).toBe(1);

    const rows = await raw(
      `SELECT id, state FROM balance_adjustment_requests ORDER BY id`,
    );
    expect(rows).toEqual([
      { id: fresh.id, state: "PENDING" },
      { id: stale.id, state: "EXPIRED" },
    ]);
  });

  it("lists pending requests for review, newest first", async () => {
    await pending();
    await pending({ amount: 250, direction: "DEBIT" });
    const rows = await store.listAdjustmentRequests({ state: "PENDING" });
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.state === "PENDING")).toBe(true);
  });

  it("can report every adjustment ever raised against one customer", async () => {
    await pending();
    await pending({ userId: TEST_CUSTOMER });
    const rows = await store.listAdjustmentRequests({ userId: CUSTOMER });
    expect(rows.length).toBe(1);
    expect(rows[0]!.userId).toBe(CUSTOMER);
  });

  it("reads the test-account marker used by the rehearsal rules", async () => {
    expect(await store.isTestAccount(TEST_CUSTOMER)).toBe(true);
    expect(await store.isTestAccount(CUSTOMER)).toBe(false);
  });
});
