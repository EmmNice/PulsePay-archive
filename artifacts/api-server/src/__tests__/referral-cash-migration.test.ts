import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The referral cash columns actually reach production.
 *
 * ## The gap this closes
 *
 * The cash reward added eleven columns to `referrals` in
 * `lib/db/src/schema/schema.ts`. That makes them exist for TypeScript and for the local
 * test fixture. It does not put them in the production database.
 *
 * Nothing in this repository applies the Drizzle schema on deploy. `railway.toml` runs a
 * build and then `node dist/index.mjs`; there is no `drizzle-kit push` in either. Schema
 * changes reach production through exactly one route — a hand-written idempotent module
 * invoked from `app.ts` at boot, which is what the seventeen `migrate_*.ts` files are.
 *
 * So a schema-only change deploys as a schema/database mismatch. Drizzle builds
 * `INSERT ... referrer_reward_ngn`, Postgres rejects the statement, and
 * `checkAndProcessMilestone` — which catches its own errors on purpose, so a reward
 * failure cannot break the BVN verification that triggered it — swallows it. Every
 * referral would sit at `pending` forever with no customer-visible symptom and no
 * failing test. That is precisely the class of bug this file exists to make impossible.
 *
 * The central assertion is the last one: every column the Drizzle schema declares on
 * `referrals` must be created by the migration. Adding a twelfth column to the schema
 * and forgetting the migration fails here rather than in production silence.
 */

const API = join(__dirname, "..");
const REPO = join(API, "..", "..", "..");

const migration = readFileSync(join(API, "migrate_referral_cash.ts"), "utf8");
const app = readFileSync(join(API, "app.ts"), "utf8");
const schema = readFileSync(
  join(REPO, "lib", "db", "src", "schema", "schema.ts"),
  "utf8",
);

/** The `referrals` table block from the Drizzle schema. */
const referralsBlock = (() => {
  const start = schema.indexOf('export const referrals = pgTable(');
  expect(start).toBeGreaterThan(-1);
  // Bounded by the table's own closing `);`, not by whatever follows it.
  const end = schema.indexOf("\n);", start);
  return schema.slice(start, end);
})();

/**
 * Every database column name the schema declares, e.g. `referrer_reward_ngn`.
 *
 * Anchored on the `property: type("db_name"` shape of a Drizzle column declaration.
 * A looser match on any `fn("string")` also picks up `.default("pending")` and
 * `.references(...)`, which is how the first version of this test reported "pending"
 * as an uncreated column — a false positive in the guard rather than a real gap.
 */
const schemaColumns = [...referralsBlock.matchAll(/^\s*\w+:\s*\w+\(\s*["'](\w+)["']/gm)].map(
  (m) => m[1]!,
);

describe("the migration is wired into boot", () => {
  it("is imported and called by app.ts", () => {
    expect(app).toContain('from "./migrate_referral_cash"');
    expect(app).toContain("await runReferralCashMigration()");
  });

  it("does not stop the boot when it fails", () => {
    /*
     * Deliberate, and the opposite of the account-security migration directly above it
     * in app.ts. No money-movement control reads these columns, so a failure means the
     * bonus does not work — not that a debit escapes a limit check. The whole bank must
     * not refuse to serve over a promotional table.
     */
    const call = app.slice(app.indexOf("await runReferralCashMigration()"));
    const block = call.slice(0, call.indexOf("try {", 1) > -1 ? call.indexOf("try {", 1) : 600);
    expect(block).toContain("logger.error");
    // `throw e` here would take the bank down with the bonus.
    expect(block.slice(0, block.indexOf("}"))).not.toContain("throw e");
  });
});

describe("every statement is safe to re-run", () => {
  it("adds columns with IF NOT EXISTS", () => {
    // It runs on EVERY boot, so a bare ADD COLUMN would throw on the second deploy.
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
    // A re-run must not reset a cap or a toggle somebody deliberately set.
    expect(migration).toContain("ON CONFLICT (key) DO NOTHING");
  });

  it("does nothing at all when the table is absent", () => {
    // ALTER TABLE on a missing table throws; a fresh database should no-op instead.
    expect(migration).toContain("information_schema.tables");
    expect(migration).toContain("table_name = 'referrals'");
  });
});

describe("the money columns are money-shaped", () => {
  it("stores the amounts as numeric, never as a float", () => {
    /*
     * These are credited to a wallet. Binary floating point cannot represent 0.01, so a
     * float bonus is how a wallet ends up a kobo out and an integrity check later
     * reports a balance that does not reconcile. Matches `wallets.balance`.
     */
    expect(migration).toContain('["referrer_reward_ngn", "numeric(12,2)');
    expect(migration).toContain('["referee_reward_ngn", "numeric(12,2)');
    expect(migration).not.toMatch(/reward_ngn",\s*"(real|double|float)/);
  });

  it("defaults the amounts to zero rather than NULL", () => {
    // NULL would propagate through the payout arithmetic as NULL, crediting nothing
    // while still marking the referral paid.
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
    /*
     * Rows at `status = 'completed'` were settled with three free-transfer tokens. Giving
     * them ₦500 a side now would owe money that was never promised and never budgeted.
     * The backfill touches `earned_at` alone so the admin queue can order every referral
     * by when it was earned, regardless of which scheme settled it.
     */
    const backfill = migration.slice(
      migration.indexOf("UPDATE referrals"),
      migration.indexOf("for (const [key, value, description] of CONTROLS)"),
    );
    expect(backfill).toContain("SET earned_at = completed_at");
    expect(backfill).toContain("status = 'completed'");
    expect(backfill).not.toMatch(/reward_ngn\s*=/);
    // Idempotent: a second boot must not re-stamp rows.
    expect(backfill).toContain("earned_at IS NULL");
  });
});

describe("the operator controls are seeded with a safe policy", () => {
  it("defaults auto-payout to OFF, so money never moves unattended", () => {
    // The two-step control was the whole point of the request: the default is a queue,
    // not a disbursement.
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
    // `referral_tokens_awarded` holds a count of tokens. Read as naira it would look
    // like a few naira already spent against a million-naira cap.
    const controls = migration.slice(migration.indexOf("const CONTROLS"));
    expect(controls.slice(0, controls.indexOf("]"))).not.toContain("referral_tokens_awarded");
  });
});

/**
 * The assertion that makes the whole file worth having.
 */
describe("the migration covers the schema", () => {
  it("finds the referrals table and its columns", () => {
    // Guards the parsing above: a silently empty column list would pass everything.
    expect(schemaColumns.length).toBeGreaterThanOrEqual(18);
    expect(schemaColumns).toContain("referrer_id");
    expect(schemaColumns).toContain("referrer_reward_ngn");
  });

  it("creates every column the Drizzle schema declares", () => {
    /*
     * Columns that predate the cash reward already exist in production and are not this
     * migration's business. Everything else must be created here, or it exists in
     * TypeScript and not in the database.
     */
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
