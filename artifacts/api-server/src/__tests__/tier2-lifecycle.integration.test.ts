import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The Tier 2 upgrade lifecycle, against a real PostgreSQL server.
 *
 * ## What this proves, and why it needs a database
 *
 * The rule that matters is "a customer does not get Tier 2 until 9PSB approves it".
 * That rule lives in a database write — `kycTier`, `ninVerified`, `identityStatus`
 * and `kycRejectionReason` on the users row — and asserting the SQL as text proves
 * nothing about what the row ends up containing. Two real defects here were of
 * exactly that shape:
 *
 *   1. `PsbAdapter` mapped 9PSB's "request submitted" (top-level SUCCESS) to
 *      SUCCESS, and the route grants Tier 2 on SUCCESS.
 *   2. `PsbInboundWebhook.confirm()` read `data.status` from `upgrade_status`,
 *      which reads "Successful" while the upgrade is still Pending — and
 *      "SUCCESSFUL" was in the approved list.
 *
 * Either one granted Tier 2 limits and USD card eligibility on an upgrade the
 * provider had not approved.
 *
 * ## What is real and what is stubbed
 *
 * Real: the webhook body parsing, the confirmation step, the promotion logic, and
 * every database write. Stubbed: ONLY 9PSB's answer to `upgrade_status`, using
 * response bodies captured verbatim from the sandbox.
 *
 * The sandbox cannot be made to approve an upgrade on demand — a review is a
 * human/batch action on the provider's side, and our real submitted upgrade is
 * still Pending. So the provider's approval itself remains unverified; see
 * docs/9psb-tier2-lifecycle.md. What is verified is that OUR system reacts
 * correctly to each outcome the provider can report.
 *
 * Gated on TIER2_LIFECYCLE_DB=1. `scripts/run-tier2-lifecycle.sh` starts a
 * throwaway server, runs this, and stops it. Imports are dynamic and inside
 * `beforeAll` because `../db` builds a pool at import time and throws without
 * DATABASE_URL — a static import would break the normal suite for everyone.
 */

const ENABLED = process.env.TIER2_LIFECYCLE_DB === "1";

const ACCOUNT = "1100090121";
const USER_ID = "tier2-user-0000-0000-0000-00000001";

/*
 * Only 9PSB's answer to `upgrade_status` is replaced; every other export of the
 * provider module stays real.
 *
 * `vi.mock` rather than assigning onto the imported namespace: an ES module
 * namespace object is frozen, so `Object.defineProperty` on it either throws or is
 * silently ineffective depending on how the file was transpiled. The first attempt
 * here appeared to work and then quietly called the real network, which showed up
 * as "the approval did not promote the tier" — a stub failure wearing the costume of
 * a product bug.
 */
const stub = vi.hoisted(() => ({ statusResponse: null as unknown }));

vi.mock("../psb-waas.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, upgradeStatus: async () => stub.statusResponse };
});

/* eslint-disable @typescript-eslint/no-explicit-any */
let db: any;
let sql: any;
let users: any;
let virtualAccounts: any;
let webhookLogs: any;
let eq: any;
let inArray: any;
let handleInboundWebhook: any;
let PsbInboundWebhook: any;

/** Captured verbatim from the 9PSB sandbox — see the docblocks in PsbInboundWebhook. */
const STATUS_PENDING = {
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: "Pending", status: "Successful" },
};
const STATUS_COMPLETED = {
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: "Completed", status: "Successful" },
};
const STATUS_DECLINED = {
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: "Declined", status: "Successful" },
};

describe.skipIf(!ENABLED)("Tier 2 upgrade lifecycle (real database)", () => {
  beforeAll(async () => {
    ({ db } = await import("../db.js"));
    ({ users, virtualAccounts, webhookLogs } = await import("@workspace/db"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    ({ handleInboundWebhook } = await import("../webhooks/handleInboundWebhook.js"));
    ({ PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook.js"));
  });

  /** Fresh customer at Tier 1 with a provisioned account, as after BVN verification. */
  async function reset(tier = 1): Promise<void> {
    await db.execute(sql`TRUNCATE TABLE webhook_logs, virtual_accounts, users CASCADE`);
    await db.insert(users).values({
      id: USER_ID,
      email: "tier2@example.com",
      firstName: "Ada",
      lastName: "Obi",
      kycTier: tier,
      bvnVerified: true,
      ninVerified: false,
      identityStatus: "PENDING",
    });
    await db.insert(virtualAccounts).values({
      userId: USER_ID,
      accountReference: `ref-${USER_ID}`,
      accountNumber: ACCOUNT,
      accountName: "PULSEPAY/ADA OBI",
      bankName: "9PSB",
      bankCode: "120001",
    });
  }

  async function row(): Promise<any> {
    const [u] = await db
      .select({
        kycTier: users.kycTier,
        ninVerified: users.ninVerified,
        identityStatus: users.identityStatus,
        kycRejectionReason: users.kycRejectionReason,
      })
      .from(users)
      .where(eq(users.id, USER_ID));
    return u;
  }

  /**
   * Deliver a §9b account-upgrade webhook with 9PSB's answer to `upgrade_status`
   * stubbed. The provider module's export is replaced for the duration of the call,
   * which is the only seam that avoids a real network hop.
   */
  async function deliverUpgradeWebhook(statusResponse: unknown, bodyStatus = "Pending") {
    stub.statusResponse = statusResponse;
    {
      // A real delivery: §9b query param, 9PSB's lowercase body keys, and a valid
      // Basic Auth header so the provider's own authenticate() path is exercised.
      const credentials = Buffer.from(
        `${process.env.PSB_WEBHOOK_USERNAME}:${process.env.PSB_WEBHOOK_PASSWORD}`,
      ).toString("base64");

      const req: any = {
        headers: { authorization: `Basic ${credentials}` },
        query: { event: "account-upgrade" },
        // Keys as PsbInboundWebhook.parse reads them for §9b: accountNumber,
        // status, message.
        body: {
          event: "account-upgrade",
          accountNumber: ACCOUNT,
          status: bodyStatus,
          message: "upgrade notification",
        },
        ip: "127.0.0.1",
        socket: { remoteAddress: "127.0.0.1" },
        get: () => undefined,
      };

      const captured: { status?: number; body?: unknown } = {};
      const res: any = {
        status(code: number) {
          captured.status = code;
          return res;
        },
        json(payload: unknown) {
          captured.body = payload;
          return res;
        },
        send(payload: unknown) {
          captured.body = payload;
          return res;
        },
        setHeader: () => res,
        end: () => res,
      };

      await handleInboundWebhook(new PsbInboundWebhook(), req, res);
      await settled();
      return captured;
    }
  }

  /**
   * Wait for the background processing to finish.
   *
   * `handleInboundWebhook` acks 200 and then does the real work inside
   * `setImmediate` — deliberately, because a webhook caller needs a fast
   * acknowledgement and must not be held open across provider confirmation and
   * database writes. So `await handleInboundWebhook(...)` returning means "9PSB has
   * been answered", NOT "the upgrade has been applied".
   *
   * The first version of this test read the row straight afterwards and saw the
   * pre-webhook tier, which looked exactly like a promotion bug. `markLog` writes a
   * terminal status when the work completes, so that row is the honest completion
   * signal — polled rather than slept on, so this neither flakes on a slow machine
   * nor wastes a fixed delay on a fast one.
   */
  async function settled(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rows = await db
        .select({ id: webhookLogs.id })
        .from(webhookLogs)
        .where(inArray(webhookLogs.status, ["processed", "skipped", "failed"]));
      if (rows.length > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("webhook processing did not reach a terminal status in time");
  }

  it("leaves the tier alone while 9PSB reports Pending", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Pending");
    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
  });

  /*
   * The regression that matters most. The webhook body claims success and
   * `data.status` says "Successful", but the upgrade is Pending. Both of those
   * previously produced an approval.
   */
  it("does NOT grant Tier 2 when only the envelope says Successful", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Successful");
    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
    expect(u.identityStatus).not.toBe("VERIFIED");
  });

  it("grants Tier 2 only when 9PSB reports Completed", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");
    const u = await row();
    expect(u.kycTier).toBe(2);
    expect(u.ninVerified).toBe(true);
    expect(u.identityStatus).toBe("VERIFIED");
    expect(u.kycRejectionReason).toBeNull();
  });

  it("records a decline without granting the tier", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_DECLINED, "Declined");
    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
    expect(u.identityStatus).toBe("FAILED");
    expect(u.kycRejectionReason).toBeTruthy();
  });

  it("cannot demote a customer who already reached Tier 3", async () => {
    // Webhooks arrive late and out of order; a delayed Tier 2 approval must not
    // undo a completed Tier 3 review. That is what GREATEST() is for.
    await reset(3);
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");
    expect((await row()).kycTier).toBe(3);
  });

  it("is idempotent — a replayed approval does not double-apply", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");
    expect((await row()).kycTier).toBe(2);
  });

  /**
   * Transfer limits and feature eligibility are derived from `kycTier`, so proving
   * the tier moves only on approval proves the limits move only on approval. This
   * asserts the derivation explicitly, because "tier changed" and "the customer can
   * now move more money" are different claims.
   */
  it("raises the transfer limit and card eligibility only after approval", async () => {
    const { TIER_LIMITS } = await import("../limits.js");

    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Pending");
    const pending = await row();

    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");
    const approved = await row();

    expect(pending.kycTier).toBe(1);
    expect(approved.kycTier).toBe(2);

    const before = (TIER_LIMITS as any)[pending.kycTier];
    const after = (TIER_LIMITS as any)[approved.kycTier];
    // Tier 1 → 2 is ₦50,000 → ₦100,000 per transfer, and the cap 300k → 500k.
    expect(after.perTransaction).toBeGreaterThan(before.perTransaction);
    expect(after.daily).toBeGreaterThan(before.daily);
    expect(after.balanceCap).toBeGreaterThan(before.balanceCap);

    // A virtual card requires Tier 2; Tier 1 must not qualify.
    expect(pending.kycTier).toBeLessThan(2);
    expect(approved.kycTier).toBeGreaterThanOrEqual(2);
  });
});
