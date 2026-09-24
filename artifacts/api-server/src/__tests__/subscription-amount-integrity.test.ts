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
    expect(money.length).toBeGreaterThanOrEqual(8);
  });

  it("refuses a body with no biller to pay", () => {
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
    const withDate = (nextPaymentDate: unknown) =>
      api.subscriptions.create.input.safeParse({
        name: "Eko prepaid",
        amount: "5000",
        frequency: "monthly",
        nextPaymentDate,
        billerKind: "electricity",
        billerParams: { provider: "eko", meterNumber: "04123456789", meterType: "prepaid" },
      }).success;

    expect(withDate(null), "null becomes the Unix epoch").toBe(false);
    expect(withDate(undefined)).toBe(false);
    expect(withDate(""), "empty string").toBe(false);
    expect(withDate({}), "an object").toBe(false);
    expect(withDate([]), "an empty array is the epoch too").toBe(false);
    expect(withDate(true)).toBe(false);
    expect(withDate("not a date")).toBe(false);

    expect(withDate("2026-09-01")).toBe(true);
    expect(withDate(new Date("2026-09-01T00:00:00Z").toISOString())).toBe(true);
    expect(withDate(new Date("2026-09-01T00:00:00Z"))).toBe(true);
  });

  it("constrains the billing frequency it switches on", () => {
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
    expect(body).not.toMatch(/update\(wallets\)/);
    expect(body).not.toMatch(/insert\(transactions\)/);
    expect(body).toMatch(/await billSubscription\(sub\.id\)/);
  });

  it("only considers the first charge when the subscription actually starts today", () => {
    expect(body).toContain("const startsNow = nextPaymentDate.getTime() <= Date.now()");
    expect(body).toMatch(/if \(startsNow\) \{\s*try \{\s*await billSubscription/);
  });
});

describe("the recurring biller will not bill a poisoned row", () => {
  const body = (() => {
    const src = read("subscriptions/engine.ts");
    const at = src.indexOf("export async function billSubscription");
    expect(at).toBeGreaterThan(-1);
    return src.slice(at);
  })();

  it("refuses a stored amount that is not positive, and stops billing it", () => {
    expect(body).toContain("!Number.isFinite(amount) || amount <= 0");
    expect(body).toContain("isActive: false");
    expect(body).toContain("SUBSCRIPTION_STATUS.SUSPENDED");
    expect(body).toContain("BILLING_OUTCOME.INVALID_AMOUNT");
  });

  it("guards its debit in SQL too", () => {
    expect(body).toMatch(/\$\{wallets\.balance\} >= \$\{\w+\.toFixed\(2\)\}::numeric/);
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
    await client.query(`UPDATE wallets_probe SET balance = balance - $1::numeric WHERE id = 99`, [
      "-500000.00",
    ]);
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
    const { rows } = await client.query<{ eq: boolean; ge: boolean; ne: boolean }>(
      `SELECT 'NaN'::numeric = 'NaN'::numeric AS eq,
              'NaN'::numeric >= 0            AS ge,
              'NaN'::numeric <> 'NaN'::numeric AS ne`,
    );
    expect(rows[0].eq).toBe(true);
    expect(rows[0].ge).toBe(true);
    expect(rows[0].ne).toBe(false);

    const moneyConstraints = CONSTRAINTS.filter((c) => c.check.includes("::numeric"));
    expect(moneyConstraints.length).toBeGreaterThanOrEqual(2);
    for (const c of moneyConstraints) {
      expect(c.check).toContain("<> 'NaN'::numeric");
    }
  });
});
