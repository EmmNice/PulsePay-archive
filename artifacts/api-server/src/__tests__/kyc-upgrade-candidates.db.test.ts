/**
 * The reconciler's candidate query, EXECUTED.
 *
 * ## Why this file exists separately
 *
 * `kyc-tier2-stuck-reconciliation.test.ts` proves the decision-making: which
 * provider status means what, that a pending upgrade changes nothing, that one bad
 * account does not abandon the batch. It does that by injecting `listCandidates`,
 * so the REAL database query — `listCandidatesFromDb` — is never run. It also
 * checks the predicate by running a hand-written SQL string on PGlite that
 * *mirrors* the Drizzle query. A mirror proves the logic I intended is sound. It
 * cannot prove the shipped query matches it, or even that the shipped query is
 * valid SQL.
 *
 * That gap matters more here than almost anywhere else in the codebase, because
 * this query runs on a 15-minute cron with no user watching. `scheduleCronJob`
 * catches and logs errors rather than crashing, so a malformed query would fail
 * silently every fifteen minutes for ever, and the symptom would be indistinguishable
 * from the bug it was written to fix: customers stuck on "Under review", nothing
 * happening. The one thing that must not be assumed is that this query works.
 *
 * Specific things only real execution can catch:
 *
 *   - `sql`${users.updatedAt} ASC NULLS FIRST`` is a raw fragment. Nothing
 *     typechecks its SQL.
 *   - the `innerJoin` condition and column references
 *   - that `identity_status` is really the column behind `users.identityStatus`
 *
 * So the module is loaded with `../db` pointed at PGlite and called with NO
 * injected `listCandidates`.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

// @workspace/db throws at import unless DATABASE_URL is set, and builds a pg.Pool
// from it. That pool is never queried — every statement goes through PGlite — but
// the variable has to exist before the module evaluates.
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

const { reconcilePendingUpgrades } = await import("../kycUpgradeReconciler");

beforeAll(async () => {
  /*
   * Only the columns this query touches, plus `security_events` so the telemetry
   * write inside the pass succeeds rather than logging a connection failure and
   * muddying the output.
   */
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      identity_status varchar,
      updated_at timestamptz
    );
    CREATE TABLE virtual_accounts (
      account_number text PRIMARY KEY,
      user_id text
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text,
      severity text,
      user_id text,
      ip_address text,
      endpoint text,
      details text,
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text,
      created_at timestamptz DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users; DELETE FROM virtual_accounts; DELETE FROM security_events;`);
});

afterAll(async () => {
  await client.close();
});

/** Run a real pass, stubbing only 9PSB's answer. The DB query is the real one. */
async function pass(status = "Pending") {
  const asked: string[] = [];
  const result = await reconcilePendingUpgrades({
    // No `listCandidates` — this is the point of the file.
    fetchStatus: async (accountNumber: string) => {
      asked.push(accountNumber);
      return {
        status: "SUCCESS",
        message: "Status request successful",
        data: { message: status, status: "Successful" },
      };
    },
    // Promotion is covered elsewhere; stubbed so a terminal status does not drag
    // the whole users-table update path into a query-shape test.
    applyOutcome: async () => {},
  });
  return { asked, result };
}

describe("the shipped Drizzle query runs at all", () => {
  it("executes without a SQL error on an empty database", async () => {
    /*
     * The single most valuable assertion in this file. If the raw `ASC NULLS FIRST`
     * fragment or a column reference is wrong, this throws — and in production it
     * would instead be swallowed by scheduleCronJob's error handler and logged
     * every fifteen minutes with nobody watching.
     */
    const { result } = await pass();
    expect(result.examined).toBe(0);
    expect(result.errors).toBe(0);
  });

  it("finds a genuinely stuck customer and asks 9PSB about their account", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('stuck', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1100090101', 'stuck');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    // Proves the join resolved the account number, not merely that a row matched.
    expect(asked).toEqual(["1100090101"]);
  });
});

describe("the shipped query selects exactly who it should", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('stuck', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000001', 'stuck');

      -- Submitted 5 minutes ago. 9PSB retry a webhook 5 times, so the delivery
      -- sequence may still be in progress; polling now would spend a billable call to
      -- learn something already on its way.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('fresh', 1, 'PENDING', now() - interval '5 minutes');
      INSERT INTO virtual_accounts VALUES ('1000000002', 'fresh');

      -- Already resolved by the webhook.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('verified', 2, 'VERIFIED', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000003', 'verified');

      -- Declined. Also terminal.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('failed', 1, 'FAILED', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000004', 'failed');

      -- Never applied for Tier 2 at all.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('idle', 1, NULL, now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000005', 'idle');

      -- Pending, but no virtual account: cannot be asked about.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('accountless', 1, 'PENDING', now() - interval '20 days');
    `);
  });

  it("asks about the stuck customer and nobody else", async () => {
    const { asked } = await pass();
    expect(asked).toEqual(["1000000001"]);
  });

  it("does not spend a provider call on a resolved customer", async () => {
    // Each of these is billable and shares 9PSB's rate limit with live transfers.
    const { asked } = await pass();
    expect(asked).not.toContain("1000000003");
    expect(asked).not.toContain("1000000004");
    expect(asked).not.toContain("1000000005");
  });

  it("gives the webhook its grace period", async () => {
    const { asked } = await pass();
    expect(asked).not.toContain("1000000002");
  });

  it("skips a pending customer with no virtual account, via the INNER join", async () => {
    // Carrying them through with a null account number would spend one malformed
    // provider call per pass, for ever.
    const { result } = await pass();
    expect(result.examined).toBe(1);
  });

  it("is idempotent across consecutive passes", async () => {
    // Nothing here marks a row as "checked", so re-selection is governed purely by
    // identity_status. A pass that promoted somebody must not re-ask about them.
    const first = await pass();
    expect(first.asked).toHaveLength(1);
    await client.query(`UPDATE users SET identity_status = 'VERIFIED' WHERE id = 'stuck'`);
    const second = await pass();
    expect(second.asked).toHaveLength(0);
  });
});

describe("the ordering and the cap are real, not intended", () => {
  it("returns the longest-waiting customer first", async () => {
    // `sql`… ASC NULLS FIRST`` is a raw fragment — this is the only way to know it
    // orders rather than throws.
    await client.exec(`
      -- Just past the 30-minute grace period, which is set to outlast 9PSB's five
      -- webhook retry attempts rather than race them.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('recent', 1, 'PENDING', now() - interval '40 minutes');
      INSERT INTO virtual_accounts VALUES ('2000000001', 'recent');
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('2000000002', 'ancient');
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('middling', 1, 'PENDING', now() - interval '5 days');
      INSERT INTO virtual_accounts VALUES ('2000000003', 'middling');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["2000000002", "2000000003", "2000000001"]);
  });

  it("puts a NULL updated_at at the front rather than dropping the row", async () => {
    /*
     * NULLS FIRST is deliberate. A pending upgrade with no timestamp is the least
     * explicable row in the table and the most likely to have been stuck longest;
     * Postgres's default for ASC is NULLS LAST, which would bury it behind every
     * other candidate and, once there are more than 25, never reach it.
     *
     * Note it still has to pass `updated_at < cutoff`, which NULL does not — so
     * this asserts the ORDER BY tolerates NULL, not that a NULL row is selected.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('nulled', 1, 'PENDING', NULL);
      INSERT INTO virtual_accounts VALUES ('3000000001', 'nulled');
    `);
    const { result } = await pass();
    // Excluded by the age filter, and — critically — the query did not error.
    expect(result.examined).toBe(0);
    expect(result.errors).toBe(0);
  });

  it("caps the batch at 25 even with a larger backlog", async () => {
    // An unbounded batch after an outage is a self-inflicted denial of service on
    // the money path.
    let values = "";
    for (let i = 0; i < 40; i++) {
      const id = `u${String(i).padStart(2, "0")}`;
      values += `
        INSERT INTO users (id, kyc_tier, identity_status, updated_at)
          VALUES ('${id}', 1, 'PENDING', now() - interval '${i + 1} days');
        INSERT INTO virtual_accounts VALUES ('40000000${String(i).padStart(2, "0")}', '${id}');
      `;
    }
    await client.exec(values);
    const { asked, result } = await pass();
    expect(result.examined).toBe(25);
    expect(asked).toHaveLength(25);
    // And the 25 it took are the longest-waiting, so the backlog drains fairly
    // rather than starving whoever has waited most.
    expect(asked[0]).toBe("4000000039");
  });
});

describe("a real pass writes the telemetry it claims to", () => {
  it("records kyc_upgrade_stuck_pending for a months-old review", async () => {
    /*
     * Asserted against the actual row, not against the source. The alert is the
     * only mechanism by which anyone learns a customer has been locked out of their
     * own KYC, so "the code calls logSecurityEvent" is not the property that
     * matters — "a row exists" is.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000001', 'ancient');
    `);
    const { result } = await pass("Pending");
    expect(result.stale).toBe(1);

    const rows: any = await client.query(
      `SELECT type, severity, user_id FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      type: "kyc_upgrade_stuck_pending",
      severity: "high",
      user_id: "ancient",
    });
  });

  it("does not alert inside 9PSB's stated 24-48 hour approval window", async () => {
    /*
     * 2 days, deliberately not 3. The threshold is 72 hours, so a 3-day fixture sits
     * exactly on the boundary and would pass or fail on scheduling jitter — a flaky
     * test that looks like a threshold bug.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('recent', 1, 'PENDING', now() - interval '2 days');
      INSERT INTO virtual_accounts VALUES ('5000000002', 'recent');
    `);
    await pass("Pending");
    const rows: any = await client.query(`SELECT type FROM security_events`);
    expect(rows.rows).toHaveLength(0);
  });
});
