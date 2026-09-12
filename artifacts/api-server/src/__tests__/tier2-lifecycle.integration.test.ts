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
 * The sandbox never approves an upgrade at all: 9PSB begins reviewing when we go
 * live, so the real submitted upgrade reports Pending indefinitely. The provider's
 * approval is therefore unverifiable before go-live — not queued, not slow — which
 * is exactly why these outcome branches are pinned here instead. What is verified is
 * that OUR system reacts correctly to each outcome 9PSB documents.
 * See docs/9psb-tier2-lifecycle.md for what remains open and the go-live checklist.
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
let securityEvents: any;
let eq: any;
let inArray: any;
let handleInboundWebhook: any;
let PsbInboundWebhook: any;
let storage: any;
let VIRTUAL_ACCOUNT_PROVIDER_PSB: string;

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
    ({ users, virtualAccounts, webhookLogs, securityEvents, VIRTUAL_ACCOUNT_PROVIDER_PSB } =
      await import("@workspace/db"));
    ({ storage } = await import("../storage.js"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    ({ handleInboundWebhook } = await import("../webhooks/handleInboundWebhook.js"));
    ({ PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook.js"));
  });

  /** Fresh customer at Tier 1 with a provisioned account, as after BVN verification. */
  async function reset(tier = 1): Promise<void> {
    // `security_events.user_id` carries no FK, so it is not reached by CASCADE and
    // has to be truncated explicitly or the anomaly test sees a previous run's rows.
    await db.execute(
      sql`TRUNCATE TABLE webhook_logs, virtual_accounts, security_events, users CASCADE`,
    );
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
      /*
       * ── THE FIELD WHOSE ABSENCE BROKE NINE OF THESE TWELVE TESTS ──────────────
       *
       * `virtual_accounts.provider` is `NOT NULL DEFAULT 'legacy'`, and every attribution
       * in the webhook pipeline resolves through `storage.describeAccountOwner`, which
       * scopes its lookup to `provider = 'psb'`. That scoping is CORRECT and must not be
       * relaxed to make a test pass: a legacy Monnify collection account was shared
       * across customers by design, so such a number can never identify one person, and
       * money arriving against it has to go to manual reconciliation rather than to
       * whichever customer still carries the row.
       *
       * Omitting the field here therefore seeded a `legacy` account, `userIdForAccount`
       * correctly refused to resolve it, and every upgrade logged
       * "Upgrade for unknown account 1100090121" and changed no KYC state. Nine tests
       * failed with `expected 1 to be 2` — nine different symptoms of one stale fixture.
       *
       * The constant is used rather than the literal "psb" so the fixture cannot drift
       * from the value production compares against.
       */
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
    });

    /*
     * Prove the fixture is actually usable by the code under test, before any test runs.
     *
     * This is the guard that was missing. The suite is gated behind TIER2_LIFECYCLE_DB
     * and is not in CI, so the fixture rotted silently and the failure surfaced only as
     * nine unrelated-looking tier assertions. Asserting the seed here means a future
     * drift fails once, immediately, and says exactly what is wrong — rather than
     * scattering `expected 1 to be 2` across the file.
     */
    const resolved = await storage.resolveAccountOwner(ACCOUNT);
    if (resolved !== USER_ID) {
      throw new Error(
        `Fixture is unusable: account ${ACCOUNT} resolves to ${resolved ?? "nobody"}, not ` +
          `${USER_ID}. The webhook pipeline attributes through storage.describeAccountOwner, ` +
          "which requires an ACTIVE virtual_accounts row with provider='psb'. Fix the seed — " +
          "do NOT widen the production lookup.",
      );
    }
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
  async function deliverUpgradeWebhook(
    statusResponse: unknown,
    bodyStatus = "Pending",
    bodyMessage = "upgrade notification",
  ) {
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
          message: bodyMessage,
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
   *
   * ## Why it waits for EVERY row to be terminal
   *
   * This originally returned as soon as ONE terminal row existed. Correct for a single
   * delivery, quietly wrong for two: on the second webhook a terminal row from the
   * first is already present, so it returned immediately and the assertion read the
   * database mid-flight. The idempotency test never noticed, because its expected value
   * was already true after the first delivery — the bug only surfaced once a test needed
   * the SECOND delivery to change something.
   *
   * Counting deliveries instead does not work either: a duplicate is detected BY the
   * receipt-log insert failing on UNIQUE(provider, event_ref), so a deduped delivery
   * adds no row at all and any expected count over-counts.
   *
   * "At least one row, and every row terminal" is true in all three cases — first
   * delivery, a delivery that adds a row, and a duplicate that adds none. The row for
   * the current delivery is written before the ack, so it is always visible here and
   * cannot be missed by checking too early.
   */
  const TERMINAL = ["processed", "skipped", "failed"];

  async function settled(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let snapshot: string[] = [];
    while (Date.now() < deadline) {
      const rows = await db.select({ status: webhookLogs.status }).from(webhookLogs);
      snapshot = rows.map((r: any) => String(r.status));
      if (snapshot.length > 0 && snapshot.every((s) => TERMINAL.includes(s))) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `webhook processing did not settle — log statuses: ${JSON.stringify(snapshot)}`,
    );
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

  /**
   * The failure mode that can only ever appear in production.
   *
   * Approval cannot be exercised in the sandbox — 9PSB only reviews upgrades once
   * we are live — so the first real execution of the approval branch will be against
   * real customers. If the wording is not an exact match for one we accept, the safe
   * behaviour (change nothing) means every approved customer silently stays on Tier
   * 1 after passing verification, and their own view of it reads "still reviewing".
   *
   * "Approved Successfully" is the wording used here on purpose: the match is on the
   * whole uppercased string, so a status that *contains* an accepted word still
   * misses. That is the realistic drift, not some exotic value.
   *
   * So the assertion is not only "nothing changed" — it is that the anomaly left a
   * durable, attributable record. Without it this branch is a silent stuck-customer
   * bug with a console warning as its only trace.
   */
  it("records and alerts on an approval spelling it does not recognise", async () => {
    await reset();
    await deliverUpgradeWebhook(
      {
        status: "SUCCESS",
        message: "Status request successful",
        data: { message: "Approved Successfully", status: "Successful" },
      },
      "Approved Successfully",
    );

    // Unchanged in both directions: not promoted, and NOT recorded as a decline.
    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
    expect(u.identityStatus).not.toBe("VERIFIED");
    expect(u.identityStatus).not.toBe("FAILED");
    expect(u.kycRejectionReason).toBeNull();

    const events = await db
      .select({
        type: securityEvents.type,
        severity: securityEvents.severity,
        userId: securityEvents.userId,
        details: securityEvents.details,
      })
      .from(securityEvents)
      .where(eq(securityEvents.type, "kyc_upgrade_status_unrecognised"));

    expect(events).toHaveLength(1);
    // "high" is what makes logSecurityEvent alert rather than only persist.
    expect(events[0].severity).toBe("high");
    // Attributable to the customer who is stuck, not just to an account number.
    expect(events[0].userId).toBe(USER_ID);
    // The exact provider wording must survive into the record, or whoever reads
    // the alert cannot add the spelling without reproducing the webhook.
    expect(events[0].details).toContain("Approved Successfully");
    expect(events[0].details).toContain(ACCOUNT);
  });

  /*
   * 9PSB's confirmed approval body states the tier in prose:
   *   { accountNumber, status: "Completed", message: "Account upgraded to tierX" }
   * The grant used to be hardcoded to 2, so an approved Tier 3 review would have been
   * written down as Tier 2 — capping a customer who passed the harder check, using the
   * same endpoint that 9PSB's own sample calls with `"tier": "3"`.
   */
  it("grants the tier 9PSB names in the approval message", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tier3");
    const u = await row();
    expect(u.kycTier).toBe(3);
    expect(u.identityStatus).toBe("VERIFIED");
  });

  it("falls back to Tier 2 when the message does not name a tier", async () => {
    await reset();
    // Their integration note's literal placeholder. Not a real tier, so it must not be
    // read as one — and the documented default for this endpoint applies instead.
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tierX");
    expect((await row()).kycTier).toBe(2);
  });

  /**
   * The stranding risk their webhook contract introduces.
   *
   * 9PSB send one notification per outcome. `confirm()` re-checks `upgrade_status`
   * server-to-server and treats it as authoritative, which is the control that stopped
   * Tier 2 being granted on an unreviewed upgrade. But if their status API lags behind
   * their own notification, the conservative reading silently discards a real approval,
   * nothing polls on a schedule, and the customer's screen still reads "reviewing".
   *
   * So: no tier granted (the control holds), and the delivery is recorded as FAILED
   * with an alerting security event, which both surfaces it and releases the
   * idempotency key so 9PSB's retry can succeed once their API catches up.
   */
  it("refuses to strand a Completed webhook that upgrade_status still calls Pending", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Completed", "Account upgraded to tier2");

    // The control holds: nothing granted off an unverified body.
    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
    expect(u.identityStatus).not.toBe("VERIFIED");

    // But it is emphatically not recorded as handled.
    const events = await db
      .select({
        severity: securityEvents.severity,
        details: securityEvents.details,
        userId: securityEvents.userId,
      })
      .from(securityEvents)
      .where(eq(securityEvents.type, "kyc_upgrade_status_disagreement"));
    expect(events).toHaveLength(1);
    expect(events[0].severity).toBe("high");
    expect(events[0].details).toContain("Completed");
    expect(events[0].details).toContain("Pending");
    expect(events[0].details).toContain(ACCOUNT);
    // Attributable, so whoever reads the alert does not have to look the customer up.
    expect(events[0].userId).toBe(USER_ID);

    // FAILED, and the event ref released so a retry is not deduped away.
    const [log] = await db
      .select({ status: webhookLogs.status, eventRef: webhookLogs.eventRef })
      .from(webhookLogs);
    expect(log.status).toBe("failed");
    expect(log.eventRef).toContain("released:");
  });

  it("promotes normally once 9PSB's status API agrees on the retry", async () => {
    // The recovery path the released idempotency key exists for.
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Completed", "Account upgraded to tier2");
    expect((await row()).kycTier).toBe(1);

    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tier2");
    expect((await row()).kycTier).toBe(2);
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
   * The other half of the fixture fix, and the more important half.
   *
   * Nine tests in this file failed because the seed omitted `provider`, so the row
   * defaulted to `legacy` and `storage.describeAccountOwner` — correctly — refused to
   * attribute it. The tempting "fix" is to widen that lookup, and it would be a serious
   * regression: a legacy Monnify collection account was shared across customers by
   * design, so such a number identifies nobody, and an upgrade or a credit arriving
   * against one must go to manual reconciliation rather than to whichever customer still
   * carries the row.
   *
   * So this asserts the refusal still happens. It is what stops a future run of the same
   * confusion from being resolved the wrong way: if somebody relaxes the provider scope
   * to make a fixture pass, this test fails and says why.
   */
  it("still refuses to attribute a LEGACY account — the production scope is intact", async () => {
    await reset();

    /*
     * A SECOND customer holds the legacy row, because `virtual_accounts_active_user_idx`
     * is a unique index on `user_id` over active rows — one active virtual account per
     * customer, enforced by the database. Attaching both to USER_ID fails with a
     * duplicate-key violation, which is the schema being right rather than an obstacle:
     * a customer with two active accounts would make "which number is theirs" ambiguous
     * in exactly the way this file is about.
     */
    const LEGACY_USER = "tier2-user-0000-0000-0000-00000002";
    const LEGACY_ACCOUNT = "9098115792";
    await db.insert(users).values({
      id: LEGACY_USER,
      email: "legacy@example.com",
      firstName: "Musa",
      lastName: "Bello",
      kycTier: 1,
      bvnVerified: true,
    });
    await db.insert(virtualAccounts).values({
      userId: LEGACY_USER,
      accountReference: `ref-legacy-${LEGACY_USER}`,
      accountNumber: LEGACY_ACCOUNT,
      accountName: "PULSEPAY/MUSA BELLO",
      bankName: "Wema",
      // The column default, stated explicitly because it is the point of the test.
      provider: "legacy",
    });

    // Active, unambiguous, and owned — refused purely because of the provider scope.
    expect(await storage.resolveAccountOwner(LEGACY_ACCOUNT)).toBeNull();
    // The psb row alongside it still resolves, so this is scoping and not breakage.
    expect(await storage.resolveAccountOwner(ACCOUNT)).toBe(USER_ID);
  });

  /**
   * An upgrade webhook naming a legacy account must change no KYC state.
   *
   * The unattributable path is what the refusal above feeds into, and this is the
   * consequence that matters: no tier is granted to a customer we cannot identify from
   * the number, even when a row happens to point at one.
   */
  it("grants no tier for an upgrade against an unattributable account", async () => {
    await reset();
    await db
      .update(virtualAccounts)
      .set({ provider: "legacy" })
      .where(eq(virtualAccounts.accountNumber, ACCOUNT));

    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed");

    const after = await row();
    expect(after.kycTier).toBe(1);
    expect(after.ninVerified).toBe(false);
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
