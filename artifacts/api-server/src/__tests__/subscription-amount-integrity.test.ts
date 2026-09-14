/**
 * A subscription amount must be a positive number, or a customer can print money.
 *
 * ## The finding
 *
 * `POST /api/subscriptions` was the one monetary route whose amount had no
 * format. `shared-routes.ts` declared it `amount: z.string()` while every other
 * money field on the platform uses `z.string().regex(/^\d+(\.\d{1,2})?$/)`. The
 * handler then did:
 *
 *     const amountNum = parseFloat(input.amount);
 *     ...
 *     if (currentBalance < amountNum) throw new Error("Insufficient balance...");
 *     await tx.update(wallets)
 *       .set({ balance: sql`${wallets.balance} - ${amountNum.toFixed(2)}::numeric` })
 *       .where(eq(wallets.id, wallet.id));        // ← no sufficiency guard
 *
 * Two values walked straight through, for any KYC-verified customer, in one
 * request:
 *
 *   "-500000"  `0 < -500000` is false, so the guard passed — and subtracting a
 *              negative number is a credit. Proven below: ₦1,000 becomes
 *              ₦501,000.
 *
 *   "abc"      parseFloat gives NaN. Every NaN comparison is false, so the guard
 *              passed again. `(NaN).toFixed(2)` is the string "NaN", and Postgres
 *              accepts it as a numeric. Postgres then orders NaN ABOVE every
 *              number, so from that moment `balance >= <any amount>` is true and
 *              every sufficiency check on the account passes forever — the wallet
 *              becomes an unlimited spending account and stays one.
 *
 * The amount was also persisted on the subscription row, so
 * `processRecurringPayments` reapplied it every cycle: one request, a standing
 * credit.
 *
 * These tests pin the schema, the handler's own guard, the sufficiency predicate,
 * the cron's refusal to bill a poisoned row, and the database constraints that
 * make the whole class unreachable.
 */
import fs from "fs";
import path from "path";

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
  pool: {
    query: (sqlText: string) => client.query(sqlText),
  },
}));

const { api } = await import("../shared-routes.js");
const { CONSTRAINTS, addConstraintSql, violationCountSql } = await import(
  "../migrate_wallet_integrity.js"
);

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

describe("Postgres semantics that made this exploitable", () => {
  beforeAll(async () => {
    await client.exec(
      `CREATE TABLE probe (id serial PRIMARY KEY, balance numeric(12,2) NOT NULL DEFAULT '0.00');`,
    );
  });

  beforeEach(async () => {
    await client.exec(`DELETE FROM probe;`);
    await client.query(`INSERT INTO probe (id, balance) VALUES (1, '1000.00')`);
  });

  it("subtracting a negative amount credits the wallet", async () => {
    await client.query(`UPDATE probe SET balance = balance - $1::numeric WHERE id = 1`, [
      "-500000.00",
    ]);
    const { rows } = await client.query<{ balance: string }>(
      `SELECT balance FROM probe WHERE id = 1`,
    );
    expect(rows[0].balance).toBe("501000.00");
  });

  it("accepts the string \"NaN\" as a numeric, and orders it above every number", async () => {
    await client.query(`UPDATE probe SET balance = $1::numeric WHERE id = 1`, ["NaN"]);
    const guarded = await client.query(
      `UPDATE probe SET balance = balance - $1::numeric
        WHERE id = 1 AND balance >= $1::numeric RETURNING balance`,
      ["999999999.00"],
    );
    // The sufficiency guard every debit relies on does not hold for NaN.
    expect(guarded.rows).toHaveLength(1);
    const { rows } = await client.query<{ x: boolean }>(`SELECT 'NaN'::numeric >= 999999999 AS x`);
    expect(rows[0].x).toBe(true);
  });

  it("is not caught by the JS comparison the handler used", () => {
    expect(0 < -500000).toBe(false);
    expect(0 < NaN).toBe(false);
    expect((NaN).toFixed(2)).toBe("NaN");
  });
});

describe("the request contract rejects both values", () => {
  /*
   * A valid biller target is now part of a valid body, so these fixtures carry one.
   *
   * It used to be optional, and absent meant "debit only, deliver nothing" — which is a charge with
   * no counterparty, not a feature. The name is no longer "Netflix" either: PulsePay cannot pay
   * Netflix, and a fixture that says otherwise teaches the next reader the wrong thing about what
   * this endpoint is for.
   */
  const parse = (amount: string) =>
    api.subscriptions.create.input.safeParse({
      name: "MTN airtime",
      amount,
      frequency: "monthly",
      nextPaymentDate: "2026-09-01",
      billerKind: "airtime",
      billerParams: { network: "MTN", phoneNumber: "08031234567" },
    });

  it("refuses a negative amount", () => {
    expect(parse("-500000").success).toBe(false);
    expect(parse("-0.01").success).toBe(false);
  });

  it("refuses anything that is not a number", () => {
    for (const bad of ["abc", "NaN", "Infinity", "", " ", "1e5", "1,000", "0x10", "12.", ".5"]) {
      expect(parse(bad).success, `accepted ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it("refuses sub-kobo precision, matching every other money field", () => {
    expect(parse("100.999").success).toBe(false);
    expect(parse("100.99").success).toBe(true);
    expect(parse("100.9").success).toBe(true);
    expect(parse("100").success).toBe(true);
  });

  it("uses the same expression as the other money contracts", () => {
    const src = fs.readFileSync(path.join(SRC, "shared-routes.ts"), "utf8");
    const money = src.match(/z\.string\(\)\.regex\(\/\^\\d\+\(\\\.\\d\{1,2\}\)\?\$\/\)/g) ?? [];
    // airtime, data, electricity, cable, fund, send, request, subscriptions.
    expect(money.length).toBeGreaterThanOrEqual(8);
  });

  it("refuses a body with no biller to pay", () => {
    /*
     * The whole point of the restructure. A subscription with no `billerKind` is charged by the
     * engine with `toWalletId: null` and vends nothing — money out of the wallet, nothing bought.
     * Both creation forms used to produce exactly that: a free-text name, an amount, a frequency,
     * and no biller.
     */
    expect(
      api.subscriptions.create.input.safeParse({
        name: "Netflix",
        amount: "2500",
        frequency: "monthly",
        nextPaymentDate: "2026-09-01",
      }).success,
    ).toBe(false);
  });

  it("refuses a biller kind PulsePay cannot vend", () => {
    expect(
      api.subscriptions.create.input.safeParse({
        name: "Rent",
        amount: "2500",
        frequency: "monthly",
        nextPaymentDate: "2026-09-01",
        billerKind: "rent",
        billerParams: {},
      }).success,
    ).toBe(false);
  });

  it("refuses a nextPaymentDate that is not a date, because it decides whether to charge NOW", () => {
    /*
     * This field was `z.any()`, and it is the ONLY input that decides whether the customer is
     * billed on the spot: the handler computes `startsNow = nextPaymentDate <= Date.now()` and
     * calls `billSubscription` immediately when it holds.
     *
     * `null` is the case that matters. It parsed, and `new Date(null)` is the Unix epoch —
     * 1 January 1970, comfortably in the past — so a request that supplied no usable date at
     * all asked to schedule a subscription and was charged instantly instead. The handler's own
     * `isNaN` check cannot catch it, because the epoch is a perfectly valid instant.
     *
     * That is the reported complaint reachable without any deliberate misuse: "if I try to put
     * automatic subscription for next month it doesn't work instead I pay immediately."
     */
    const withDate = (nextPaymentDate: unknown) =>
      api.subscriptions.create.input.safeParse({
        name: "Eko prepaid",
        amount: "5000",
        frequency: "monthly",
        nextPaymentDate,
        billerKind: "electricity",
        billerParams: { provider: "eko", meterNumber: "04123456789", meterType: "prepaid" },
      }).success;

    // The epoch-producing values, every one of which meant "charge me now".
    expect(withDate(null), "null becomes the Unix epoch").toBe(false);
    expect(withDate(undefined)).toBe(false);
    expect(withDate(""), "empty string").toBe(false);
    expect(withDate({}), "an object").toBe(false);
    expect(withDate([]), "an empty array is the epoch too").toBe(false);
    expect(withDate(true)).toBe(false);
    expect(withDate("not a date")).toBe(false);

    // And what a real client sends still parses.
    expect(withDate("2026-09-01")).toBe(true);
    expect(withDate(new Date("2026-09-01T00:00:00Z").toISOString())).toBe(true);
    expect(withDate(new Date("2026-09-01T00:00:00Z"))).toBe(true);
  });

  it("constrains the billing frequency it switches on", () => {
    // The handler advances the date with if/else on this string and silently did
    // nothing for an unrecognised value, leaving nextPaymentDate in the past —
    // billable on every single cron run.
    expect(parse("100").success).toBe(true);
    expect(
      api.subscriptions.create.input.safeParse({
        name: "x",
        amount: "100",
        frequency: "every-minute",
        nextPaymentDate: "2026-09-01",
        billerKind: "airtime",
        billerParams: { network: "MTN", phoneNumber: "08031234567" },
      }).success,
    ).toBe(false);
  });
});

describe("the handler does not rely on the schema alone", () => {
  const body = (() => {
    const src = read("routes/routes.ts");
    const at = src.indexOf("api.subscriptions.create.path");
    return src.slice(at, src.indexOf("\n  });", at));
  })();

  it("re-checks that the amount is finite and positive", () => {
    expect(body).toContain("!Number.isFinite(amountNum) || amountNum <= 0");
  });

  it("no longer debits the wallet at all, so it cannot debit it wrongly", () => {
    /*
     * The create route used to charge the first cycle itself, and this test asserted the
     * sufficiency guard was in its WHERE clause rather than in a JS comparison — because a JS-only
     * check is exactly what let a negative and a NaN amount through: both make
     * `currentBalance < amountNum` false.
     *
     * That debit is gone. It had two defects beyond this one: it charged regardless of
     * `nextPaymentDate` (so switching on auto-renew debited a second time within the same second,
     * which is the double charge lib/autoRenew.ts documents itself as preventing), and it never
     * delivered the bill it had charged for. The route now creates the mandate and hands the cycle
     * to `billSubscription`, which is the single implementation of "charge a subscription".
     *
     * So the property is asserted where the debit lives — see the group below. Here the assertion
     * is the stronger one: this handler contains no wallet UPDATE.
     */
    expect(body).not.toMatch(/update\(wallets\)/);
    expect(body).not.toMatch(/insert\(transactions\)/);
    // And it must not have grown a second, unguarded balance comparison in place of one.
    expect(body).toMatch(/await billSubscription\(sub\.id\)/);
  });

  it("only considers the first charge when the subscription actually starts today", () => {
    /*
     * The guard against the double charge. A future-dated subscription must touch no money — the
     * biller pass owns it when it comes due.
     */
    expect(body).toContain("const startsNow = nextPaymentDate.getTime() <= Date.now()");
    expect(body).toMatch(/if \(startsNow\) \{\s*try \{\s*await billSubscription/);
  });
});

describe("the recurring biller will not bill a poisoned row", () => {
  /*
   * Reads subscriptions/engine.ts, not storage.ts.
   *
   * `storage.processRecurringPayments` is now a one-line delegate — the biller moved
   * into its own module when the dunning ladder and the append-only attempt log were
   * added. The guards asserted below moved with it, and this is where they have to
   * be, because this is the code that reads a stored amount and decides to charge it.
   */
  const body = (() => {
    const src = read("subscriptions/engine.ts");
    const at = src.indexOf("export async function billSubscription");
    expect(at).toBeGreaterThan(-1);
    return src.slice(at);
  })();

  it("refuses a stored amount that is not positive, and stops billing it", () => {
    expect(body).toContain("!Number.isFinite(amount) || amount <= 0");
    // Terminal, not a skip: a corrupt amount will not fix itself, so the
    // subscription is deactivated AND moved to a state that says why.
    expect(body).toContain("isActive: false");
    expect(body).toContain("SUBSCRIPTION_STATUS.SUSPENDED");
    expect(body).toContain("BILLING_OUTCOME.INVALID_AMOUNT");
  });

  it("guards its debit in SQL too", () => {
    /*
     * Matched on the SHAPE of the guard rather than on the exact variable name.
     *
     * It used to pin the literal `${amount.toFixed(2)}`, and that broke the moment recurring
     * charges started being re-priced from the provider's catalogue and carrying the admin
     * convenience fee: the debited figure became `chargeTotal`, not the stored `amount`. The guard
     * was still there and still correct, but the assertion said otherwise — a test that fails on a
     * rename teaches people to edit tests rather than to read them.
     *
     * What actually matters is that sufficiency is asserted in the WHERE clause against whatever
     * is being debited, so that zero rows returned IS the insufficient-funds answer and no JS
     * comparison can disagree with it.
     */
    expect(body).toMatch(/\$\{wallets\.balance\} >= \$\{\w+\.toFixed\(2\)\}::numeric/);
    // And the figure guarded must be the one actually subtracted, not a different variable.
    const guarded = body.match(/\$\{wallets\.balance\} >= \$\{(\w+)\.toFixed\(2\)\}::numeric/)?.[1];
    expect(guarded).toBeTruthy();
    expect(body).toContain(`balance: sql\`\${wallets.balance} - \${${guarded}.toFixed(2)}::numeric\``);
  });

  it("still delegates from storage, so existing callers reach the guarded path", () => {
    const src = read("storage.ts");
    const at = src.indexOf("async processRecurringPayments");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 400)).toContain("processSubscriptionQueue()");
  });
});

/**
 * Real table → throwaway probe table.
 *
 * A lookup rather than the `c.table === "wallets" ? ... : ...` ternary this replaces. That ternary
 * silently routed EVERY non-wallets constraint at `subs_probe`, so the moment `CONSTRAINTS` grew a
 * third table the suite failed with `column "status" does not exist` — a wiring error masquerading
 * as a schema error. Throwing on an unmapped table makes the next addition say so plainly.
 */
function probeFor(table: string): string {
  const probes: Record<string, string> = {
    wallets: "wallets_probe",
    subscriptions: "subs_probe",
    bank_transfers: "xfers_probe",
    transactions: "tx_probe",
  };
  const probe = probes[table];
  if (!probe) throw new Error(`No probe table for ${table} — add one to probeFor()`);
  return probe;
}

describe("the database refuses the shape regardless of the application", () => {
  beforeAll(async () => {
    await client.exec(`
      CREATE TABLE wallets_probe (id serial PRIMARY KEY, balance numeric(12,2) NOT NULL DEFAULT '0.00');
      CREATE TABLE subs_probe (id serial PRIMARY KEY, amount numeric(12,2) NOT NULL);
      CREATE TABLE xfers_probe (
        id serial PRIMARY KEY,
        status text NOT NULL DEFAULT 'pending',
        refund_status text
      );
      CREATE TABLE tx_probe (id serial PRIMARY KEY, amount numeric(12,2) NOT NULL);
    `);
    for (const c of CONSTRAINTS) {
      await client.exec(addConstraintSql({ ...c, table: probeFor(c.table) }));
    }
  });

  it("rejects a NaN wallet balance", async () => {
    await expect(
      client.query(`INSERT INTO wallets_probe (balance) VALUES ('NaN'::numeric)`),
    ).rejects.toThrow();
  });

  /*
   * `transactions_amount_is_positive` matters most for the eleven debit sites that write
   * their own inline UPDATE instead of calling `storage.debitWallet`. A negative amount
   * turns `balance = balance - <amt>` into a credit, and the `balance >= <amt>` guard
   * cannot detect it because every balance exceeds a negative number. Each of those
   * sites writes a `transactions` row in the same transaction as the balance change, so
   * this constraint is what rolls the whole thing back. Full coverage of the invariant
   * lives in ledger-overspend-invariant.test.ts.
   */
  it("rejects a negative ledger amount", async () => {
    await expect(client.query(`INSERT INTO tx_probe (amount) VALUES (-1.00)`)).rejects.toThrow();
  });

  it("rejects a zero ledger amount", async () => {
    await expect(client.query(`INSERT INTO tx_probe (amount) VALUES (0)`)).rejects.toThrow();
  });

  it("rejects a NaN ledger amount", async () => {
    await expect(
      client.query(`INSERT INTO tx_probe (amount) VALUES ('NaN'::numeric)`),
    ).rejects.toThrow();
  });

  it("still accepts an ordinary positive ledger amount", async () => {
    await expect(client.query(`INSERT INTO tx_probe (amount) VALUES (0.01)`)).resolves.toBeTruthy();
  });

  it("rejects a negative wallet balance", async () => {
    await expect(
      client.query(`INSERT INTO wallets_probe (balance) VALUES ('-1.00')`),
    ).rejects.toThrow();
  });

  it("still allows an ordinary balance", async () => {
    await client.exec(`DELETE FROM wallets_probe;`);
    await client.query(`INSERT INTO wallets_probe (balance) VALUES ('2500.00')`);
    await client.query(`INSERT INTO wallets_probe (balance) VALUES ('0.00')`);
    await client.query(`UPDATE wallets_probe SET balance = balance - '2500.00'::numeric WHERE balance = '2500.00'`);
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM wallets_probe`,
    );
    expect(rows[0].n).toBe(2);
  });

  it("blocks the exploit itself — subtracting a negative through the constraint", async () => {
    await client.exec(`DELETE FROM wallets_probe;`);
    await client.query(`INSERT INTO wallets_probe (id, balance) VALUES (99, '1000.00')`);
    // This is the statement the subscription route used to run.
    await client.query(`UPDATE wallets_probe SET balance = balance - $1::numeric WHERE id = 99`, [
      "-500000.00",
    ]);
    // Still allowed by the constraint (the result is positive), which is exactly
    // why the application-level amount validation is the primary fix and this is
    // only a backstop against NaN and negative balances.
    const { rows } = await client.query<{ balance: string }>(
      `SELECT balance FROM wallets_probe WHERE id = 99`,
    );
    expect(rows[0].balance).toBe("501000.00");
  });

  it("rejects a non-positive or NaN subscription amount", async () => {
    await expect(client.query(`INSERT INTO subs_probe (amount) VALUES ('-500000')`)).rejects.toThrow();
    await expect(client.query(`INSERT INTO subs_probe (amount) VALUES ('0')`)).rejects.toThrow();
    await expect(
      client.query(`INSERT INTO subs_probe (amount) VALUES ('NaN'::numeric)`),
    ).rejects.toThrow();
    await client.query(`INSERT INTO subs_probe (amount) VALUES ('1500.00')`);
  });

  it("is idempotent, so a redeploy is a no-op", async () => {
    for (const c of CONSTRAINTS) {
      const table = probeFor(c.table);
      await client.exec(addConstraintSql({ ...c, table }));
      await client.exec(addConstraintSql({ ...c, table }));
    }
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = $1`,
      [CONSTRAINTS[0].name],
    );
    expect(rows[0].n).toBe(1);
  });

  it("uses NOT VALID so historical rows cannot fail the deploy", () => {
    for (const c of CONSTRAINTS) {
      expect(addConstraintSql(c)).toContain("NOT VALID");
    }
  });

  it("can count pre-existing violations for an operator to review", async () => {
    const sqlText = violationCountSql({ ...CONSTRAINTS[0], table: "wallets_probe" });
    const { rows } = await client.query<{ n: number }>(sqlText);
    expect(rows[0].n).toBe(0);
  });

  it("tests NaN with `<> 'NaN'`, because `x = x` does not work in Postgres", async () => {
    /*
     * Postgres breaks from IEEE-754 for `numeric` so that NaN can be sorted and
     * indexed. Both halves of the obvious constraint pass for the one value we
     * are excluding, which is why this is asserted rather than assumed.
     */
    const { rows } = await client.query<{ eq: boolean; ge: boolean; ne: boolean }>(
      `SELECT 'NaN'::numeric = 'NaN'::numeric AS eq,
              'NaN'::numeric >= 0            AS ge,
              'NaN'::numeric <> 'NaN'::numeric AS ne`,
    );
    expect(rows[0].eq).toBe(true); // so `balance = balance` does NOT catch NaN
    expect(rows[0].ge).toBe(true); // and `balance >= 0` does NOT either
    expect(rows[0].ne).toBe(false); // this is the one that does

    /*
     * Scoped to the MONEY constraints, which is what this claim was always about. It used to run
     * over all of `CONSTRAINTS` because every entry happened to be a numeric amount; the list now
     * also carries state-column checks on `bank_transfers`, and demanding a NaN clause on
     * `status IN ('pending', ...)` would be requiring nonsense of a text column.
     *
     * Selected by looking for `::numeric` in the check rather than by naming the two constraints, so
     * a third money column added later is covered without editing this test — which is the property
     * that made the original assertion worth having.
     */
    const moneyConstraints = CONSTRAINTS.filter((c) => c.check.includes("::numeric"));
    expect(moneyConstraints.length).toBeGreaterThanOrEqual(2);
    for (const c of moneyConstraints) {
      expect(c.check).toContain("<> 'NaN'::numeric");
    }
  });
});
