/**
 * PulseGifts: the remaining balance is fetched from the provider when the card is opened.
 *
 * A gift card is spent at a merchant till PulsePay never sees, so a locally-computed balance drifts the
 * moment a redemption we never observed goes through. The only source of truth is the provider, and
 * `POST /api/vouchers/:id/refresh-balance` asks it on demand — when the customer opens the card — and
 * stores the answer, so "₦X left" is current the moment they look. When the balance has DROPPED (money
 * spent), the customer is notified.
 *
 * Source assertions, because the behaviour lives in which branch runs and what it emits, and because
 * the provider is not reachable in this environment — the route's whole contract is that it degrades
 * to the last-known figure when it is not.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const API_SRC = join(import.meta.dirname, "..");
const MOBILE = join(API_SRC, "../../pulsepay-mobile");
const WEB = join(API_SRC, "../../pulsepay-web/src");

const read = (p: string) => readFileSync(p, "utf8");
/** Line-anchored comment strip — an unanchored sweep desyncs on a `*​/`-like sequence in code. */
const codeOnly = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

const ROUTES = codeOnly(read(join(API_SRC, "vouchers/routes.ts")));

/** The refresh-balance handler body, from its registration to the handler terminator. */
function refreshHandler(): string {
  const at = ROUTES.indexOf('"/api/vouchers/:id/refresh-balance"');
  expect(at, "refresh-balance route not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n    },\n  );", at));
}

describe("the balance-refresh route exists and is guarded like a provider-touching read", () => {
  const handler = refreshHandler();

  it("is a POST, so it never sits in a cache", () => {
    expect(ROUTES).toMatch(/app\.post\(\s*"\/api\/vouchers\/:id\/refresh-balance"/);
  });

  it("requires auth, an unsuspended account, and the financial rate limiter", () => {
    expect(handler).toContain("isAuthenticated");
    expect(handler).toContain("checkSuspension");
    expect(handler).toContain("financialLimiter");
  });

  it("does NOT require a PIN — it reveals a number, not a credential", () => {
    /*
     * The reveal route hands out a spendable code and so gates on a PIN. This returns only a balance
     * the owner may already see, so a PIN here would be friction with no security value.
     */
    expect(handler).not.toContain("requirePinForDebit");
  });
});

describe("it asks the provider and stores the answer — never computes a balance locally", () => {
  const handler = refreshHandler();

  it("decrypts the code, asks voucherStatus, and records the provider figure", () => {
    expect(handler).toContain("voucherSecretsFor(userId, id)");
    expect(handler).toContain("voucherStatus(secrets.code)");
    expect(handler).toContain("recordVoucherBalance({ orderId: id, balance: newBalance })");
  });

  it("takes the balance from the provider value, not from arithmetic on the stored figure", () => {
    expect(handler).toContain("live.value");
    // The "spent" figure used only in the notification copy is a subtraction; the STORED balance is
    // never computed — it is always the provider's number.
    expect(handler).not.toMatch(/balance:\s*previousBalance\s*-/);
  });
});

describe("it degrades to the last-known figure instead of erroring", () => {
  const handler = refreshHandler();

  it("returns the current row with refreshed:false when the provider call throws", () => {
    // The provider call is wrapped so an unreachable/disabled provider cannot break the screen.
    expect(handler).toMatch(/try\s*{\s*live = await voucherStatus/);
    expect(handler).toContain("refreshed: false");
  });

  it("returns the current row for a card that is not issued", () => {
    expect(handler).toMatch(/status.*!==\s*"issued"/);
  });
});

describe("it notifies the customer only when the balance dropped", () => {
  const handler = refreshHandler();

  it("fires notifyUser on a decrease, deduped on the id and the new balance", () => {
    expect(handler).toContain("notifyUser({");
    expect(handler).toMatch(/newBalance < previousBalance/);
    expect(handler).toMatch(/voucher-balance:\$\{id\}:\$\{newBalance\.toFixed\(2\)\}/);
  });

  it("never notifies on a first-ever reading (no previous balance) or an increase", () => {
    // The guard requires a finite previous figure AND a strict decrease.
    expect(handler).toMatch(/previousBalance != null && Number\.isFinite\(previousBalance\) && newBalance < previousBalance/);
  });
});

describe("both apps refresh the balance when the card is opened", () => {
  const mobile = codeOnly(read(join(MOBILE, "app/gift-card-detail.tsx")));
  const web = codeOnly(read(join(WEB, "pages/GiftCardDetail.tsx")));

  it("mobile POSTs refresh-balance for an issued card and refetches", () => {
    expect(mobile).toMatch(/\/api\/vouchers\/\$\{id\}\/refresh-balance/);
    expect(mobile).toMatch(/voucher\?\.status !== 'issued'/);
    expect(mobile).toContain("invalidateQueries({ queryKey: ['voucher', id] })");
  });

  it("web POSTs refresh-balance for an issued card and refetches", () => {
    expect(web).toMatch(/\/api\/vouchers\/\$\{encodeURIComponent\(id\)\}\/refresh-balance/);
    expect(web).toMatch(/voucher\?\.status !== "issued"/);
    expect(web).toContain('invalidateQueries({ queryKey: ["/api/vouchers", id] })');
  });

  it("neither re-fires on every render — the refresh is guarded by a ref", () => {
    expect(mobile).toContain("balanceRefreshedFor");
    expect(web).toContain("balanceRefreshedFor");
  });
});
