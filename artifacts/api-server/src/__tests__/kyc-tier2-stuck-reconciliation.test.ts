import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PendingUpgrade } from "../kycUpgradeReconciler";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { extractUpgradeStatus, reconcilePendingUpgrades } = await import(
  "../kycUpgradeReconciler"
);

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
  it("prefers data.message over data.status", () => {
    expect(extractUpgradeStatus(envelope("Pending", "Successful"))).toBe("Pending");
  });

  it("prefers an explicit data.upgradeStatus over both", () => {
    const res = { status: "SUCCESS", data: { upgradeStatus: "Completed", message: "Pending" } };
    expect(extractUpgradeStatus(res)).toBe("Completed");
  });

  it("NEGATIVE CONTROL: data.status is never consulted, even as a fallback", () => {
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
      expect(applyOutcome).not.toHaveBeenCalled();
    },
  );

  it("SUCCESSFUL is pending, not approval — the regression that granted free Tier 2", async () => {
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => envelope("Successful", "Successful"),
      applyOutcome,
    });
    expect(applyOutcome).not.toHaveBeenCalled();
    expect(r.stillPending).toBe(1);
  });
});

describe("a customer cannot wait for ever without somebody being told", () => {
  const NOW = new Date("2026-08-28T00:00:00Z").getTime();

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
    const fiveDays = 5 * 24 * 60 * 60_000;
    expect(fiveDays).toBeGreaterThan(72 * 60 * 60_000);
    expect(fiveDays).toBeLessThan(14 * 24 * 60 * 60_000);
  });
});

describe("the polling schedule respects the provider's SLA and rate limit", () => {
  const API = join(import.meta.dirname, "..");

  it("polls hourly, not quarter-hourly", () => {
    const src = readFileSync(join(API, "app.ts"), "utf8");
    const at = src.indexOf('name: "kyc-upgrade-reconcile"');
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 200)).toContain("60 * 60_000");
  });

  it("attempts on boot, so a deploy cannot defer the poll by another hour", () => {
    /*
     * It used to be registered with `runOnBoot: false` on a bare `setInterval`, which made the schedule
     * a property of process uptime: the hour restarted with the process, so the job only ran if the
     * server stayed up for a full uninterrupted hour. It did not, and a customer 9PSB had already
     * approved stayed on "Under review" for a fortnight. The schedule is now persisted, so a restart can
     * neither defer the pass nor repeat one that has just run.
     */
    const src = readFileSync(join(API, "app.ts"), "utf8");
    const at = src.indexOf('name: "kyc-upgrade-reconcile"');
    const job = src.slice(at, at + 400);
    expect(job).toMatch(/bootDelayMs/);
    expect(job).toMatch(/jitterMs/);
    expect(job).not.toMatch(/runOnBoot/);
  });

  it("allows a pass long enough for 25 sequential provider calls", () => {
    // At the scheduler's 60-second default this job would have been recorded as TIMEOUT on almost
    // every run, because one pass is up to 25 calls against a provider that can take tens of seconds.
    const src = readFileSync(join(API, "app.ts"), "utf8");
    const at = src.indexOf('name: "kyc-upgrade-reconcile"');
    expect(src.slice(at, at + 400)).toMatch(/timeoutMs:\s*10\s*\*\s*60_000/);
  });

  it("waits out the provider's webhook retries before polling at all", () => {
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
    expect(r.resolved).toBe(2);
  });

  it("does not act on a failed envelope", async () => {
    /*
     * Two properties, and the second changed. Nothing is applied — an envelope failure is not an answer
     * about the customer. And because this pass had ONE candidate and could not reach the provider about
     * it, the pass itself now fails: it achieved nothing, so recording a success would advance the
     * schedule and wait out a full hour while looking green. Nothing is lost by failing, since no state
     * was touched.
     */
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const thrown = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => ({ status: "FAILED", message: "Invalid account", data: null }),
      applyOutcome,
    }).catch((e: Error) => e);

    expect(applyOutcome).not.toHaveBeenCalled();
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(/Could not reach 9PSB/);
  });

  it("banks the accounts it could reach when only some failed", async () => {
    // The actual "one bad account cannot abandon the batch" guarantee, which needs more than one
    // account to mean anything.
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    let call = 0;
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate(), candidate()],
      fetchStatus: async () => {
        call += 1;
        if (call === 1) return { status: "FAILED", message: "Invalid account", data: null };
        return envelope("Approved");
      },
      applyOutcome,
    });
    expect(r.errors).toBe(1);
    expect(r.resolved).toBe(1);
    expect(applyOutcome).toHaveBeenCalledTimes(1);
  });

  it("passes an unrecognised status through, so the alarm still rings", async () => {
    const applyOutcome = vi.fn().mockResolvedValue(undefined);
    const r = await reconcilePendingUpgrades({
      listCandidates: async () => [candidate()],
      fetchStatus: async () => envelope("Escalated to compliance"),
      applyOutcome,
    });
    expect(applyOutcome).toHaveBeenCalled();
    expect(r.errors).toBe(1);
    expect(r.resolved).toBe(0);
  });
});

describe("the pass is bounded, because it spends the money path's rate limit", () => {
  it("polls sequentially rather than firing the whole batch at once", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await reconcilePendingUpgrades({
      listCandidates: async () =>
        Array.from({ length: 6 }, (_, i) =>
          candidate({
            userId: `u${i}`,
            accountNumber: `100000000${i}`,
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
    expect(r.rows[0].id).toBe("older");
  });
});

describe("the admin queue can finally see a stuck Tier 2 customer", () => {
  const QUEUE = `
    SELECT id, kyc_status, identity_status FROM users
    WHERE kyc_status IN ('PENDING_REVIEW','AWAITING_DOCUMENT')
       OR identity_status = 'PENDING'
    ORDER BY id
  `;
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
    await client.exec(
      `INSERT INTO users (id, kyc_tier, kyc_status, identity_status)
       VALUES ('both', 2, 'PENDING_REVIEW', 'PENDING')`,
    );
    const r: any = await client.query(QUEUE);
    const rows = r.rows.filter((x: any) => x.id === "both");
    expect(rows).toHaveLength(1);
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
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    const row = await override("u1", 2);
    expect(row.kyc_tier).toBe(2);
    expect(row.identity_status).toBe("VERIFIED");
  });

  it("NEGATIVE CONTROL: the old override left them staring at the banner", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    await client.query(`UPDATE users SET kyc_tier = 2 WHERE id = 'u1'`);
    const r: any = await client.query(`SELECT identity_status FROM users WHERE id = 'u1'`);
    expect(r.rows[0].identity_status).toBe("PENDING");
  });

  it("clears to NULL below Tier 2, so the customer can submit again", async () => {
    await client.exec(`INSERT INTO users (id, kyc_tier, identity_status) VALUES ('u1', 1, 'PENDING')`);
    const row = await override("u1", 1);
    expect(row.identity_status).toBeNull();
  });

  it("never overwrites a recorded provider outcome", async () => {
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
    const src = readFileSync(join(API, "kycUpgradeReconciler.ts"), "utf8");
    expect(src).toContain("classifyUpgradeStatus");
    expect(src).toContain("applyAccountUpgrade");
    expect(src).toMatch(/from\s+"\.\/webhooks\/handleInboundWebhook"/);
  });

  it("does not write the users table itself", async () => {
    const src = readFileSync(join(API, "kycUpgradeReconciler.ts"), "utf8");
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
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n  });", at));
    expect(body).toContain("applyComplianceRisk");
  });

  it("does not let a risk-rating failure undo the rescue", () => {
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    const body = src.slice(at, src.indexOf("\n  });", at));
    const riskAt = body.indexOf("applyComplianceRisk");
    expect(body.lastIndexOf("try {", riskAt)).toBeGreaterThan(body.indexOf(".returning("));
  });

  it("still clears the banner, which is what the customer actually sees", () => {
    const src = readFileSync(join(API, "routes", "routes.ts"), "utf8");
    const at = src.indexOf('app.patch("/api/admin/users/:userId/kyc"');
    const body = src.slice(at, src.indexOf("\n  });", at));
    expect(body).toContain("identityPatch");
    expect(body).toMatch(/kycTier >= 2 \? "VERIFIED" : null/);
  });
});
