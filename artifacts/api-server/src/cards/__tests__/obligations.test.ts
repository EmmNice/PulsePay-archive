/**
 * Recoverable debts: raising them, recovering them in instalments, and the restriction that
 * applies while one is outstanding.
 *
 * Real Postgres (PGlite), because the guarantees under test ARE database constraints:
 * `UNIQUE (source, source_ref)` is what makes "posted exactly once" true of a redelivered
 * reversal, and the guarded `outstanding_ngn >= amount` update is what stops two concurrent
 * credits recovering the same instalment twice. Asserting those against a fake would test
 * the fake.
 *
 * The through-line in every assertion: **money is never created and never quietly lost.**
 * A debt is recovered, partially recovered and left visible, or written off by a named
 * human — there is no fourth outcome.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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

const obligations = await import("../obligations.js");

const USER = "user-1";
const OTHER = "user-2";
/** $3 at ₦1,650 less the 1.5% conversion fee. */
const DEBT_NGN = 4875.75;
const RATE = 1650;

async function resetDb() {
  await client.exec(`
    DROP TABLE IF EXISTS card_obligation_recoveries;
    DROP TABLE IF EXISTS card_obligations;
    DROP TABLE IF EXISTS transactions;
    DROP TABLE IF EXISTS wallets;
    DROP TABLE IF EXISTS users;

    CREATE TABLE users (id varchar PRIMARY KEY,
postal_code                   varchar
);
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id text NOT NULL UNIQUE,
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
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
    CREATE TABLE card_obligations (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      source text NOT NULL,
      source_ref text NOT NULL,
      card_id text,
      provider text,
      provider_ref text,
      reason text NOT NULL,
      amount_usd numeric(14,4),
      amount_ngn numeric(14,2) NOT NULL,
      fx_base_rate numeric(14,4),
      recovered_ngn numeric(14,2) NOT NULL DEFAULT '0.00',
      outstanding_ngn numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'OUTSTANDING',
      written_off_by text,
      settled_at timestamp,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    -- The "exactly once" guarantee.
    CREATE UNIQUE INDEX card_obligations_source_idx ON card_obligations (source, source_ref);
    CREATE TABLE card_obligation_recoveries (
      id serial PRIMARY KEY,
      obligation_id integer NOT NULL,
      user_id varchar NOT NULL,
      source text NOT NULL,
      amount_ngn numeric(14,2) NOT NULL,
      transaction_id integer,
      created_at timestamp NOT NULL DEFAULT now()
    );

    INSERT INTO users (id) VALUES ('${USER}'), ('${OTHER}');
    INSERT INTO wallets (user_id, balance) VALUES ('${USER}', '0.00'), ('${OTHER}', '50000.00');
  `);
}

async function rows(sql: string): Promise<Record<string, unknown>[]> {
  return (await client.query(sql)).rows as Record<string, unknown>[];
}
async function balance(userId = USER): Promise<number> {
  const [w] = await rows(`SELECT balance FROM wallets WHERE user_id = '${userId}'`);
  return parseFloat(String(w.balance));
}
async function setBalance(amount: number, userId = USER): Promise<void> {
  await client.query(
    `UPDATE wallets SET balance = '${amount.toFixed(2)}' WHERE user_id = '${userId}'`,
  );
}
function reversal(over: Partial<Parameters<typeof obligations.raiseAndRecoverObligation>[0]> = {}) {
  return {
    userId: USER,
    source: "WITHDRAWAL_REVERSAL" as const,
    sourceRef: "77",
    reason: "Card withdrawal reversed by issuer — card ···4242",
    amountNgn: DEBT_NGN,
    amountUsd: 3,
    fxBaseRate: RATE,
    cardId: "card_1",
    provider: "swerv",
    providerRef: "swerv_ref_1",
    ...over,
  };
}

beforeAll(resetDb);
beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// ── Raising and recovering ───────────────────────────────────────────────────

describe("raising a debt for a reversed withdrawal", () => {
  it("recovers it in full immediately when the funds are there", async () => {
    await setBalance(10000);
    const result = await obligations.raiseAndRecoverObligation(reversal());

    expect(result.raised).toBe(true);
    expect(result.recoveredNgn).toBe(DEBT_NGN);
    expect(result.outstandingNgn).toBe(0);
    expect(result.settled).toBe(true);
    expect(await balance()).toBe(10000 - DEBT_NGN);

    const [row] = await rows("SELECT * FROM card_obligations");
    expect(row.status).toBe("SETTLED");
    expect(row.settled_at).not.toBeNull();
    expect(parseFloat(String(row.outstanding_ngn))).toBe(0);
  });

  it("writes a ledger row that says exactly why the debit happened", async () => {
    // "Never debit a wallet without recording exactly why the debit occurred."
    await setBalance(10000);
    await obligations.raiseAndRecoverObligation(reversal());

    const [txn] = await rows(
      `SELECT * FROM transactions WHERE type = 'card_reversal_recovery'`,
    );
    expect(parseFloat(String(txn.amount))).toBe(DEBT_NGN);
    expect(txn.direction).toBe("DEBIT");
    // The note carries the reason verbatim, so the statement line explains itself without
    // a lookup.
    expect(String(txn.note)).toContain("Recovery of reversed card withdrawal");
    expect(String(txn.note)).toContain("reversed by issuer");
    // Traceable back to the obligation, and out to the provider's reference.
    expect(String(txn.note)).toMatch(/obligation #\d+/);
    expect(txn.gateway_transaction_reference).toBe("swerv_ref_1");
  });

  it("writes an audit line per instalment, not a running total", async () => {
    await setBalance(10000);
    await obligations.raiseAndRecoverObligation(reversal());
    const [o] = await rows("SELECT * FROM card_obligations");
    const recoveries = await obligations.recoveriesFor(Number(o.id));

    expect(recoveries).toHaveLength(1);
    expect(recoveries[0].source).toBe("NGN_WALLET");
    expect(parseFloat(String(recoveries[0].amountNgn))).toBe(DEBT_NGN);
    // Linked to the wallet ledger row — the other end of the audit trail.
    expect(recoveries[0].transactionId).not.toBeNull();
  });

  it("recovers what is available and keeps the rest outstanding", async () => {
    await setBalance(1000);
    const result = await obligations.raiseAndRecoverObligation(reversal());

    expect(result.recoveredNgn).toBe(1000);
    expect(result.outstandingNgn).toBe(DEBT_NGN - 1000);
    expect(result.settled).toBe(false);
    // Drained, never negative. No overdraft is invented.
    expect(await balance()).toBe(0);

    const [row] = await rows("SELECT * FROM card_obligations");
    expect(row.status).toBe("OUTSTANDING");
    expect(parseFloat(String(row.recovered_ngn))).toBe(1000);
  });

  it("recovers nothing from an empty wallet, and does not go negative", async () => {
    const result = await obligations.raiseAndRecoverObligation(reversal());
    expect(result.recoveredNgn).toBe(0);
    expect(result.outstandingNgn).toBe(DEBT_NGN);
    expect(await balance()).toBe(0);
    expect(await rows(`SELECT * FROM transactions`)).toHaveLength(0);
  });

  it("records the provider figures for reconciliation", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    const [row] = await rows("SELECT * FROM card_obligations");
    expect(parseFloat(String(row.amount_usd))).toBe(3);
    expect(parseFloat(String(row.fx_base_rate))).toBe(RATE);
    expect(row.provider_ref).toBe("swerv_ref_1");
    expect(String(row.reason)).toContain("reversed by issuer");
  });
});

// ── Exactly once ─────────────────────────────────────────────────────────────

describe("posted exactly once", () => {
  it("raises one debt when the reversal is delivered twice", async () => {
    await setBalance(10000);
    const first = await obligations.raiseAndRecoverObligation(reversal());
    const second = await obligations.raiseAndRecoverObligation(reversal());

    expect(first.raised).toBe(true);
    expect(second.raised).toBe(false);
    expect(second.recoveredNgn).toBe(0);
    expect(await rows("SELECT * FROM card_obligations")).toHaveLength(1);
    // Debited once, not twice.
    expect(await balance()).toBe(10000 - DEBT_NGN);
  });

  it("raises one debt when two deliveries race, because the index decides", async () => {
    await setBalance(10000);
    await Promise.all([
      obligations.raiseAndRecoverObligation(reversal()),
      obligations.raiseAndRecoverObligation(reversal()),
    ]);
    expect(await rows("SELECT * FROM card_obligations")).toHaveLength(1);
    expect(await balance()).toBe(10000 - DEBT_NGN);
  });

  it("treats two different withdrawals as two debts", async () => {
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "77" }));
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "78" }));
    expect(await rows("SELECT * FROM card_obligations")).toHaveLength(2);
    expect(await obligations.outstandingNgnFor(USER)).toBe(DEBT_NGN * 2);
  });

  it("recovers each instalment once when two credits race", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    await setBalance(1000);
    await Promise.all([obligations.recoverObligations(USER), obligations.recoverObligations(USER)]);
    // ₦1,000 was available and ₦1,000 was taken — not ₦2,000.
    expect(await balance()).toBe(0);
    const [row] = await rows("SELECT * FROM card_obligations");
    expect(parseFloat(String(row.recovered_ngn))).toBe(1000);
  });
});

// ── Recovery as money arrives ────────────────────────────────────────────────

describe("recovering against incoming funds", () => {
  it("settles the debt in instalments as money arrives", async () => {
    await obligations.raiseAndRecoverObligation(reversal());

    await setBalance(2000);
    let r = await obligations.recoverObligations(USER);
    expect(r.recoveredNgn).toBe(2000);
    expect(r.outstandingNgn).toBe(DEBT_NGN - 2000);

    await setBalance(DEBT_NGN - 2000);
    r = await obligations.recoverObligations(USER);
    expect(r.recoveredNgn).toBe(DEBT_NGN - 2000);
    expect(r.outstandingNgn).toBe(0);

    // Three lines for three movements, so each debit is separately explainable.
    const [row] = await rows("SELECT * FROM card_obligations");
    expect(row.status).toBe("SETTLED");
    const recoveries = await obligations.recoveriesFor(Number(row.id));
    expect(recoveries).toHaveLength(2);
    expect(await rows(`SELECT * FROM transactions`)).toHaveLength(2);
  });

  it("is a no-op when nothing is owed", async () => {
    await setBalance(5000);
    const r = await obligations.recoverObligations(USER);
    expect(r.recoveredNgn).toBe(0);
    expect(await balance()).toBe(5000);
  });

  it("puts available funds against the oldest debt first", async () => {
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "older", amountNgn: 50000 }));
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "newer", amountNgn: 500 }));

    await setBalance(500);
    const r = await obligations.recoverObligations(USER);

    // The ₦500 goes to the older debt, not to whichever debt it happens to close. Closing
    // the newer one would optimise for "debts settled" over "oldest debt first", which is
    // not a goal and would look arbitrary on a statement.
    expect(r.recoveredNgn).toBe(500);
    const older = await rows(`SELECT * FROM card_obligations WHERE source_ref = 'older'`);
    expect(parseFloat(String(older[0].recovered_ngn))).toBe(500);
    const newer = await rows(`SELECT * FROM card_obligations WHERE source_ref = 'newer'`);
    expect(parseFloat(String(newer[0].recovered_ngn))).toBe(0);
    // Either way the total owed falls by exactly what was available.
    expect(await obligations.outstandingNgnFor(USER)).toBe(50000 + 500 - 500);
  });

  it("continues to the next debt after fully settling one, rather than stopping", async () => {
    /*
     * Deliberately different from `feeRecovery`, which breaks at the first row it cannot
     * cover because its rows are uniform fees. Debts here are arbitrary amounts, so
     * stopping after the first would leave a settleable debt unsettled — and the
     * instruction is to recover whatever is available.
     */
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "first", amountNgn: 1000 }));
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "second", amountNgn: 1000 }));

    // Enough to clear the first and half of the second.
    await setBalance(1500);
    const r = await obligations.recoverObligations(USER);

    expect(r.recoveredNgn).toBe(1500);
    expect(await balance()).toBe(0);
    const settled = await rows(`SELECT * FROM card_obligations WHERE status = 'SETTLED'`);
    expect(settled).toHaveLength(1);
    expect(settled[0].source_ref).toBe("first");
    const second = await rows(`SELECT * FROM card_obligations WHERE source_ref = 'second'`);
    expect(parseFloat(String(second[0].recovered_ngn))).toBe(500);
    expect(await obligations.outstandingNgnFor(USER)).toBe(500);
  });

  it("never throws, so a recovery problem cannot fail a completed top-up", async () => {
    await client.exec(`DROP TABLE card_obligations`);
    await expect(obligations.recoverObligations(USER)).resolves.toMatchObject({
      recoveredNgn: 0,
    });
  });

  it("does not touch another customer's wallet", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    await obligations.recoverObligations(USER);
    expect(await balance(OTHER)).toBe(50000);
  });
});

// ── The recovery order ───────────────────────────────────────────────────────

describe("recovery draws on the naira wallet, and only the naira wallet", () => {
  it("recovers from the NGN wallet, which is where the money was credited", async () => {
    /*
     * A settled decision, not a limitation. PulsePay keeps USD on the card inside the Cards
     * section and does not have a per-user USD wallet, so the naira wallet is the correct
     * and only source: the withdrawal credited it after conversion, so the naira IS the
     * debt, and recovering it undoes exactly what was done.
     */
    await setBalance(10000);
    const result = await obligations.raiseAndRecoverObligation(reversal());
    expect(result.drawnFrom).toEqual(["NGN_WALLET"]);

    const [row] = await rows("SELECT * FROM card_obligations");
    const recoveries = await obligations.recoveriesFor(Number(row.id));
    expect(recoveries.every((r) => r.source === "NGN_WALLET")).toBe(true);
  });

  it("never touches the card balance", async () => {
    /*
     * The card balance is the PROVIDER's figure, not a fund PulsePay can spend. A reversal
     * has just returned the withdrawn value to the card at Swerv, so debiting it here would
     * leave our balance disagreeing with Swerv's — and making them agree would mean
     * withdrawing from the card again, which is the operation that just reversed.
     *
     * Asserted against a card row so this cannot regress into "recover from wherever there
     * is USD", which looks reasonable and quietly desynchronises the card.
     */
    await client.exec(`
      CREATE TABLE IF NOT EXISTS virtual_cards (
        id serial PRIMARY KEY, user_id varchar NOT NULL, card_id text NOT NULL UNIQUE,
        currency text DEFAULT 'USD', balance numeric(10,2) NOT NULL DEFAULT '0.00',
        status text NOT NULL DEFAULT 'active'
      );
      DELETE FROM virtual_cards;
      INSERT INTO virtual_cards (user_id, card_id, currency, balance)
        VALUES ('${USER}', 'card_1', 'USD', '25.00');
    `);
    // No naira at all, so recovery has nothing to take — and must not reach for the $25.
    await obligations.raiseAndRecoverObligation(reversal());

    const [card] = await rows(`SELECT balance FROM virtual_cards WHERE card_id = 'card_1'`);
    expect(parseFloat(String(card.balance))).toBe(25);
    expect(await obligations.outstandingNgnFor(USER)).toBe(DEBT_NGN);
  });

  it("recovers at the rate the original credit used, not a current one", async () => {
    /*
     * The debt is the naira actually credited. Recomputing it from the USD at some later
     * rate would turn a provider's reversal into an FX trade against a customer who did
     * nothing wrong — the same reason cards/reversal.ts uses the historical rate.
     */
    await setBalance(10000);
    await obligations.raiseAndRecoverObligation(reversal({ amountNgn: DEBT_NGN, fxBaseRate: 900 }));
    // ₦4,875.75 is taken — not $3 × 900 = ₦2,700, and not $3 × today's rate.
    expect(await balance()).toBe(10000 - DEBT_NGN);
  });
});

// ── The restriction ──────────────────────────────────────────────────────────

describe("the financial-recovery restriction", () => {
  it("is on while a debt is outstanding and off the moment it is settled", async () => {
    expect((await obligations.recoveryRestrictionFor(USER)).restricted).toBe(false);

    await obligations.raiseAndRecoverObligation(reversal());
    let state = await obligations.recoveryRestrictionFor(USER);
    expect(state.restricted).toBe(true);
    expect(state.outstandingNgn).toBe(DEBT_NGN);

    await setBalance(DEBT_NGN);
    await obligations.recoverObligations(USER);

    state = await obligations.recoveryRestrictionFor(USER);
    // Derived from the debt, not a stored flag — so it lifts with no cleanup step that
    // could fail and leave someone locked out of their own money.
    expect(state.restricted).toBe(false);
    expect(state.outstandingNgn).toBe(0);
  });

  it("stays on through a partial recovery", async () => {
    await setBalance(1000);
    await obligations.raiseAndRecoverObligation(reversal());
    const state = await obligations.recoveryRestrictionFor(USER);
    expect(state.restricted).toBe(true);
    expect(state.outstandingNgn).toBe(DEBT_NGN - 1000);
  });

  it("does not restrict a customer who owes nothing", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    expect((await obligations.recoveryRestrictionFor(OTHER)).restricted).toBe(false);
  });

  it("fails open, so a database problem cannot strand someone who owes nothing", async () => {
    // This gate protects PulsePay's recovery position, not the customer's money, and the
    // KYC, compliance, PIN and fraud gates all still stand in front of every route it is
    // applied to.
    await client.exec(`DROP TABLE card_obligations`);
    expect((await obligations.recoveryRestrictionFor(USER)).restricted).toBe(false);
  });
});

describe("the binding guard inside debitWallet", () => {
  async function walletId(userId = USER): Promise<number> {
    const [w] = await rows(`SELECT id FROM wallets WHERE user_id = '${userId}'`);
    return Number(w.id);
  }

  it("refuses an ordinary debit while a debt is outstanding", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    await expect(
      obligations.assertNotUnderRecoveryRestriction(testDb, {
        walletId: await walletId(),
        type: "airtime",
      }),
    ).rejects.toThrow(obligations.RecoveryRestrictedError);
  });

  it("names the amount owed, so the refusal is explainable", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    try {
      await obligations.assertNotUnderRecoveryRestriction(testDb, {
        walletId: await walletId(),
        type: "transfer_out",
      });
      throw new Error("expected a refusal");
    } catch (err: any) {
      expect(err.code).toBe("RECOVERY_RESTRICTED");
      expect(err.outstandingNgn).toBe(DEBT_NGN);
      expect(err.message).toContain("4,875.75");
    }
  });

  it.each([
    "card_reversal_recovery",
    "card_fee_recovery",
    "card_failed_txn_fee",
    "card_maintenance_fee",
  ])("permits %s, because the restriction must not block what lifts it", async (type) => {
    await obligations.raiseAndRecoverObligation(reversal());
    await expect(
      obligations.assertNotUnderRecoveryRestriction(testDb, {
        walletId: await walletId(),
        type,
      }),
    ).resolves.toBeUndefined();
  });

  it("permits everything once the debt is settled", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    await setBalance(DEBT_NGN);
    await obligations.recoverObligations(USER);
    await expect(
      obligations.assertNotUnderRecoveryRestriction(testDb, {
        walletId: await walletId(),
        type: "airtime",
      }),
    ).resolves.toBeUndefined();
  });

  it("does not restrict a different customer's wallet", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    await expect(
      obligations.assertNotUnderRecoveryRestriction(testDb, {
        walletId: await walletId(OTHER),
        type: "airtime",
      }),
    ).resolves.toBeUndefined();
  });
});

// ── Write-off ────────────────────────────────────────────────────────────────

describe("writing a debt off", () => {
  it("requires a named actor and a reason, and lifts the restriction", async () => {
    await obligations.raiseAndRecoverObligation(reversal());
    const [row] = await rows("SELECT * FROM card_obligations");

    const ok = await obligations.writeOffObligation({
      obligationId: Number(row.id),
      adminId: "admin-7",
      reason: "Swerv confirmed the reversal was their error",
    });

    expect(ok).toBe(true);
    const [after] = await rows("SELECT * FROM card_obligations");
    expect(after.status).toBe("WRITTEN_OFF");
    expect(after.written_off_by).toBe("admin-7");
    // The original reason is kept and the write-off appended — the record is never replaced.
    expect(String(after.reason)).toContain("reversed by issuer");
    expect(String(after.reason)).toContain("written off: Swerv confirmed");
    expect((await obligations.recoveryRestrictionFor(USER)).restricted).toBe(false);
  });

  it("does not write off a debt that is already settled", async () => {
    await setBalance(DEBT_NGN);
    await obligations.raiseAndRecoverObligation(reversal());
    const [row] = await rows("SELECT * FROM card_obligations");
    const ok = await obligations.writeOffObligation({
      obligationId: Number(row.id),
      adminId: "admin-7",
      reason: "duplicate",
    });
    expect(ok).toBe(false);
    const [after] = await rows("SELECT * FROM card_obligations");
    expect(after.status).toBe("SETTLED");
  });

  it("takes no money — a write-off is forgiveness, not collection", async () => {
    await setBalance(10000);
    await obligations.raiseAndRecoverObligation(reversal({ amountNgn: 50000 }));
    const before = await balance();
    const [row] = await rows("SELECT * FROM card_obligations");
    await obligations.writeOffObligation({
      obligationId: Number(row.id),
      adminId: "admin-7",
      reason: "goodwill",
    });
    expect(await balance()).toBe(before);
  });
});

// ── Reads ────────────────────────────────────────────────────────────────────

describe("what the customer and the operator can see", () => {
  it("reports the total owed", async () => {
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "a", amountNgn: 1000 }));
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "b", amountNgn: 2500 }));
    expect(await obligations.outstandingNgnFor(USER)).toBe(3500);
  });

  it("lists the debts oldest first, so recovery order is visible", async () => {
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "a" }));
    await obligations.raiseAndRecoverObligation(reversal({ sourceRef: "b" }));
    const list = await obligations.outstandingObligationsFor(USER);
    expect(list.map((o) => o.sourceRef)).toEqual(["a", "b"]);
  });

  it("excludes settled debts from what is owed", async () => {
    await setBalance(DEBT_NGN);
    await obligations.raiseAndRecoverObligation(reversal());
    expect(await obligations.outstandingNgnFor(USER)).toBe(0);
    expect(await obligations.outstandingObligationsFor(USER)).toHaveLength(0);
  });

  it("shows an operator every outstanding debt across customers", async () => {
    await obligations.raiseAndRecoverObligation(reversal({ userId: USER, sourceRef: "a" }));
    await obligations.raiseAndRecoverObligation(reversal({ userId: OTHER, sourceRef: "b" }));
    const all = await obligations.allOutstandingObligations();
    // OTHER has ₦50,000 and settles immediately; USER has nothing and stays outstanding.
    expect(all.map((o) => o.userId)).toEqual([USER]);
  });
});
