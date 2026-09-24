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

const queued: Array<{ dedupeKey: string; subject: string; category: string; html: string }> = [];
vi.mock("../../email/outbox.js", () => ({
  async queueEmail(input: any) {
    queued.push(input);
    return { queued: true, duplicate: false };
  },
  enqueueEmail() {},
}));

const {
  evaluateHighValue,
  assessHighValue,
  sumUsdCardSpend,
  listHighValueFlags,
  highValueSummary,
  markHighValueReviewed,
  rolling30dStart,
} = await import("../highValue.js");
const {
  DEFAULT_RISK_THRESHOLDS,
  RISK_THRESHOLD_KEYS,
  effectiveRiskThresholds,
  validateRiskThreshold,
  isRiskThresholdKey,
} = await import("../thresholds.js");
const { CREATE_HIGH_VALUE_FLAGS_SQL, HIGH_VALUE_FLAGS_INDEXES_SQL } = await import(
  "../../migrate_high_value.js"
);
const { TIER_LIMITS } = await import("../../limits.js");

const USER = "u-risk";
const WALLET = 1;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email varchar,
      first_name varchar,
      last_name varchar,
      kyc_tier integer NOT NULL DEFAULT 2,
      account_type text DEFAULT 'INDIVIDUAL',
      -- The Premium VIP (Ultimate) grant. assessHighValue now reads these so a granted customer's
      -- own allowance is measured at ₦5m, not ₦2m; their absence would fail the query.
      premium_vip_daily_ngn numeric(14,2),
      premium_vip_per_txn_ngn numeric(14,2),
      premium_vip_balance_uncapped boolean NOT NULL DEFAULT false,
      risk_rating text DEFAULT 'LOW',
      is_suspended boolean NOT NULL DEFAULT false,
      pnd_restricted_at timestamp,
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT '0.00',
      currency text DEFAULT 'NGN'
    );
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      from_wallet_id integer,
      to_wallet_id integer,
      type text NOT NULL,
      amount numeric(14,2) NOT NULL,
      status text NOT NULL DEFAULT 'completed',
      note text,
      created_at timestamp NOT NULL DEFAULT now(),
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
    CREATE TABLE card_transactions (
      id serial PRIMARY KEY,
      card_id text NOT NULL,
      user_id varchar NOT NULL,
      amount numeric(10,4) NOT NULL,
      currency text NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'SUCCESS',
      provider_name text, provider_transaction_id text, provider_reference text, provider_event_type text,
      funding_settled_at timestamp, funding_balance_applied_at timestamp,
      funding_balance_reversed_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE card_settings (
      id serial PRIMARY KEY, key text NOT NULL UNIQUE, value text NOT NULL,
      description text, updated_at timestamp, updated_by text
    );
  `);
  await client.exec(CREATE_HIGH_VALUE_FLAGS_SQL);
  for (const sql of HIGH_VALUE_FLAGS_INDEXES_SQL) await client.exec(sql);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM high_value_flags;
    DELETE FROM card_transactions;
    DELETE FROM transactions;
    DELETE FROM card_settings;
    DELETE FROM wallets;
    DELETE FROM users;
    INSERT INTO users (id, email, first_name, kyc_tier) VALUES ('${USER}', 'ada@example.com', 'Ada', 2);
    INSERT INTO wallets (id, user_id, balance) VALUES (${WALLET}, '${USER}', '900000.00');
    SELECT setval('wallets_id_seq', 1);
  `);
  queued.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

async function rows(sql: string): Promise<any[]> {
  return (await client.query(sql)).rows as any[];
}
async function spend(amount: number, agoDays = 0, type = "transfer_out"): Promise<void> {
  await client.exec(
    `INSERT INTO transactions (from_wallet_id, type, amount, status, created_at)
     VALUES (${WALLET}, '${type}', '${amount}', 'completed', now() - interval '${agoDays} days')`,
  );
}

describe("threshold configuration", () => {
  it("ships the agreed values", () => {
    expect(DEFAULT_RISK_THRESHOLDS).toEqual({
      nairaSingleTxn: 500_000,
      nairaDailyCum: 1_000_000,
      nairaMonthlyCum: 5_000_000,
      usdSingleTxn: 500,
      usdMonthlyCum: 5_000,
    });
  });

  it("clears Tier 2's own limits, so a compliant power user is NOT flagged", () => {
    expect(DEFAULT_RISK_THRESHOLDS.nairaSingleTxn).toBeGreaterThan(TIER_LIMITS[2].perTransaction);
    expect(DEFAULT_RISK_THRESHOLDS.nairaDailyCum).toBeGreaterThan(TIER_LIMITS[2].daily);
  });

  it("does not set the 30-day threshold at or below the daily one", () => {
    expect(DEFAULT_RISK_THRESHOLDS.nairaMonthlyCum).toBeGreaterThan(
      DEFAULT_RISK_THRESHOLDS.nairaDailyCum,
    );
  });

  it("exposes the exact setting keys the brief named", () => {
    expect(RISK_THRESHOLD_KEYS.nairaSingleTxn).toBe("naira_high_value_single_txn");
    expect(RISK_THRESHOLD_KEYS.nairaDailyCum).toBe("naira_high_value_daily_cum");
    expect(RISK_THRESHOLD_KEYS.usdSingleTxn).toBe("usd_high_value_single_txn");
    expect(RISK_THRESHOLD_KEYS.usdMonthlyCum).toBe("usd_high_value_monthly_cum");
    expect(isRiskThresholdKey("naira_high_value_single_txn")).toBe(true);
    expect(isRiskThresholdKey("fx_base_rate")).toBe(false);
  });

  it("refuses zero, which would flag everything rather than disable the check", () => {
    const r = validateRiskThreshold("naira_high_value_single_txn", 0);
    expect(r.ok).toBe(false);
    expect(r.ok === false ? r.error : "").toContain("flag every transaction");
  });

  it("refuses an implausible value and a non-number", () => {
    expect(validateRiskThreshold("naira_high_value_single_txn", 2_000_000_000).ok).toBe(false);
    expect(validateRiskThreshold("naira_high_value_single_txn", "abc").ok).toBe(false);
    expect(validateRiskThreshold("not_a_threshold", 5).ok).toBe(false);
  });

  it("reads a configured value", async () => {
    await client.exec(
      `INSERT INTO card_settings (key, value) VALUES ('naira_high_value_single_txn', '750000')`,
    );
    const t = await effectiveRiskThresholds(testDb as any);
    expect(t.nairaSingleTxn).toBe(750_000);
    expect(t.nairaDailyCum).toBe(DEFAULT_RISK_THRESHOLDS.nairaDailyCum);
  });

  it("ignores a zero written straight into the table", async () => {
    await client.exec(
      `INSERT INTO card_settings (key, value) VALUES ('naira_high_value_single_txn', '0')`,
    );
    expect((await effectiveRiskThresholds(testDb as any)).nairaSingleTxn).toBe(500_000);
  });

  it("falls back to defaults when the settings table cannot be read", async () => {
    await client.exec(`ALTER TABLE card_settings RENAME TO hidden_settings`);
    try {
      expect(await effectiveRiskThresholds(testDb as any)).toEqual(DEFAULT_RISK_THRESHOLDS);
    } finally {
      await client.exec(`ALTER TABLE hidden_settings RENAME TO card_settings`);
    }
  });
});

describe("evaluateHighValue", () => {
  const thresholds = DEFAULT_RISK_THRESHOLDS;

  it("flags at the threshold, not above it", () => {
    expect(evaluateHighValue({ thresholds, tier: 2, singleNgn: 500_000 })).toHaveLength(1);
    expect(evaluateHighValue({ thresholds, tier: 2, singleNgn: 499_999.99 })).toHaveLength(0);
  });

  it("marks a Tier 3 customer inside their own allowance as atTierCeiling", () => {
    const [breach] = evaluateHighValue({ thresholds, tier: 3, singleNgn: 900_000 });
    expect(breach.atTierCeiling).toBe(true);
  });

  it("marks an amount above even the customer's own limit as NOT at their ceiling", () => {
    const [big] = evaluateHighValue({ thresholds, tier: 3, singleNgn: 3_000_000 });
    expect(big.atTierCeiling).toBe(false);
  });

  it("no longer flags a Tier 2 customer using their full lawful allowance", () => {
    expect(evaluateHighValue({ thresholds, tier: 2, singleNgn: 100_000 })).toHaveLength(0);
    expect(evaluateHighValue({ thresholds, tier: 2, dailyNgn: 200_000 })).toHaveLength(0);
  });

  it("never claims atTierCeiling for USD, which has no tier allowance", () => {
    const [breach] = evaluateHighValue({ thresholds, tier: 2, singleUsd: 900 });
    expect(breach.trigger).toBe("usd_single");
    expect(breach.atTierCeiling).toBe(false);
  });

  it("reports every window that is crossed", () => {
    const breaches = evaluateHighValue({
      thresholds, tier: 2,
      singleNgn: 600_000, dailyNgn: 1_200_000, monthlyNgn: 6_000_000,
      singleUsd: 600, monthlyUsd: 6_000,
    });
    expect(breaches.map((b) => b.trigger).sort()).toEqual([
      "naira_daily", "naira_monthly", "naira_single", "usd_monthly", "usd_single",
    ]);
  });

  it("snapshots the threshold that fired, so a later change does not rewrite history", () => {
    const [breach] = evaluateHighValue({ thresholds, tier: 2, singleNgn: 500_000 });
    expect(breach.threshold).toBe(500_000);
    expect(breach.observed).toBe(500_000);
  });

  it("uses the configured threshold, not the shipped one", () => {
    const raised = { ...thresholds, nairaSingleTxn: 1_500_000 };
    expect(evaluateHighValue({ thresholds: raised, tier: 2, singleNgn: 700_000 })).toHaveLength(0);
    expect(evaluateHighValue({ thresholds: raised, tier: 2, singleNgn: 1_500_000 })).toHaveLength(1);
  });

  it("ignores a missing measurement rather than treating it as zero", () => {
    expect(evaluateHighValue({ thresholds, tier: 2 })).toHaveLength(0);
    expect(evaluateHighValue({ thresholds, tier: 2, dailyNgn: null })).toHaveLength(0);
  });
});

describe("sumUsdCardSpend", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status, created_at) VALUES
        ('c1', '${USER}', '100.0000', 'USD', 'DEBIT',    'SUCCESS', now()),
        ('c1', '${USER}', '50.0000',  'USD', 'DEBIT',    'SUCCESS', now() - interval '10 days'),
        ('c1', '${USER}', '999.0000', 'USD', 'DEBIT',    'SUCCESS', now() - interval '40 days'),
        ('c1', '${USER}', '500.0000', 'USD', 'DEBIT',    'FAILED',  now()),
        ('c1', '${USER}', '300.0000', 'USD', 'CREDIT',   'SUCCESS', now()),
        ('c1', '${USER}', '200.0000', 'USD', 'REVERSAL', 'SUCCESS', now()),
        ('c1', '${USER}', '2.0000',   'USD', 'FEE',      'SUCCESS', now()),
        ('c1', '${USER}', '400.0000', 'NGN', 'DEBIT',    'SUCCESS', now());
    `);
  });

  it("counts only settled USD card debits inside the window", async () => {
    expect(await sumUsdCardSpend(USER, rolling30dStart())).toBe(150);
  });

  it("returns zero rather than null for a customer with no card spend", async () => {
    await client.exec(`DELETE FROM card_transactions`);
    expect(await sumUsdCardSpend(USER, rolling30dStart())).toBe(0);
  });
});

describe("assessHighValue", () => {
  it("raises a flag and emails the customer", async () => {
    const result = await assessHighValue({ userId: USER, singleNgn: 700_000 });

    expect(result.flagged).toHaveLength(1);
    const [flag] = await rows(`SELECT * FROM high_value_flags`);
    expect(flag.trigger).toBe("naira_single");
    expect(flag.currency).toBe("NGN");
    expect(Number(flag.observed_amount)).toBe(700_000);
    expect(Number(flag.threshold_amount)).toBe(500_000);
    expect(flag.kyc_tier).toBe(2);
    expect(flag.status).toBe("open");

    expect(queued).toHaveLength(1);
    expect(queued[0].category).toBe("large_transaction_alert");
    expect(queued[0].html).toContain("Ada");
  });

  it("raises ONE flag for a crossed cumulative threshold, not one per payment", async () => {
    await spend(1_800_000, 1);
    await spend(1_800_000, 2);
    await spend(1_800_000, 3);

    const first = await assessHighValue({ userId: USER });
    expect(first.flagged.length).toBeGreaterThan(0);
    const afterFirst = (await rows(`SELECT id FROM high_value_flags`)).length;

    await assessHighValue({ userId: USER });
    await assessHighValue({ userId: USER });

    expect((await rows(`SELECT id FROM high_value_flags`)).length).toBe(afterFirst);
  });

  it("emails once, not on every assessment", async () => {
    await spend(6_000_000, 1);
    await assessHighValue({ userId: USER });
    const afterFirst = queued.length;
    await assessHighValue({ userId: USER });
    expect(queued.length).toBe(afterFirst);
  });

  it("raises a NEW flag once the previous one is reviewed", async () => {
    await spend(6_000_000, 1);
    await assessHighValue({ userId: USER });
    const open = await rows(`SELECT id FROM high_value_flags WHERE status = 'open'`);
    await markHighValueReviewed({ ids: open.map((r) => r.id), adminId: "admin-1", note: "known trader" });

    await assessHighValue({ userId: USER });
    expect((await rows(`SELECT id FROM high_value_flags WHERE status = 'open'`)).length).toBeGreaterThan(0);
  });

  it("records atTierCeiling so the queue can separate large from unusual", async () => {
    await client.exec(`UPDATE users SET kyc_tier = 3 WHERE id = '${USER}'`);
    await assessHighValue({ userId: USER, singleNgn: 900_000 });
    expect((await rows(`SELECT at_tier_ceiling FROM high_value_flags`))[0].at_tier_ceiling).toBe(true);
  });

  it("flags USD card spend against its own threshold", async () => {
    await client.exec(
      `INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
       VALUES ('c1', '${USER}', '6000.0000', 'USD', 'DEBIT', 'SUCCESS')`,
    );
    await assessHighValue({ userId: USER });
    const [flag] = await rows(`SELECT * FROM high_value_flags WHERE trigger = 'usd_monthly'`);
    expect(flag).toBeTruthy();
    expect(flag.currency).toBe("USD");
    expect(Number(flag.observed_amount)).toBe(6000);
  });

  it("does not email for a USD-only breach", async () => {
    await client.exec(
      `INSERT INTO card_transactions (card_id, user_id, amount, currency, type, status)
       VALUES ('c1', '${USER}', '6000.0000', 'USD', 'DEBIT', 'SUCCESS')`,
    );
    await assessHighValue({ userId: USER });
    expect(queued).toHaveLength(0);
  });

  it("never throws, so monitoring cannot break a payment", async () => {
    await client.exec(`ALTER TABLE high_value_flags RENAME TO hidden_flags`);
    try {
      await expect(assessHighValue({ userId: USER, singleNgn: 500_000 })).resolves.toMatchObject({
        flagged: [],
      });
    } finally {
      await client.exec(`ALTER TABLE hidden_flags RENAME TO high_value_flags`);
    }
  });

  it("is a no-op for a customer below every threshold", async () => {
    await spend(1_000, 1);
    const result = await assessHighValue({ userId: USER, singleNgn: 1_000 });
    expect(result.breaches).toHaveLength(0);
    expect(await rows(`SELECT id FROM high_value_flags`)).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("excludes platform fees from the cumulative naira figure", async () => {
    await spend(4_000_000, 1, "card_maintenance_fee");
    await spend(4_000_000, 2, "card_issuance_fee");
    const result = await assessHighValue({ userId: USER });
    expect(result.breaches).toHaveLength(0);
  });
});

describe("the admin queue", () => {
  beforeEach(async () => {
    await client.exec(`UPDATE users SET kyc_tier = 3 WHERE id = '${USER}'`);
    await assessHighValue({ userId: USER, singleNgn: 900_000 });
    await client.exec(
      `INSERT INTO high_value_flags (user_id, trigger, currency, observed_amount, threshold_amount, at_tier_ceiling, kyc_tier)
       VALUES ('${USER}', 'naira_monthly', 'NGN', '20000000', '5000000', false, 3)`,
    );
  });

  it("lists open flags with the customer attached", async () => {
    const { flags } = await listHighValueFlags({ status: "open" });
    expect(flags).toHaveLength(2);
    for (const flag of flags) {
      expect(flag.email).toBe("ada@example.com");
      expect(flag.kycTier).toBe(3);
    }
  });

  it("filters to genuinely unusual activity", async () => {
    const { flags } = await listHighValueFlags({ status: "open", unusualOnly: true });
    expect(flags).toHaveLength(1);
    expect(flags[0].trigger).toBe("naira_monthly");
    expect(flags[0].atTierCeiling).toBe(false);
  });

  it("counts open, unusual and reviewed separately", async () => {
    const summary = await highValueSummary();
    expect(summary.open).toBe(2);
    expect(summary.openUnusual).toBe(1);
    expect(summary.reviewed).toBe(0);
    expect(summary.thresholds.nairaSingleTxn).toBe(500_000);
  });

  it("marks reviewed, and re-reviewing is a no-op rather than an overwrite", async () => {
    const open = await rows(`SELECT id FROM high_value_flags WHERE status = 'open' ORDER BY id`);
    const ids = open.map((r) => r.id);

    expect(await markHighValueReviewed({ ids, adminId: "admin-1", note: "known trader" })).toBe(2);
    expect(await markHighValueReviewed({ ids, adminId: "admin-2" })).toBe(0);

    const [flag] = await rows(`SELECT reviewed_by, review_note FROM high_value_flags ORDER BY id`);
    expect(flag.reviewed_by).toBe("admin-1");
    expect(flag.review_note).toBe("known trader");
  });

  it("pages without a full count over a table that only grows", async () => {
    const page = await listHighValueFlags({ status: "open", limit: 1 });
    expect(page.flags).toHaveLength(1);
    expect(page.hasMore).toBe(true);
    const last = await listHighValueFlags({ status: "open", limit: 1, offset: 1 });
    expect(last.hasMore).toBe(false);
  });
});
