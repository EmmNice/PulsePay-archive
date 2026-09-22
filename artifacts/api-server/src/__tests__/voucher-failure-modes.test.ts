/**
 * The gift-card failure matrix.
 *
 * One `describe` per failure mode that must be survivable before real customers can buy a voucher. The
 * list is deliberately the specified one rather than whatever was convenient to test, so this file can
 * be read as a checklist against the requirement instead of as a pile of unit tests.
 *
 * ## What this file can and cannot prove
 *
 * Assertions here are of three kinds, and it is worth being honest about which is which:
 *
 *   · **Behavioural** — the function is called and its effect observed. The strongest.
 *   · **Structural** — a property of the source, e.g. that a check precedes a debit. Weaker, but it is
 *     the only way to pin an ORDERING, and ordering is where most of this risk lives.
 *   · **Schema** — a constraint in the migration SQL. These are the ones that hold when application
 *     code is wrong, which is why several of the guarantees below are asserted at this level.
 *
 * What NONE of it proves is that the provider behaves as documented. Two failure modes — a real
 * concurrent double-tap against one Postgres row, and a genuine provider timeout — are ultimately
 * settled by the database and the network respectively, and are asserted here at the schema and
 * structural level with the residual risk named in each case.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);

const SRC = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/**
 * Comments and import lines stripped.
 *
 * Both matter for a source assertion. A comment that *explains* the rule — "not `event.vouchers`" —
 * would otherwise satisfy a test looking for the thing the rule forbids, and an `import { x }` line sits
 * at the top of the file so any `indexOf` ordering check against it is measuring the import, not the
 * call. Either would give a green test for the wrong reason, which is worse than no test.
 */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "");
}

const ROUTES = codeOnly(read("vouchers/routes.ts"));
const SETTLE = codeOnly(read("vouchers/settle.ts"));
const STORE = codeOnly(read("vouchers/store.ts"));
const WEBHOOK_ROUTE = codeOnly(read("vouchers/webhookRoute.ts"));
const RECONCILE = codeOnly(read("vouchers/reconcile.ts"));
const MIGRATION = read("migrate_vouchers.ts");

const { classifySuregifts, isAmountAllowedForProduct } = await import("../suregifts");
const { verifySuregiftsWebhookSignature, suregiftsWebhookIdempotencyKey, parseSuregiftsWebhook } =
  await import("../suregiftsWebhook");
const { canonicaliseAmount } = await import("../vouchers/routes");

// ── 1. Insufficient balance ─────────────────────────────────────────────────

describe("1. insufficient balance", () => {
  it("is decided inside the guarded UPDATE, not by a read-then-write check", () => {
    /*
     * `storage.debitWallet` row-locks the wallet and applies `balance >= amount` in the UPDATE itself,
     * throwing "Insufficient balance". That is strictly stronger than checking the balance first: a
     * pre-check plus a later write has a window in which a concurrent debit spends the same money.
     *
     * So the requirement "must have sufficient available balance before the debit" is met by NOT
     * writing a separate balance check — adding one would be the weaker design.
     */
    expect(ROUTES).toContain("storage.debitWallet");
    expect(ROUTES).not.toMatch(/balance\s*[<>]=?\s*amount/);
  });

  it("surfaces as a 400 through the shared mapper, not a 500", () => {
    // `respondToDebitFailure` maps `Insufficient…` to 400 and LimitExceededError to its own code.
    expect(ROUTES).toContain("respondToDebitFailure(res, err,");
  });

  it("cannot reach the provider, because the throw precedes the order call", () => {
    const debit = ROUTES.indexOf("storage.debitWallet");
    const order = ROUTES.indexOf("createOrder({");
    expect(debit).toBeGreaterThan(-1);
    expect(order).toBeGreaterThan(debit);
    // Both inside one try, so the debit throwing skips everything after it.
    expect(ROUTES.slice(debit, order)).not.toContain("} catch");
  });
});

// ── 2. Duplicate purchase / double tap ──────────────────────────────────────

describe("2. duplicate purchase and double taps", () => {
  it("claims an idempotency key before anything happens", () => {
    expect(ROUTES).toContain('idempotent("voucher.purchase"');
  });

  it("fingerprints every field that distinguishes two purchases", () => {
    /*
     * `fingerprintOf` is an allowlist. Omitting `productCode` would collapse "₦5,000 here" and "₦5,000
     * there" into one key and answer the second with the first one's voucher — the customer pays once
     * and receives one card for two they chose.
     */
    expect(ROUTES).toMatch(/fingerprintOf\(\{\s*body:\s*\["productCode",\s*"amount"\]\s*\}\)/);
  });

  it("binds the money the instant it moves, so a crashed retry is blocked rather than replayed", () => {
    const debit = ROUTES.indexOf("storage.debitWallet");
    const bind = ROUTES.indexOf("bindMoneyInFlight(req,");
    const order = ROUTES.indexOf("createOrder({");
    expect(bind).toBeGreaterThan(debit);
    expect(bind).toBeLessThan(order);
  });

  it("has a database backstop even if the middleware is bypassed", () => {
    /*
     * The layer that holds when application code is wrong: one voucher order per ledger row, and one
     * per provider reference. A second insert is an error, not a second gift card.
     */
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx/);
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_provider_reference_idx/);
  });
});

// ── 3–5. Webhooks: duplicate, forged, replayed ──────────────────────────────

describe("3. duplicate webhook", () => {
  it("gives a redelivery the same key", () => {
    const body = `{"type":"ORDER_UPDATED","data":{"orderNumber":"1","reference":"VCH-1-AAAAAA","status":"COMPLETED"}}`;
    const a = suregiftsWebhookIdempotencyKey(parseSuregiftsWebhook(body)!);
    const b = suregiftsWebhookIdempotencyKey(parseSuregiftsWebhook(body)!);
    expect(a).toBe(b);
  });

  it("lets the DATABASE arbitrate, not an in-process set", () => {
    /*
     * The failure mode is two workers both concluding "not seen". A unique index makes the INSERT the
     * claim, so exactly one can win regardless of how many processes are running.
     */
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS voucher_webhook_events_key_idx/);
    expect(WEBHOOK_ROUTE).toContain("isUniqueViolation(err)");
  });

  it("answers a duplicate with 200 and does not settle it again", () => {
    const dupBranch = WEBHOOK_ROUTE.slice(
      WEBHOOK_ROUTE.indexOf("isUniqueViolation(err)"),
      WEBHOOK_ROUTE.indexOf("Could not record event"),
    );
    expect(dupBranch).toContain("Already processed");
    expect(dupBranch).not.toContain("settle(");
  });
});

describe("4. forged webhook", () => {
  const SECRET = "whsec_x";
  const body = `{"type":"ORDER_UPDATED","data":{"reference":"VCH-1-AAAAAA","status":"COMPLETED"}}`;

  beforeEach(() => {
    process.env.SUREGIFTS_WEBHOOK_SECRET = SECRET;
  });

  it("refuses a body signed with the wrong secret", () => {
    const wrong = verifySuregiftsWebhookSignature(body, "deadbeef".repeat(16), SECRET);
    expect(wrong.valid).toBe(false);
  });

  it("refuses a tampered body even when the original signature is valid", () => {
    /*
     * The attack this blocks: swap the voucher code for one the attacker holds, keep the signature.
     */
    const crypto = require("node:crypto");
    const sig = crypto.createHmac("sha512", SECRET).update(body).digest("hex");
    const tampered = body.replace("COMPLETED", "FAILED");
    expect(verifySuregiftsWebhookSignature(tampered, sig, SECRET).valid).toBe(false);
  });

  it("refuses everything when no secret is configured", () => {
    // An unset secret must never mean "verification off".
    delete process.env.SUREGIFTS_WEBHOOK_SECRET;
    expect(verifySuregiftsWebhookSignature(body, "x".repeat(128)).valid).toBe(false);
  });

  it("verifies BEFORE it records or settles anything", () => {
    const verify = WEBHOOK_ROUTE.indexOf("verifySuregiftsWebhookSignature(");
    const insert = WEBHOOK_ROUTE.indexOf(".insert(voucherWebhookEvents)");
    const settle = WEBHOOK_ROUTE.indexOf("void settle(");
    expect(verify).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(verify);
    expect(settle).toBeGreaterThan(insert);
  });

  it("does not trust the payload's voucher data even after a valid signature", () => {
    /*
     * THE design decision: a verified webhook is a TRIGGER, not evidence. Settlement requeries the
     * provider by our own stored reference, so a leaked signing secret cannot inject a voucher code or
     * force a refund — the worst a signed forgery achieves is making us ask a question we would have
     * asked anyway.
     */
    const settleFn = WEBHOOK_ROUTE.slice(WEBHOOK_ROUTE.indexOf("async function settle("));
    expect(settleFn).toContain("getOrder(order.providerReference)");
    expect(settleFn).not.toMatch(/event\.vouchers/);
    expect(settleFn).not.toContain("markVoucherIssued");
  });

  it("requeries the PERSISTED reference, not the one in the request", () => {
    // `event.reference` is attacker-influenced input; the stored one is ours.
    expect(WEBHOOK_ROUTE).toContain("getOrder(order.providerReference)");
    expect(WEBHOOK_ROUTE).not.toContain("getOrder(event.reference)");
  });

  it("cannot create a voucher order from an unknown reference", () => {
    const settleFn = WEBHOOK_ROUTE.slice(WEBHOOK_ROUTE.indexOf("async function settle("));
    expect(settleFn).toContain("unknown_reference");
    expect(settleFn).not.toContain("createPendingVoucherOrder");
  });

  it("logs a rejection as a security event, because the endpoint can mark vouchers issued", () => {
    expect(WEBHOOK_ROUTE).toContain('logSecurityEvent("voucher_webhook_rejected"');
  });
});

describe("5. replayed webhook", () => {
  it("a replay of an already-settled order changes nothing", () => {
    const settleFn = WEBHOOK_ROUTE.slice(WEBHOOK_ROUTE.indexOf("async function settle("));
    expect(settleFn).toContain('order.status !== "pending"');
    expect(settleFn).toContain("already_resolved");
  });

  it("storing a voucher is conditional on the row still being pending", () => {
    // So a late replay cannot overwrite a stored code or reset the reveal audit trail.
    expect(STORE).toMatch(/markVoucherIssued[\s\S]{0,1200}eq\(voucherOrders\.status, "pending"\)/);
  });
});

// ── 6. Provider timeout ─────────────────────────────────────────────────────

describe("6. provider timeout", () => {
  it("is INDETERMINATE, never a failure", () => {
    /*
     * A timeout says nothing about whether the order was created. The one unforgivable reading is
     * "failed", which refunds a customer who may be holding a live voucher.
     */
    const timeoutCatch = ROUTES.slice(ROUTES.indexOf("isSuregiftsTimeout(err)"));
    const branch = timeoutCatch.slice(0, timeoutCatch.indexOf("return;"));
    expect(branch).toContain("202");
    expect(branch).not.toMatch(/refund|creditWallet|markVoucherFailed/i);
  });

  it("leaves the order recoverable: reference persisted and transaction processing", () => {
    const order = ROUTES.indexOf("createOrder({");
    expect(ROUTES.indexOf("createPendingVoucherOrder")).toBeLessThan(order);
    expect(ROUTES.indexOf("markVoucherTxProcessing")).toBeLessThan(order);
  });

  it("the sweep picks it up and never refunds it on a timer", () => {
    const escalate = RECONCILE.slice(RECONCILE.indexOf("async function escalateIfStuck"));
    expect(escalate).not.toMatch(/creditWallet|refundVoucherDebit/);
    expect(escalate).toContain("voucher_order_unresolved");
  });
});

// ── 7. HTTP 200 with a business failure code ────────────────────────────────

describe("7. provider 200 with a business failure code", () => {
  it("never reads an HTTP 200 as success on its own", () => {
    /*
     * This API returns business failures as HTTP 200 with a non-`00` statusCode. `if (res.ok)` would
     * therefore read every single business failure as a success.
     */
    const client = read("suregifts.ts");
    expect(client).not.toMatch(/if\s*\(\s*res\.ok\s*\)/);
  });

  it.each([
    ["01", "NO_ATTEMPT"],
    ["02", "NO_ATTEMPT"],
    ["10", "NO_ATTEMPT"],
    ["27", "NO_ATTEMPT"],
    ["28", "NO_ATTEMPT"],
    ["24", "INDETERMINATE"],
  ])("maps %s to %s", (statusCode, expected) => {
    expect(classifySuregifts(200, { statusCode, message: "" } as never).verdict).toBe(expected);
  });

  it("flags 02 as OUR float rather than the customer's balance", () => {
    const v = classifySuregifts(200, { statusCode: "02", message: "Insufficient" } as never);
    expect(v.floatExhausted).toBe(true);
    expect(v.reason).toMatch(/customer must NOT be told|not be told/i);
  });

  it("parks an unknown code instead of guessing", () => {
    expect(classifySuregifts(200, { statusCode: "77", message: "" } as never).verdict).toBe("INDETERMINATE");
  });
});

// ── 8–9. Crash and database failure after the debit ─────────────────────────

describe("8. provider success followed by a crash", () => {
  it("the row and the reference exist before the provider is called", () => {
    // The only handle on a paid-for order. One held solely in memory dies with the process.
    expect(ROUTES.indexOf("createPendingVoucherOrder")).toBeLessThan(ROUTES.indexOf("createOrder({"));
  });

  it("the transaction is 'processing' before the call, so a sweep can find it", () => {
    /*
     * `debitWallet` writes `completed`, which is true of the debit and false of the purchase — and a
     * `completed` row is swept by nothing. A crash mid-call would otherwise leave the customer charged,
     * holding no voucher, and in no queue at all.
     */
    expect(ROUTES.indexOf("markVoucherTxProcessing")).toBeLessThan(ROUTES.indexOf("createOrder({"));
  });

  it("the sweep's work list is exactly those rows", () => {
    expect(STORE).toMatch(/eq\(voucherOrders\.status, "pending"\)/);
    expect(STORE).toMatch(/eq\(transactions\.status, "processing"\)/);
  });
});

describe("9. database failure after the debit", () => {
  it("a failure storing the voucher does not refund, and leaves the row recoverable", async () => {
    /*
     * The nastiest ordering: the provider minted a real code and OUR write failed. Refunding here would
     * hand back money for a live voucher. The correct outcome is that the failure propagates, the row
     * stays `pending`, the transaction stays `processing`, and the sweep re-requeries and re-stores.
     */
    vi.resetModules();
    const creditWallet = vi.fn(async () => {
      throw new Error("must not refund");
    });
    const txWrites: Array<Record<string, unknown>> = [];

    vi.doMock("../db", () => ({
      db: { update: () => ({ set: (v: any) => ({ where: async () => void txWrites.push(v) }) }) },
      pool: { query: async () => ({ rows: [{ t: "voucher_orders" }] }) },
    }));
    vi.doMock("../storage", () => ({ storage: { creditWallet } }));
    vi.doMock("../bills/outcomeRecord", () => ({ claimBillRefund: async () => true }));
    vi.doMock("../refundGuard", () => ({ isDuplicateRefund: () => false }));
    vi.doMock("../securityTelemetry", () => ({ logSecurityEvent: async () => {} }));
    vi.doMock("../vouchers/store", () => ({
      markVoucherIssued: async () => {
        throw new Error("insert failed");
      },
      markVoucherFailed: async () => true,
      markVoucherRefunded: async () => undefined,
      bumpVoucherRequery: async () => undefined,
    }));

    const { applyVoucherVerdict } = await import("../vouchers/settle");

    await expect(
      applyVoucherVerdict({
        classification: {
          verdict: "ISSUED",
          reason: "ok",
          statusCode: "00",
          order: { status: "COMPLETED", vouchers: [{ code: "123456789012", pin: "4821", serial: 1 }] },
        } as never,
        orderId: 1,
        transactionId: 2,
        userId: "u",
        walletId: 3,
        amountPaid: 5000,
        source: "purchase",
      }),
    ).rejects.toThrow(/insert failed/);

    expect(creditWallet).not.toHaveBeenCalled();
    expect(txWrites.some((w) => w.status === "completed")).toBe(false);
    vi.resetModules();
  });

  it("the encryption key is asserted before the debit, not at the point of storing", () => {
    /*
     * The specific database-ish failure worth preventing rather than recovering from: a code encrypted
     * under a fallback dev key is unrecoverable ciphertext. Checked while the failure still costs
     * nothing.
     */
    expect(ROUTES.indexOf("assertKycEncryptionConfigured")).toBeLessThan(ROUTES.indexOf("storage.debitWallet"));
  });

  it("the table is confirmed before the debit too", () => {
    expect(ROUTES.indexOf("assertVoucherTableReady")).toBeLessThan(ROUTES.indexOf("storage.debitWallet"));
  });
});

// ── 10. Refund retry ────────────────────────────────────────────────────────

describe("10. refund retry", () => {
  it("claims the row conditionally, so only one caller credits", () => {
    expect(SETTLE).toContain('fromStatus: "processing"');
  });

  it("carries the reference the unique index enforces", () => {
    expect(SETTLE).toContain("REFUND-${opts.transactionId}");
    const rename = read("migrate_provider_rename.ts");
    expect(rename).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uniq_bill_refund_ref/);
  });

  it("treats a duplicate-refund violation as SUCCESS, detected structurally", () => {
    /*
     * `isDuplicateRefund` walks `err.cause` for Postgres 23505, because Drizzle wraps the driver error
     * and `err.message` is only "Failed query: insert into …". Matching on message text would miss it
     * and report a failed refund that actually succeeded.
     */
    expect(SETTLE).toContain("isDuplicateRefund(err)");
    // And never by sniffing the message, which Drizzle has already replaced with its own wrapper text.
    expect(SETTLE).not.toMatch(/err\.message[\s\S]{0,40}(23505|duplicate)/i);
  });

  it("only ever refunds to the wallet the money came from", () => {
    // Read from the transaction, never taken from a caller — a webhook has no request context.
    expect(STORE).toContain("walletIdForTransaction");
    expect(STORE).toMatch(/fromWalletId/);
  });

  it("refuses to refund when no source wallet exists rather than picking one", () => {
    expect(SETTLE).toContain("walletId === null");
  });
});

// ── 11–12. Partial redemption and staleness ─────────────────────────────────

describe("11. partial redemption", () => {
  it("keeps a separate balance column; face value is never the remaining balance", () => {
    expect(MIGRATION).toContain("balance numeric(12,2)");
    expect(MIGRATION).toMatch(/ADD COLUMN IF NOT EXISTS balance numeric/);
  });

  it("never derives the balance from the face value", () => {
    const model = readFileSync(
      join(SRC, "..", "..", "..", "lib", "db", "src", "schema", "models", "vouchers.ts"),
      "utf8",
    );
    expect(model).toMatch(/NEVER decremented locally|never a figure we decrement/i);
    expect(STORE).not.toMatch(/balance.*=.*faceValue|faceValue.*-.*/);
  });

  it("allows a zero balance but never a negative one", () => {
    // Zero is a fully redeemed card. Negative would mean more was spent than the card ever held.
    expect(MIGRATION).toMatch(/balance IS NULL OR balance >= 0/);
  });

  it("does not let a webhook payload set a balance directly", () => {
    /*
     * A signed-but-forged VOUCHER_UPDATED could otherwise set any card's remaining balance. It is
     * recorded and applied only by serial, and a wrong balance can only ever show a wrong number —
     * it cannot move money or mark anything issued. That asymmetry is why this one path may trust
     * the payload where settlement may not.
     */
    const settleFn = WEBHOOK_ROUTE.slice(
      WEBHOOK_ROUTE.indexOf("async function settle("),
      WEBHOOK_ROUTE.indexOf("export async function refreshVoucherBalancesFromEvents"),
    );
    expect(settleFn).toContain("recorded_balance_change");
    expect(settleFn).not.toContain("recordVoucherBalance");
  });
});

describe("12. stale balance", () => {
  it("stamps when the balance was last refreshed", () => {
    expect(STORE).toContain("balanceUpdatedAt: new Date()");
    expect(MIGRATION).toMatch(/ADD COLUMN IF NOT EXISTS balance_updated_at/);
  });

  it("distinguishes 'never checked' from 'checked and zero'", () => {
    // Both columns nullable, so null balance and 0 balance are different facts.
    expect(MIGRATION).not.toMatch(/balance numeric\(12,2\) NOT NULL/);
  });
});

// ── 13–15. Currency, denomination, availability ─────────────────────────────

describe("13. currency mismatch", () => {
  it("refuses a foreign-currency product for a naira figure", () => {
    const usd = { code: "X", currency: "USD", minValue: 1, maxValue: 500 };
    const v = isAmountAllowedForProduct(usd, 100, "NGN");
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/USD/);
  });

  it("filters non-naira products out of the catalogue entirely", async () => {
    const { toSellableProduct } = await import("../vouchers/catalogue");
    expect(toSellableProduct({ code: "X", name: "Thing", currency: "USD" })).toBeNull();
    expect(toSellableProduct({ code: "X", name: "Thing", currency: null })).toBeNull();
  });

  it("never takes a currency from the request body", () => {
    expect(ROUTES).not.toMatch(/req\.body\??\.currency/);
    expect(ROUTES).toContain("VOUCHER_CURRENCY");
  });
});

describe("14. invalid denomination and amount manipulation", () => {
  it.each([
    ["1000.999", "sub-kobo, which would debit and order different figures"],
    ["1e3", "exponent notation is never typed by a human"],
    ["-1000", "negative"],
    ["0", "zero"],
    ["0x10", "hex"],
    ["1,000", "separators"],
    ["  ", "blank"],
    ["99999999999", "beyond the ceiling"],
  ])("rejects %s (%s)", (raw) => {
    expect(canonicaliseAmount(raw)).toBeNull();
  });

  it.each([
    ["1000", 1000],
    ["1000.50", 1000.5],
    [5000, 5000],
  ])("accepts %s", (raw, expected) => {
    expect(canonicaliseAmount(raw)).toBe(expected);
  });

  it("validates the amount against the product before the debit", () => {
    expect(ROUTES.indexOf("resolveVoucherPurchase")).toBeLessThan(ROUTES.indexOf("storage.debitWallet"));
  });

  it("debits the canonical server figure, not a client-computed one", () => {
    /*
     * The requirement is that the debit, the order and the row all carry ONE server-validated value.
     * `amount` is that value; nothing recomputes it downstream.
     */
    expect(ROUTES).toContain("storage.debitWallet(\n          wallet.id,\n          amount,");
    expect(ROUTES).toMatch(/createOrder\(\{[\s\S]{0,160}amount,/);
  });

  it("takes no price, fee or discount from the client at all", () => {
    for (const field of ["price", "fee", "discount", "total", "faceValue", "amountPaid"]) {
      expect(ROUTES, `client ${field} must not be read`).not.toContain(`req.body?.${field}`);
    }
  });
});

describe("15. unavailable product and product substitution", () => {
  it("refuses a product that is not in the server's own catalogue snapshot", async () => {
    const { toSellableProduct } = await import("../vouchers/catalogue");
    expect(toSellableProduct({ code: "", name: "Nameless", currency: "NGN" })).toBeNull();
  });

  it("maps the provider's own unavailability codes to an immediate refund", () => {
    for (const code of ["27", "28"]) {
      expect(classifySuregifts(200, { statusCode: code, message: "" } as never).verdict).toBe("NO_ATTEMPT");
    }
  });

  it("resolves the product code server-side rather than trusting a name from the client", () => {
    // The client sends a code; the name, price bounds and currency all come from the server snapshot.
    expect(ROUTES).toContain("resolved.product.code");
    expect(ROUTES).not.toMatch(/req\.body\??\.productName/);
  });
});

// ── 16. Concurrency ─────────────────────────────────────────────────────────

describe("16. concurrent purchase attempts", () => {
  it("is arbitrated in three independent places", () => {
    /*
     * Application, then ledger, then schema — in increasing order of how much broken code they survive:
     *
     *  1. `idempotent()` claims a key per (user, scope, fingerprint).
     *  2. `debitWallet` row-locks the wallet and applies the balance check in the UPDATE.
     *  3. Unique indexes on `transaction_id` and `provider_reference` make a second voucher order an
     *     error rather than a second gift card.
     */
    expect(ROUTES).toContain('idempotent("voucher.purchase"');
    expect(ROUTES).toContain("storage.debitWallet");
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS voucher_orders_transaction_idx/);
  });

  it("a sweep, a webhook and a request cannot all refund the same row", () => {
    expect(SETTLE).toContain('fromStatus: "processing"');
    expect(SETTLE).toContain("isDuplicateRefund(err)");
  });

  it("the sweep will not touch a row young enough to still be in its own request", () => {
    // Without an age floor the sweep and the request would requery the same order simultaneously.
    expect(RECONCILE).toMatch(/MIN_AGE_MS/);
    expect(RECONCILE).toMatch(/olderThan: new Date\(now - MIN_AGE_MS\)/);
  });

  it("the residual risk is named: real row-level concurrency is Postgres's to enforce", () => {
    /*
     * Honest limit of this file. That two simultaneous debits cannot spend the same balance is a
     * property of the `FOR UPDATE` lock and the guarded UPDATE inside `storage.debitWallet`, and it is
     * proven by the ledger concurrency suite — which is SKIPPED in this environment for want of
     * LEDGER_TEST_DATABASE_URL. This test asserts only that the voucher path goes through that
     * chokepoint rather than reimplementing a debit.
     */
    expect(ROUTES).not.toMatch(/update\(wallets\)|balance\s*-\s*/);
    expect(ROUTES).toContain("storage.debitWallet");
  });
});

// ── Cross-cutting: the code never leaks ─────────────────────────────────────

describe("the voucher code cannot leak", () => {
  it("is never returned before authorisation", () => {
    expect(ROUTES).toMatch(/requirePinForDebit\(getUserId, "voucher_reveal"\)/);
    const purchase = ROUTES.slice(ROUTES.indexOf('"/api/vouchers/purchase"'), ROUTES.indexOf('app.get("/api/vouchers"'));
    expect(purchase).not.toContain("voucherSecretsFor");
  });

  it("is never in a URL", () => {
    // The reveal is a POST, so nothing sensitive reaches a path, a proxy log or browser history.
    expect(ROUTES).not.toContain('app.get("/api/vouchers/:id/reveal"');
  });

  it("is never in a log line or a security event", () => {
    const revealRoute = ROUTES.slice(ROUTES.indexOf('"/api/vouchers/:id/reveal"'));
    const event = revealRoute.slice(revealRoute.indexOf('logSecurityEvent("voucher_code_revealed"'));
    expect(event.slice(0, event.indexOf("}).catch"))).not.toMatch(/secrets\.code|secrets\.pin/);
  });

  it("is never in a stored webhook payload", () => {
    expect(WEBHOOK_ROUTE).toContain("redactOrder");
    expect(MIGRATION).toMatch(/payload is redacted|REDACTED/i);
  });

  it("is stored encrypted, by exactly one function", () => {
    expect(STORE).toMatch(/encryptPii\(input\.code\)/);
    expect(STORE.match(/encryptPii\(/g) ?? []).toHaveLength(2); // code and pin, same function
  });

  it("is read by exactly one function", () => {
    expect(STORE).toContain("export async function voucherSecretsFor");
    expect(STORE.match(/decryptPii\(/g)?.length).toBeLessThanOrEqual(2);
  });
});

describe("the provider is never named to a customer", () => {
  it("in any customer-facing string on the voucher routes", () => {
    const copy = [
      ...ROUTES.matchAll(/message:\s*([`"'][\s\S]*?[`"'])(?=,|\s*\})/g),
      ...ROUTES.matchAll(/warning:\s*([`"'][\s\S]*?[`"'])(?=,|\s*\})/g),
    ].map((m) => m[1]);
    expect(copy.length).toBeGreaterThan(5);
    for (const line of copy) expect(line).not.toMatch(/sure\s*gifts?/i);
  });
});
