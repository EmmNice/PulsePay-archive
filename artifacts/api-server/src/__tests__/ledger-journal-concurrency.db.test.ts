/**
 * THE JOURNAL UNDER GENUINE CONCURRENCY.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * PGlite is a single connection, so `ledger-double-entry.test.ts` cannot express two
 * transactions running at once — and "the book stays balanced under concurrency" is
 * exactly the claim that cannot be reasoned into existence. This suite opens real
 * concurrent connections to a real PostgreSQL server and counts what happened.
 *
 * It is SKIPPED unless `LEDGER_TEST_DATABASE_URL` names a throwaway database, so CI
 * without a server stays green rather than silently not running:
 *
 *     LEDGER_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55432/ledger_test \
 *       pnpm --filter @workspace/api-server exec vitest run ledger-journal-concurrency
 *
 * It DROPs and recreates its tables, and refuses a host that looks managed.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { Pool } from "pg";

const URL = process.env.LEDGER_TEST_DATABASE_URL ?? "";
const LOOKS_MANAGED = /rds\.amazonaws\.com|railway|supabase|neon\.tech/i.test(URL);
const ENABLED = !!URL && !LOOKS_MANAGED;

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../db", () => ({ get db() { return {}; }, pool: {} }));

const { doubleEntryLedgerCommands, ledgerSeedCommands } = await import(
  "../migrate_double_entry_ledger.js"
);
const { runBackfillOn } = await import("../ledgerBackfill.js");
const { verifyLedger } = await import("../ledgerVerify.js");

const pool = ENABLED ? new Pool({ connectionString: URL, max: 50 }) : (null as unknown as Pool);

const q = {
  async query(sql: string, params?: unknown[]) {
    const r = await pool.query(sql, params as any[]);
    return { rows: r.rows as any[], rowCount: r.rowCount };
  },
};

const BASE_DDL = `
  /*
   * The authority tables are dropped here too, and that is not tidiness.
   *
   * ledger_authority_violation rows survive a wallets/ledger rebuild, and verifyLedger().balanced
   * counts them — so a violation written by the stage 1 concurrency block at the bottom of this file
   * made an UNRELATED test at the top fail on the NEXT run of the suite, once the database had state.
   * A leak that only appears on the second run is the worst kind of flake.
   */
  DROP TABLE IF EXISTS ledger_entries, ledger_transactions, ledger_account_balances,
                       ledger_accounts, ledger_posting_rules, transactions, wallets,
                       ledger_authority_violation, ledger_authority_config,
                       ledger_skipped_transactions CASCADE;
  CREATE TABLE wallets (
    id       serial PRIMARY KEY,
    user_id  text NOT NULL,
    balance  numeric(10,2) NOT NULL DEFAULT 0.00,
    currency text NOT NULL DEFAULT 'NGN'
  );
  ALTER TABLE wallets ADD CONSTRAINT wallets_balance_is_a_sane_amount
    CHECK (balance <> 'NaN'::numeric AND balance >= 0);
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

async function resetAll() {
  await pool.query(BASE_DDL);
  for (const cmd of doubleEntryLedgerCommands()) await pool.query(cmd);
  for (const cmd of ledgerSeedCommands()) await pool.query(cmd);
}

async function seedWallet(balance: string): Promise<number> {
  const r = await pool.query(
    `INSERT INTO wallets (user_id, balance) VALUES ('u', $1::numeric) RETURNING id`,
    [balance],
  );
  return Number(r.rows[0].id);
}

async function walletBalance(id: number): Promise<string> {
  const r = await pool.query(`SELECT balance FROM wallets WHERE id = $1`, [id]);
  return r.rows[0].balance;
}

async function derived(code: string): Promise<number> {
  const r = await pool.query(
    `SELECT COALESCE(b.balance_minor,0)::bigint AS m FROM ledger_accounts a
       LEFT JOIN ledger_account_balances b ON b.account_id = a.id WHERE a.code = $1`,
    [code],
  );
  return Number(r.rows[0]?.m ?? 0);
}

/**
 * The production debit, guarded exactly as `storage.debitWallet` writes it, with the
 * ledger row inserted in the SAME transaction — which is what the trigger hangs off.
 */
async function guardedSpend(walletId: number, amount: string, type = "airtime"): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT id FROM wallets WHERE id = $1 FOR UPDATE`, [walletId]);
    const upd = await c.query(
      `UPDATE wallets SET balance = balance - $2::numeric
        WHERE id = $1 AND balance >= $2::numeric AND $2::numeric > 0
        RETURNING balance`,
      [walletId, amount],
    );
    if (upd.rowCount === 0) {
      await c.query("ROLLBACK");
      return false;
    }
    const after = upd.rows[0].balance as string;
    const before = (Number(after) + Number(amount)).toFixed(2);
    await c.query(
      `INSERT INTO transactions (from_wallet_id, amount, type, status, direction,
                                 available_balance_before, available_balance_after)
       VALUES ($1, $2::numeric, $3, 'completed', 'DEBIT', $4::numeric, $5::numeric)`,
      [walletId, amount, type, before, after],
    );
    await c.query("COMMIT");
    return true;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function guardedCredit(walletId: number, amount: string, type = "funding"): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT id FROM wallets WHERE id = $1 FOR UPDATE`, [walletId]);
    const upd = await c.query(
      `UPDATE wallets SET balance = balance + $2::numeric WHERE id = $1 RETURNING balance`,
      [walletId, amount],
    );
    const after = upd.rows[0].balance as string;
    const before = (Number(after) - Number(amount)).toFixed(2);
    await c.query(
      `INSERT INTO transactions (to_wallet_id, amount, type, status, direction,
                                 available_balance_before, available_balance_after)
       VALUES ($1, $2::numeric, $3, 'completed', 'CREDIT', $4::numeric, $5::numeric)`,
      [walletId, amount, type, before, after],
    );
    await c.query("COMMIT");
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  if (!ENABLED) return;
  await resetAll();
});
beforeEach(async () => {
  if (!ENABLED) return;
  await resetAll();
});
afterAll(async () => {
  if (ENABLED) await pool.end();
});

describe.skipIf(!ENABLED)("the journal under genuine concurrency", () => {
  it("stays balanced when 40 spends race for one balance", async () => {
    const w = await seedWallet("3000.00");
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, () => guardedSpend(w, "200.00")),
    );
    const won = results.filter((r) => r.status === "fulfilled" && r.value === true).length;

    expect(won).toBe(15);
    expect(await walletBalance(w)).toBe("0.00");

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    // The journal recorded exactly the money that moved, no more and no less.
    expect(await derived(`liability:wallet:${w}`)).toBe(-300000);
    const entries = await pool.query(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'airtime'`,
    );
    expect(Number(entries.rows[0].n)).toBe(15);
  });

  it("keeps one journal transaction per money row under 30 concurrent replays", async () => {
    const w = await seedWallet("1000.00");
    await guardedSpend(w, "100.00");
    const id = Number(
      (await pool.query(`SELECT id FROM transactions ORDER BY id DESC LIMIT 1`)).rows[0].id,
    );

    await Promise.allSettled(
      Array.from({ length: 30 }, () =>
        pool.query(`SELECT ledger_post_transaction($1::bigint)`, [id]),
      ),
    );

    const n = await pool.query(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE ref = $1`,
      [`tx:${id}`],
    );
    expect(Number(n.rows[0].n)).toBe(1);
    const e = await pool.query(
      `SELECT count(*)::int AS n FROM ledger_entries e
         JOIN ledger_transactions t ON t.id = e.transaction_id WHERE t.ref = $1`,
      [`tx:${id}`],
    );
    expect(Number(e.rows[0].n)).toBe(2);
    expect(await derived(`liability:wallet:${w}`)).toBe(-10000);
    expect((await verifyLedger(q)).trialBalanceMinor).toBe(0);
  });

  it("conserves money exactly when credits and debits interleave", async () => {
    const w = await seedWallet("5000.00");
    await Promise.allSettled([
      ...Array.from({ length: 12 }, () => guardedSpend(w, "300.00")),
      ...Array.from({ length: 8 }, () => guardedCredit(w, "250.00")),
    ]);

    const stored = Number(await walletBalance(w));
    const derivedMinor = await derived(`liability:wallet:${w}`);
    // Opening 5000 was never journalled, so the journal holds only the movement.
    expect(derivedMinor).toBe(Math.round((stored - 5000) * 100));
    expect((await verifyLedger(q)).trialBalanceMinor).toBe(0);
  });

  it("nets internal clearing to zero across concurrent transfer pairs", async () => {
    const a = await seedWallet("10000.00");
    const b = await seedWallet("0.00");

    const transfer = async (amount: string) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT id FROM wallets WHERE id IN ($1,$2) ORDER BY id FOR UPDATE`, [a, b]);
        const dr = await c.query(
          `UPDATE wallets SET balance = balance - $2::numeric
            WHERE id = $1 AND balance >= $2::numeric RETURNING balance`,
          [a, amount],
        );
        if (dr.rowCount === 0) { await c.query("ROLLBACK"); return false; }
        const aAfter = dr.rows[0].balance as string;
        const cr = await c.query(
          `UPDATE wallets SET balance = balance + $2::numeric WHERE id = $1 RETURNING balance`,
          [b, amount],
        );
        const bAfter = cr.rows[0].balance as string;
        // Both legs, exactly as the transfer route writes them.
        await c.query(
          `INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, status,
                                     available_balance_before, available_balance_after)
           VALUES ($1,$2,$3::numeric,'transfer_out','completed',$4::numeric,$5::numeric)`,
          [a, b, amount, (Number(aAfter) + Number(amount)).toFixed(2), aAfter],
        );
        await c.query(
          `INSERT INTO transactions (from_wallet_id, to_wallet_id, amount, type, status,
                                     available_balance_before, available_balance_after)
           VALUES ($1,$2,$3::numeric,'transfer_in','completed',$4::numeric,$5::numeric)`,
          [a, b, amount, (Number(bAfter) - Number(amount)).toFixed(2), bAfter],
        );
        await c.query("COMMIT");
        return true;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        return false;
      } finally {
        c.release();
      }
    };

    await Promise.allSettled(Array.from({ length: 20 }, () => transfer("400.00")));

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    // Every transfer that committed did so with both legs.
    expect(v.internalClearingMinor).toBe(0);
    const aMoved = await derived(`liability:wallet:${a}`);
    const bMoved = await derived(`liability:wallet:${b}`);
    expect(aMoved + bMoved).toBe(0);
  });

  it("rolls the journal back with the money when a transaction fails midway", async () => {
    const w = await seedWallet("1000.00");
    const c = await pool.connect();
    let threw = false;
    try {
      await c.query("BEGIN");
      await c.query(
        `UPDATE wallets SET balance = balance - 400.00 WHERE id = $1 AND balance >= 400.00`,
        [w],
      );
      await c.query(
        `INSERT INTO transactions (from_wallet_id, amount, type, status, direction,
                                   available_balance_before, available_balance_after)
         VALUES ($1, 400.00, 'airtime', 'completed', 'DEBIT', 1000.00, 600.00)`,
        [w],
      );
      // Stands in for anything failing after the money moved — a provider error, a crash.
      await c.query(`INSERT INTO transactions (amount, type) VALUES (1.00, NULL)`);
      await c.query("COMMIT");
    } catch {
      threw = true;
      await c.query("ROLLBACK").catch(() => {});
    } finally {
      c.release();
    }

    expect(threw).toBe(true);
    expect(await walletBalance(w)).toBe("1000.00");
    // The journal entry went with it: no orphan accounting for money that did not move.
    expect(await derived(`liability:wallet:${w}`)).toBe(0);
    const n = await pool.query(`SELECT count(*)::int AS n FROM ledger_entries`);
    expect(Number(n.rows[0].n)).toBe(0);
    expect((await verifyLedger(q)).trialBalanceMinor).toBe(0);
  });

  it("survives concurrent backfill runs without double-posting", async () => {
    const w = await seedWallet("0.00");
    await pool.query(`DROP TRIGGER IF EXISTS transactions_post_to_ledger ON transactions`);
    for (let i = 0; i < 10; i++) {
      await pool.query(
        `INSERT INTO transactions (to_wallet_id, amount, type, status,
                                   available_balance_before, available_balance_after)
         VALUES ($1, 100.00, 'funding', 'completed', $2::numeric, $3::numeric)`,
        [w, (i * 100).toFixed(2), ((i + 1) * 100).toFixed(2)],
      );
    }
    await pool.query(`UPDATE wallets SET balance = 1000.00 WHERE id = $1`, [w]);

    // Four backfills at once, which is what four booting containers would do.
    await Promise.allSettled([runBackfillOn(q), runBackfillOn(q), runBackfillOn(q), runBackfillOn(q)]);

    const n = await pool.query(`SELECT count(*)::int AS n FROM ledger_transactions`);
    expect(Number(n.rows[0].n)).toBe(10); // ten rows, no opening entry needed
    expect(await derived(`liability:wallet:${w}`)).toBe(100000);
    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.walletDisagreements).toHaveLength(0);
    expect(v.balanced).toBe(true);
  });

  it("keeps the whole book balanced under a mixed concurrent load on many wallets", async () => {
    const wallets: number[] = [];
    for (let i = 0; i < 6; i++) wallets.push(await seedWallet("4000.00"));

    const ops: Array<Promise<unknown>> = [];
    for (const w of wallets) {
      ops.push(
        guardedSpend(w, "190.00", "airtime"),
        guardedSpend(w, "350.00", "data"),
        guardedSpend(w, "2000.00", "card_funding"),
        guardedSpend(w, "1000.00", "bank_transfer"),
        guardedSpend(w, "3045.00", "card_maintenance_fee"),
        guardedCredit(w, "5000.00", "funding"),
        guardedCredit(w, "10000.00", "credit"),
        guardedCredit(w, "1477.50", "card_withdrawal"),
        guardedCredit(w, "1000.00", "reversal"),
      );
    }
    await Promise.allSettled(ops);

    const v = await verifyLedger(q);
    expect(v.trialBalanceMinor).toBe(0);
    expect(v.cacheDisagreements).toHaveLength(0);

    // Every wallet's journal movement equals its stored movement from ₦4,000.
    for (const w of wallets) {
      const stored = Number(await walletBalance(w));
      expect(await derived(`liability:wallet:${w}`)).toBe(Math.round((stored - 4000) * 100));
      expect(Number(stored)).toBeGreaterThanOrEqual(0);
    }
  });

  it("refuses an unbalanced journal transaction even under concurrent inserts", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, async (_, i) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          await c.query(`INSERT INTO ledger_transactions (ref, kind) VALUES ($1, 'test')`, [
            `bad:${i}`,
          ]);
          await c.query(
            `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor, currency)
             SELECT t.id, a.id, 'DEBIT', 100, 'NGN' FROM ledger_transactions t, ledger_accounts a
              WHERE t.ref = $1 AND a.code = 'income:fees'`,
            [`bad:${i}`],
          );
          await c.query("COMMIT");
          return "committed";
        } catch {
          await c.query("ROLLBACK").catch(() => {});
          return "refused";
        } finally {
          c.release();
        }
      }),
    );
    const committed = attempts.filter(
      (a) => a.status === "fulfilled" && a.value === "committed",
    ).length;
    expect(committed).toBe(0);
    expect((await verifyLedger(q)).trialBalanceMinor).toBe(0);
  });
});

/**
 * PHASE 2, STAGE 1 UNDER CONCURRENCY — item 7 of the plan's required tests.
 *
 * `ledger-authority-stage1.test.ts` proves both modes on PGlite, which is a single connection. Two
 * properties can only be established with real ones, and both are prerequisites for stage 3:
 *
 *   · The constraint does not become a bottleneck or a false-positive generator when many wallets
 *     are moving at once. It is DEFERRABLE INITIALLY DEFERRED, so every one of N concurrent
 *     transactions runs it at ITS OWN commit — a per-wallet check that accidentally read across
 *     wallets would fail intermittently and only under load, which is the worst way to find out.
 *   · In ENFORCE mode it refuses the offending transaction WITHOUT blocking unrelated wallets. A
 *     constraint that serialises the whole product cannot be switched on.
 */
describe.skipIf(!ENABLED)("the balance-authority constraint under concurrency", () => {
  async function installAuthority(mode: "REPORT" | "ENFORCE") {
    const { LEDGER_AUTHORITY_DDL } = await import("../migrate_ledger_authority.js");
    for (const cmd of LEDGER_AUTHORITY_DDL) await pool.query(cmd);
    await pool.query(`UPDATE ledger_authority_config SET mode = $1 WHERE only_row`, [mode]);
  }

  /** A balance change with the poster suppressed — the fault being made impossible. */
  async function spendWithoutJournalling(walletId: number, amount: string): Promise<boolean> {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const upd = await c.query(
        `UPDATE wallets SET balance = balance - $2::numeric
          WHERE id = $1 AND balance >= $2::numeric RETURNING balance`,
        [walletId, amount],
      );
      if (upd.rowCount === 0) {
        await c.query("ROLLBACK");
        return false;
      }
      await c.query("COMMIT"); // the deferred constraint fires here
      return true;
    } catch {
      await c.query("ROLLBACK").catch(() => {});
      return false;
    } finally {
      c.release();
    }
  }

  it("passes 40 concurrent legitimate spends across 8 wallets without a single false violation", async () => {
    await resetAll();
    await installAuthority("ENFORCE");
    const wallets: number[] = [];
    for (let i = 0; i < 8; i++) {
      const w = await seedWallet("0.00");
      await guardedCredit(w, "1000.00");
      wallets.push(w);
    }

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => guardedSpend(wallets[i % 8]!, "100.00")),
    );
    // Each wallet holds ₦1,000 and is asked for ₦100 five times, so all 40 are affordable.
    expect(results.filter(Boolean)).toHaveLength(40);

    const v = await verifyLedger(q);
    expect(v.authorityViolations).toEqual([]);
    expect(v.walletDisagreements).toEqual([]);
    expect(v.trialBalanceMinor).toBe(0);
    // The maintained position drifting from the entries under load is the failure that would make
    // an O(1) authorization read fiction, so it is checked here rather than only per-account.
    expect(v.cacheDisagreements).toEqual([]);
    for (const w of wallets) expect(await walletBalance(w)).toBe("500.00");

    /*
     * The authoritative balance calculation — the middle box of the target state — must agree with
     * ground truth for every wallet after 40 racing spends. This is the arithmetic stage 3 will
     * authorise against, so it has to be right under contention and not merely in the quiet case.
     */
    for (const w of wallets) {
      const r = await pool.query(
        `SELECT ledger_wallet_balance_minor($1) AS cached,
                ledger_wallet_balance_recomputed_minor($1) AS recomputed`,
        [w],
      );
      expect(Number(r.rows[0].cached)).toBe(50000);
      expect(Number(r.rows[0].recomputed)).toBe(50000);
    }
  });

  it("refuses the unjournalled writer while its neighbours commit normally", async () => {
    await resetAll();
    await installAuthority("ENFORCE");
    const victim = await seedWallet("0.00");
    await guardedCredit(victim, "1000.00");
    const bystanders: number[] = [];
    for (let i = 0; i < 4; i++) {
      const w = await seedWallet("0.00");
      await guardedCredit(w, "1000.00");
      bystanders.push(w);
    }

    /*
     * One transaction moves a balance without journalling it, while eight legitimate spends run on
     * other wallets at the same time. The offender must be refused and the bystanders must not be.
     */
    const [offender, ...rest] = await Promise.all([
      spendWithoutJournalling(victim, "250.00"),
      ...Array.from({ length: 8 }, (_, i) => guardedSpend(bystanders[i % 4]!, "50.00")),
    ]);

    expect(offender).toBe(false); // refused at COMMIT
    expect(rest.filter(Boolean)).toHaveLength(8); // nobody else was blocked

    expect(await walletBalance(victim)).toBe("1000.00"); // rolled back entirely
    for (const w of bystanders) expect(await walletBalance(w)).toBe("900.00");

    const v = await verifyLedger(q);
    expect(v.authorityViolations).toEqual([]); // a refused write records nothing
    expect(v.walletDisagreements).toEqual([]);
    expect(v.trialBalanceMinor).toBe(0);
  });

  it("does not refuse a legitimate debit in ENFORCE mode on an account that already has a balance", async () => {
    /*
     * THE DEFECT THIS PINS, on real PostgreSQL because that is where it was measured.
     *
     * `ledger_post_pair` moves a balance with `INSERT ... ON CONFLICT DO UPDATE SET balance_minor =
     * existing + EXCLUDED.balance_minor`, so the row it PROPOSES carries the DELTA. The
     * non-negativity guard was `BEFORE INSERT OR UPDATE`, which fires on that proposed row before the
     * conflict resolves — so it compared a debit's delta against zero as though it were the final
     * position. A wallet holding ₦10,000 debited ₦2,500 presented the guard with −250000 and the
     * payment was refused.
     *
     * It was unreachable while every customer account was created permissive. Making customer
     * negativity depend on the authority mode made it reachable, which means that as written,
     * flipping stage 3 to ENFORCE would have refused essentially every debit on any account with an
     * existing balance row — the whole product, discovered at the flip.
     *
     * The guard is `AFTER` now, so it reads the merged result. This test would fail against the
     * BEFORE version.
     */
    await resetAll();
    await installAuthority("ENFORCE");
    const w = await seedWallet("0.00");
    await guardedCredit(w, "10000.00");
    expect(await derived(`liability:wallet:${w}`)).toBe(1000000);

    // Five ordinary debits, each well within the balance, on an account that already has a row.
    for (let i = 0; i < 5; i++) {
      expect(await guardedSpend(w, "2500.00".replace("2500", String(500 * (i + 1))))).toBe(true);
    }

    expect(await walletBalance(w)).toBe("2500.00");
    expect(await derived(`liability:wallet:${w}`)).toBe(250000);
    const v = await verifyLedger(q);
    expect(v.negativeCustomerBalances).toEqual([]);
    expect(v.authorityViolations).toEqual([]);
    expect(v.trialBalanceMinor).toBe(0);
  });

  it("still refuses a debit that would drive the derived position negative in ENFORCE mode", async () => {
    /*
     * The other half: the guard must not have been defanged by moving it to AFTER. A wallet whose
     * journal history cannot account for its stored balance — created under REPORT, because stage 1
     * refuses to create that state under ENFORCE — then spent under ENFORCE.
     */
    await resetAll();
    await installAuthority("REPORT");
    const w = await seedWallet("5000.00"); // stored, with no journalled history behind it
    await pool.query(`UPDATE ledger_authority_config SET mode = 'ENFORCE' WHERE only_row`);

    const c = await pool.connect();
    let refused = false;
    try {
      await c.query("BEGIN");
      await c.query(
        `UPDATE wallets SET balance = balance - 1000.00 WHERE id = $1 AND balance >= 1000.00`,
        [w],
      );
      await c.query(
        `INSERT INTO transactions (from_wallet_id, amount, type, status, direction,
                                   available_balance_before, available_balance_after)
         VALUES ($1, 1000.00, 'airtime', 'completed', 'DEBIT', 5000.00, 4000.00)`,
        [w],
      );
      await c.query("COMMIT");
    } catch {
      await c.query("ROLLBACK").catch(() => {});
      refused = true;
    } finally {
      c.release();
    }

    expect(refused).toBe(true);
    expect(await walletBalance(w)).toBe("5000.00"); // untouched
    expect((await verifyLedger(q)).trialBalanceMinor).toBe(0);
  });

  it("records every unjournalled wallet exactly once in REPORT mode, under concurrency", async () => {
    await resetAll();
    await installAuthority("REPORT");
    const wallets: number[] = [];
    for (let i = 0; i < 5; i++) {
      const w = await seedWallet("0.00");
      await guardedCredit(w, "1000.00");
      wallets.push(w);
    }

    // Three unjournalled writes per wallet, all racing. REPORT mode must commit them all.
    const outcomes = await Promise.all(
      wallets.flatMap((w) => [
        spendWithoutJournalling(w, "10.00"),
        spendWithoutJournalling(w, "10.00"),
        spendWithoutJournalling(w, "10.00"),
      ]),
    );
    expect(outcomes.filter(Boolean)).toHaveLength(15);

    const v = await verifyLedger(q);
    // One row per wallet, not one per write: a persistent disagreement is one work item.
    expect(v.authorityViolations).toHaveLength(5);
    expect(v.balanced).toBe(false);
    for (const violation of v.authorityViolations) {
      expect(violation.differenceMinor).toBe(-3000); // ₦30 short of the journal, each
    }
  });
});
