import { beforeAll, describe, expect, it, vi } from "vitest";

const ENABLED = process.env.TIER2_LIFECYCLE_DB === "1";

const ACCOUNT = "1100090121";
const USER_ID = "tier2-user-0000-0000-0000-00000001";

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

  async function reset(tier = 1): Promise<void> {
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
      provider: VIRTUAL_ACCOUNT_PROVIDER_PSB,
    });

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

  async function deliverUpgradeWebhook(
    statusResponse: unknown,
    bodyStatus = "Pending",
    bodyMessage = "upgrade notification",
  ) {
    stub.statusResponse = statusResponse;
    {
      const credentials = Buffer.from(
        `${process.env.PSB_WEBHOOK_USERNAME}:${process.env.PSB_WEBHOOK_PASSWORD}`,
      ).toString("base64");

      const req: any = {
        headers: { authorization: `Basic ${credentials}` },
        query: { event: "account-upgrade" },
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

  const TERMINAL = ["processed", "skipped", "failed"];
  const RECEIPT_PREFIX = "receipt_";

  async function settled(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let snapshot: string[] = [];
    while (Date.now() < deadline) {
      // Processing rows only. Since the pipeline began writing a pre-auth RECEIPT row
      // (`receipt_<ref>`, status auth_ok / rejected_bad_auth) before authenticating, waiting for
      // every row to be terminal could never succeed: a receipt records authentication, not
      // processing, and stays auth_ok by design.
      const rows = await db
        .select({ status: webhookLogs.status, ref: webhookLogs.eventRef })
        .from(webhookLogs);
      snapshot = rows
        .filter((r: any) => !String(r.ref).startsWith(RECEIPT_PREFIX))
        .map((r: any) => String(r.status));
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
    expect(events[0].severity).toBe("high");
    expect(events[0].userId).toBe(USER_ID);
    expect(events[0].details).toContain("Approved Successfully");
    expect(events[0].details).toContain(ACCOUNT);
  });

  it("grants the tier 9PSB names in the approval message", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tier3");
    const u = await row();
    expect(u.kycTier).toBe(3);
    expect(u.identityStatus).toBe("VERIFIED");
  });

  it("falls back to Tier 2 when the message does not name a tier", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tierX");
    expect((await row()).kycTier).toBe(2);
  });

  it("refuses to strand a Completed webhook that upgrade_status still calls Pending", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Completed", "Account upgraded to tier2");

    const u = await row();
    expect(u.kycTier).toBe(1);
    expect(u.ninVerified).toBe(false);
    expect(u.identityStatus).not.toBe("VERIFIED");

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
    expect(events[0].userId).toBe(USER_ID);

    // The processing row, not the pre-auth receipt written alongside it. Both are asserted: the
    // receipt says the delivery authenticated, the processing row that it was released.
    const logs = await db
      .select({ status: webhookLogs.status, eventRef: webhookLogs.eventRef })
      .from(webhookLogs);
    const receipt = logs.find((l: any) => String(l.eventRef).startsWith(RECEIPT_PREFIX));
    const log = logs.find((l: any) => !String(l.eventRef).startsWith(RECEIPT_PREFIX));
    expect(logs).toHaveLength(2);
    expect(receipt?.status).toBe("auth_ok");
    expect(log.status).toBe("failed");
    expect(log.eventRef).toContain("released:");
  });

  it("promotes normally once 9PSB's status API agrees on the retry", async () => {
    await reset();
    await deliverUpgradeWebhook(STATUS_PENDING, "Completed", "Account upgraded to tier2");
    expect((await row()).kycTier).toBe(1);

    await deliverUpgradeWebhook(STATUS_COMPLETED, "Completed", "Account upgraded to tier2");
    expect((await row()).kycTier).toBe(2);
  });

  it("cannot demote a customer who already reached Tier 3", async () => {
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

  it("still refuses to attribute a LEGACY account — the production scope is intact", async () => {
    await reset();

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
      provider: "legacy",
    });

    expect(await storage.resolveAccountOwner(LEGACY_ACCOUNT)).toBeNull();
    expect(await storage.resolveAccountOwner(ACCOUNT)).toBe(USER_ID);
  });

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
    expect(after.perTransaction).toBeGreaterThan(before.perTransaction);
    expect(after.daily).toBeGreaterThan(before.daily);
    expect(after.balanceCap).toBeGreaterThan(before.balanceCap);

    expect(pending.kycTier).toBeLessThan(2);
    expect(approved.kycTier).toBeGreaterThanOrEqual(2);
  });
});
