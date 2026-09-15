/**
 * PHASE 2, STAGE 1 — a customer balance cannot change without a matching journal entry.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * The claim being replaced is an enumeration: 21 call sites, 13 debits and 8 credits, each verified
 * to write a `transactions` row inside the same transaction as the balance change. That is true, and
 * it is refutable by a 22nd site written by somebody who has not read the file. A constraint is not.
 *
 * What this suite has to establish, in order of how easy it would be to get wrong:
 *
 *   1. ENFORCE mode actually REFUSES. A constraint that reports is not a constraint.
 *   2. REPORT mode actually COMMITS. During the compatibility period this must be observationally
 *      invisible to a money path — if it can fail a payment, installing it is not safe.
 *   3. A legitimate transaction that updates ONE WALLET TWICE does not trip it. This is the case the
 *      obvious implementation gets wrong: a deferred constraint trigger fires once per statement, so
 *      such a transaction queues two firings whose NEW values are both intermediate, and comparing an
 *      intermediate balance against the final journal position reports a violation on a wallet that
 *      is perfectly consistent. `vault/settle.ts` does exactly this — it credits a matured deposit at
 *      line 154 and debits a break penalty at line 195, same wallet, one transaction.
 *   4. It does not fire on foreign-currency wallets, which have no NGN journal position at all.
 *
 * Genuine concurrency is proved separately against a real multi-connection PostgreSQL; PGlite is a
 * single connection. What is proved here is every non-concurrent half.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { LEDGER_AUTHORITY_DDL } = await import("../migrate_ledger_authority.js");
const { verifyLedger, authorityViolations, describeVerification } = await import(
  "../ledgerVerify.js"
);

const BASE_DDL = `
  CREATE TABLE wallets (
    id       serial PRIMARY KEY,
    user_id  text NOT NULL,
    balance  numeric(10,2) NOT NULL DEFAULT 0.00,
    currency text NOT NULL DEFAULT 'NGN'
  );
  CREATE TABLE transactions (
    id serial PRIMARY KEY,
    from_wallet_id integer,
    to_wallet_id integer,
    amount numeric(10,2) NOT NULL,
    type text NOT NULL,
    status text NOT NULL DEFAULT 'completed',
    note text,
    created_at timestamp DEFAULT now(),
    gateway_transaction_reference text,
    available_balance_before numeric(12,2),
    available_balance_after numeric(12,2),
    direction text
  );
`;

const q = {
  async query(sql: string, params?: unknown[]) {
    const r = await client.query(sql, params as any[]);
    return { rows: r.rows as any[], rowCount: r.rows.length };
  },
};

async function applyLedger() {
  for (const cmd of doubleEntryLedgerCommands()) await client.exec(cmd);
  for (const cmd of ledgerSeedCommands()) await client.exec(cmd);
  for (const cmd of LEDGER_AUTHORITY_DDL) await client.exec(cmd);
}

async function setMode(mode: "REPORT" | "ENFORCE") {
  await client.query(`UPDATE ledger_authority_config SET mode = $1 WHERE only_row`, [mode]);
}

beforeAll(async () => {
  await client.exec(BASE_DDL);
  await applyLedger();
});

beforeEach(async () => {
  await client.exec(`
    DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions;
    DROP TRIGGER IF EXISTS transactions_post_to_ledger_after_update ON transactions;
    DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
    DROP TRIGGER IF EXISTS ledger_transactions_append_only ON ledger_transactions;
    DROP TRIGGER IF EXISTS wallets_match_journal ON wallets;
    TRUNCATE ledger_entries, ledger_transactions, ledger_account_balances RESTART IDENTITY;
    TRUNCATE ledger_skipped_transactions;
    TRUNCATE ledger_authority_violation;
    DELETE FROM ledger_accounts;
    DELETE FROM transactions;
    DELETE FROM wallets;
  `);
  await applyLedger();
  await setMode("REPORT");
});

/** A wallet the journal knows about: created at zero, funded through a real row. */
async function openWallet(balance: number, currency = "NGN"): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance, currency) VALUES ('u1', 0.00, $1) RETURNING id`,
    [currency],
  );
  const w = r.rows[0]!.id;
  if (balance !== 0) {
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
       VALUES ($1, $2::numeric, 'funding', 'completed', 0.00, $2::numeric, 'CREDIT')`,
      [w, balance.toFixed(2)],
    );
    await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
      balance.toFixed(2),
      w,
    ]);
  }
  return w;
}

/**
 * A wallet with a stored balance the journal knows nothing about.
 *
 * This is the pre-stage-1 world: a balance that exists without journalled history behind it. Only
 * creatable under REPORT, which is itself the point of stage 1.
 */
async function seedWallet(balance: string): Promise<number> {
  const r = await client.query<{ id: number }>(
    `INSERT INTO wallets (user_id, balance) VALUES ('u1', $1::numeric) RETURNING id`,
    [balance],
  );
  return r.rows[0]!.id;
}

/** Move a balance with the poster disabled — i.e. exactly the fault being made impossible. */
async function moveBalanceWithoutJournal(wallet: number, newBalance: number) {
  await client.exec(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
  try {
    await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
      newBalance.toFixed(2),
      wallet,
    ]);
  } finally {
    await client.exec(`
      CREATE OR REPLACE TRIGGER transactions_post_to_ledger
        AFTER INSERT ON transactions
        FOR EACH ROW EXECUTE FUNCTION transactions_post_to_ledger_fn()`);
  }
}

async function violations() {
  return authorityViolations(q);
}

// ═════════════════════════════════════════════════════════════════════════════════════
// The legitimate paths must be untouched. If this section fails, nothing else matters.
// ═════════════════════════════════════════════════════════════════════════════════════

describe("a legitimate money movement is unaffected", () => {
  for (const mode of ["REPORT", "ENFORCE"] as const) {
    it(`funding and spending a wallet raises nothing in ${mode} mode`, async () => {
      await setMode(mode);
      const w = await openWallet(10000);
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 2500.00, 'airtime', 'completed', 10000.00, 7500.00, 'DEBIT')`,
        [w],
      );
      await client.query(`UPDATE wallets SET balance = 7500.00 WHERE id = $1`, [w]);

      expect(await violations()).toEqual([]);
      const v = await verifyLedger(q);
      expect(v.walletDisagreements).toEqual([]);
      expect(v.balanced).toBe(true);
    });

    it(`a transaction that updates ONE wallet TWICE does not trip in ${mode} mode`, async () => {
      /*
       * The vault/settle.ts shape: credit the matured gross, then debit the break penalty, same
       * wallet, one transaction. Two statements means two firings of a deferred constraint trigger,
       * each carrying an intermediate NEW. An implementation that trusted NEW.balance would report a
       * violation here on a wallet that is exactly right.
       */
      await setMode(mode);
      const w = await openWallet(0);

      await client.query("BEGIN");
      // Leg 1: matured gross of ₦5,000 credited.
      await client.query(
        `INSERT INTO transactions
           (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 5000.00, 'vault_maturity', 'completed', 0.00, 5000.00, 'CREDIT')`,
        [w],
      );
      await client.query(`UPDATE wallets SET balance = 5000.00 WHERE id = $1`, [w]);
      // Leg 2: ₦200 break penalty debited from the same wallet, same transaction.
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 200.00, 'vault_break_penalty', 'completed', 5000.00, 4800.00, 'DEBIT')`,
        [w],
      );
      await client.query(`UPDATE wallets SET balance = 4800.00 WHERE id = $1`, [w]);
      await client.query("COMMIT");

      expect(await violations()).toEqual([]);
      const r = await client.query<{ balance: string }>(
        `SELECT balance FROM wallets WHERE id = $1`,
        [w],
      );
      expect(r.rows[0]!.balance).toBe("4800.00");
      expect((await verifyLedger(q)).balanced).toBe(true);
    });

    it(`an internal transfer touching two wallets raises nothing in ${mode} mode`, async () => {
      await setMode(mode);
      const a = await openWallet(1000);
      const b = await openWallet(0);

      await client.query("BEGIN");
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, $2, 400.00, 'transfer_out', 'completed', 1000.00, 600.00, 'DEBIT')`,
        [a, b],
      );
      await client.query(`UPDATE wallets SET balance = 600.00 WHERE id = $1`, [a]);
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, $2, 400.00, 'transfer_in', 'completed', 0.00, 400.00, 'CREDIT')`,
        [a, b],
      );
      await client.query(`UPDATE wallets SET balance = 400.00 WHERE id = $1`, [b]);
      await client.query("COMMIT");

      expect(await violations()).toEqual([]);
      expect((await verifyLedger(q)).balanced).toBe(true);
    });

    it(`creating a wallet at zero raises nothing in ${mode} mode`, async () => {
      // The trigger fires on INSERT too, and a new wallet has no journal account at all.
      await setMode(mode);
      await client.query(`INSERT INTO wallets (user_id, balance) VALUES ('fresh', 0.00)`);
      expect(await violations()).toEqual([]);
    });
  }
});

// ═════════════════════════════════════════════════════════════════════════════════════
// ENFORCE must refuse. REPORT must not.
// ═════════════════════════════════════════════════════════════════════════════════════

describe("a balance moved without the journal", () => {
  it("is RECORDED and COMMITTED in REPORT mode", async () => {
    /*
     * REPORT mode must be observationally invisible to a money path. If installing this constraint
     * could fail a payment, installing it is not a safe first stage.
     */
    await setMode("REPORT");
    const w = await openWallet(1000);
    await moveBalanceWithoutJournal(w, 9999);

    const stored = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [w],
    );
    expect(stored.rows[0]!.balance).toBe("9999.00"); // committed

    const found = await violations();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      walletId: w,
      storedMinor: 999900,
      derivedMinor: 100000,
      differenceMinor: 899900,
    });
  });

  it("is REFUSED and rolled back in ENFORCE mode", async () => {
    await setMode("ENFORCE");
    const w = await openWallet(1000);

    await expect(moveBalanceWithoutJournal(w, 9999)).rejects.toThrow(
      /balance .* does not match its journal position/i,
    );

    // The money did not move.
    const stored = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [w],
    );
    expect(stored.rows[0]!.balance).toBe("1000.00");
    // And nothing was recorded, because there is nothing to report about a refused write.
    expect(await violations()).toEqual([]);
  });

  it("is refused in ENFORCE mode even when the shortfall creates money", async () => {
    // The direction that matters most: a credit with no journal entry invents customer money.
    await setMode("ENFORCE");
    const w = await openWallet(0);
    await expect(moveBalanceWithoutJournal(w, 50000)).rejects.toThrow(/does not match/i);
    const stored = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [w],
    );
    expect(stored.rows[0]!.balance).toBe("0.00");
  });

  it("counts repeat occurrences rather than accumulating rows", async () => {
    await setMode("REPORT");
    const w = await openWallet(1000);
    await moveBalanceWithoutJournal(w, 2000);
    await moveBalanceWithoutJournal(w, 3000);
    await moveBalanceWithoutJournal(w, 4000);

    const found = await violations();
    expect(found).toHaveLength(1);
    expect(found[0]!.occurrences).toBe(3);
    expect(found[0]!.storedMinor).toBe(400000); // refreshed to what is true now
  });

  it("clears the violation once the wallet is reconciled", async () => {
    /*
     * A violation is a live worklist entry, not history: once the journal and the balance agree the
     * row must go, or an operator is chasing a discrepancy that no longer exists.
     */
    await setMode("REPORT");
    const w = await openWallet(1000);
    await moveBalanceWithoutJournal(w, 2000);
    expect(await violations()).toHaveLength(1);

    // Post the missing ₦1,000 through a real row, which is what a correction looks like.
    await client.query(
      `INSERT INTO transactions
         (to_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
       VALUES ($1, 1000.00, 'credit', 'completed', 1000.00, 2000.00, 'CREDIT')`,
      [w],
    );
    // Touch the row so the constraint re-evaluates.
    await client.query(`UPDATE wallets SET balance = 2000.00 WHERE id = $1`, [w]);

    expect(await violations()).toEqual([]);
  });

  it("counts against `balanced` and appears in the verdict line", async () => {
    await setMode("REPORT");
    const w = await openWallet(1000);
    await moveBalanceWithoutJournal(w, 2000);

    const v = await verifyLedger(q);
    expect(v.authorityViolations).toHaveLength(1);
    expect(v.balanced).toBe(false);
    expect(describeVerification(v)).toMatch(/balanceWithoutJournal=1 wallet/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════
// Scope
// ═════════════════════════════════════════════════════════════════════════════════════

// ═════════════════════════════════════════════════════════════════════════════════════
// The authoritative balance calculation — the middle box of the target state.
//   immutable journal → authoritative balance calculation/verification → spend authorization
// Nothing authorises against it yet. These prove the arithmetic is right BEFORE stage 3 makes it
// binding, so the flip is a change of authority and not a change of authority plus new maths.
// ═════════════════════════════════════════════════════════════════════════════════════

describe("the journal-derived balance", () => {
  async function journalBalance(w: number) {
    const r = await client.query<{ cached: string; recomputed: string }>(
      `SELECT ledger_wallet_balance_minor($1) AS cached,
              ledger_wallet_balance_recomputed_minor($1) AS recomputed`,
      [w],
    );
    return {
      cached: Number(r.rows[0]!.cached),
      recomputed: Number(r.rows[0]!.recomputed),
    };
  }

  it("is zero for a wallet the journal has never seen", async () => {
    const r = await client.query<{ id: number }>(
      `INSERT INTO wallets (user_id, balance) VALUES ('nobody', 0.00) RETURNING id`,
    );
    const b = await journalBalance(r.rows[0]!.id);
    // Not null, not an error — an absent account is a zero position.
    expect(b).toEqual({ cached: 0, recomputed: 0 });
  });

  it("equals the stored balance after a funding", async () => {
    const w = await openWallet(2500);
    const b = await journalBalance(w);
    expect(b.cached).toBe(250000);
    expect(b.recomputed).toBe(250000);
  });

  it("tracks a long series of credits and debits exactly", async () => {
    /*
     * The arithmetic that stage 3 will authorise against, checked over enough movements that a sign
     * error or an off-by-one in the direction handling could not survive.
     */
    const w = await openWallet(0);
    let balance = 0;
    const deltas = [5000, -1200, -800, 10000, -50, -9999, 3333, -1, -2, 400];
    for (const delta of deltas) {
      const before = balance;
      balance += delta;
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, to_wallet_id, amount, type, status,
            available_balance_before, available_balance_after, direction)
         VALUES ($1, $2, $3::numeric, $4, 'completed', $5::numeric, $6::numeric, $7)`,
        [
          delta < 0 ? w : null,
          delta > 0 ? w : null,
          Math.abs(delta).toFixed(2),
          delta > 0 ? "funding" : "airtime",
          before.toFixed(2),
          balance.toFixed(2),
          delta < 0 ? "DEBIT" : "CREDIT",
        ],
      );
      await client.query(`UPDATE wallets SET balance = $1::numeric WHERE id = $2`, [
        balance.toFixed(2),
        w,
      ]);
    }

    const b = await journalBalance(w);
    expect(b.cached).toBe(Math.round(balance * 100));
    expect(b.recomputed).toBe(Math.round(balance * 100));
    // And the projection still agrees, which is stage 1's whole claim.
    expect((await verifyLedger(q)).walletDisagreements).toEqual([]);
  });

  it("agrees with the maintained position via the exported helper", async () => {
    const { journalWalletBalance } = await import("../migrate_ledger_authority.js");
    const w = await openWallet(777);
    const b = await journalWalletBalance(w);
    expect(b).toEqual({ walletId: w, cachedMinor: 77700, recomputedMinor: 77700, agrees: true });
  });

  it("detects a tampered maintained position by rebuilding from the entries", async () => {
    /*
     * The reason two functions exist. The fast path is a maintained number; if it drifts from the
     * immutable entries, an authorization reading it would be authorising against fiction. Ground
     * truth is the entries, and it must be possible to say so per wallet.
     */
    const w = await openWallet(1000);
    await client.query(
      `UPDATE ledger_account_balances SET balance_minor = 999999
         WHERE account_id = (SELECT id FROM ledger_accounts WHERE code = $1)`,
      [`liability:wallet:${w}`],
    );

    const b = await journalBalance(w);
    expect(b.cached).toBe(999999); // the lie
    expect(b.recomputed).toBe(100000); // the truth, from the append-only entries

    const { journalWalletBalance } = await import("../migrate_ledger_authority.js");
    expect((await journalWalletBalance(w)).agrees).toBe(false);
    // And the fleet-level check catches it too.
    expect((await verifyLedger(q)).cacheDisagreements.length).toBeGreaterThan(0);
  });

  it("is not consulted by any money path yet", async () => {
    /*
     * Stage 1 does not move authority, and that is worth pinning rather than trusting: if a debit
     * started depending on this function, the flip would already have happened by accident.
     */
    const src = await import("node:fs/promises");
    const storage = await src.readFile(new URL("../storage.ts", import.meta.url), "utf8");
    expect(storage).not.toMatch(/ledger_wallet_balance_minor/);
    expect(storage).not.toMatch(/journalWalletBalance/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════
// THE ROOT CAUSE OF THE REPRODUCED check_violation.
//
// A legitimate payment failed because `check_violation` was raised INSIDE the customer's money
// transaction: the backfill had created `liability:wallet:N` with allow_negative = false while the
// poster passed true, and `ledger_account_id` returns early for an existing code and silently
// discards the flag — so it was decided by whichever ran first.
//
// Making the two callers agree fixed that instance. These prove the CAUSE is gone: the flag is no
// longer read for customer accounts at all, so creation order cannot affect whether money moves.
// ═════════════════════════════════════════════════════════════════════════════════════

describe("the mirror cannot fail a money path, whatever the account flag says", () => {
  /** Create the customer account the way the backfill used to: strict. */
  async function seedStrictCustomerAccount(walletId: number) {
    await client.query(
      `INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative, owner_kind, owner_ref)
       VALUES ($1, $1, 'LIABILITY', 'NGN', 'CREDIT', false, 'CUSTOMER', $2)`,
      [`liability:wallet:${walletId}`, String(walletId)],
    );
  }

  async function accountFlag(walletId: number): Promise<boolean> {
    const r = await client.query<{ allow_negative: boolean }>(
      `SELECT allow_negative FROM ledger_accounts WHERE code = $1`,
      [`liability:wallet:${walletId}`],
    );
    return r.rows[0]!.allow_negative;
  }

  it("does not refuse a debit on a STRICT customer account in REPORT mode", async () => {
    /*
     * The exact reproduction, with the flag left in the state that used to break it. The wallet has
     * ₦150 the journal cannot account for — an unjournalled credit — and then spends ₦150. The
     * derived position goes to −₦150. Before the fix this raised and the payment failed.
     */
    await setMode("REPORT");
    const w = await seedWallet("150.00");
    await seedStrictCustomerAccount(w);
    expect(await accountFlag(w)).toBe(false); // strict, as the backfill used to create it

    await expect(
      client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 150.00, 'airtime', 'completed', 150.00, 0.00, 'DEBIT')`,
        [w],
      ),
    ).resolves.toBeDefined();

    await client.query(`UPDATE wallets SET balance = 0.00 WHERE id = $1`, [w]);

    // The movement was recorded, the book still balances, and the negative position is REPORTED.
    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.negativeCustomerBalances).toEqual([
      { code: `liability:wallet:${w}`, balanceMinor: -15000 },
    ]);
    // Reported as a discrepancy — which is the correct outcome, rather than a failed payment.
    expect(v.balanced).toBe(false);
  });

  it("refuses the same debit in ENFORCE mode, because then the journal IS the authority", async () => {
    /*
     * Stage 3 behaviour: the same account, the same movement, the opposite and correct answer.
     *
     * The divergent state is created under REPORT and the switch is flipped afterwards, which is
     * also the only order that is possible — under ENFORCE, stage 1's own constraint refuses to
     * create a balance the journal cannot account for, which is exactly what it is for.
     */
    await setMode("REPORT");
    const w = await seedWallet("150.00");
    await seedStrictCustomerAccount(w);
    await setMode("ENFORCE");

    await expect(
      client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 150.00, 'airtime', 'completed', 150.00, 0.00, 'DEBIT')`,
        [w],
      ),
    ).rejects.toThrow(/may not go negative/i);
  });

  it("gives the same answer for a PERMISSIVE customer account, so creation order cannot matter", async () => {
    /*
     * The heart of it. Two wallets, identical movements, opposite `allow_negative` flags — which is
     * exactly the divergence the two callers used to produce. The outcome must be identical, because
     * the flag is no longer consulted for customer accounts.
     */
    await setMode("REPORT");
    const strict = await seedWallet("150.00");
    await seedStrictCustomerAccount(strict);
    const permissive = await seedWallet("150.00");
    await client.query(
      `INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative, owner_kind, owner_ref)
       VALUES ($1, $1, 'LIABILITY', 'NGN', 'CREDIT', true, 'CUSTOMER', $2)`,
      [`liability:wallet:${permissive}`, String(permissive)],
    );

    expect(await accountFlag(strict)).toBe(false);
    expect(await accountFlag(permissive)).toBe(true);

    for (const w of [strict, permissive]) {
      await client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 150.00, 'airtime', 'completed', 150.00, 0.00, 'DEBIT')`,
        [w],
      );
      await client.query(`UPDATE wallets SET balance = 0.00 WHERE id = $1`, [w]);
    }

    // Both posted, both negative, neither refused.
    const v = await verifyLedger(q);
    expect(v.negativeCustomerBalances.map((n) => n.balanceMinor)).toEqual([-15000, -15000]);
    expect(v.trialBalanceMinor).toBe(0);
  });

  it("still refuses a negative PLATFORM account marked strict, in either mode", async () => {
    /*
     * Unchanged, and it should be: a strict platform account holds no customer's money, so refusing
     * is a deliberate statement about that account rather than a payment failure. None of the seeded
     * platform accounts is strict today.
     */
    for (const mode of ["REPORT", "ENFORCE"] as const) {
      await setMode(mode);
      await client.query(
        `INSERT INTO ledger_accounts (code, name, type, currency, normal_side, allow_negative, owner_kind)
         VALUES ($1, 'strict platform', 'LIABILITY', 'NGN', 'CREDIT', false, 'PLATFORM')`,
        [`test:strict:${mode}`],
      );
      await expect(
        client.query(
          `INSERT INTO ledger_account_balances (account_id, balance_minor)
           SELECT id, -1 FROM ledger_accounts WHERE code = $1`,
          [`test:strict:${mode}`],
        ),
      ).rejects.toThrow(/may not go negative/i);
    }
  });

  it("reads a missing authority config as REPORT, so money is never blocked by an absent setting", async () => {
    await client.exec(`DROP TABLE IF EXISTS ledger_authority_config`);
    const w = await seedWallet("150.00");
    await seedStrictCustomerAccount(w);
    await expect(
      client.query(
        `INSERT INTO transactions
           (from_wallet_id, amount, type, status, available_balance_before, available_balance_after, direction)
         VALUES ($1, 150.00, 'airtime', 'completed', 150.00, 0.00, 'DEBIT')`,
        [w],
      ),
    ).resolves.toBeDefined();
    for (const cmd of LEDGER_AUTHORITY_DDL) await client.exec(cmd);
  });
});

describe("scope of the constraint", () => {
  it("ignores a non-NGN wallet, which has no NGN journal position", async () => {
    /*
     * The journal is NGN-only. Checking a USD wallet against `liability:wallet:N` would compare a
     * dollar balance to zero and refuse every foreign-currency movement.
     */
    await setMode("ENFORCE");
    const usd = await openWallet(0, "USD");
    await client.query(`UPDATE wallets SET balance = 250.00 WHERE id = $1`, [usd]);
    const stored = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [usd],
    );
    expect(stored.rows[0]!.balance).toBe("250.00");
    expect(await violations()).toEqual([]);
  });

  it("defaults to REPORT, so installing the migration cannot refuse a payment", async () => {
    // The install-time default is the safety property: a deploy must not start refusing money.
    await client.exec(`DELETE FROM ledger_authority_config`);
    for (const cmd of LEDGER_AUTHORITY_DDL) await client.exec(cmd);
    const r = await client.query<{ mode: string }>(
      `SELECT mode FROM ledger_authority_config WHERE only_row`,
    );
    expect(r.rows[0]!.mode).toBe("REPORT");
  });

  it("treats a missing config row as REPORT rather than as ENFORCE", async () => {
    // Fail towards not blocking money. An absent setting must never mean "refuse".
    await client.exec(`DELETE FROM ledger_authority_config`);
    const w = await openWallet(1000);
    await expect(moveBalanceWithoutJournal(w, 2000)).resolves.toBeUndefined();
    const stored = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets WHERE id = $1`,
      [w],
    );
    expect(stored.rows[0]!.balance).toBe("2000.00");
  });
});
