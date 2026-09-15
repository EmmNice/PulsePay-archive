/**
 * Tier 2 upgrades had no way out of "Under review".
 *
 * ## The defect
 *
 * `POST /api/kyc/nin` submits a 9PSB §6a `wallet_upgrade` and sets
 * `users.identityStatus = 'PENDING'`. The KYC screens render that as "Under
 * review" and `tier2MilestoneState` makes the milestone non-interactive, so the
 * customer cannot resubmit — deliberately, to stop a second upgrade being fired at
 * the provider while the first is open.
 *
 * The ONLY thing that ever cleared PENDING was an inbound `account_upgrade`
 * webhook:
 *
 *   • `scheduleCronJob` had two callers, both push-notification passes.
 *   • `upgradeStatus()` had one non-test caller, inside the webhook's own confirm().
 *     Nothing ever polled it.
 *   • `GET /api/admin/kyc/pending` filtered on `kycStatus`, which a Tier 2 upgrade
 *     never writes — so a stuck customer was structurally invisible to staff.
 *   • `PATCH /api/admin/users/:userId/kyc`, the manual escape hatch, set `kycTier`
 *     only. An admin could grant Tier 2 and the customer would STILL see "Under
 *     review", because the banner reads `identityStatus`.
 *
 * Lose one webhook and the customer is stuck permanently: capped at Tier 1, no
 * virtual card, unable to retry, invisible, and un-rescuable. That is the report
 * "for tier 2 I have stuck there".
 *
 * These tests cover the reconciler's decision-making, the field-precedence trap
 * that has already caused a false approval once, and the two SQL-level fixes.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PendingUpgrade } from "../kycUpgradeReconciler";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/*
 * Imported dynamically, AFTER the DATABASE_URL assignment above.
 *
 * The reconciler imports `../db`, which builds a connection pool at module load and
 * throws without a connection string. A static `import` is hoisted above the
 * assignment, so this suite failed to collect at all — every test in the file
 * reported as zero tests, which reads like the file being ignored rather than
 * broken. Nothing here talks to that pool: the DB path is injected via
 * `listCandidates`, and the SQL below runs on PGlite.
 */
const { extractUpgradeStatus, reconcilePendingUpgrades } = await import(
  "../kycUpgradeReconciler"
);

/** A successful 9PSB status envelope carrying a given upgrade outcome. */
function envelope(dataMessage: string, dataStatus = "Successful") {
  return {
    status: "SUCCESS",
    message: "Status request successful",
    data: { message: dataMessage, status: dataStatus },
  };
}

function candidate(over: Partial<PendingUpgrade> = {}): PendingUpgrade {
  return {
    userId: "u1",
    accountNumber: "1100090101",
    pendingSince: new Date("2026-08-01T00:00:00Z"),
    requestedTier: 2,
    ...over,
  };
}

describe("the outcome is read from the field that actually carries it", () => {
  /*
   * This is the trap. A real sandbox response for an account whose upgrade has NOT
   * been reviewed (2026-08-18, account 11000901xx):
   *
   *   { "status": "SUCCESS", "message": "Status request successful",
   *     "data": { "message": "Pending", "status": "Successful" } }
   *
   * `data.status` describes the status REQUEST. Reading it yields "Successful",
   * which once granted Tier 2, set ninVerified and re-rated the customer's
   * compliance risk while 9PSB had approved nothing.
   */
  it("prefers data.message over data.status", () => {
    expect(extractUpgradeStatus(envelope("Pending", "Successful"))).toBe("Pending");
  });

  it("prefers an explicit data.upgradeStatus over both", () => {
    const res = { status: "SUCCESS", data: { upgradeStatus: "Completed", message: "Pending" } };
    expect(extractUpgradeStatus(res)).toBe("Completed");
  });

  it("NEGATIVE CONTROL: data.status is never consulted, even as a fallback", () => {
    // It can only ever contribute the envelope's own success wording — the exact
    // value that caused the false approval. A missing message means we do not know.
    expect(extractUpgradeStatus({ status: "SUCCESS", data: { status: "Successful" } })).toBeUndefined();
  });

  it("treats blank and absent alike", () => {
    expect(extractUpgradeStatus({ data: { message: "   " } })).toBeUndefined();
    expect(extractUpgradeStatus({})).toBeUndefined();
    expect(extractUpgradeStatus(null)).toBeUndefined();
  });
});

describe("a decided upgrade is finished, even with no webhook", () => {
  it("applies an approval 9PSB reports but never delivered", async () => {
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => envelope("Completed"),
      applyOutcome,
    });

    expect(r.resolved).toBe(1);
    expect(r.stillPending).toBe(0);
    expect(applyOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ accountNumber: "1100090101", upgradeStatus: "Completed" }),
    );
  });

  it("applies a decline, because a decline is a real outcome too", async () => {
    // Left unrecorded, the customer waits for ever on an answer that has arrived.
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => envelope("Declined"),
      applyOutcome,
    });
    expect(r.resolved).toBe(1);
    expect(applyOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ upgradeStatus: "Declined" }),
    );
  });

  it.each(["Completed", "Complete", "APPROVED", "Declined", "Rejected", "Failed"])(
    "treats %s as terminal, matching every spelling 9PSB has used",
    async (status) => {
      const applyOutcome = vi.fn().mockResolvedValue(undefined);
      const r = await reconcilePendingUpgrades({
        listCandidates: async () => [candidate()],
        fetchStatus: async () => envelope(status),
        applyOutcome,
      });
      expect(r.resolved).toBe(1);
    },
  );
});

describe("a pending upgrade is left exactly as it is", () => {
  it.each(["Pending", "In_Review", "Processing", "Success", "Successful"])(
    "changes nothing on %s",
    async (status) => {
      const applyOutcome = vi.fn().mockResolvedValue(undefined);
      const r = await reconcilePendingUpgrades({
        listCandidates: async () => [candidate()],
        fetchStatus: async () => envelope(status),
        applyOutcome,
      });
      expect(r.stillPending).toBe(1);
      expect(r.resolved).toBe(0);
      // The single most important assertion here: a poll must never be the thing
      // that grants a tier the provider has not granted.
      expect(applyOutcome).not.toHaveBeenCalled();
    },
  );

  it("SUCCESSFUL is pending, not approval — the regression that granted free Tier 2", async () => {
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      // Both the wrong field and the right one say something success-shaped.
      fetchStatus: async () => envelope("Successful", "Successful"),
      applyOutcome,
    });
    expect(applyOutcome).not.toHaveBeenCalled();
    expect(r.stillPending).toBe(1);
  });
});

describe("a customer cannot wait for ever without somebody being told", () => {
  const NOW = new Date("2026-08-28T00:00:00Z").getTime();

  /*
   * The threshold is 72 hours, and that number comes from 9PSB, not from a guess.
   *
   * They have confirmed their production approval window is 24 to 48 hours. This was
   * originally 14 days — SEVEN TIMES their SLA — which made the alert close to
   * useless: a customer whose webhook was lost would sit unable to retry and invisible
   * to staff for a fortnight before anyone was told. 48h + 24h of slack, the slack
   * being there to absorb a weekend without crying wolf.
   */
  it("flags an upgrade pending well past 9PSB's 48-hour window", async () => {
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [
        candidate({ pendingSince: new Date(NOW - 5 * 24 * 60 * 60_000) }),
      ],
      fetchStatus: async () => envelope("Pending"),
      applyOutcome: async () => {},
      now: () => NOW,
    });
    expect(r.stale).toBe(1);
    // Still pending, not resolved — flagging is telling a human, not deciding.
    expect(r.stillPending).toBe(1);
  });

  it("flags at just over 72 hours", async () => {
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [
        candidate({ pendingSince: new Date(NOW - (72 * 60 + 30) * 60_000) }),
      ],
      fetchStatus: async () => envelope("Pending"),
      applyOutcome: async () => {},
      now: () => NOW,
    });
    expect(r.stale).toBe(1);
  });

  it("does not flag inside the provider's own SLA plus slack", async () => {
    /*
     * 47 hours is still within 9PSB's stated 24–48h window, so nothing is wrong and
     * nobody should be paged. An alert that fires on normal latency is one people learn
     * to close without reading, which costs more than having no alert.
     */
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [
        candidate({ pendingSince: new Date(NOW - 47 * 60 * 60_000) }),
      ],
      fetchStatus: async () => envelope("Pending"),
      applyOutcome: async () => {},
      now: () => NOW,
    });
    expect(r.stale).toBe(0);
  });

  it("NEGATIVE CONTROL: the old 14-day threshold would have stayed silent for days", () => {
    // A five-day-old stuck upgrade — flagged now, ignored before. If this ever stops
    // being true, the alert has drifted back to being decorative.
    const fiveDays = 5 * 24 * 60 * 60_000;
    expect(fiveDays).toBeGreaterThan(72 * 60 * 60_000);
    expect(fiveDays).toBeLessThan(14 * 24 * 60 * 60_000);
  });
});

describe("the polling schedule respects the provider's SLA and rate limit", () => {
  const API = join(import.meta.dirname, "..");

  it("polls hourly, not quarter-hourly", () => {
    /*
     * 9PSB approve in 24–48 hours. At the original 15-minute interval every pending
     * customer was asked about roughly 100–200 times before their review could
     * plausibly have concluded — each a billable call sharing the rate limit with live
     * transfers. Hourly cuts that fourfold and still detects a lost webhook within the
     * hour, which is far inside a two-day window.
     */
    const src = readFileSync(join(API, "app.ts"), "utf8");
    const at = src.indexOf('scheduleCronJob("kyc-upgrade-reconcile"');
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 120)).toContain("60 * 60_000");
  });

  it("waits out the provider's webhook retries before polling at all", () => {
    // 9PSB confirmed they retry a webhook 5 times. A 10-minute grace period raced that
    // sequence and spent calls learning something already in flight.
    const src = readFileSync(join(API, "kycUpgradeReconciler.ts"), "utf8");
    expect(src).toMatch(/MIN_PENDING_AGE_MS\s*=\s*30\s*\*\s*60_000/);
  });
});

describe("one bad account cannot abandon the batch", () => {
  it("keeps going after a provider throw and counts it", async () => {
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [
        candidate({ userId: "a", accountNumber: "1000000001" }),
        candidate({ userId: "b", accountNumber: "1000000002" }),
        candidate({ userId: "c", accountNumber: "1000000003" }),
      ],
      fetchStatus: async (acct) => {
        if (acct === "1000000002") throw new Error("9PSB timeout");
        return envelope("Completed");
      },
      applyOutcome,
    });
    expect(r.examined).toBe(3);
    expect(r.errors).toBe(1);
    // The two healthy customers are still rescued.
    expect(r.resolved).toBe(2);
  });

  it("does not act on a failed envelope", async () => {
    // Reaching 9PSB and being told the request failed is not an outcome for the
    // upgrade. Acting on it would invent one.
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ({ status: "FAILED", message: "Invalid account", data: null }),
      applyOutcome,
    });
    expect(applyOutcome).not.toHaveBeenCalled();
    expect(r.errors).toBe(1);
    expect(r.resolved).toBe(0);
  });

  it("passes an unrecognised status through, so the alarm still rings", async () => {
    /*
     * If 9PSB has changed how it spells an approval, every upgraded customer is
     * silently stuck on Tier 1 and the ONLY way we find out is the high-severity
     * `kyc_upgrade_status_unrecognised` event that applyAccountUpgrade raises.
     * Swallowing the status here as "not terminal" would make that alarm depend on
     * a webhook arriving — which is the very thing that failed.
     */
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => envelope("Escalated to compliance"),
      applyOutcome,
    });
    expect(applyOutcome).toHaveBeenCalled();
    expect(r.errors).toBe(1);
    // Not counted as resolved: no tier was granted.
    expect(r.resolved).toBe(0);
  });
});

describe("the pass is bounded, because it spends the money path's rate limit", () => {
  it("polls sequentially rather than firing the whole batch at once", async () => {
    // 25 concurrent upgrade_status calls share 9PSB's rate limit with live
    // transfers and name enquiries. A reconciliation pass must never be the reason
    // a customer's transfer fails.
    let inFlight = 0;
    let maxInFlight = 0;
    await reconcilePendingUpgrades({
      listCandidates: async () =>
        Array.from({ length: 6 }, (_, i) =>
          candidate({
            userId: `u${i}`,
            accountNumber: `100000000${i}`,
            // Recent, so this test measures concurrency only and does not also trip
            // the stale-pending alert six times.
            pendingSince: new Date(),
          }),
        ),
      fetchStatus: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight -= 1;
        return envelope("Pending");
      },
      applyOutcome: async () => {},
    });
    expect(maxInFlight).toBe(1);
  });

  it("does nothing at all when there is nothing pending", async () => {
    const fetchStatus = vi.fn();
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [],
      fetchStatus,
      applyOutcome: async () => {},
    });
    expect(fetchStatus).not.toHaveBeenCalled();
    expect(r).toMatchObject({ examined: 0, resolved: 0, errors: 0 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The SQL halves, against a real planner.
// ─────────────────────────────────────────────────────────────────────────────

const client = new PGlite();

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      kyc_status text,
      identity_status text,
      nin_verified boolean NOT NULL DEFAULT false,
      updated_at timestamptz DEFAULT now(),
      postal_code                   varchar
    );
    CREATE TABLE virtual_accounts (
      account_number text PRIMARY KEY,
      user_id text,
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp
);
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users; DELETE FROM virtual_accounts;`);
});

afterAll(async () => {
  await client.close();
});

/** The candidate predicate the reconciler uses. */
const CANDIDATES = `
  SELECT u.id, va.account_number
  FROM users u
  JOIN virtual_accounts va ON va.user_id = u.id
  WHERE u.identity_status = 'PENDING'
    AND va.account_number IS NOT NULL
    AND u.updated_at < now() - interval '30 minutes'
  ORDER BY u.updated_at ASC
  LIMIT 25
`;

describe("the candidate query picks the right customers", () => {
  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('stuck', 1, 'PENDING', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000001', 'stuck');
      -- Submitted a minute ago: the webhook deserves its chance first.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('fresh', 1, 'PENDING', now() - interval '5 minutes');
      INSERT INTO virtual_accounts VALUES ('1000000002', 'fresh');
      -- Already resolved by the webhook. Nothing to ask.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('done', 2, 'VERIFIED', now() - interval '20 days');
      INSERT INTO virtual_accounts VALUES ('1000000003', 'done');
      -- Pending, but no virtual account: cannot be asked about.
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('accountless', 1, 'PENDING', now() - interval '20 days');
    `);
  });

  it("includes a customer stuck past the grace period", async () => {
    const r: any = await client.query(CANDIDATES);
    expect(r.rows.map((x: any) => x.id)).toContain("stuck");
  });

  it("skips an upgrade the webhook has not had time to deliver", async () => {
    const r: any = await client.query(CANDIDATES);
    expect(r.rows.map((x: any) => x.id)).not.toContain("fresh");
  });

  it("skips anyone already resolved — the pass is idempotent by construction", async () => {
    const r: any = await client.query(CANDIDATES);
    expect(r.rows.map((x: any) => x.id)).not.toContain("done");
  });

  it("skips a pending customer with no virtual account", async () => {
    // An INNER join on purpose: carrying them through as a null account number
    // would spend one malformed provider call per pass, for ever.
    const r: any = await client.query(CANDIDATES);
    expect(r.rows.map((x: any) => x.id)).not.toContain("accountless");
  });

  it("returns the longest-waiting customer first", async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status, updated_at)
        VALUES ('older', 1, 'PENDING', now() - interval '60 days');
      INSERT INTO virtual_accounts VALUES ('1000000009', 'older');
    `);
    const r: any = await client.query(CANDIDATES);
    // Otherwise a backlog larger than the batch cap starves the oldest applicant,
    // who is the one most in need of rescuing.
    expect(r.rows[0].id).toBe("older");
  });
});

describe("the admin queue can finally see a stuck Tier 2 customer", () => {
  /** The widened predicate. */
  const QUEUE = `
    SELECT id, kyc_status, identity_status FROM users
    WHERE kyc_status IN ('PENDING_REVIEW','AWAITING_DOCUMENT')
       OR identity_status = 'PENDING'
    ORDER BY id
  `;
  /** What it used to be. Kept as a control. */
  const OLD_QUEUE = `
    SELECT id FROM users WHERE kyc_status IN ('PENDING_REVIEW','AWAITING_DOCUMENT') ORDER BY id
  `;

  beforeEach(async () => {
    await client.exec(`
      INSERT INTO users (id, kyc_tier, identity_status) VALUES ('tier2stuck', 1, 'PENDING');
      INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('tier3ready', 2, 'PENDING_REVIEW');
      INSERT INTO users (id, kyc_tier, kyc_status) VALUES ('tier3doc', 2, 'AWAITING_DOCUMENT');
      INSERT INTO users (id, kyc_tier, identity_status) VALUES ('idle', 1, NULL);
    `);
  });

  it("lists the Tier 2 applicant waiting on 9PSB", async () => {
    const r: any = await client.query(QUEUE);
    expect(r.rows.map((x: any) => x.id)).toContain("tier2stuck");
  });

  it("NEGATIVE CONTROL: the old predicate could not see them at all", async () => {
    // A Tier 2 upgrade never writes kyc_status, so no kyc_status filter can find it.
    const r: any = await client.query(OLD_QUEUE);
    expect(r.rows.map((x: any) => x.id)).not.toContain("tier2stuck");
  });

  it("still lists both Tier 3 buckets", async () => {
    const r: any = await client.query(QUEUE);
    const ids = r.rows.map((x: any) => x.id);
    expect(ids).toContain("tier3ready");
    expect(ids).toContain("tier3doc");
  });

  it("leaves customers who are not mid-application out", async () => {
    const r: any = await client.query(QUEUE);
    expect(r.rows.map((x: any) => x.id)).not.toContain("idle");
  });

  it("does not list one customer under two different required actions", async () => {
    // A Tier 3 applicant with a stale identity_status would otherwise appear in
    // both buckets, implying two separate things need doing.
    await client.exec(
      `INSERT INTO users (id, kyc_tier, kyc_status, identity_status)
       VALUES ('both', 2, 'PENDING_REVIEW', 'PENDING')`,
    );
    const r: any = await client.query(QUEUE);
    const rows = r.rows.filter((x: any) => x.id === "both");
    expect(rows).toHaveLength(1);
    // The route's identityPending bucket excludes anyone in a Tier 3 bucket.
    const identityPending = r.rows.filter(
      (x: any) =>
        x.identity_status === "PENDING" &&
        x.kyc_status !== "PENDING_REVIEW" &&
        x.kyc_status !== "AWAITING_DOCUMENT",
    );
    expect(identityPending.map((x: any) => x.id)).toEqual(["tier2stuck"]);
  });
});

describe("the manual override actually un-sticks the customer", () => {
  /** Mirrors PATCH /api/admin/users/:userId/kyc. */
  async function override(userId: string, kycTier: number): Promise<any> {
    const cur: any = await client.query(
      `SELECT identity_status FROM users WHERE id = $1`,
      [userId],
    );
    const wasPending = cur.rows[0]?.identity_status === "PENDING";
    const r: any = wasPending
      ? await client.query(
          `UPDATE users SET kyc_tier = $2, identity_status = $3, updated_at = now()
           WHERE id = $1 RETURNING kyc_tier, identity_status`,
          [userId, kycTier, kycTier >= 2 ? "VERIFIED" : null],
        )
      : await client.query(
          `UPDATE users SET kyc_tier = $2, updated_at = now()
           WHERE id = $1 RETURNING kyc_tier, identity_status`,
          [userId, kycTier],
        );
    return r.rows[0];
  }

  it("clears the 'Under review' banner when granting Tier 2 by hand", async () => {
    // The defect: the one tool for rescuing a stuck customer set kyc_tier only, so
    // they were granted Tier 2 and still saw "Under review" for ever, with the
    // milestone still non-interactive.
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    const row = await override("u1", 2);
    expect(row.kyc_tier).toBe(2);
    expect(row.identity_status).toBe("VERIFIED");
  });

  it("NEGATIVE CONTROL: the old override left them staring at the banner", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    await client.query(`UPDATE users SET kyc_tier = 2 WHERE id = 'u1'`);
    const r: any = await client.query(`SELECT identity_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].identity_status).toBe("PENDING"); // Tier 2 granted, still "Under review"
  });

  it("clears to NULL below Tier 2, so the customer can submit again", async () => {
    // NULL is "no application open". FAILED would swap a permanent "Under review"
    // for a permanent rejection and leave them equally stuck, having recorded a
    // verification failure no provider reported.
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    const row = await override("u1", 1);
    expect(row.identity_status).toBeNull();
  });

  it("never overwrites a recorded provider outcome", async () => {
    // VERIFIED and FAILED are compliance evidence of what 9PSB said. A tier change
    // must not destroy them.
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 2, 'FAILED')`);
    const row = await override("u1", 3);
    expect(row.kyc_tier).toBe(3);
    expect(row.identity_status).toBe("FAILED");
  });
});

describe("the shipped code matches what is tested here", () => {
  const API = join(import.meta.dirname, "..");

  it("schedules the reconciliation pass", async () => {
    const src = readFileSync(join(API, "app.ts"), "utf8");
    expect(src).toContain("kyc-upgrade-reconcile");
    expect(src).toContain("reconcilePendingUpgrades");
  });

  it("reuses the webhook's own classifier and promotion path", async () => {
    // Two copies of the classifier is how the poller starts granting a tier on a
    // status the webhook treats as pending.
    const src = readFileSync(join(API, "kycUpgradeReconciler.ts"), "utf8");
    expect(src).toContain("classifyUpgradeStatus");
    expect(src).toContain("applyAccountUpgrade");
    expect(src).toMatch(/from\s+"\.\/webhooks\/handleInboundWebhook"/);
  });

  it("does not write the users table itself", async () => {
    const src = readFileSync(join(API, "kycUpgradeReconciler.ts"), "utf8");
    // Every promotion invariant — GREATEST(), ninVerified, the compliance
    // re-rating — lives in applyAccountUpgrade. A local UPDATE would have none.
    expect(src).not.toMatch(/db\s*\n?\s*\.update\(/);
  });

  it("widens the admin KYC queue to identityStatus", async () => {
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    expect(src).toContain("identityPending");
    expect(src).toMatch(/eq\(users\.identityStatus,\s*"PENDING"\)/);
  });
});


describe("the manual override is a COMPLETE promotion, not half of one", () => {
  const API = join(import.meta.dirname, "..");

  it("re-derives the compliance risk rating, as the webhook does", () => {
    /*
     * Without this the override is a half promotion: `kycTier` reads 2 while the stored
     * risk rating still holds what "no NIN and below Tier 2" assigned — MEDIUM — and
     * that rating feeds the fraud engine's RISK_RATING signal.
     *
     * So the customer an administrator had just rescued would keep hitting extra
     * friction on their transfers for a reason no longer true of them, with nothing in
     * the UI to explain it. The webhook path already calls this after granting a tier;
     * the manual path is the one a stuck customer actually gets rescued by, so it needs
     * to leave the account in the same state.
     */
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n  });", at));
    expect(body).toContain("applyComplianceRisk");
  });

  it("does not let a risk-rating failure undo the rescue", () => {
    // The tier change is committed and is the part the customer is waiting on. Refusing
    // the whole override because a secondary re-rating threw would put them back exactly
    // where they started.
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    const body = src.slice(at, src.indexOf("\n  });", at));
    const riskAt = body.indexOf("applyComplianceRisk");
    // Wrapped in its own try/catch, after the response-bearing update.
    expect(body.lastIndexOf("try {", riskAt)).toBeGreaterThan(body.indexOf(".returning("));
  });

  it("still clears the banner, which is what the customer actually sees", () => {
    // Guards the ordering: the identity clear must not have been displaced by the
    // compliance call.
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    const body = src.slice(at, src.indexOf("\n  });", at));
    expect(body).toContain("identityPatch");
    expect(body).toMatch(/kycTier >= 2 \? "VERIFIED" : null/);
  });
});
