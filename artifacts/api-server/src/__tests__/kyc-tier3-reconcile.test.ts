/**
 * TIER 3 RECONCILIATION — the exclusion fix, and why a decline must not touch tier 2.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * Production held three customers at tier 3 that 9PSB had never granted, and the poller could not
 * have healed them: its candidate query keyed on `identity_status = 'PENDING'`, and a tier-3
 * applicant is a tier-2-VERIFIED customer — so they never matched, and `clearConcludedMarkers`
 * wipes any PENDING marker the instant `kyc_tier >= 2`. That is the "permanently excludes an
 * already-promoted customer" bug.
 *
 * Two claims are pinned here:
 *
 *  1. THE EXCLUSION IS FIXED. The real candidate query (against PGlite) now finds a tier-2-VERIFIED
 *     customer with a tier-3 request pending, and does NOT find one already granted tier 3 — keyed
 *     on `provider_upgrade_requested_tier`, independent of `identity_status`, and it survives the
 *     `clearConcludedMarkers` self-heal that runs first.
 *
 *  2. A TIER-3 DECLINE DOES NOT CORRUPT TIER 2. Tier 3 is settled by its own handler, never through
 *     `applyAccountUpgrade` — so a refused tier 3 clears the request stamp and leaves the customer's
 *     tier-2 identity_status VERIFIED, rather than flipping it to FAILED.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// psbWaasEnabled is read at load; the reconciler also accepts an injected fetchStatus, which we use.
const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { reconcilePendingUpgrades } = await import("../kycUpgradeReconciler.js");

/** Only the columns the candidate query, clearConcludedMarkers and staleAlertDue touch. */
const DDL = `
  CREATE TABLE users (
    id text PRIMARY KEY,
    kyc_tier integer NOT NULL DEFAULT 0,
    identity_status text,
    identity_pending_since timestamptz,
    updated_at timestamptz DEFAULT now()
  );
  CREATE TABLE virtual_accounts (
    id serial PRIMARY KEY,
    user_id text NOT NULL,
    account_number text,
    provider text NOT NULL DEFAULT 'legacy',
    provider_upgrade_requested_tier text,
    provider_upgrade_requested_at timestamptz,
    is_active boolean DEFAULT true,
    created_at timestamptz DEFAULT now()
  );
  CREATE TABLE security_events (
    id serial PRIMARY KEY, type text NOT NULL, user_id text, created_at timestamptz DEFAULT now()
  );
`;

const OLD = new Date(Date.now() - 3 * 60 * 60_000).toISOString(); // 3h ago — past the 30-min cutoff

beforeEach(async () => {
  await client.exec(`DROP TABLE IF EXISTS users, virtual_accounts, security_events CASCADE;`);
  await client.exec(DDL);
});

async function seed() {
  // A tier-2-VERIFIED customer with a tier-3 request pending — the case that was excluded.
  await client.exec(`
    INSERT INTO users (id, kyc_tier, identity_status, updated_at)
      VALUES ('u-t3', 2, 'VERIFIED', '${OLD}');
    INSERT INTO virtual_accounts (user_id, account_number, provider, provider_upgrade_requested_tier, provider_upgrade_requested_at)
      VALUES ('u-t3', '1100000003', 'psb', '3', '${OLD}');
  `);
  // Already granted tier 3 — must NOT be polled again.
  await client.exec(`
    INSERT INTO users (id, kyc_tier, identity_status, updated_at)
      VALUES ('u-done', 3, 'VERIFIED', '${OLD}');
    INSERT INTO virtual_accounts (user_id, account_number, provider, provider_upgrade_requested_tier, provider_upgrade_requested_at)
      VALUES ('u-done', '1100000099', 'psb', '3', '${OLD}');
  `);
  // A classic tier-2 review in progress — still handled the old way.
  await client.exec(`
    INSERT INTO users (id, kyc_tier, identity_status, identity_pending_since, updated_at)
      VALUES ('u-t2', 1, 'PENDING', '${OLD}', '${OLD}');
    INSERT INTO virtual_accounts (user_id, account_number, provider, provider_upgrade_requested_tier)
      VALUES ('u-t2', '1100000002', 'psb', NULL);
  `);
}

describe("the candidate query no longer excludes an already-promoted tier-2 customer", () => {
  it("polls the tier-3 request and the tier-2 review, but not a granted tier 3", async () => {
    await seed();
    const polled: string[] = [];
    await reconcilePendingUpgrades({
      // Everything pending, so nothing is written — we only care who got asked.
      fetchStatus: async (acct: string) => {
        polled.push(acct);
        return { status: "SUCCESS", data: { message: "Pending" } };
      },
      applyOutcome: async () => {},
      applyTier3Outcome: async () => {},
    });

    expect(polled.sort()).toEqual(["1100000002", "1100000003"]);
    // The already-granted tier 3 was never asked about.
    expect(polled).not.toContain("1100000099");
  });

  it("survives clearConcludedMarkers, which runs first and used to wipe the signal", async () => {
    await seed();
    // Run with the REAL listCandidates (not injected), so clearConcludedMarkers executes.
    const polled: string[] = [];
    await reconcilePendingUpgrades({
      fetchStatus: async (acct: string) => {
        polled.push(acct);
        return { status: "SUCCESS", data: { message: "Pending" } };
      },
      applyOutcome: async () => {},
      applyTier3Outcome: async () => {},
    });
    // The tier-3 candidate keys on provider_upgrade_requested_tier, which clearConcludedMarkers
    // does not touch — so it is still polled.
    expect(polled).toContain("1100000003");
  });
});

describe("a tier-3 outcome is settled by its own handler", () => {
  async function runWith(dataMessage: string) {
    await seed();
    const tier3Calls: Array<{ userId: string; approved: boolean }> = [];
    const tier2Calls: string[] = [];
    await reconcilePendingUpgrades({
      // Only the tier-3 candidate, to isolate the routing.
      listCandidates: async () => [
        { userId: "u-t3", accountNumber: "1100000003", pendingSince: new Date(OLD), requestedTier: 3 },
      ],
      fetchStatus: async () => ({ status: "SUCCESS", data: { message: dataMessage } }),
      applyTier3Outcome: async ({ userId, approved }) => {
        tier3Calls.push({ userId, approved });
      },
      applyOutcome: async ({ accountNumber }) => {
        tier2Calls.push(accountNumber);
      },
    });
    return { tier3Calls, tier2Calls };
  }

  it("routes an approval to the tier-3 handler, never to applyAccountUpgrade", async () => {
    const { tier3Calls, tier2Calls } = await runWith("Account upgraded to tier3");
    expect(tier3Calls).toEqual([{ userId: "u-t3", approved: true }]);
    // The shared tier-2 path (which writes identity_status) was NOT used.
    expect(tier2Calls).toEqual([]);
  });

  it("routes a decline to the tier-3 handler as approved=false — NOT through the FAILED-writing path", async () => {
    /*
     * This is the safety property. If a tier-3 decline went through applyAccountUpgrade it would set
     * identity_status='FAILED' on a tier-2-VERIFIED customer. Routing it to the tier-3 handler is
     * what prevents that.
     */
    const { tier3Calls, tier2Calls } = await runWith("Declined");
    expect(tier3Calls).toEqual([{ userId: "u-t3", approved: false }]);
    expect(tier2Calls).toEqual([]);
  });

  it("leaves a still-pending tier 3 untouched", async () => {
    const { tier3Calls } = await runWith("Pending");
    expect(tier3Calls).toEqual([]);
  });
});

describe("the default tier-3 handler keeps tier-2 state intact", () => {
  it("on decline: clears the request stamp and leaves identity_status VERIFIED", async () => {
    await seed();
    // Real handler (not injected) so we exercise the actual SQL.
    await reconcilePendingUpgrades({
      listCandidates: async () => [
        { userId: "u-t3", accountNumber: "1100000003", pendingSince: new Date(OLD), requestedTier: 3 },
      ],
      fetchStatus: async () => ({ status: "SUCCESS", data: { message: "Declined" } }),
    });

    const u = (await client.query(`SELECT identity_status, kyc_tier FROM users WHERE id='u-t3'`)).rows[0] as any;
    // Tier-2 identity is untouched by a tier-3 refusal — the whole point.
    expect(u.identity_status).toBe("VERIFIED");
    expect(Number(u.kyc_tier)).toBe(2);
    // And the stamp is cleared so the poll stops (and the admin gate refuses again).
    const va = (await client.query(
      `SELECT provider_upgrade_requested_tier FROM virtual_accounts WHERE account_number='1100000003'`,
    )).rows[0] as any;
    expect(va.provider_upgrade_requested_tier).toBeNull();
  });

  it("on approval: raises the tier to 3 with GREATEST and does not lower identity_status", async () => {
    await seed();
    await reconcilePendingUpgrades({
      listCandidates: async () => [
        { userId: "u-t3", accountNumber: "1100000003", pendingSince: new Date(OLD), requestedTier: 3 },
      ],
      fetchStatus: async () => ({ status: "SUCCESS", data: { message: "Account upgraded to tier3" } }),
    });
    const u = (await client.query(`SELECT identity_status, kyc_tier FROM users WHERE id='u-t3'`)).rows[0] as any;
    expect(Number(u.kyc_tier)).toBe(3);
    expect(u.identity_status).toBe("VERIFIED");
  });
});
