/**
 * Webhook forgery and ledger integrity.
 *
 * The threat model for the first half is an attacker who has the endpoint URLs
 * and, in the worst case, one static provider credential. The threat model for the
 * second half is a process that dies at the worst possible moment.
 */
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

// ───────────────────────────────────────────────────────────────────────────────
// 1. Card funding: the beneficiary must come from the provider, not the payload.
// ───────────────────────────────────────────────────────────────────────────────

/** What the stubbed Flutterwave verify endpoint returns. */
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
    // The webhook body claims the money belongs to `attacker-chosen`. Flutterwave
    // says the charge's metadata names `the-real-owner`. Flutterwave wins.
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
    // Pointing a real successful transaction at a reference of your choosing was
    // previously accepted: the id decided what got verified, the ref decided what
    // got deduped and attributed.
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
    // The resolver must not read `evt.raw.data.meta.userId` as a fallback: an
    // unattributable event has to be released for reconciliation instead.
    const handler = read("webhooks/handleInboundWebhook.ts");
    expect(handler).not.toMatch(/const meta = \(evt\.raw as any\)\?\.data\?\.meta \?\? \{\};/);
    expect(handler).toContain("confirmation?.beneficiaryUserId");
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 2. The unauthenticated webhook branch.
// ───────────────────────────────────────────────────────────────────────────────

describe("9PSB corporate-account webhook", () => {
  const routes = read("routes/routes.ts");

  it("authenticates before touching the database", () => {
    // This branch is handled ahead of the money pipeline and so skipped the
    // pipeline's authenticate() entirely: any caller could post a TIN, overwrite a
    // business application's provider status and review note, and trigger an email
    // to that customer. It also answered differently for a known TIN than an
    // unknown one, making it an oracle for which companies had applied.
    const branchIdx = routes.indexOf('String(req.query?.event ?? "") === "corporate-account"');
    expect(branchIdx).toBeGreaterThan(0);

    const authIdx = routes.indexOf("verifyPsbWebhookBasicAuth(Array.isArray(psbAuthHeader)", branchIdx);
    const writeIdx = routes.indexOf("db.update(businessVerifications)", branchIdx);
    expect(authIdx).toBeGreaterThan(branchIdx);
    expect(authIdx).toBeLessThan(writeIdx);
  });
});

/**
 * The card-issuer webhook.
 *
 * ## Why this describe block was rewritten rather than deleted
 *
 * It pinned two properties of the previous card issuer's webhook handler, which was deleted with
 * that issuer on 2026-09-07:
 *
 *   1. A rejected signature is a SECURITY EVENT, not a console line. Every other webhook did
 *      this; that one did not, so somebody probing the card provider's endpoint was invisible to
 *      `security_events`, to the admin failure diagnostics and to the critical-alert path, while
 *      the identical probe against 9PSB paged someone.
 *   2. NON-MONEY events are replay-protected. That issuer signed the body with no timestamp and
 *      no nonce, and only card DEBITS were deduped — so a captured `customer.kyc.approved` was
 *      replayable forever, restoring a tier compliance had revoked, and a captured
 *      `card.activated` would un-freeze a card an admin had frozen for fraud.
 *
 * Neither lesson belonged to that vendor. Both are now asserted against the surviving card
 * webhook, because a property pinned only against deleted code is a property nothing enforces.
 */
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
    /*
     * Not in the original suite, and it belongs here: filing a missing secret as a signature
     * failure is what exhausted a month's email quota, at which point NOTHING gets through
     * including the alerts that matter. An alerting channel that has been shouted down is
     * indistinguishable from one that is switched off.
     */
    const rejectIdx = handler.indexOf("[Swerv Webhook] rejected:");
    const window = handler.slice(rejectIdx, rejectIdx + 1400);
    expect(window).toContain('"webhook_secret_missing"');
    expect(window).toContain('auth.code === "NOT_CONFIGURED"');
  });

  it("gives every event kind a dedupe identity, not just the ones that move money", () => {
    /*
     * The replacement for "deduplicates the non-money events". State-change events —
     * created/terminated/freezed/unfreezed — each derive an identity, and the fallback branch
     * gives an UNKNOWN event one too rather than leaving it undeduped. That last clause is the
     * one that matters: a new event type the issuer adds must not arrive replayable by default.
     */
    const events = read("payment/adapters/swerv/webhookEvents.ts");

    for (const kind of ["card.created", "card.terminated", "card.freezed", "card.unfreezed"]) {
      expect(events, `${kind} must have a dedupe identity`).toContain(`case "${kind}":`);
    }
    expect(events).toContain('return ["state", event, id, str(data.status), str(data.updated_at)].join("|");');

    // The default branch: an unrecognised event still dedupes on whatever identity it exposes.
    expect(events).toContain('return ["generic", event, id, str(data.status), str(data.updated_at)].join("|");');
  });

  it("keeps money events on a stricter identity that includes the amount", () => {
    // A second purchase at the same merchant for a different amount is a different event, and
    // must not be swallowed as a redelivery of the first.
    const events = read("payment/adapters/swerv/webhookEvents.ts");
    const at = events.indexOf('case "card.transaction"');
    expect(at, "the money-event branch could not be found").toBeGreaterThan(-1);

    const branch = events.slice(at, at + 1200);
    expect(branch).toMatch(/amount/);
  });

  it("namespaces the dedupe key by issuer, so keys cannot collide across providers", () => {
    // `card_webhook_events` is shared. An unnamespaced key from a new issuer could match a row
    // written by another and be discarded as a duplicate of an unrelated event.
    const events = read("payment/adapters/swerv/webhookEvents.ts");
    expect(events).toContain("return `swerv:${event}:${digest.slice(0, 40)}`;");
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 3. The IP allowlist trusted a client-supplied header.
// ───────────────────────────────────────────────────────────────────────────────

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
    // The check read the LEFT-MOST XFF entry, which is whatever the client sent —
    // a proxy appends rather than replaces. Putting an allowlisted provider IP in
    // the header walked straight through.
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

// ───────────────────────────────────────────────────────────────────────────────
// 4. Ledger integrity.
// ───────────────────────────────────────────────────────────────────────────────

describe("transaction terminal states", () => {
  it("treats refunded and processing as immutable", async () => {
    const { TERMINAL_TX_STATUSES } = await import("../tx-guard.js");
    // `refunded` was absent, so an admin could push a refunded bill transaction
    // back to pending or completed — misstating the ledger and making the row
    // eligible to be handled a second time.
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
    // `updateBalance` changed a balance with no transaction, no row lock and no
    // ledger row, and its overdraft guard omitted the ::numeric cast every other
    // balance predicate uses. Nothing called it — but an unused, unsafe,
    // plausible-looking helper on the storage interface is an invitation.
    expect(storage).not.toMatch(/^\s*async updateBalance\(/m);
    expect(storage).not.toMatch(/^\s*updateBalance\(walletId: number/m);
  });

  it("guards bank transfer status transitions in SQL", () => {
    // Was an unguarded `SET status = $1`: any status to any status, including
    // walking a completed payout back to pending. bank_transfers.status is free
    // text with no CHECK constraint, so the database would not have objected.
    expect(storage).toContain('.where(and(eq(bankTransfers.id, id), eq(bankTransfers.status, "pending")))');
    expect(storage).toMatch(/cannot be changed to/);
  });

  it("can enforce daily limits inside the debit transaction", () => {
    // Bills relied only on the middleware pre-flight, which commits nothing, so N
    // parallel airtime purchases all read the same "spent so far" and all passed.
    expect(storage).toContain("if (opts?.enforceLimitsForUserId) {");
    expect(storage).toContain("await assertSpendWithinLimits(tx, {");
  });
});

describe("external transfer ledger row", () => {
  const routes = read("routes/routes.ts");

  it("is written inside the same transaction as the debit", () => {
    // It used to be inserted after the commit, once the provider had answered, so
    // a crash in between left a debited wallet with no `transactions` row at all —
    // no statement line, and a debit missing from the SUM that enforces the daily
    // limit.
    const txStart = routes.indexOf("const transfer = await db.transaction(async (tx) => {");
    const ledgerInsert = routes.indexOf("const [ledgerRow] = await tx.insert(transactions).values({", txStart);
    const txEnd = routes.indexOf("return t;\n      });", txStart);
    expect(ledgerInsert).toBeGreaterThan(txStart);
    expect(ledgerInsert).toBeLessThan(txEnd);
  });

  it("settles that row rather than inserting a second one afterwards", () => {
    expect(routes).toContain("if (ledgerTxId !== null) {");
    expect(routes).not.toContain('type: "bank_transfer",\n        status: settled,');
  });

  it("enforces limits at every wallet-debit call site", () => {
    /*
     * Was six. Now five, and the reduction is the point: the naira and dollar card-funding
     * branches were unified into one currency-aware path, so what used to be two guarded debits
     * is one guarded debit serving both currencies. Nothing lost a guard — two call sites became
     * one.
     *
     * Counted rather than spot-checked because the failure mode is a NEW debit path added
     * without the guard, which no individual assertion would notice.
     */
    const sites = routes.match(/enforceLimitsForUserId: userId/g) ?? [];
    expect(sites.length).toBe(5);
  });

  it("maps a limit breach to 400, not an opaque 500", () => {
    // Once the check moved inside the debit transaction, the bill routes'
    // `startsWith("Insufficient") ? 400 : 500` would have reported a genuine limit
    // rejection as a server error.
    expect(routes).toContain("const respondToDebitFailure =");
    expect(routes).not.toMatch(/const status = err\.message\?\.startsWith\("Insufficient"\)/);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 5. Session lifecycle.
// ───────────────────────────────────────────────────────────────────────────────

describe("session lifecycle", () => {
  it("revokes other sessions when the transaction PIN changes", () => {
    /*
     * A password change did this; a PIN change did not. The PIN authorises money
     * leaving the wallet, so an attacker who held a session and set their own PIN
     * kept it, and the owner changing their PIN afterwards removed nothing.
     *
     * The DELETE itself moved into `applyTransferHold` (transferHold.ts) — it is
     * now the single place every credential change's session revocation happens,
     * rather than duplicated by hand at each call site. So this route is asserted
     * to call `applyTransferHold` WITH a `currentSid`, and the actual DELETE
     * behaviour is asserted directly against transferHold.ts by
     * `transfer-hold-session-revocation.test.ts`.
     */
    const routes = read("routes/routes.ts");
    const pinSetIdx = routes.indexOf('app.post("/api/user/pin/set"');
    const window = routes.slice(pinSetIdx, pinSetIdx + 3500);
    expect(window).toContain("applyTransferHold(userId, TRANSFER_HOLD_REASON.PIN_CHANGED");
    expect(window).toContain("currentSid:");
  });

  it("actually mounts the idle-session check", () => {
    // inactivityCheck existed and was imported by app.ts, but was never mounted,
    // so there was no server-side idle expiry at all — only the 7-day rolling
    // cookie, deferred to a browser-only app lock.
    const routes = read("routes/routes.ts");
    expect(routes).toContain("app.use(inactivityCheck);");
    expect(read("app.ts")).not.toContain("inactivityCheck");
  });

  it("uses an idle window shorter than the cookie lifetime", () => {
    const src = read("security.ts");
    expect(src).toContain("const USER_INACTIVITY_MS = 24 * 60 * 60 * 1000;");
    expect(src).not.toContain("7 * 24 * 60 * 60 * 1000; // 7 days — app-lock handles security");
  });
});
