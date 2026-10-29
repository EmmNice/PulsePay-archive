import fs from "fs";
import path from "path";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

let verifyPayload: any;

vi.mock("../flutterwave", () => ({
  flutterwaveEnabled: true,
  verifyWebhookSignature: () => true,
  verifyTransactionById: async () => verifyPayload,
  verifyTransactionByReference: async () => verifyPayload,
  parseWebhookEvent: (body: any) => ({
    event: body?.event,
    providerTxId: body?.data?.id ? String(body.data.id) : undefined,
    txRef: body?.data?.tx_ref,
    amount: body?.data?.amount ? String(body.data.amount) : undefined,
    currency: body?.data?.currency,
  }),
}));

const { FlutterwaveInboundWebhook } = await import("../webhooks/FlutterwaveInboundWebhook.js");

describe("Flutterwave card funding — attacker-chosen beneficiary", () => {
  const provider = new FlutterwaveInboundWebhook();

  beforeEach(() => {
    verifyPayload = {
      providerTxId: "9001",
      txRef: "PP-CARD-legit",
      status: "SUCCESSFUL",
      rawStatus: "successful",
      amount: "5000",
      currency: "NGN",
      meta: { userId: "the-real-owner" },
      raw: {},
    };
  });

  it("reports the beneficiary the PROVIDER holds, not the one in the webhook body", async () => {
    const evt = provider.parse({
      headers: {},
      body: {
        event: "charge.completed",
        data: { id: 9001, tx_ref: "PP-CARD-legit", amount: "5000", currency: "NGN", meta: { userId: "attacker-chosen" } },
      },
      rawBody: undefined,
      query: {},
    });

    const confirmation = await provider.confirm(evt);
    expect(confirmation.confirmed).toBe(true);
    expect(confirmation.beneficiaryUserId).toBe("the-real-owner");
    expect(confirmation.beneficiaryUserId).not.toBe("attacker-chosen");
  });

  it("refuses when the body pairs one transaction's id with another's reference", async () => {
    const evt = provider.parse({
      headers: {},
      body: {
        event: "charge.completed",
        data: { id: 9001, tx_ref: "PP-CARD-someone-elses", amount: "5000", currency: "NGN" },
      },
      rawBody: undefined,
      query: {},
    });

    const confirmation = await provider.confirm(evt);
    expect(confirmation.confirmed).toBe(false);
    expect(confirmation.message).toMatch(/tx_ref mismatch/);
  });

  it("does not confirm a non-NGN charge", async () => {
    verifyPayload = { ...verifyPayload, currency: "USD" };
    const evt = provider.parse({
      headers: {},
      body: { event: "charge.completed", data: { id: 9001, tx_ref: "PP-CARD-legit", amount: "5000", currency: "USD" } },
      rawBody: undefined,
      query: {},
    });
    const confirmation = await provider.confirm(evt);
    expect(confirmation.confirmed).toBe(false);
  });

  it("refuses to attribute a credit from the webhook body at all", () => {
    const handler = read("webhooks/handleInboundWebhook.ts");
    expect(handler).not.toMatch(/const meta = \(evt\.raw as any\)\?\.data\?\.meta \?\? \{\};/);
    expect(handler).toContain("confirmation?.beneficiaryUserId");
  });
});

describe("9PSB corporate-account webhook", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));

  it("authenticates before touching the database", () => {
    const branchIdx = routes.indexOf('String(req.query?.event ?? "") === "corporate-account"');
    expect(branchIdx).toBeGreaterThan(0);

    const authIdx = routes.indexOf("verifyPsbWebhookBasicAuth(Array.isArray(psbAuthHeader)", branchIdx);
    const writeIdx = routes.indexOf("db.update(businessVerifications)", branchIdx);
    expect(authIdx).toBeGreaterThan(branchIdx);
    expect(authIdx).toBeLessThan(writeIdx);
  });
});

describe("card-issuer webhook", () => {
  const handler = read("webhooks/swervWebhook.ts");

  it("records a rejected signature as a security event, not just a console line", () => {
    const rejectIdx = handler.indexOf("[Swerv Webhook] rejected:");
    expect(rejectIdx, "the rejection branch could not be found").toBeGreaterThan(0);

    const window = handler.slice(rejectIdx, rejectIdx + 1400);
    expect(window).toContain("logSecurityEvent(");
    expect(window).toContain('endpoint: "/api/webhooks/swerv"');
    expect(window).toContain('"webhook_signature_fail"');
  });

  it("distinguishes a probe from an unset secret, so alerts stay readable", () => {
    const rejectIdx = handler.indexOf("[Swerv Webhook] rejected:");
    const window = handler.slice(rejectIdx, rejectIdx + 1400);
    expect(window).toContain('"webhook_secret_missing"');
    expect(window).toContain('auth.code === "NOT_CONFIGURED"');
  });

  it("gives every event kind a dedupe identity, not just the ones that move money", () => {
    const events = read("payment/adapters/swerv/webhookEvents.ts");

    for (const kind of ["card.created", "card.terminated", "card.freezed", "card.unfreezed"]) {
      expect(events, `${kind} must have a dedupe identity`).toContain(`case "${kind}":`);
    }
    expect(events).toContain('return ["state", event, id, str(data.status), str(data.updated_at)].join("|");');

    expect(events).toContain('return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");');
  });

  it("keeps money events on a stricter identity that includes the amount", () => {
    const events = read("payment/adapters/swerv/webhookEvents.ts");
    const at = events.indexOf('case "card.transaction"');
    expect(at, "the money-event branch could not be found").toBeGreaterThan(-1);

    const branch = events.slice(at, at + 1200);
    expect(branch).toMatch(/amount/);
  });

  it("namespaces the dedupe key by issuer, so keys cannot collide across providers", () => {
    const events = read("payment/adapters/swerv/webhookEvents.ts");
    expect(events).toContain("return `swerv:${event}:${digest.slice(0, 40)}`;");
  });
});

const { webhookIpAllowlist } = await import("../security.js");

function fakeReqRes(opts: { ip?: string; xff?: string }) {
  let statusCode = 0;
  let nexted = false;
  const req: any = {
    ip: opts.ip,
    headers: opts.xff ? { "x-forwarded-for": opts.xff } : {},
  };
  const res: any = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json() {
      return res;
    },
  };
  return { req, res, next: () => { nexted = true; }, get status() { return statusCode; }, get nexted() { return nexted; } };
}

describe("webhook IP allowlist", () => {
  it("is a no-op when not enabled", () => {
    delete process.env.WEBHOOK_IP_ALLOWLIST_ENABLED;
    const h = fakeReqRes({ ip: "9.9.9.9" });
    webhookIpAllowlist(h.req, h.res, h.next);
    expect(h.nexted).toBe(true);
  });

  it("fails closed when enabled with an empty list", () => {
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "";
    const h = fakeReqRes({ ip: "1.2.3.4" });
    webhookIpAllowlist(h.req, h.res, h.next);
    expect(h.nexted).toBe(false);
    expect(h.status).toBe(503);
  });

  it("cannot be bypassed with a spoofed X-Forwarded-For", () => {
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "203.0.113.7";
    const h = fakeReqRes({ ip: "198.51.100.99", xff: "203.0.113.7, 198.51.100.99" });
    webhookIpAllowlist(h.req, h.res, h.next);
    expect(h.nexted).toBe(false);
    expect(h.status).toBe(403);
  });

  it("admits a genuinely allowlisted caller", () => {
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "203.0.113.7";
    const h = fakeReqRes({ ip: "203.0.113.7" });
    webhookIpAllowlist(h.req, h.res, h.next);
    expect(h.nexted).toBe(true);
  });

  it("no longer reads the forwarded header directly", () => {
    expect(read("security.ts")).not.toContain('forwardedFor?.split(",")[0]?.trim() ?? req.ip');
  });
});

describe("transaction terminal states", () => {
  it("treats refunded and processing as immutable", async () => {
    const { TERMINAL_TX_STATUSES } = await import("../tx-guard.js");
    expect(TERMINAL_TX_STATUSES.has("completed")).toBe(true);
    expect(TERMINAL_TX_STATUSES.has("failed")).toBe(true);
    expect(TERMINAL_TX_STATUSES.has("refunded")).toBe(true);
    expect(TERMINAL_TX_STATUSES.has("processing")).toBe(true);
    expect(TERMINAL_TX_STATUSES.has("pending")).toBe(false);
  });
});

describe("wallet mutation surface", () => {
  const storage = read("storage.ts");

  it("no longer exposes an unlocked, unledgered balance setter", () => {
    expect(storage).not.toMatch(/^\s*async updateBalance\(/m);
    expect(storage).not.toMatch(/^\s*updateBalance\(walletId: number/m);
  });

  it("guards bank transfer status transitions in SQL", () => {
    expect(storage).toContain('.where(and(eq(bankTransfers.id, id), eq(bankTransfers.status, "pending")))');
    expect(storage).toMatch(/cannot be changed to/);
  });

  it("can enforce daily limits inside the debit transaction", () => {
    expect(storage).toContain("if (opts?.enforceLimitsForUserId) {");
    expect(storage).toContain("await assertSpendWithinLimits(tx, {");
  });
});

describe("external transfer ledger row", () => {
  const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));

  it("is written inside the same transaction as the debit", () => {
    const txStart = routes.indexOf("const transfer = await db.transaction(async (tx) => {");
    const ledgerInsert = routes.indexOf("const [ledgerRow] = await tx.insert(transactions).values({", txStart);
    const txEnd = routes.indexOf("return t;\n  });", txStart);
    expect(ledgerInsert).toBeGreaterThan(txStart);
    expect(ledgerInsert).toBeLessThan(txEnd);
  });

  it("settles that row rather than inserting a second one afterwards", () => {
    expect(routes).toContain("if (ledgerTxId !== null) {");
    expect(routes).not.toContain('type: "bank_transfer",\n        status: settled,');
  });

  it("enforces limits at every wallet-debit call site", () => {
    const sites = routes.match(/enforceLimitsForUserId: userId/g) ?? [];
    expect(sites.length).toBe(3);
    // Airtime and data debit through the cashback engine, which passes the buyer's id through.
    const engine = read("cashback/engine.ts");
    expect(routes.match(/cashbackEngine\.chargeBillPurchase\(storage, \{\s*userId,/g) ?? []).toHaveLength(2);
    expect(engine).toContain("enforceLimitsForUserId: input.userId");
  });

  it("maps a limit breach to 400, not an opaque 500", () => {
    expect(routes).toContain("const respondToDebitFailure =");
    expect(routes).not.toMatch(/const status = err\.message\?\.startsWith\("Insufficient"\)/);
  });
});

describe("session lifecycle", () => {
  it("revokes other sessions when the transaction PIN changes", () => {
    const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));
    const pinSetIdx = routes.indexOf('app.post("/api/user/pin/set"');
    const window = routes.slice(pinSetIdx, routes.indexOf("\n  app.", pinSetIdx + 10));
    expect(window).toContain("applyTransferHold(");
    expect(window).toContain("TRANSFER_HOLD_REASON.PIN_CHANGED");
    expect(window).toContain("currentSid:");
  });

  it("actually mounts the idle-session check", () => {
    const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));
    expect(routes).toContain("app.use(inactivityCheck);");
    expect(read("app.ts")).not.toContain("inactivityCheck");
  });

  it("uses an idle window shorter than the cookie lifetime", () => {
    const src = read("security.ts");
    expect(src).toContain("const USER_INACTIVITY_MS = 24 * 60 * 60 * 1000;");
    expect(src).not.toContain("7 * 24 * 60 * 60 * 1000; // 7 days — app-lock handles security");
  });
});
