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
      -- The dedicated pending clock. updated_at is a generic row-touch column, and
      -- using it as the clock is what let a customer be neither polled nor reported.
      identity_pending_since timestamptz,
      updated_at timestamptz,
      postal_code                   varchar
    );
    /*
     * provider defaults to 'psb' HERE ONLY, so the many fixtures below can stay
     * positional and readable. Production defaults to 'legacy'; that is not a property
     * of the reconciler, and the property that IS -- that a legacy account is never
     * polled against 9PSB -- is proven by an explicit 'legacy' fixture further down.
     */
    CREATE TABLE virtual_accounts (
      account_number text PRIMARY KEY,
      user_id text,
      provider text NOT NULL DEFAULT 'psb',
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      is_active boolean DEFAULT true,
      created_at timestamptz DEFAULT now()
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

  it("SELECTS a row with no timestamp at all, instead of silently dropping it", async () => {
    /*
     * THIS TEST USED TO ASSERT THE BUG.
     *
     * It previously expected `examined` to be 0, with a comment explaining that a NULL
     * timestamp "still has to pass `updated_at < cutoff`, which NULL does not". That is
     * exactly right about SQL and exactly wrong as a product decision: a comparison with
     * NULL is unknown, not false, so the row never matched and the upgrade became
     * permanently unreconcilable — the customer could not be polled, could not be
     * alerted on, and nothing anywhere recorded that they had been dropped.
     *
     * `users.updated_at` is nullable, so this was reachable.
     *
     * The clock now COALESCEs to the epoch, which makes an unknown start date the OLDEST
     * possible rather than invisible. That direction is deliberate: being polled early
     * costs one provider call; being excluded costs the customer their upgrade.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('nulled', 1, 'PENDING', NULL, NULL);
      INSERT INTO virtual_accounts VALUES ('3000000001', 'nulled');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toEqual(["3000000001"]);
    expect(result.errors).toBe(0);
  });

  it("sorts an unknown start date first, ahead of a known old one", async () => {
    // Oldest-first is what makes the 25-row cap fair. A row whose start date is unknown
    // is the least explicable in the table and the most likely to have been stuck
    // longest, so it must not sit behind everything and never be reached.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('nulled', 1, 'PENDING', NULL);
      INSERT INTO virtual_accounts VALUES ('3100000001', 'nulled');
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('old', 1, 'PENDING', now() - interval '30 days');
      INSERT INTO virtual_accounts VALUES ('3100000002', 'old');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["3100000001", "3100000002"]);
  });

  it("uses identity_pending_since in preference to updated_at", async () => {
    /*
     * The reason the dedicated column exists. `updated_at` is written by dozens of
     * unrelated updates — a profile edit, a compliance re-rating, the card KYC sync —
     * and each one used to push the row back inside the 30-minute cutoff. A customer
     * whose row was touched often enough was never polled at all.
     *
     * Here the upgrade started 20 days ago but something touched the row a second ago.
     * The old query would skip them; the new one must not.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('touched', 1, 'PENDING', now() - interval '20 days', now());
      INSERT INTO virtual_accounts VALUES ('3200000001', 'touched');
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toEqual(["3200000001"]);
  });

  it("still respects the grace period when the dedicated clock is fresh", async () => {
    // The mirror image: the clock is what counts, so a genuinely new upgrade is left
    // alone even if `updated_at` is ancient.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
        VALUES ('brandnew', 1, 'PENDING', now() - interval '2 minutes', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('3300000001', 'brandnew');
    `);
    const { result } = await pass();
    expect(result.examined).toBe(0);
  });
});

describe("PENDING markers that cannot describe an open upgrade are cleared", () => {
  it("clears the marker for somebody already at Tier 2", async () => {
    /*
     * FOUND IN PRODUCTION. A customer at kyc_tier 2 with identity_status still PENDING.
     *
     * A card issuer's `customer.kyc.approved` webhook raises the tier without clearing this
     * column, and so does an admin override in some paths. The customer is fine, but they
     * sit in GET /api/admin/kyc/pending for ever looking like an unreviewed applicant —
     * and neither the candidate query nor anything else would ever have healed it.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('promoted', 2, 'PENDING', now() - interval '30 days');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status, identity_pending_since FROM users WHERE id = 'promoted'`,
    );
    expect(rows.rows[0].identity_status).toBe("VERIFIED");
    expect(rows.rows[0].identity_pending_since).toBeNull();
  });

  it("clears an abandoned Tier 1 identity session", async () => {
    /*
     * ALSO FOUND IN PRODUCTION. kyc_tier 0, identity_status PENDING, untouched for weeks.
     *
     * Tier 2 cannot be applied for from Tier 0 — POST /api/kyc/nin refuses below Tier 1 —
     * so this can only be an abandoned Tier 1 identity/OTP session, which writes the same
     * shared column. Tier 1 grants synchronously and never legitimately sits in review.
     *
     * NULL, not FAILED: NULL means "no application open" and lets them start again.
     * FAILED would tell a customer their verification was rejected, which is not what
     * happened.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('gaveup', 0, 'PENDING', now() - interval '18 days');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'gaveup'`,
    );
    expect(rows.rows[0].identity_status).toBeNull();
  });

  it("leaves a Tier 0 session that is still fresh alone", async () => {
    // Somebody mid-OTP must not have their session cleared out from underneath them.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('midflow', 0, 'PENDING', now() - interval '5 minutes');
    `);
    await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'midflow'`,
    );
    expect(rows.rows[0].identity_status).toBe("PENDING");
  });

  it("does not touch a genuine Tier 1 to Tier 2 upgrade in flight", async () => {
    // The case the whole module exists for must survive the tidying.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('genuine', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('7000000001', 'genuine');
    `);
    const { asked } = await pass();
    const rows: any = await client.query(
      `SELECT identity_status FROM users WHERE id = 'genuine'`,
    );
    expect(rows.rows[0].identity_status).toBe("PENDING");
    expect(asked).toEqual(["7000000001"]);
  });
});

describe("only 9PSB accounts are asked about", () => {
  it("never polls a legacy account number against 9PSB", async () => {
    /*
     * `virtual_accounts.provider` is 'psb' or 'legacy'. Legacy rows are Monnify/Wema
     * account numbers from before the migration, and `upgrade_status` was being called
     * on them against 9PSB every hour — a guaranteed envelope error per customer per
     * pass, for ever, burying real provider failures in noise.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('legacyonly', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000001', 'legacyonly', 'legacy');
    `);
    const { asked, result } = await pass();
    expect(asked).toEqual([]);
    expect(result.examined).toBe(0);
    // And it is not miscounted as a provider error either.
    expect(result.errors).toBe(0);
  });

  it("polls the 9PSB account of a customer who also has a legacy one", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('both', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000002', 'both', 'legacy');
      INSERT INTO virtual_accounts (account_number, user_id, provider)
        VALUES ('9900000003', 'both', 'psb');
    `);
    const { asked } = await pass();
    expect(asked).toEqual(["9900000003"]);
  });

  it("asks once per customer, not once per virtual account", async () => {
    /*
     * A customer with several 9PSB accounts used to be returned once per account, so
     * they consumed several of the 25 slots and were polled several times in one pass
     * while other customers waited.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('multi', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts (account_number, user_id, provider, is_active)
        VALUES ('9900000004', 'multi', 'psb', false);
      INSERT INTO virtual_accounts (account_number, user_id, provider, is_active)
        VALUES ('9900000005', 'multi', 'psb', true);
    `);
    const { asked, result } = await pass();
    expect(result.examined).toBe(1);
    expect(asked).toHaveLength(1);
    // And it picks the ACTIVE one — asking about a closed account is a wasted call.
    expect(asked).toEqual(["9900000005"]);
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

  it("does not repeat the same alert on every pass", async () => {
    /*
     * MEASURED IN PRODUCTION: one customer waiting six days produced 81 identical
     * high-severity `kyc_upgrade_stuck_pending` events, because the alert fired on every
     * hourly pass.
     *
     * That is a quieter alarm, not a louder one. A feed where the same row repeats hourly
     * is a feed people filter out, and the next genuinely new problem arrives underneath
     * eighty copies of a known one.
     */
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000003', 'ancient');
    `);

    await pass("Pending");
    await pass("Pending");
    await pass("Pending");

    const rows: any = await client.query(
      `SELECT type FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("still counts the customer as stale on every pass, even when it stays quiet", async () => {
    // Throttling the ALERT must not hide the customer from the pass result, which is
    // what the operational dashboard and the log line are built on.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000004', 'ancient');
    `);
    const first = await pass("Pending");
    const second = await pass("Pending");
    expect(first.result.stale).toBe(1);
    expect(second.result.stale).toBe(1);
  });

  it("alerts again once the interval has elapsed", async () => {
    // Throttled, not silenced for ever: a customer still stuck tomorrow is still worth
    // saying so about.
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since)
        VALUES ('ancient', 1, 'PENDING', now() - interval '90 days');
      INSERT INTO virtual_accounts VALUES ('5000000005', 'ancient');
    `);
    await pass("Pending");
    // Backdate the only existing alert past the 24-hour window.
    await client.query(
      `UPDATE security_events SET created_at = now() - interval '25 hours'
        WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    await pass("Pending");
    const rows: any = await client.query(
      `SELECT type FROM security_events WHERE type = 'kyc_upgrade_stuck_pending'`,
    );
    expect(rows.rows).toHaveLength(2);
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
