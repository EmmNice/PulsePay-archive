/**
 * A parked payment key is released once its money has a known outcome.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect
 *
 * `bindMoneyInFlight` parks a key as `indeterminate` when a connection drops after the
 * debit, so a retry cannot charge twice. Right trade. Three comments then described the
 * block as temporary — "we are checking on this payment", "refused until reconciliation
 * settles it", "surfaces the backlog for reconciliation".
 *
 * Nothing settled it:
 *
 *   • `claimKey` checks `indeterminate` BEFORE the derived-key age-out, so the 120-second
 *     TTL never applied to a parked key.
 *   • `purgeExpiredIdempotencyKeys` deletes `completed` rows only — and had no caller.
 *   • No reconciler, admin route or job touched `idempotency_keys` at all.
 *
 * Bill routes use derived keys (`auto:<hash of network, phone, amount>`), so the effect was:
 * one dropped connection permanently blocked that exact purchase, even after the bill
 * reconciler had refunded the customer. The money was fine. The customer was stuck for ever.
 *
 * ## What makes release safe
 *
 * The key exists to stop a retry duplicating a payment whose outcome is UNKNOWN. Once the
 * bound transaction is `completed`, `refunded` or `failed`, that ambiguity is gone and a
 * retry is a genuinely new purchase. A transaction still `processing` keeps the key parked,
 * which is the case where a retry really could pay twice.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  reconcileBoundIdempotencyKeys,
  releaseParkedIdempotencyKey,
  describeParkedIdempotencyKeys,
  transactionIdFromMoneyRef,
  TERMINAL_TX_STATUSES,
} = await import("../idempotencyReconciler.js");

const USER = "user-buyer";

async function seedKey(opts: {
  state: string;
  moneyRef: string | null;
  ageMinutes?: number;
  requestKey?: string;
}): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO idempotency_keys (user_id, scope, request_key, fingerprint, state, money_ref, created_at)
     VALUES ($1, 'bill.airtime', $2, 'fp', $3, $4, now() - ($5 || ' minutes')::interval)
     RETURNING id`,
    [
      USER,
      opts.requestKey ?? `auto:${Math.random()}`,
      opts.state,
      opts.moneyRef,
      String(opts.ageMinutes ?? 0),
    ],
  );
  return r.rows[0]!.id;
}

async function seedTx(id: number, status: string): Promise<void> {
  await client.query(
    `INSERT INTO transactions (id, amount, type, status) VALUES ($1, '500.00', 'airtime', $2)`,
    [id, status],
  );
}

async function keyState(id: number): Promise<string | null> {
  const r = await client.query<{ state: string }>(
    `SELECT state FROM idempotency_keys WHERE id = $1`,
    [id],
  );
  return r.rows[0]?.state ?? null;
}

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE idempotency_keys (
      id              serial PRIMARY KEY,
      user_id         text NOT NULL,
      scope           text NOT NULL,
      request_key     text NOT NULL,
      fingerprint     text NOT NULL,
      state           text NOT NULL DEFAULT 'in_progress',
      response_status integer,
      response_body   text,
      money_ref       text,
      created_at      timestamp NOT NULL DEFAULT now(),
      settled_at      timestamp
    );
    CREATE UNIQUE INDEX idempotency_keys_user_scope_key_idx
      ON idempotency_keys (user_id, scope, request_key);
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      gateway_transaction_reference text, from_wallet_id integer, to_wallet_id integer,
      amount numeric(14,2) NOT NULL, available_balance_before numeric(14,2),
      available_balance_after numeric(14,2), type text NOT NULL, direction text,
      status text NOT NULL DEFAULT 'completed', note text, created_at timestamp DEFAULT now(),
      assigned_admin_id text, transfer_note text, bill_provider text,
      reconciliation_status text, last_requery_at timestamp,
      requery_attempts integer NOT NULL DEFAULT 0, provider_status text,
      reconciliation_note text, meter_token text, meter_token_at timestamp
    );
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`DELETE FROM idempotency_keys; DELETE FROM transactions;`);
});

describe("a parked key is released once the outcome is known", () => {
  it.each(TERMINAL_TX_STATUSES)("releases when the bound transaction is %s", async (status) => {
    await seedTx(8123, status);
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:tx=8123" });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.released).toBe(1);
    expect(await keyState(keyId)).toBeNull();
  });

  it("keeps the key parked while the transaction is still in flight", async () => {
    await seedTx(8123, "processing");
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:tx=8123" });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.released).toBe(0);
    expect(r.stillInFlight).toBe(1);
    // Still blocking, which is correct: a retry here really could pay twice.
    expect(await keyState(keyId)).toBe("indeterminate");
  });

  it("does not treat an unknown status as terminal", async () => {
    // The cost of being wrong here is a double debit, so the list is closed.
    await seedTx(8123, "some_status_this_module_has_never_heard_of");
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:tx=8123" });

    await reconcileBoundIdempotencyKeys();

    expect(await keyState(keyId)).toBe("indeterminate");
  });

  it("leaves an unparseable binding parked and reports it as needing a human", async () => {
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:no-tx-here" });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.unresolvable).toBe(1);
    expect(await keyState(keyId)).toBe("indeterminate");
    expect(await describeParkedIdempotencyKeys()).toEqual({ awaitingOutcome: 0, needsAHuman: 1 });
  });

  it("leaves a binding naming a missing transaction parked", async () => {
    // Releasing on a transaction we cannot find would be guessing.
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:tx=999999" });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.unresolvable).toBe(1);
    expect(await keyState(keyId)).toBe("indeterminate");
  });

  it("never touches a parked key that was never bound to money", async () => {
    const keyId = await seedKey({ state: "indeterminate", moneyRef: null });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.released).toBe(0);
    expect(await keyState(keyId)).toBe("indeterminate");
  });
});

describe("a crashed handler becomes visible", () => {
  it("promotes a stale bound in_progress row so it is counted and releasable", async () => {
    /*
     * A process death leaves `in_progress`, which claimKey deliberately never ages out and
     * countIndeterminateKeys does not match — so the customer was blocked and the ops
     * surface reported zero. This is the reader `money_ref` never had.
     */
    await seedTx(8123, "completed");
    const keyId = await seedKey({
      state: "in_progress",
      moneyRef: "bill.airtime:tx=8123",
      ageMinutes: 30,
    });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.promoted).toBe(1);
    // Promoted and then released in the same pass, because the outcome is already known.
    expect(r.released).toBe(1);
    expect(await keyState(keyId)).toBeNull();
  });

  it("does not promote a FRESH in_progress row, which may still be running", async () => {
    await seedTx(8123, "processing");
    const keyId = await seedKey({
      state: "in_progress",
      moneyRef: "bill.airtime:tx=8123",
      ageMinutes: 1,
    });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.promoted).toBe(0);
    expect(await keyState(keyId)).toBe("in_progress");
  });

  it("does not promote an UNBOUND in_progress row however old", async () => {
    // No declaration that money moved — promoting it would invent an unreconciled payment
    // out of an ordinary slow request.
    const keyId = await seedKey({ state: "in_progress", moneyRef: null, ageMinutes: 600 });

    const r = await reconcileBoundIdempotencyKeys();

    expect(r.promoted).toBe(0);
    expect(await keyState(keyId)).toBe("in_progress");
  });
});

describe("the customer can transact again after the reconciler runs", () => {
  /**
   * The end-to-end property, through the real middleware rather than its internals: an
   * identical purchase is refused while the outcome is unknown, and allowed once it is not.
   *
   * This is the test that would have failed before the reconciler existed — the second
   * attempt stayed 409 for ever.
   */
  it("refuses the identical purchase while parked, and allows it after release", async () => {
    const express = (await import("express")).default;
    const { idempotent, fingerprintOf, bindMoneyInFlight } = await import("../idempotency.js");

    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.session = { userId: USER };
      next();
    });
    let debits = 0;
    let hang = true;
    app.post(
      "/airtime",
      idempotent("bill.airtime", fingerprintOf({ body: ["network", "phone", "amount"] })),
      async (req: any, res) => {
        debits += 1;
        await bindMoneyInFlight(req, "bill.airtime:tx=8123");
        // Stand in for a slow 9PSB vend on the first call, so the client can abort and the
        // REAL middleware parks the key — rather than this test guessing the derived key.
        if (hang) await new Promise((r) => setTimeout(r, 3000));
        res.status(201).json({ ok: true });
      },
    );

    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as any).port;
    const body = { network: "MTN", phone: "08030000000", amount: 500 };
    const post = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/airtime`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.status;
    };

    try {
      await seedTx(8123, "processing");

      // 1. The customer's phone drops mid-vend. The real middleware parks the key.
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 300);
      await fetch(`http://127.0.0.1:${port}/airtime`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      }).catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      expect(debits).toBe(1);

      const parked = await client.query<{ state: string; money_ref: string }>(
        `SELECT state, money_ref FROM idempotency_keys`,
      );
      expect(parked.rows[0]!.state).toBe("indeterminate");
      expect(parked.rows[0]!.money_ref).toBe("bill.airtime:tx=8123");

      // 2. While the vend is still in flight, the identical purchase is refused — and this
      //    is the state that used to be PERMANENT.
      hang = false;
      expect(await post()).toBe(409);
      expect(debits).toBe(1);

      // A reconcile pass changes nothing while the outcome is unknown.
      await reconcileBoundIdempotencyKeys();
      expect(await post()).toBe(409);
      expect(debits).toBe(1);

      // 3. The bill reconciler settles it — refunded, so the customer has their money back.
      await client.query(`UPDATE transactions SET status = 'refunded' WHERE id = 8123`);
      await reconcileBoundIdempotencyKeys();

      // 4. Now the same purchase is genuinely a NEW purchase, and goes through.
      expect(await post()).toBe(201);
      expect(debits).toBe(2);
    } finally {
      server.close();
    }
  });
});

describe("the manual escape hatch", () => {
  it("releases a parked key", async () => {
    const keyId = await seedKey({ state: "indeterminate", moneyRef: "bill.airtime:broken" });
    expect(await releaseParkedIdempotencyKey(keyId)).toBe(true);
    expect(await keyState(keyId)).toBeNull();
  });

  it("refuses to release a key that is not parked", async () => {
    // It must not be usable to clear a key protecting a live request.
    const live = await seedKey({ state: "in_progress", moneyRef: "bill.airtime:tx=1" });
    expect(await releaseParkedIdempotencyKey(live)).toBe(false);
    expect(await keyState(live)).toBe("in_progress");
  });

  it("refuses a key that does not exist", async () => {
    expect(await releaseParkedIdempotencyKey(999999)).toBe(false);
  });
});

describe("the binding parser refuses to guess", () => {
  it("reads the transaction id from the documented shape", () => {
    expect(transactionIdFromMoneyRef("bill.airtime:tx=8123")).toBe(8123);
    expect(transactionIdFromMoneyRef("bill.electricity:tx=1")).toBe(1);
  });

  it("returns null for anything it does not recognise", () => {
    // A wrong id here would release the wrong customer's key.
    for (const bad of [null, undefined, "", "bill.airtime", "tx=", "tx=abc", "tx=-1", "tx=0"]) {
      expect(transactionIdFromMoneyRef(bad as any)).toBeNull();
    }
  });
});
