/**
 * The subscription biller: dunning, idempotency and audit.
 *
 * ## What the old biller did on a failed charge
 *
 * `return`. No state written, no record kept, no notification, no limit. The
 * subscription stayed due and was retried on every hourly pass for ever, and neither
 * the customer nor support could see that it had been tried at all — a cycle with no
 * ledger row was indistinguishable from a biller that had never run.
 *
 * ## What is asserted here
 *
 * 1. **Dunning.** A failure schedules a retry from the ladder, a retry is not
 *    attempted before its time, and the ladder is bounded — the subscription ends up
 *    SUSPENDED rather than retried indefinitely.
 * 2. **Idempotency, twice over.** The claim stops concurrent runs, and the partial
 *    unique index stops a duplicate charge even when the claim is bypassed entirely.
 *    The second is tested by inserting the CHARGED marker directly, which is the only
 *    way to prove the guarantee does not rest on control flow.
 * 3. **Audit.** Every outcome writes an attempt row, and a successful one links to
 *    the ledger entry it produced.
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

/**
 * Every subscription now has a biller, so every successful charge now delivers.
 *
 * A missing `billerKind` used to mean "charge, deliver nothing" — and the engine's own refusal
 * branch says why that could not stand: "charging on the hope that delivery works anyway would be
 * theft." A subscription with no target debits with `toWalletId: null` and buys nothing. So a null
 * target is refused like a broken one, and these fixtures carry real airtime targets.
 *
 * Airtime specifically, because `pricing.ts` does not re-price it and adds no convenience fee to it
 * — so the charged figure stays the stored amount and every money assertion below still means what
 * it meant before delivery existed.
 *
 * Mocked as `delivered`. The real `deliverBill` would find no provider configured, answer
 * `unconfigured`, and refund — silently undoing the debit these tests are asserting. `deliveries`
 * is exported so a test can also check that the vend was attempted at all, which is the property
 * that was missing when a charge could legitimately deliver nothing.
 */
const deliveries: any[] = [];
vi.mock("../../bills.js", () => ({
  deliverBill: async (opts: any) => {
    deliveries.push(opts);
    return { status: "delivered", providerRef: `TEST-${opts.transactionId}` };
  },
}));

const { billSubscription, processSubscriptionQueue, resumeSubscription, billingHistory } =
  await import("../engine");
const { DUNNING_SCHEDULE_HOURS, MAX_ATTEMPTS_PER_CYCLE, cycleKeyFor } = await import("../policy");

const USER = "u1";
const AMOUNT = 2_000;
const FUNDED = 50_000;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY,
postal_code                   varchar
);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(12,2) NOT NULL DEFAULT '0.00',
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      gateway_transaction_reference text,
      from_wallet_id integer,
      to_wallet_id integer,
      amount numeric(10,2) NOT NULL,
      available_balance_before numeric(12,2),
      available_balance_after numeric(12,2),
      type text NOT NULL,
      direction text,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp DEFAULT now(),
      assigned_admin_id text,
      transfer_note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE subscriptions (
      id serial PRIMARY KEY,
      wallet_id integer NOT NULL,
      name text NOT NULL,
      amount numeric(10,2) NOT NULL,
      frequency text NOT NULL DEFAULT 'monthly',
      next_payment_date timestamp NOT NULL,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now(),
      status text NOT NULL DEFAULT 'ACTIVE',
      retry_count integer NOT NULL DEFAULT 0,
      next_retry_at timestamp,
      last_attempt_at timestamp,
      last_charged_at timestamp,
      last_failure_reason text,
      current_cycle_key text,
      -- Delivery target, added with migrate_subscription_delivery.ts. Present here
      -- because drizzle selects every column the schema declares, so a table without
      -- them fails the claiming SELECT before any charge is even attempted.
      biller_kind text,
      biller_params jsonb,
      -- Customer pause, and the MANDATE: evidence the customer authorised this standing debit,
      -- plus the ceiling it may not exceed. Nullable exactly as in the migration, so these rows
      -- exercise the grandfathering path — a null ceiling must never be re-priced upward.
      paused_at timestamp,
      authorised_at timestamp,
      authorisation_method text,
      authorised_max_amount numeric(12,2),
      -- The cycle already warned about by the pre-debit sweep.
      last_warned_cycle_key text,
      updated_at timestamp DEFAULT now()
    );
    CREATE TABLE subscription_billing_attempts (
      id serial PRIMARY KEY,
      subscription_id integer NOT NULL,
      wallet_id integer NOT NULL,
      cycle_key text NOT NULL,
      attempt_number integer NOT NULL,
      outcome text NOT NULL,
      amount numeric(12,2) NOT NULL,
      balance_at_attempt numeric(12,2),
      transaction_id integer,
      detail text,
      -- Delivery outcome, added with migrate_subscription_delivery.ts. Same reason.
      delivery_status text,
      delivery_ref text,
      delivery_detail text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX subscription_billing_attempts_charged_cycle_idx
      ON subscription_billing_attempts (subscription_id, cycle_key)
      WHERE outcome = 'CHARGED';
  `);
});

let walletId: number;
let subId: number;

/** The cycle the fixture subscription is due for. */
const DUE = new Date("2026-03-01T00:00:00.000Z");
/** A "now" comfortably after the due date. */
const NOW = new Date("2026-03-02T10:00:00.000Z");

beforeEach(async () => {
  await client.exec(`
    DELETE FROM subscription_billing_attempts; DELETE FROM transactions;
    DELETE FROM subscriptions; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
  `);
  const w: any = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '${FUNDED}.00') RETURNING id`,
  );
  walletId = w.rows[0].id;
  const s: any = await client.query(
    `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, biller_kind, biller_params)
       VALUES (${walletId}, 'MTN airtime', '${AMOUNT}.00', 'monthly', '${DUE.toISOString()}',
               'airtime', '{"network":"MTN","phoneNumber":"08031234567"}') RETURNING id`,
  );
  subId = s.rows[0].id;
});

afterAll(async () => {
  await client.close();
});

async function sub(): Promise<any> {
  const r: any = await client.query(`SELECT * FROM subscriptions WHERE id = ${subId}`);
  return r.rows[0];
}
async function balance(): Promise<number> {
  const r: any = await client.query(`SELECT balance FROM wallets WHERE id = ${walletId}`);
  return parseFloat(r.rows[0].balance);
}
async function ledgerRows(): Promise<any[]> {
  const r: any = await client.query(`SELECT * FROM transactions WHERE type = 'subscription' ORDER BY id`);
  return r.rows;
}
async function attemptRows(): Promise<any[]> {
  const r: any = await client.query(
    `SELECT * FROM subscription_billing_attempts WHERE subscription_id = ${subId} ORDER BY id`,
  );
  return r.rows;
}
async function setBalance(value: number): Promise<void> {
  await client.query(`UPDATE wallets SET balance = '${value.toFixed(2)}' WHERE id = ${walletId}`);
}

describe("a successful charge", () => {
  it("debits, writes one ledger row, advances the cycle and records the attempt", async () => {
    const result = await billSubscription(subId, { now: NOW });

    expect(result).toMatchObject({ outcome: "CHARGED", amount: AMOUNT, attemptNumber: 1 });
    expect(await balance()).toBe(FUNDED - AMOUNT);

    const ledger = await ledgerRows();
    expect(ledger).toHaveLength(1);
    expect(parseFloat(ledger[0].amount)).toBe(AMOUNT);
    // Running-balance snapshot must reconcile against the wallet it produced.
    expect(parseFloat(ledger[0].available_balance_before)).toBe(FUNDED);
    expect(parseFloat(ledger[0].available_balance_after)).toBe(FUNDED - AMOUNT);

    const row = await sub();
    expect(row.status).toBe("ACTIVE");
    expect(row.retry_count).toBe(0);
    expect(row.next_retry_at).toBeNull();
    expect(row.last_charged_at).not.toBeNull();
    expect(new Date(row.next_payment_date).toISOString()).toBe("2026-04-01T00:00:00.000Z");

    const attempts = await attemptRows();
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe("CHARGED");
    // The audit row points at the ledger entry, so the two views reconcile without
    // anybody having to infer the link.
    expect(attempts[0].transaction_id).toBe(ledger[0].id);
    expect(attempts[0].cycle_key).toBe(cycleKeyFor(DUE));
  });

  it("is not due again until the next cycle", async () => {
    await billSubscription(subId, { now: NOW });
    const second = await billSubscription(subId, { now: NOW });
    expect(second).toBeNull();
    expect(await ledgerRows()).toHaveLength(1);
  });
});

describe("dunning on insufficient funds", () => {
  beforeEach(async () => {
    await setBalance(10);
  });

  it("charges nothing, records the failure and schedules the first retry", async () => {
    const result = await billSubscription(subId, { now: NOW });

    expect(result).toMatchObject({ outcome: "INSUFFICIENT_FUNDS", attemptNumber: 1 });
    expect(await balance()).toBe(10);
    expect(await ledgerRows()).toHaveLength(0);

    const row = await sub();
    expect(row.status).toBe("PAST_DUE");
    expect(row.retry_count).toBe(1);
    expect(row.last_failure_reason).toBe("INSUFFICIENT_FUNDS");
    // Still owed: the cycle is NOT skipped to next month.
    expect(new Date(row.next_payment_date).toISOString()).toBe(DUE.toISOString());
    // Retry scheduled at the first rung of the ladder.
    const expected = NOW.getTime() + DUNNING_SCHEDULE_HOURS[0] * 3_600_000;
    expect(new Date(row.next_retry_at).getTime()).toBe(expected);

    const attempts = await attemptRows();
    expect(attempts).toHaveLength(1);
    expect(attempts[0].outcome).toBe("INSUFFICIENT_FUNDS");
    // The balance observed under lock is recorded, which is what makes a dispute
    // answerable months later.
    expect(parseFloat(attempts[0].balance_at_attempt)).toBe(10);
  });

  it("does not retry before the scheduled time", async () => {
    await billSubscription(subId, { now: NOW });

    const tooSoon = new Date(NOW.getTime() + 60 * 60 * 1000); // one hour later
    const result = await billSubscription(subId, { now: tooSoon });

    expect(result).toBeNull();
    expect((await attemptRows())).toHaveLength(1);
  });

  it("retries once the scheduled time arrives, and charges when funded", async () => {
    await billSubscription(subId, { now: NOW });

    const due = new Date(NOW.getTime() + DUNNING_SCHEDULE_HOURS[0] * 3_600_000 + 1000);
    await setBalance(FUNDED);
    const result = await billSubscription(subId, { now: due });

    expect(result).toMatchObject({ outcome: "CHARGED", attemptNumber: 2 });
    expect(await balance()).toBe(FUNDED - AMOUNT);

    const row = await sub();
    // Recovered fully: back to ACTIVE, counter cleared, cycle advanced.
    expect(row.status).toBe("ACTIVE");
    expect(row.retry_count).toBe(0);
    expect(row.next_retry_at).toBeNull();
    expect(new Date(row.next_payment_date).toISOString()).toBe("2026-04-01T00:00:00.000Z");

    const attempts = await attemptRows();
    expect(attempts.map((a) => a.outcome)).toEqual(["INSUFFICIENT_FUNDS", "CHARGED"]);
  });

  it("suspends the subscription once the ladder is exhausted, rather than retrying for ever", async () => {
    let now = NOW;
    // Walk the whole ladder with an underfunded wallet.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_CYCLE; attempt += 1) {
      const result = await billSubscription(subId, { now });
      expect(result?.attemptNumber).toBe(attempt);
      const row = await sub();
      if (attempt < MAX_ATTEMPTS_PER_CYCLE) {
        expect(result!.outcome).toBe("INSUFFICIENT_FUNDS");
        expect(row.status).toBe("PAST_DUE");
        now = new Date(new Date(row.next_retry_at).getTime() + 1000);
      } else {
        expect(result!.outcome).toBe("ABANDONED");
        expect(row.status).toBe("SUSPENDED");
        expect(row.is_active).toBe(false);
        expect(row.next_retry_at).toBeNull();
      }
    }

    // Nothing was ever charged, and the history explains every attempt.
    expect(await balance()).toBe(10);
    expect(await ledgerRows()).toHaveLength(0);
    const attempts = await attemptRows();
    expect(attempts).toHaveLength(MAX_ATTEMPTS_PER_CYCLE);
    expect(attempts.at(-1)!.outcome).toBe("ABANDONED");

    // And a suspended subscription is no longer picked up at all.
    const later = new Date(now.getTime() + 30 * 24 * 3_600_000);
    expect(await billSubscription(subId, { now: later })).toBeNull();
  });

  it("counts retries per cycle, so one bad month cannot suspend a paying customer", async () => {
    // Fail once on the March cycle…
    await billSubscription(subId, { now: NOW });
    expect((await sub()).retry_count).toBe(1);

    // …then pay it, which advances to April and clears the counter.
    await setBalance(FUNDED);
    const retryAt = new Date(NOW.getTime() + DUNNING_SCHEDULE_HOURS[0] * 3_600_000 + 1000);
    await billSubscription(subId, { now: retryAt });
    expect((await sub()).retry_count).toBe(0);

    // A failure on the April cycle starts again at attempt 1, not attempt 3.
    await setBalance(0);
    const april = new Date("2026-04-02T00:00:00.000Z");
    const result = await billSubscription(subId, { now: april });
    expect(result).toMatchObject({ outcome: "INSUFFICIENT_FUNDS", attemptNumber: 1 });
  });
});

describe("idempotency does not depend on control flow", () => {
  it("charges once when two billers run the same subscription concurrently", async () => {
    const [a, b] = await Promise.all([
      billSubscription(subId, { now: NOW }),
      billSubscription(subId, { now: NOW }),
    ]);

    const charged = [a, b].filter((r) => r?.outcome === "CHARGED");
    expect(charged).toHaveLength(1);
    expect(await balance()).toBe(FUNDED - AMOUNT);
    expect(await ledgerRows()).toHaveLength(1);
  });

  it("REFUSES a second charge for a cycle even when the claim is bypassed", async () => {
    /*
     * This is the test that matters most.
     *
     * The claim (FOR UPDATE SKIP LOCKED plus a re-read) protects against the races we
     * thought of. The unique index protects against the ones we did not — a crash
     * between the debit and the date advance, say, which would leave the subscription
     * looking due for a cycle it had already paid.
     *
     * Simulated by writing the CHARGED marker directly and rewinding the date, so the
     * biller genuinely believes the cycle is unpaid. The insert must fail and take
     * the debit down with it.
     */
    await client.query(
      `INSERT INTO subscription_billing_attempts
         (subscription_id, wallet_id, cycle_key, attempt_number, outcome, amount)
       VALUES (${subId}, ${walletId}, '${cycleKeyFor(DUE)}', 1, 'CHARGED', '${AMOUNT}.00')`,
    );

    await expect(billSubscription(subId, { now: NOW })).rejects.toThrow();

    // The debit rolled back with the rejected insert. This is the guarantee.
    expect(await balance()).toBe(FUNDED);
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("allows a charge for the NEXT cycle, so the index does not block legitimate billing", async () => {
    // The index is scoped to (subscription, cycle) — the point is that it must not
    // turn into "this subscription can only ever be charged once".
    await billSubscription(subId, { now: NOW });
    const april = new Date("2026-04-02T00:00:00.000Z");
    const second = await billSubscription(subId, { now: april });

    expect(second?.outcome).toBe("CHARGED");
    expect(await ledgerRows()).toHaveLength(2);
    expect(await balance()).toBe(FUNDED - AMOUNT * 2);
  });

  it("permits many failed attempts per cycle — the index only constrains successes", async () => {
    await setBalance(0);
    let now = NOW;
    for (let i = 0; i < 3; i += 1) {
      await billSubscription(subId, { now });
      now = new Date(new Date((await sub()).next_retry_at).getTime() + 1000);
    }
    // Three failures for one cycle, all recorded, none rejected by the index.
    const attempts = await attemptRows();
    expect(attempts).toHaveLength(3);
    expect(attempts.every((a) => a.cycle_key === cycleKeyFor(DUE))).toBe(true);
  });
});

describe("a subscription the biller must refuse to charge", () => {
  it("suspends a stored amount that is not a positive number", async () => {
    /*
     * The column has a CHECK constraint now, but this is the code that would reapply
     * a poisoned amount on every cycle, so it verifies what it reads. The constraint
     * has to be dropped to create the row at all — which is the point: the guard
     * exists for data that got in before the constraint did.
     */
    await client.query(`UPDATE subscriptions SET amount = '-500.00' WHERE id = ${subId}`);

    const result = await billSubscription(subId, { now: NOW });

    expect(result?.outcome).toBe("INVALID_AMOUNT");
    // A negative amount would have been a standing CREDIT to the customer.
    expect(await balance()).toBe(FUNDED);
    const row = await sub();
    expect(row.status).toBe("SUSPENDED");
    expect(row.is_active).toBe(false);
    expect((await attemptRows())[0].outcome).toBe("INVALID_AMOUNT");
  });

  it("suspends a subscription pointing at a wallet that no longer exists", async () => {
    await client.query(`UPDATE subscriptions SET wallet_id = 999999 WHERE id = ${subId}`);

    const result = await billSubscription(subId, { now: NOW });

    expect(result?.outcome).toBe("ERROR");
    const row = await sub();
    expect(row.status).toBe("SUSPENDED");
    expect(row.last_failure_reason).toBe("WALLET_MISSING");
  });

  it("never bills a cancelled subscription", async () => {
    await client.query(
      `UPDATE subscriptions SET is_active = false, status = 'CANCELLED' WHERE id = ${subId}`,
    );
    expect(await billSubscription(subId, { now: NOW })).toBeNull();
    expect(await ledgerRows()).toHaveLength(0);
  });
});

describe("the queue", () => {
  it("drains every due subscription and summarises the outcomes", async () => {
    // A second customer who can pay, and a third who cannot.
    for (const [id, bal] of [["u2", FUNDED], ["u3", 0]] as const) {
      await client.query(`INSERT INTO users (id) VALUES ('${id}')`);
      const w: any = await client.query(
        `INSERT INTO wallets (user_id, balance) VALUES ('${id}', '${bal}.00') RETURNING id`,
      );
      await client.query(
        `INSERT INTO subscriptions (wallet_id, name, amount, frequency, next_payment_date, biller_kind, biller_params)
           VALUES (${w.rows[0].id}, 'MTN airtime', '1000.00', 'monthly', '${DUE.toISOString()}',
                   'airtime', '{"network":"MTN","phoneNumber":"08031234567"}')`,
      );
    }

    const summary = await processSubscriptionQueue({ now: NOW });

    expect(summary.claimed).toBe(3);
    expect(summary.charged).toBe(2);
    expect(summary.insufficientFunds).toBe(1);
    expect(summary.chargedAmount).toBe(AMOUNT + 1000);
  });

  it("stops rather than spinning when the remaining rows cannot progress", async () => {
    await setBalance(0);
    // One pass: the sub fails, is scheduled into the future, and the loop must exit
    // rather than re-scanning the same row for ever.
    const summary = await processSubscriptionQueue({ now: NOW, batchSize: 10 });
    expect(summary.claimed).toBe(1);
    expect(summary.insufficientFunds).toBe(1);
    expect(await attemptRows()).toHaveLength(1);
  });
});

describe("resuming a suspended subscription", () => {
  async function suspend(): Promise<void> {
    await client.query(
      `UPDATE subscriptions SET is_active = false, status = 'SUSPENDED', retry_count = ${MAX_ATTEMPTS_PER_CYCLE},
              last_failure_reason = 'ABANDONED' WHERE id = ${subId}`,
    );
  }

  it("reactivates it without charging anything immediately", async () => {
    await suspend();
    const resumed = await resumeSubscription(subId, walletId, { now: NOW });

    expect(resumed).not.toBeNull();
    // Deliberately does not debit: taking money the instant someone presses resume,
    // for a period they did not have the service, is how a recovery becomes a dispute.
    expect(await balance()).toBe(FUNDED);
    const row = await sub();
    expect(row.status).toBe("ACTIVE");
    expect(row.is_active).toBe(true);
    expect(row.retry_count).toBe(0);
  });

  it("bills the next pass from a fresh cycle", async () => {
    await suspend();
    await resumeSubscription(subId, walletId, { now: NOW });

    const result = await billSubscription(subId, { now: new Date(NOW.getTime() + 1000) });
    expect(result?.outcome).toBe("CHARGED");
    // Attempt 1 of the new cycle, not a continuation of the abandoned one.
    expect(result?.attemptNumber).toBe(1);
  });

  it("refuses to resume a subscription belonging to another wallet", async () => {
    await suspend();
    const resumed = await resumeSubscription(subId, walletId + 999, { now: NOW });
    expect(resumed).toBeNull();
    expect((await sub()).status).toBe("SUSPENDED");
  });

  it("refuses to resume one that is not suspended", async () => {
    expect(await resumeSubscription(subId, walletId, { now: NOW })).toBeNull();
  });
});

describe("billing history", () => {
  it("returns every attempt, newest first", async () => {
    await setBalance(0);
    await billSubscription(subId, { now: NOW });
    const retryAt = new Date(new Date((await sub()).next_retry_at).getTime() + 1000);
    await setBalance(FUNDED);
    await billSubscription(subId, { now: retryAt });

    const history = await billingHistory(subId);
    expect(history).toHaveLength(2);
    expect(history[0].outcome).toBe("CHARGED");
    expect(history[1].outcome).toBe("INSUFFICIENT_FUNDS");
  });
});
