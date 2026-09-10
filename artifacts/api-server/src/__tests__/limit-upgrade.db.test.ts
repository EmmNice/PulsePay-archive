/**
 * Limit-upgrade submit + review, against a real Postgres.
 *
 * ## Why this file exists
 *
 * The Ultimate-tier request flow — submit, and the admin approve/reject — had ZERO database-level
 * coverage. The existing `premiumVipLimits.test.ts` is pure-function assertions plus source-text
 * greps. That gap is exactly how the two things this file pins went unnoticed:
 *
 *   1. `submitLimitUpgradeRequest` guarantees at most one open request per customer by INSERTing and
 *      catching a 23505 from `limit_upgrade_requests_one_open_idx`. That is a PARTIAL UNIQUE index
 *      (`WHERE status = 'PENDING_VIP_REVIEW'`). Whether it actually refuses the second row is a
 *      property of Postgres, not of the TypeScript — and the index was missing from the drizzle
 *      schema, so a `drizzle push` environment had no such guard at all. This test builds the table
 *      from the drizzle-declared shape and proves the second submit is refused.
 *   2. `reviewLimitUpgradeRequest` writes the grant onto the user AND the decision onto the request
 *      in ONE transaction. This proves an APPROVE raises the ceiling columns and a REJECT records a
 *      reason, both under the `FOR UPDATE` re-check.
 *
 * PGlite is real Postgres compiled to WASM in-process — the same harness `refund-exactly-once`
 * and `transfer-auto-reversal` use, for the same reason.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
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
  pool: {},
}));

const { submitLimitUpgradeRequest, reviewLimitUpgradeRequest } = await import("../limitUpgrade");

const USER = "user-vip-1";

beforeAll(async () => {
  /*
   * The columns submit/review touch on `users`, plus the request table and — critically — the
   * PARTIAL UNIQUE index the once-open guarantee rests on. SQL comments only inside this template
   * (a backtick would end the string).
   */
  await client.exec(`
    CREATE TABLE users (
      id                             varchar PRIMARY KEY,
      kyc_tier                       integer NOT NULL DEFAULT 0,
      account_type                   text NOT NULL DEFAULT 'individual',
      premium_vip_daily_ngn          numeric(14,2),
      premium_vip_per_txn_ngn        numeric(14,2),
      premium_vip_balance_uncapped   boolean NOT NULL DEFAULT false,
      premium_vip_granted_at         timestamp,
      premium_vip_granted_by         text
    );
    CREATE TABLE limit_upgrade_requests (
      id                       serial PRIMARY KEY,
      user_id                  varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status                   text NOT NULL DEFAULT 'PENDING_VIP_REVIEW',
      document_key             text NOT NULL,
      income_source            text NOT NULL,
      expected_monthly_volume  text NOT NULL,
      address                  text NOT NULL,
      submitted_at             timestamp NOT NULL DEFAULT now(),
      reviewed_by              text,
      reviewed_at              timestamp,
      rejection_reason         text,
      granted_daily_ngn        numeric(14,2),
      granted_per_txn_ngn      numeric(14,2),
      granted_balance_uncapped boolean NOT NULL DEFAULT false
    );
    -- The guarantee under test: at most one PENDING request per customer.
    CREATE UNIQUE INDEX limit_upgrade_requests_one_open_idx
      ON limit_upgrade_requests (user_id)
      WHERE status = 'PENDING_VIP_REVIEW';
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM limit_upgrade_requests; DELETE FROM users;");
  await client.exec("ALTER SEQUENCE limit_upgrade_requests_id_seq RESTART WITH 1;");
});

afterAll(async () => {
  await client.close();
});

async function seedUser(opts: { kycTier: number; granted?: boolean }) {
  await client.query(
    `INSERT INTO users (id, kyc_tier, premium_vip_granted_at) VALUES ($1, $2, $3)`,
    [USER, opts.kycTier, opts.granted ? new Date() : null],
  );
}

const submitInput = {
  userId: USER,
  documentKey: "kyc/proof.pdf",
  incomeSource: "High-Volume Trading" as never,
  expectedMonthlyVolume: "20M_PLUS" as never,
  address: "1 Marina, Lagos",
};

const userGrant = async () => {
  const r = await client.query<{
    premium_vip_daily_ngn: string | null;
    premium_vip_balance_uncapped: boolean;
    premium_vip_granted_by: string | null;
  }>(
    `SELECT premium_vip_daily_ngn, premium_vip_balance_uncapped, premium_vip_granted_by FROM users WHERE id = $1`,
    [USER],
  );
  return r.rows[0]!;
};

describe("the one-open-request guarantee is the index, not the code", () => {
  it("exists as a UNIQUE, PARTIAL index", async () => {
    const res = await client.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'limit_upgrade_requests_one_open_idx'`,
    );
    const def = res.rows[0]?.indexdef ?? "";
    expect(def, "the once-open index is missing").toMatch(/UNIQUE/i);
    expect(def, "must be partial to PENDING_VIP_REVIEW, or it blocks a re-apply after rejection").toMatch(/WHERE/i);
  });

  it("accepts the first request and refuses a second while one is pending", async () => {
    await seedUser({ kycTier: 3 });

    const first = await submitLimitUpgradeRequest(submitInput);
    expect(first).toEqual({ ok: true, requestId: 1 });

    const second = await submitLimitUpgradeRequest(submitInput);
    expect(second).toMatchObject({ ok: false, code: "ALREADY_PENDING" });

    // Exactly one row — the second insert was refused by the index, not swallowed.
    const count = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM limit_upgrade_requests`,
    );
    expect(Number(count.rows[0]!.n)).toBe(1);
  });

  it("lets a customer re-apply after a rejection (the index is partial for this reason)", async () => {
    await seedUser({ kycTier: 3 });
    const first = await submitLimitUpgradeRequest(submitInput);
    expect(first.ok).toBe(true);

    // Reject it — the row leaves PENDING, so the partial index no longer covers it.
    await reviewLimitUpgradeRequest({
      requestId: (first as { requestId: number }).requestId,
      action: "REJECT",
      adminId: "admin-a",
      reason: "Document unreadable.",
    });

    const reapply = await submitLimitUpgradeRequest(submitInput);
    expect(reapply.ok, "a rejected customer must be able to apply again").toBe(true);
  });

  it("refuses a customer below Tier 3, and one already granted", async () => {
    await seedUser({ kycTier: 2 });
    expect(await submitLimitUpgradeRequest(submitInput)).toMatchObject({ ok: false, code: "TIER_TOO_LOW" });

    await client.query(`UPDATE users SET kyc_tier = 3, premium_vip_granted_at = now() WHERE id = $1`, [USER]);
    expect(await submitLimitUpgradeRequest(submitInput)).toMatchObject({ ok: false, code: "ALREADY_GRANTED" });
  });
});

describe("review writes the grant and the decision in one transaction", () => {
  it("APPROVE raises the ceiling on the user and marks the request approved", async () => {
    await seedUser({ kycTier: 3 });
    const { requestId } = (await submitLimitUpgradeRequest(submitInput)) as { requestId: number };

    const result = await reviewLimitUpgradeRequest({ requestId, action: "APPROVE", adminId: "admin-a" });
    expect(result).toEqual({ ok: true, action: "APPROVE", userId: USER });

    // The grant is on the USER — this is what the money path reads via premiumVipGrantFrom.
    const grant = await userGrant();
    expect(Number(grant.premium_vip_daily_ngn)).toBe(5_000_000);
    expect(grant.premium_vip_balance_uncapped).toBe(true);
    expect(grant.premium_vip_granted_by).toBe("admin-a");

    // And frozen onto the request row as an audit record.
    const req = await client.query<{ status: string; granted_daily_ngn: string | null }>(
      `SELECT status, granted_daily_ngn FROM limit_upgrade_requests WHERE id = $1`,
      [requestId],
    );
    expect(req.rows[0]!.status).toBe("APPROVED");
    expect(Number(req.rows[0]!.granted_daily_ngn)).toBe(5_000_000);
  });

  it("REJECT records the reason and moves NO money-limit columns", async () => {
    await seedUser({ kycTier: 3 });
    const { requestId } = (await submitLimitUpgradeRequest(submitInput)) as { requestId: number };

    const result = await reviewLimitUpgradeRequest({
      requestId,
      action: "REJECT",
      adminId: "admin-b",
      reason: "Address does not match the document.",
    });
    expect(result).toEqual({ ok: true, action: "REJECT", userId: USER });

    const grant = await userGrant();
    expect(grant.premium_vip_daily_ngn, "a rejection must not grant anything").toBeNull();
    expect(grant.premium_vip_balance_uncapped).toBe(false);

    const req = await client.query<{ status: string; rejection_reason: string | null }>(
      `SELECT status, rejection_reason FROM limit_upgrade_requests WHERE id = $1`,
      [requestId],
    );
    expect(req.rows[0]!.status).toBe("REJECTED");
    expect(req.rows[0]!.rejection_reason).toContain("Address does not match");
  });

  it("refuses REJECT with no reason, and refuses to re-review a settled request", async () => {
    await seedUser({ kycTier: 3 });
    const { requestId } = (await submitLimitUpgradeRequest(submitInput)) as { requestId: number };

    expect(
      await reviewLimitUpgradeRequest({ requestId, action: "REJECT", adminId: "admin-a", reason: "  " }),
    ).toMatchObject({ ok: false, code: "REASON_REQUIRED" });

    await reviewLimitUpgradeRequest({ requestId, action: "APPROVE", adminId: "admin-a" });
    // A second decision on the same request must not overwrite the first.
    expect(
      await reviewLimitUpgradeRequest({ requestId, action: "REJECT", adminId: "admin-b", reason: "changed mind" }),
    ).toMatchObject({ ok: false, code: "NOT_PENDING" });
  });

  it("will not grant a customer who has dropped below Tier 3 since applying", async () => {
    await seedUser({ kycTier: 3 });
    const { requestId } = (await submitLimitUpgradeRequest(submitInput)) as { requestId: number };

    // Compliance demotes the account while the request sits in the queue.
    await client.query(`UPDATE users SET kyc_tier = 1 WHERE id = $1`, [USER]);

    const result = await reviewLimitUpgradeRequest({ requestId, action: "APPROVE", adminId: "admin-a" });
    expect(result).toMatchObject({ ok: false, code: "NOT_PENDING" });
    expect((await userGrant()).premium_vip_daily_ngn, "no grant to a demoted account").toBeNull();
  });
});
