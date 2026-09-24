import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const API = join(__dirname, "..");
const REPO = join(API, "..", "..", "..");

const migration = readFileSync(join(API, "migrate_referral_cash.ts"), "utf8");
const app = readFileSync(join(API, "app.ts"), "utf8");
const schema = readFileSync(
  join(REPO, "lib", "db", "src", "schema", "schema.ts"),
  "utf8",
);

const referralsBlock = (() => {
  const start = schema.indexOf('export const referrals = pgTable(');
  expect(start).toBeGreaterThan(-1);
  const end = schema.indexOf("\n);", start);
  return schema.slice(start, end);
})();

const schemaColumns = [...referralsBlock.matchAll(/^\s*\w+:\s*\w+\(\s*["'](\w+)["']/gm)].map(
  (m) => m[1]!,
);

describe("the migration is wired into boot", () => {
  it("is imported and called by app.ts", () => {
    expect(app).toContain('from "./migrate_referral_cash"');
    expect(app).toContain("await runReferralCashMigration()");
  });

  it("does not stop the boot when it fails", () => {
    const call = app.slice(app.indexOf("await runReferralCashMigration()"));
    const block = call.slice(0, call.indexOf("try {", 1) > -1 ? call.indexOf("try {", 1) : 600);
    expect(block).toContain("logger.error");
    expect(block.slice(0, block.indexOf("}"))).not.toContain("throw e");
  });
});

describe("every statement is safe to re-run", () => {
  it("adds columns with IF NOT EXISTS", () => {
    const adds = [...migration.matchAll(/ALTER TABLE referrals ADD COLUMN([^`]*)/g)];
    expect(adds.length).toBeGreaterThan(0);
    for (const [, rest] of adds) {
      expect(rest).toContain("IF NOT EXISTS");
    }
  });

  it("creates its index with IF NOT EXISTS", () => {
    expect(migration).toMatch(/CREATE INDEX IF NOT EXISTS referrals_status_idx/);
  });

  it("seeds controls without overwriting an operator's change", () => {
    expect(migration).toContain("ON CONFLICT (key) DO NOTHING");
  });

  it("does nothing at all when the table is absent", () => {
    expect(migration).toContain("information_schema.tables");
    expect(migration).toContain("table_name = 'referrals'");
  });
});

describe("the money columns are money-shaped", () => {
  it("stores the amounts as numeric, never as a float", () => {
    expect(migration).toContain('["referrer_reward_ngn", "numeric(12,2)');
    expect(migration).toContain('["referee_reward_ngn", "numeric(12,2)');
    expect(migration).not.toMatch(/reward_ngn",\s*"(real|double|float)/);
  });

  it("defaults the amounts to zero rather than NULL", () => {
    const amounts = migration.match(/reward_ngn", "numeric\(12,2\)[^"]*"/g) ?? [];
    expect(amounts.length).toBe(2);
    for (const decl of amounts) {
      expect(decl).toContain("NOT NULL");
      expect(decl).toContain("DEFAULT '0.00'");
    }
  });
});

describe("legacy token referrals are not retroactively owed cash", () => {
  it("carries across only the timestamp, never an amount", () => {
    const backfill = migration.slice(
      migration.indexOf("UPDATE referrals"),
      migration.indexOf("for (const [key, value, description] of CONTROLS)"),
    );
    expect(backfill).toContain("SET earned_at = completed_at");
    expect(backfill).toContain("status = 'completed'");
    expect(backfill).not.toMatch(/reward_ngn\s*=/);
    expect(backfill).toContain("earned_at IS NULL");
  });
});

describe("the operator controls are seeded with a safe policy", () => {
  it("defaults auto-payout to OFF, so money never moves unattended", () => {
    expect(migration).toMatch(/\["referral_auto_payout",\s*"false"/);
  });

  it("seeds every control the payout reads", () => {
    for (const key of [
      "referral_cash_reward_ngn",
      "referral_cash_budget_cap_ngn",
      "referral_cash_paid_ngn",
      "referral_auto_payout",
      "referral_funding_threshold_ngn",
    ]) {
      expect(migration, `${key} must be seeded`).toContain(`"${key}"`);
    }
  });

  it("seeds the reward at ₦500 a side", () => {
    expect(migration).toMatch(/\["referral_cash_reward_ngn",\s*"500"/);
  });

  it("keeps a budget cap, so promotional spend cannot run away", () => {
    expect(migration).toMatch(/\["referral_cash_budget_cap_ngn",\s*"\d+"/);
  });

  it("does not reuse the token counter as if it held naira", () => {
    const controls = migration.slice(migration.indexOf("const CONTROLS"));
    expect(controls.slice(0, controls.indexOf("]"))).not.toContain("referral_tokens_awarded");
  });
});

describe("the migration covers the schema", () => {
  it("finds the referrals table and its columns", () => {
    expect(schemaColumns.length).toBeGreaterThanOrEqual(18);
    expect(schemaColumns).toContain("referrer_id");
    expect(schemaColumns).toContain("referrer_reward_ngn");
  });

  it("creates every column the Drizzle schema declares", () => {
    const preExisting = [
      "id",
      "referrer_id",
      "referee_id",
      "status",
      "completed_at",
      "tokens_awarded",
      "created_at",
    ];
    const missing = schemaColumns
      .filter((c) => !preExisting.includes(c))
      .filter((c) => !migration.includes(`"${c}"`));

    expect(
      missing,
      `these columns are in the schema but no migration creates them: ${missing.join(", ")}`,
    ).toEqual([]);
  });
});
