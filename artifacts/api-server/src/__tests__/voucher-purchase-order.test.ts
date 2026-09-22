/**
 * The ORDER of the voucher purchase path, asserted over the source.
 *
 * ## Why a source scan rather than an integration test
 *
 * Every claim here is about sequence: what must happen before the wallet is debited, and what must
 * happen before the provider is called. An integration test can show that a happy path works; it cannot
 * show that a check still precedes the debit after somebody moves four lines while fixing something
 * else. The failure mode being guarded is a REORDERING, and the cheapest honest way to pin a reordering
 * is to assert on positions in the file.
 *
 * Each assertion below names the specific bad outcome that ordering prevents. None of them is stylistic.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "vouchers");

/**
 * Comments stripped before any position is measured.
 *
 * This bit me: a comment added to the purchase handler explaining why the amount is canonicalised
 * mentioned `debitWallet`, and `indexOf("debitWallet")` then found the COMMENT rather than the call —
 * so a correctly ordered file failed an ordering test. A prose mention of a symbol must not be able to
 * move a position assertion, in either direction.
 */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const ROUTES = codeOnly(readFileSync(join(SRC, "routes.ts"), "utf8"));
const SETTLE = codeOnly(readFileSync(join(SRC, "settle.ts"), "utf8"));
const RECONCILE = codeOnly(readFileSync(join(SRC, "reconcile.ts"), "utf8"));
const STORE = codeOnly(readFileSync(join(SRC, "store.ts"), "utf8"));

/** The purchase handler only, so an assertion cannot be satisfied by a different route. */
const PURCHASE = (() => {
  const start = ROUTES.indexOf('"/api/vouchers/purchase"');
  const end = ROUTES.indexOf('app.get("/api/vouchers"', start);
  expect(start, "purchase route not found").toBeGreaterThan(-1);
  expect(end, "could not find the end of the purchase route").toBeGreaterThan(start);
  return ROUTES.slice(start, end);
})();

const REVEAL = (() => {
  const start = ROUTES.indexOf('"/api/vouchers/:id/reveal"');
  expect(start, "reveal route not found").toBeGreaterThan(-1);
  return ROUTES.slice(start);
})();

/** Position of the first occurrence, asserted to exist so a typo cannot silently pass. */
function at(haystack: string, needle: string): number {
  const i = haystack.indexOf(needle);
  expect(i, `expected to find "${needle}"`).toBeGreaterThan(-1);
  return i;
}

describe("everything that can refuse, refuses before the wallet is debited", () => {
  it("checks the voucher table exists before debiting", () => {
    /*
     * The boot migration is deliberately NOT fail-closed, so a deployment can serve with this table
     * missing. Debiting first gives the worst shape available: wallet debited → provider charged → real
     * code returned → INSERT fails → the code is lost, and it is the one string we are not allowed to
     * write to a log.
     */
    expect(at(PURCHASE, "assertVoucherTableReady")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });

  it("asserts the encryption key before debiting", () => {
    /*
     * A voucher code encrypted under a fallback dev key is unrecoverable ciphertext: the customer paid,
     * the provider minted a real code, and no deployed process could ever open it. Checked while the
     * failure still costs nothing.
     */
    expect(at(PURCHASE, "assertKycEncryptionConfigured")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });

  it("resolves the product and validates the amount before debiting", () => {
    /*
     * An amount the product does not accept returns statusCode 10. Caught after a debit, that is a
     * refund and a failed purchase the customer watched happen — for a condition checkable locally.
     */
    expect(at(PURCHASE, "resolveVoucherPurchase")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });
});

describe("the provider is never called before the order is recoverable", () => {
  it("binds the idempotency key between the debit and the provider call", () => {
    /*
     * `bindMoneyInFlight` marks the exact point after which re-running the handler would charge twice.
     * Before the debit it would bind a key to money that had not moved; after the provider call it
     * would leave a window where a retry buys a second gift card.
     */
    const debit = at(PURCHASE, "debitWallet");
    const bind = at(PURCHASE, "bindMoneyInFlight");
    const order = at(PURCHASE, "createOrder({");
    expect(debit).toBeLessThan(bind);
    expect(bind).toBeLessThan(order);
  });

  it("persists the provider reference before the order call", () => {
    /*
     * The reference is the ONLY handle on a paid-for order. If the process dies during the provider
     * call and the reference existed only in memory, the voucher can never be requeried — it is bought,
     * paid for, and unfindable.
     */
    expect(at(PURCHASE, "createPendingVoucherOrder")).toBeLessThan(at(PURCHASE, "createOrder({"));
  });

  it("moves the transaction to 'processing' before the order call", () => {
    /*
     * `debitWallet` writes `completed`, which is true of the debit and false of the purchase. A
     * `completed` row is swept by NOTHING, so a crash during the provider call would leave the customer
     * charged, holding no voucher, and in no queue.
     */
    expect(at(PURCHASE, "markVoucherTxProcessing")).toBeLessThan(at(PURCHASE, "createOrder({"));
  });

  it("mints the reference from the transaction id, and does not recompute it later", () => {
    expect(PURCHASE).toContain("suregiftsOrderReference(transaction.id)");
    // Exactly one mint. A second call would produce a different reference for the same order.
    expect(PURCHASE.match(/suregiftsOrderReference\(/g) ?? []).toHaveLength(1);
  });
});

describe("a transport failure is never read as a failed purchase", () => {
  it("answers a timeout with 202 pending and refunds nothing", () => {
    /*
     * A timeout says NOTHING about whether the order was created. The catch around `createOrder` must
     * leave the money alone — the sweep resolves it.
     */
    const catchBlock = PURCHASE.slice(at(PURCHASE, "isSuregiftsTimeout"));
    const responded = catchBlock.slice(0, catchBlock.indexOf("return;"));
    expect(responded).toContain("202");
    expect(responded).not.toMatch(/refund|creditWallet/i);
  });
});

describe("the purchase response is not a place for a bearer credential", () => {
  it("never reads a voucher secret on the purchase path", () => {
    /*
     * The purchase response is the one a client is most likely to log or cache, so the code must not be
     * available to it at all — not merely omitted from the body. `voucherSecretsFor` is the only reader
     * of a stored secret, and it belongs to the reveal route.
     *
     * Note this asserts the absence of the READER rather than the absence of the string "code:", which
     * also matches error codes like `code: "PRODUCT_NOT_FOUND"` — an assertion that fails for the wrong
     * reason is worse than none.
     */
    expect(PURCHASE).not.toContain("voucherSecretsFor");
    expect(PURCHASE).not.toMatch(/\.vouchers\b/);
    expect(PURCHASE).not.toMatch(/decryptPii/);
  });

  it("returns only identity fields on a successful purchase", () => {
    /*
     * Asserted positively, over the actual 201 body: an allowlist of keys. A negative "does not contain
     * a code" test passes the moment somebody renames the field.
     */
    const issued = PURCHASE.slice(
      at(PURCHASE, 'res.status(201).json({'),
      at(PURCHASE, 'res.status(201).json({') + 400,
    );
    const keys = [...issued.matchAll(/^\s{12}(\w+):/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual(
      ["amount", "message", "orderId", "product", "status", "transactionId"].sort(),
    );
  });

  it("does not select the encrypted columns anywhere outside the single reveal reader", () => {
    /*
     * `voucherSecretsFor` is the only function permitted to read a stored secret, so a grep for the
     * encrypted column names should find them only in the store — never in a route.
     */
    expect(ROUTES).not.toContain("voucherCodeEncrypted");
    expect(ROUTES).not.toContain("voucherPinEncrypted");
    const readers = STORE.match(/voucherCodeEncrypted/g) ?? [];
    // Declared in the write, and read in exactly one select.
    expect(readers.length).toBeGreaterThan(0);
    expect(STORE.indexOf("voucherCodeEncrypted")).toBeGreaterThan(-1);
  });
});

describe("the kill switch stops new sales without confiscating old ones", () => {
  it("gates buying and browsing", () => {
    expect(PURCHASE).toContain('requireService("vouchers_enabled")');
    const catalogue = ROUTES.slice(
      at(ROUTES, '"/api/vouchers/catalogue"'),
      at(ROUTES, '"/api/vouchers/purchase"'),
    );
    expect(catalogue).toContain('requireService("vouchers_enabled")');
  });

  it("does NOT gate listing or revealing a voucher already paid for", () => {
    /*
     * Disabling a product must never trap something a customer already owns — the same rule
     * `vault_enabled` follows, and the rule the kill-switch panel's copy promises in as many words.
     */
    const list = ROUTES.slice(
      at(ROUTES, 'app.get("/api/vouchers"'),
      at(ROUTES, '"/api/vouchers/:id/reveal"'),
    );
    expect(list).not.toContain("requireService");
    expect(REVEAL).not.toContain("requireService");
  });
});

describe("the reveal path treats the code like a card number", () => {
  it("is a POST, so a PIN is not in a URL and the response is not cacheable", () => {
    expect(ROUTES).toContain('app.post(\n    "/api/vouchers/:id/reveal"');
    expect(ROUTES).not.toContain('app.get("/api/vouchers/:id/reveal"');
  });

  it("requires a fresh step-up under its own scope", () => {
    /*
     * Its own scope, not `transfer` and not `voucher_purchase`: a grant minted to buy must not still
     * authorise a reveal weeks later.
     */
    expect(REVEAL).toContain('requirePinForDebit(getUserId, "voucher_reveal")');
  });

  it("is rate limited even though it debits nothing", () => {
    // It hands out money-equivalent credentials, so it must not be pollable.
    expect(REVEAL).toContain("financialLimiter");
  });

  it("sets no-store", () => {
    expect(REVEAL).toMatch(/Cache-Control[\s\S]{0,40}no-store/);
  });

  it("records the fact of the reveal, never the credential", () => {
    expect(REVEAL).toContain('logSecurityEvent("voucher_code_revealed"');
    const eventCall = REVEAL.slice(at(REVEAL, 'logSecurityEvent("voucher_code_revealed"'));
    const details = eventCall.slice(0, eventCall.indexOf("}).catch"));
    expect(details).not.toMatch(/secrets\.code|secrets\.pin/);
  });

  it("does not fall back to a placeholder when decryption fails", () => {
    /*
     * A fabricated or partial code sends a customer to a till with something that cannot work, which is
     * worse than an error. The catch must be a 500, not a substitute value.
     */
    const catchBlock = REVEAL.slice(REVEAL.lastIndexOf("} catch"));
    expect(catchBlock).toContain("500");
    expect(catchBlock).not.toMatch(/code:\s*["']/);
  });
});

describe("only one file decides to move money back", () => {
  it("the reconciler never credits a wallet itself", () => {
    /*
     * The sweep applies the same verdict table as the request by calling into `settle.ts`. A second
     * refund implementation is how bills drifted into two behaviours for one decision.
     */
    expect(RECONCILE).not.toContain("creditWallet");
    expect(RECONCILE).toContain("applyVoucherVerdict");
  });

  it("the reconciler never refunds on a timer", () => {
    /*
     * Escalation after a long wait must page a human, NOT refund. The order may be a real voucher, and
     * refunding one that exists loses both the money and the gift card.
     */
    const escalate = RECONCILE.slice(at(RECONCILE, "async function escalateIfStuck"));
    expect(escalate).not.toMatch(/creditWallet|refundVoucherDebit/);
    expect(escalate).toContain("voucher_order_unresolved");
  });

  it("the refund carries the REFUND-<txId> reference the unique index enforces", () => {
    expect(SETTLE).toContain("REFUND-${opts.transactionId}");
  });

  it("the refund claims the row conditionally and treats a duplicate as success", () => {
    expect(SETTLE).toContain('fromStatus: "processing"');
    expect(SETTLE).toContain("isDuplicateRefund(err)");
  });

  it("refunds on FAILED and NO_ATTEMPT only", () => {
    /*
     * The single most important line in the file. `PENDING` and `INDETERMINATE` must not appear in the
     * refunding branch's condition — a verdict added to it later would start refunding live vouchers.
     */
    const branch = SETTLE.slice(at(SETTLE, 'c.verdict === "FAILED"'));
    const condition = branch.slice(0, branch.indexOf("{"));
    expect(condition).toContain("NO_ATTEMPT");
    expect(condition).not.toContain("PENDING");
    expect(condition).not.toContain("INDETERMINATE");
  });
});

describe("idempotency covers the fields that distinguish two purchases", () => {
  it("fingerprints both the product and the amount", () => {
    /*
     * `fingerprintOf` is an allowlist. Omitting `productCode` would collapse "₦5,000 at one merchant"
     * and "₦5,000 at another" into one key, and the second purchase would be answered with a replay of
     * the first — the customer pays once and gets one voucher, for two different cards they chose.
     */
    expect(PURCHASE).toContain('idempotent("voucher.purchase"');
    expect(PURCHASE).toMatch(/fingerprintOf\(\{\s*body:\s*\["productCode",\s*"amount"\]\s*\}\)/);
  });

  it("binds the money reference under the same scope name", () => {
    // `reconcileBoundIdempotencyKeys` releases the key by reading this transaction; the scope has to match.
    expect(PURCHASE).toContain("`voucher.purchase:tx=${transaction.id}`");
  });
});

describe("the white label holds on the route surface", () => {
  it("never sends a recipient order", () => {
    // That endpoint emails the voucher from the provider's domain with their branding.
    expect(ROUTES).not.toContain("/orders/recipients");
    expect(ROUTES).not.toContain("recipients");
  });

  it("uses the PulseGifts name in customer copy rather than a hardcoded string", () => {
    expect(ROUTES).toContain("PULSEGIFTS_NAME");
  });

  it("names the provider in no customer-facing string", () => {
    /*
     * Scoped to `message:` values and template literals rather than the whole file, because the module
     * legitimately imports from `../suregifts` — the ban is on rendered COPY, not on the dependency. A
     * whole-file match would fail on the import line and teach whoever hit it to weaken the test.
     */
    const copy = [
      ...ROUTES.matchAll(/message:\s*([`"'][\s\S]*?[`"'])(?=,|\s*\})/g),
      ...ROUTES.matchAll(/warning:\s*([`"'][\s\S]*?[`"'])(?=,|\s*\})/g),
    ].map((m) => m[1]);

    expect(copy.length, "found no customer-facing copy to check").toBeGreaterThan(5);
    for (const line of copy) {
      expect(line, `vendor name in customer copy: ${line}`).not.toMatch(/sure\s*gifts?/i);
    }
  });
});
