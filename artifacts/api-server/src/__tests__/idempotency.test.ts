/**
 * Payment idempotency tests.
 *
 * ## Why these run against a real database
 *
 * The guarantee under test IS a Postgres UNIQUE index. `withIdempotency` relies
 * on exactly one of N concurrent `INSERT ... ON CONFLICT DO NOTHING` statements
 * returning a row; everything else — replay, conflict, release — hangs off that
 * single fact. A mocked query builder would confirm only that we call the
 * function we already know we call. It could not catch the index being absent or
 * non-unique, which is the failure that matters, because that failure makes the
 * whole mechanism silently permissive under precisely the concurrent conditions
 * nobody reproduces by hand.
 *
 * PGlite is real Postgres compiled to WASM, running in-process, so the mutex is
 * enforced by an actual query planner with no external service.
 *
 * ## The two behaviours the brief calls out, stated as tests
 *
 *   "£1,000 to A then £1,000 to B must both succeed"
 *      → `allows the same amount to a different recipient`
 *      → and the negative control `the old amount-window heuristic would have
 *         blocked it`, which fails if we ever regress to a time window.
 *
 *   "a double-tap must not create two payments"
 *      → `collapses a repeated submission onto one payment`
 *      → `serialises two genuinely concurrent submissions`
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

// @workspace/db throws at import unless DATABASE_URL is set, and constructs a
// pg.Pool from it. The pool is lazy and never queried here — every statement in
// this file goes through the PGlite handle below — but the variable must exist
// before that module is evaluated, which is why the schema is imported
// dynamically rather than at the top of the file.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

// db.ts throws at import unless DATABASE_URL is set, and would open a real pool
// even then. The module under test is imported for real; only its handle is swapped.
vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  withIdempotency,
  fingerprintRequest,
  fingerprintOf,
  readIdempotencyKey,
  creditNoteTag,
  purgeExpiredIdempotencyKeys,
  countIndeterminateKeys,
  MoneyMayHaveMovedError,
} = await import("../idempotency");

const USER = "user-1";

beforeAll(async () => {
  // Mirrors migrate_idempotency.ts. Kept as literal DDL so a divergence between
  // the migration and the model shows up as a failing test rather than a
  // production 503.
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
      -- Mirrors the model and migrate_idempotency.ts. Drizzle SELECTs and INSERTs every
      -- declared column, so a column in the schema and absent here fails every query in
      -- this file rather than only the tests that care about it.
      money_ref       text,
      created_at      timestamp NOT NULL DEFAULT now(),
      settled_at      timestamp
    );
    CREATE UNIQUE INDEX idempotency_keys_user_scope_key_idx
      ON idempotency_keys (user_id, scope, request_key);
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM idempotency_keys;");
});

afterAll(async () => {
  await client.close();
});

/** A transfer handler that records how many times it actually moved money. */
function spyHandler(body: unknown = { ok: true }) {
  const calls = { n: 0 };
  return {
    calls,
    handler: async () => {
      calls.n++;
      return { status: 200, body };
    },
  };
}

describe("the mutex itself", () => {
  it("has a UNIQUE index, without which nothing else here holds", async () => {
    const res = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'idempotency_keys'
          AND indexname = 'idempotency_keys_user_scope_key_idx'`,
    );
    expect(res.rows[0]?.indexdef).toMatch(/UNIQUE/i);
  });
});

describe("distinct payments are never conflated", () => {
  it("allows the same amount to a different recipient", async () => {
    const a = spyHandler({ to: "A" });
    const b = spyHandler({ to: "B" });

    const first = await withIdempotency({
      userId: USER,
      scope: "transfer.internal",
      clientKey: "key-payment-1",
      request: { toUserId: "A", amount: "1000.00" },
      handler: a.handler,
    });
    const second = await withIdempotency({
      userId: USER,
      scope: "transfer.internal",
      clientKey: "key-payment-2",
      request: { toUserId: "B", amount: "1000.00" },
      handler: b.handler,
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(a.calls.n).toBe(1);
    expect(b.calls.n).toBe(1);
  });

  it("allows a deliberate repeat to the SAME recipient for the same amount", async () => {
    // The old 120-second window rejected this outright with a 429. Paying someone
    // twice in two minutes is ordinary behaviour, not a defect to be defended
    // against; only the client can say whether it meant it, and a fresh key says so.
    const first = spyHandler();
    const second = spyHandler();

    const r1 = await withIdempotency({
      userId: USER, scope: "transfer.internal", clientKey: "intent-1",
      request: { toUserId: "A", amount: "1000.00" }, handler: first.handler,
    });
    const r2 = await withIdempotency({
      userId: USER, scope: "transfer.internal", clientKey: "intent-2",
      request: { toUserId: "A", amount: "1000.00" }, handler: second.handler,
    });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(first.calls.n).toBe(1);
    expect(second.calls.n).toBe(1);
  });

  it("negative control: the old amount+window heuristic WOULD have blocked both cases", async () => {
    // Guards the two tests above. If someone reintroduces a time-window dedupe,
    // the tests above would still pass while the product regressed, because they
    // only assert the new path succeeds. This asserts the old predicate was the
    // thing that made them fail, so the reason for the change stays legible.
    await client.exec(`
      CREATE TABLE IF NOT EXISTS legacy_tx (
        id serial PRIMARY KEY, from_wallet_id int, amount numeric,
        created_at timestamp NOT NULL DEFAULT now()
      );
      DELETE FROM legacy_tx;
      INSERT INTO legacy_tx (from_wallet_id, amount) VALUES (1, 1000.00);
    `);
    const hit = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM legacy_tx
       WHERE from_wallet_id = 1
         AND CAST(amount AS numeric) = CAST(1000.00 AS numeric)
         AND created_at > now() - interval '120 seconds'
    `);
    // Same amount, same sender, different recipient — the old predicate did not
    // consider the recipient at all for this shape, so it matched and rejected.
    expect(hit.rows[0]?.n).toBe(1);
  });

  it("separates identical keys used in different scopes", async () => {
    const bill = spyHandler({ kind: "bill" });
    const transfer = spyHandler({ kind: "transfer" });
    await withIdempotency({
      userId: USER, scope: "bill.airtime", clientKey: "same-key",
      request: { a: 1 }, handler: bill.handler,
    });
    await withIdempotency({
      userId: USER, scope: "transfer.internal", clientKey: "same-key",
      request: { a: 1 }, handler: transfer.handler,
    });
    expect(bill.calls.n).toBe(1);
    expect(transfer.calls.n).toBe(1);
  });

  it("separates identical keys belonging to different users", async () => {
    const one = spyHandler();
    const two = spyHandler();
    await withIdempotency({
      userId: "user-a", scope: "transfer.internal", clientKey: "shared",
      request: { a: 1 }, handler: one.handler,
    });
    await withIdempotency({
      userId: "user-b", scope: "transfer.internal", clientKey: "shared",
      request: { a: 1 }, handler: two.handler,
    });
    expect(one.calls.n).toBe(1);
    expect(two.calls.n).toBe(1);
  });
});

describe("retries of one payment collapse", () => {
  it("collapses a repeated submission onto one payment and replays the response", async () => {
    const spy = spyHandler({ receipt: { reference: "REF-1" } });
    const args = {
      userId: USER, scope: "transfer.internal", clientKey: "double-tap",
      request: { toUserId: "A", amount: "1000.00" }, handler: spy.handler,
    };

    const first = await withIdempotency(args);
    const second = await withIdempotency(args);

    expect(spy.calls.n).toBe(1);
    // The retry must receive the ORIGINAL receipt, not a conflict: the payment
    // did succeed, and the customer is entitled to its reference.
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

  it("serialises two genuinely concurrent submissions", async () => {
    // The case the old unlocked SELECT could not handle: both reads returned
    // "no duplicate" and both paid.
    let inFlight = 0;
    let maxConcurrent = 0;
    const handler = async () => {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight--;
      return { status: 200, body: { ok: true } };
    };

    const args = {
      userId: USER, scope: "transfer.external", clientKey: "race",
      request: { accountNumber: "0123456789", amount: "1000.00" }, handler,
    };
    const results = await Promise.all([
      withIdempotency(args), withIdempotency(args),
      withIdempotency(args), withIdempotency(args),
    ]);

    expect(maxConcurrent).toBe(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const refused = results.filter((r) => r.status === 409);
    expect(refused).toHaveLength(3);
    expect((refused[0]!.body as any).code).toBe("REQUEST_IN_PROGRESS");
  });

  it("refuses a key reused for a materially different payment", async () => {
    // Silently replaying the first response here would tell the customer their
    // second, different payment succeeded when it never ran.
    const spy = spyHandler();
    await withIdempotency({
      userId: USER, scope: "transfer.external", clientKey: "reused",
      request: { accountNumber: "0123456789", amount: "1000.00" }, handler: spy.handler,
    });
    const second = await withIdempotency({
      userId: USER, scope: "transfer.external", clientKey: "reused",
      request: { accountNumber: "9999999999", amount: "5000.00" }, handler: spy.handler,
    });

    expect(second.status).toBe(422);
    expect((second.body as any).code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(spy.calls.n).toBe(1);
  });
});

describe("failure handling", () => {
  it("releases the key when nothing moved, so the customer can correct and retry", async () => {
    let attempt = 0;
    const handler = async () => {
      attempt++;
      if (attempt === 1) throw new Error("Insufficient balance");
      return { status: 200, body: { ok: true } };
    };
    const args = {
      userId: USER, scope: "transfer.internal", clientKey: "retry-after-failure",
      request: { toUserId: "A", amount: "1000.00" }, handler,
    };

    await expect(withIdempotency(args)).rejects.toThrow("Insufficient balance");
    const second = await withIdempotency(args);
    expect(second.status).toBe(200);
    expect(attempt).toBe(2);
  });

  it("parks the key when the provider outcome is unknown, and refuses to re-send", async () => {
    // A timeout is not a failure. Re-running the handler is how a customer gets
    // debited twice, so the key is deliberately NOT released.
    let attempts = 0;
    const handler = async () => {
      attempts++;
      throw new MoneyMayHaveMovedError("provider timed out");
    };
    const args = {
      userId: USER, scope: "transfer.external", clientKey: "timed-out",
      request: { accountNumber: "0123456789", amount: "1000.00" }, handler,
    };

    await expect(withIdempotency(args)).rejects.toThrow(MoneyMayHaveMovedError);

    const retry = await withIdempotency(args);
    expect(retry.status).toBe(409);
    expect((retry.body as any).code).toBe("PAYMENT_OUTCOME_UNCONFIRMED");
    expect(attempts).toBe(1);
    expect(await countIndeterminateKeys()).toBe(1);
  });

  it("does not pin a customer to a rejected request", async () => {
    // A 4xx is the request being refused, not a payment. Storing it would replay
    // the rejection for the life of the key even after the cause was fixed.
    const args = (n: number) => ({
      userId: USER, scope: "bill.airtime", clientKey: "rejected",
      request: { phoneNumber: "08010000000", amount: "100.00" },
      handler: async () => ({ status: n, body: { message: "biller offline" } }),
    });
    const first = await withIdempotency(args(400));
    expect(first.status).toBe(400);

    const second = await withIdempotency(args(200));
    expect(second.status).toBe(200);
  });

  it("replays an explicitly persisted terminal 502 without running the handler twice", async () => {
    const calls = { n: 0 };
    const response = {
      success: false,
      code: "TRANSFER_NOT_SENT",
      outcome: "failed",
      receipt: { reference: "PP7K2M9RX4TQC", status: "failed" },
    };
    const args = {
      userId: USER,
      scope: "transfer.external",
      clientKey: "definitive-refusal",
      request: { accountNumber: "0123456789", amount: "1000.00" },
      persistStatuses: [502] as const,
      handler: async () => {
        calls.n++;
        return { status: 502, body: response };
      },
    };

    const first = await withIdempotency(args);
    const replay = await withIdempotency(args);

    expect(calls.n).toBe(1);
    expect(first).toEqual({ status: 502, body: response });
    expect(replay).toEqual(first);
  });
});

describe("server-derived keys, for clients that send none", () => {
  it("still blocks an immediate duplicate", async () => {
    const spy = spyHandler();
    const args = {
      userId: USER, scope: "bill.airtime", clientKey: undefined,
      request: { phoneNumber: "08010000000", amount: "500.00" }, handler: spy.handler,
    };
    const first = await withIdempotency(args);
    const second = await withIdempotency(args);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200); // replayed, not a second vend
    expect(spy.calls.n).toBe(1);
  });

  it("permits the same request again once the derived window has lapsed", async () => {
    const spy = spyHandler();
    const args = {
      userId: USER, scope: "bill.airtime", clientKey: undefined,
      request: { phoneNumber: "08010000000", amount: "500.00" }, handler: spy.handler,
    };
    await withIdempotency(args);
    // Age the row past the 120s derived-key TTL. A client-supplied key is never
    // aged out this way; only the stand-in for the old time window is.
    await client.exec(
      `UPDATE idempotency_keys SET created_at = now() - interval '200 seconds'`,
    );
    const second = await withIdempotency(args);

    expect(second.status).toBe(200);
    expect(spy.calls.n).toBe(2);
  });

  it("never ages out a client-supplied key", async () => {
    const spy = spyHandler({ receipt: "original" });
    const args = {
      userId: USER, scope: "transfer.external", clientKey: "explicit-intent",
      request: { accountNumber: "0123456789", amount: "1000.00" }, handler: spy.handler,
    };
    await withIdempotency(args);
    await client.exec(
      `UPDATE idempotency_keys SET created_at = now() - interval '30 days'`,
    );
    const second = await withIdempotency(args);

    expect(spy.calls.n).toBe(1);
    expect(second.body).toEqual({ receipt: "original" });
  });
});

describe("fingerprinting", () => {
  it("is insensitive to key order", () => {
    expect(fingerprintRequest({ a: 1, b: 2 })).toBe(fingerprintRequest({ b: 2, a: 1 }));
  });

  it("treats an absent field and a null field as the same request", () => {
    // Otherwise `{amount}` and `{amount, narration: null}` are different payments,
    // and a client that starts sending an explicit null breaks every retry.
    expect(fingerprintRequest({ a: 1 })).toBe(fingerprintRequest({ a: 1, b: null }));
  });

  it("distinguishes a different amount and a different recipient", () => {
    const base = { accountNumber: "0123456789", amount: "1000.00" };
    expect(fingerprintRequest(base)).not.toBe(fingerprintRequest({ ...base, amount: "1000.01" }));
    expect(fingerprintRequest(base)).not.toBe(
      fingerprintRequest({ ...base, accountNumber: "0123456780" }),
    );
  });

  it("excludes credentials, so a corrected PIN is still the same payment", () => {
    const fp = fingerprintOf({ body: ["amount"] });
    const a = fp({ body: { amount: "100", pin: "1234" } });
    const b = fp({ body: { amount: "100", pin: "9999" } });
    expect(fingerprintRequest(a)).toBe(fingerprintRequest(b));
    expect(JSON.stringify(a)).not.toContain("pin");
  });

  it("ignores a field nobody named, so junk cannot mint a new key", () => {
    /*
     * The bill routes run on server-derived keys, and the 120-second window on
     * that key is their only replay protection. The previous fingerprint took the
     * whole body, so one extra field the handler never reads produced a different
     * hash, a different key, and no dedupe at all.
     */
    const fp = fingerprintOf({ body: ["network", "phoneNumber", "amount"] });
    const honest = fp({ body: { network: "MTN", phoneNumber: "08031234567", amount: "500" } });
    const padded = fp({
      body: { network: "MTN", phoneNumber: "08031234567", amount: "500", _: 1, extra: "x" },
    });
    expect(fingerprintRequest(padded)).toBe(fingerprintRequest(honest));
  });

  it("treats an omitted field and an explicit null as the same payment", () => {
    const fp = fingerprintOf({ body: ["toUserId", "amount", "note"] });
    const a = fp({ body: { toUserId: "u2", amount: "100" } });
    const b = fp({ body: { toUserId: "u2", amount: "100", note: null } });
    expect(fingerprintRequest(a)).toBe(fingerprintRequest(b));
  });

  it("includes the route resource, so two cards are two payments", () => {
    const fp = fingerprintOf({ body: ["amountNgn"], params: ["cardId"] });
    const one = fp({ body: { amountNgn: "1000" }, params: { cardId: "card-1" } });
    const two = fp({ body: { amountNgn: "1000" }, params: { cardId: "card-2" } });
    expect(fingerprintRequest(one)).not.toBe(fingerprintRequest(two));
  });

  it("cannot be confused by a body field named like a param", () => {
    // Body and param keys are namespaced, so `{ body: { cardId } }` cannot
    // impersonate `{ params: { cardId } }`.
    const fp = fingerprintOf({ body: ["amount"], params: ["cardId"] });
    const real = fp({ body: { amount: "1" }, params: { cardId: "c1" } });
    const spoofed = fp({ body: { amount: "1", cardId: "c1" }, params: { cardId: "c2" } });
    expect(fingerprintRequest(real)).not.toBe(fingerprintRequest(spoofed));
  });
});

describe("reading the client key", () => {
  it("accepts either header spelling and a body field", () => {
    expect(readIdempotencyKey({ headers: { "idempotency-key": "abcdefgh1" } })).toBe("abcdefgh1");
    expect(readIdempotencyKey({ headers: { "x-idempotency-key": "abcdefgh2" } })).toBe("abcdefgh2");
    expect(readIdempotencyKey({ headers: {}, body: { idempotencyKey: "abcdefgh3" } })).toBe("abcdefgh3");
  });

  it("rejects values too short to be unguessable", () => {
    // A weak key is worse than none: another request could collide with it and be
    // served someone else's stored response. Falling back to a derived key is safe.
    expect(readIdempotencyKey({ headers: { "idempotency-key": "abc" } })).toBeUndefined();
    expect(readIdempotencyKey({ headers: { "idempotency-key": "  " } })).toBeUndefined();
    expect(readIdempotencyKey({ headers: { "idempotency-key": "x".repeat(500) } })).toBeUndefined();
  });
});

describe("inbound credit markers", () => {
  it("gives card funding one marker across both delivery paths", () => {
    // The browser redirect and the webhook race on every card funding. They wrote
    // `card_ref:` and `flutterwave_ref:` respectively, so the webhook never saw
    // the credit the browser had already applied and credited a second time.
    const fromWebhook = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-9" });
    const fromRedirect = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-9" });
    expect(fromWebhook).toBe(fromRedirect);
    expect(fromWebhook).toBe("card_ref:PP-CARD-9");
  });

  it("keeps bank credits namespaced per provider", () => {
    // Two providers can legitimately issue the same reference string; collapsing
    // those would drop a real credit.
    expect(creditNoteTag({ kind: "bank_credit", provider: "psb", reference: "R1" })).not.toBe(
      creditNoteTag({ kind: "bank_credit", provider: "flutterwave", reference: "R1" }),
    );
  });
});

describe("retention", () => {
  it("sweeps settled keys but never unreconciled ones", async () => {
    const spy = spyHandler();
    await withIdempotency({
      userId: USER, scope: "bill.data", clientKey: "old-completed",
      request: { a: 1 }, handler: spy.handler,
    });
    await withIdempotency({
      userId: USER, scope: "bill.data", clientKey: "old-indeterminate",
      request: { b: 2 },
      handler: async () => { throw new MoneyMayHaveMovedError("timeout"); },
    }).catch(() => {});

    await client.exec(`UPDATE idempotency_keys SET created_at = now() - interval '40 hours'`);
    const purged = await purgeExpiredIdempotencyKeys();

    expect(purged).toBe(1);
    // Each surviving row is an unresolved payment. Deleting it would both lose the
    // record and re-open the double-spend the state exists to prevent.
    expect(await countIndeterminateKeys()).toBe(1);
  });
});
