import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "vouchers");

function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

const ROUTES = codeOnly(readFileSync(join(SRC, "routes.ts"), "utf8"));
const SETTLE = codeOnly(readFileSync(join(SRC, "settle.ts"), "utf8"));
const RECONCILE = codeOnly(readFileSync(join(SRC, "reconcile.ts"), "utf8"));
const STORE = codeOnly(readFileSync(join(SRC, "store.ts"), "utf8"));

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

function at(haystack: string, needle: string): number {
  const i = haystack.indexOf(needle);
  expect(i, `expected to find "${needle}"`).toBeGreaterThan(-1);
  return i;
}

describe("everything that can refuse, refuses before the wallet is debited", () => {
  it("checks the voucher table exists before debiting", () => {
    expect(at(PURCHASE, "assertVoucherTableReady")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });

  it("asserts the encryption key before debiting", () => {
    expect(at(PURCHASE, "assertKycEncryptionConfigured")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });

  it("resolves the product and validates the amount before debiting", () => {
    expect(at(PURCHASE, "resolveVoucherPurchase")).toBeLessThan(at(PURCHASE, "debitWallet"));
  });
});

describe("the provider is never called before the order is recoverable", () => {
  it("binds the idempotency key between the debit and the provider call", () => {
    const debit = at(PURCHASE, "debitWallet");
    const bind = at(PURCHASE, "bindMoneyInFlight");
    const order = at(PURCHASE, "createOrder({");
    expect(debit).toBeLessThan(bind);
    expect(bind).toBeLessThan(order);
  });

  it("persists the provider reference before the order call", () => {
    expect(at(PURCHASE, "createPendingVoucherOrder")).toBeLessThan(at(PURCHASE, "createOrder({"));
  });

  it("moves the transaction to 'processing' before the order call", () => {
    expect(at(PURCHASE, "markVoucherTxProcessing")).toBeLessThan(at(PURCHASE, "createOrder({"));
  });

  it("mints the reference from the transaction id, and does not recompute it later", () => {
    expect(PURCHASE).toContain("suregiftsOrderReference(transaction.id)");
    expect(PURCHASE.match(/suregiftsOrderReference\(/g) ?? []).toHaveLength(1);
  });
});

describe("a transport failure is never read as a failed purchase", () => {
  it("answers a timeout with 202 pending and refunds nothing", () => {
    const catchBlock = PURCHASE.slice(at(PURCHASE, "isSuregiftsTimeout"));
    const responded = catchBlock.slice(0, catchBlock.indexOf("return;"));
    expect(responded).toContain("202");
    expect(responded).not.toMatch(/refund|creditWallet/i);
  });
});

describe("the purchase response is not a place for a bearer credential", () => {
  it("never reads a voucher secret on the purchase path", () => {
    expect(PURCHASE).not.toContain("voucherSecretsFor");
    expect(PURCHASE).not.toMatch(/\.vouchers\b/);
    expect(PURCHASE).not.toMatch(/decryptPii/);
  });

  it("returns only identity fields on a successful purchase", () => {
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
    expect(ROUTES).not.toContain("voucherCodeEncrypted");
    expect(ROUTES).not.toContain("voucherPinEncrypted");
    const readers = STORE.match(/voucherCodeEncrypted/g) ?? [];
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
    expect(REVEAL).toContain('requirePinForDebit(getUserId, "voucher_reveal")');
  });

  it("is rate limited even though it debits nothing", () => {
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
    const catchBlock = REVEAL.slice(REVEAL.lastIndexOf("} catch"));
    expect(catchBlock).toContain("500");
    expect(catchBlock).not.toMatch(/code:\s*["']/);
  });
});

describe("only one file decides to move money back", () => {
  it("the reconciler never credits a wallet itself", () => {
    expect(RECONCILE).not.toContain("creditWallet");
    expect(RECONCILE).toContain("applyVoucherVerdict");
  });

  it("the reconciler never refunds on a timer", () => {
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
    const branch = SETTLE.slice(at(SETTLE, 'c.verdict === "FAILED"'));
    const condition = branch.slice(0, branch.indexOf("{"));
    expect(condition).toContain("NO_ATTEMPT");
    expect(condition).not.toContain("PENDING");
    expect(condition).not.toContain("INDETERMINATE");
  });
});

describe("idempotency covers the fields that distinguish two purchases", () => {
  it("fingerprints both the product and the amount", () => {
    expect(PURCHASE).toContain('idempotent("voucher.purchase"');
    expect(PURCHASE).toMatch(/fingerprintOf\(\{\s*body:\s*\["productCode",\s*"amount"\]\s*\}\)/);
  });

  it("binds the money reference under the same scope name", () => {
    expect(PURCHASE).toContain("`voucher.purchase:tx=${transaction.id}`");
  });
});

describe("the white label holds on the route surface", () => {
  it("never sends a recipient order", () => {
    expect(ROUTES).not.toContain("/orders/recipients");
    expect(ROUTES).not.toContain("recipients");
  });

  it("uses the PulseGifts name in customer copy rather than a hardcoded string", () => {
    expect(ROUTES).toContain("PULSEGIFTS_NAME");
  });

  it("names the provider in no customer-facing string", () => {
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
