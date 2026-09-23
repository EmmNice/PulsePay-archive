/**
 * PulseGifts on the web: the rules, the double-tap replies, and the page wiring.
 *
 * Three kinds of assertion, and the file says which is which because that is the honest measure of what
 * it proves: **behavioural** for the pure functions, **source-text** for page wiring (most suites here
 * work that way), and **parity** against the mobile module, which is the only defence against two hand-
 * written copies of the same rules drifting.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  amountOptionsFor,
  canRevealVoucher,
  describeIdempotencyConflict,
  describeVoucherPurchase,
  filterVoucherProducts,
  groupVoucherCode,
  shouldShowBalance,
  validateVoucherAmount,
  voucherStatusLabel,
} from "@/lib/giftCards";

const WEB = join(__dirname, "..");
const MOBILE = join(__dirname, "..", "..", "..", "pulsepay-mobile");
const read = (p: string) => readFileSync(p, "utf8");

/** Comments and imports stripped, so prose describing a rule cannot satisfy a test looking for it. */
const codeOnly = (t: string) =>
  t
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "");

const HUB = codeOnly(read(join(WEB, "pages", "GiftCards.tsx")));
const BUY = codeOnly(read(join(WEB, "pages", "GiftCardBuy.tsx")));
const DETAIL = codeOnly(read(join(WEB, "pages", "GiftCardDetail.tsx")));
const APP = codeOnly(read(join(WEB, "CustomerApp.tsx")));
const NAV = read(join(WEB, "lib", "navigation.ts"));

const FIXED = { code: "A", name: "Fixed", denominations: [1000, 2000, 5000] };
const RANGED = { code: "B", name: "Ranged", minValue: 1000, maxValue: 50_000 };

describe("the amount picker matches what the product accepts", () => {
  it("offers chips and no free entry for a fixed-denomination card", () => {
    const p = amountOptionsFor(FIXED);
    expect(p.options).toEqual([1000, 2000, 5000]);
    expect(p.allowsCustomAmount).toBe(false);
  });

  it("keeps free entry for a range card", () => {
    // A customer who wants ₦7,500 must not be pushed to ₦5,000 by the UI.
    expect(amountOptionsFor(RANGED).allowsCustomAmount).toBe(true);
  });

  it("never suggests an amount outside the range", () => {
    // A ₦500 chip on a card with a ₦1,000 minimum is a button that always fails.
    const p = amountOptionsFor({ ...RANGED, minValue: 5000, maxValue: 20_000 });
    for (const v of p.options) {
      expect(v).toBeGreaterThanOrEqual(5000);
      expect(v).toBeLessThanOrEqual(20_000);
    }
  });

  it("states the real bound when it refuses", () => {
    expect(validateVoucherAmount(RANGED, 500).message).toContain("₦1,000");
    expect(validateVoucherAmount(RANGED, 99_999).message).toContain("₦50,000");
  });

  it("rejects an off-denomination amount on a fixed card", () => {
    expect(validateVoucherAmount(FIXED, 1500).ok).toBe(false);
  });
});

describe("the double-tap replies say the right thing", () => {
  /*
   * THE case this suite exists for. A 409 from this endpoint has two unrelated senses, and the
   * idempotency one must never read as "try again".
   */
  it("maps every code the middleware actually emits", () => {
    for (const code of ["REQUEST_IN_PROGRESS", "PAYMENT_OUTCOME_UNCONFIRMED", "DUPLICATE_TRANSACTION"]) {
      const d = describeIdempotencyConflict(code);
      expect(d, `unmapped middleware code: ${code}`).not.toBeNull();
      expect(d!.message).not.toMatch(/try again/i);
    }
  });

  it("recognises PAYMENT_OUTCOME_UNCONFIRMED, which a substring heuristic would have missed", () => {
    /*
     * The first implementation matched on "INDETERMINATE", and the middleware's code for that state is
     * `PAYMENT_OUTCOME_UNCONFIRMED` — so the case that matters MOST (a previous attempt that died after
     * the money moved) would have fallen through to the generic "your card is on its way" copy.
     */
    const d = describeIdempotencyConflict("PAYMENT_OUTCOME_UNCONFIRMED");
    expect(d?.title).toBe("We are confirming this");
    expect(d?.message).toMatch(/not been charged twice|charged twice/i);
  });

  it("tells the customer not to pay again when one is still in flight", () => {
    expect(describeIdempotencyConflict("REQUEST_IN_PROGRESS")?.message).toMatch(/do not pay again/i);
  });

  it("returns null for anything that is not an idempotency conflict", () => {
    // So the caller falls through to reading the body, where a real refund reply lives.
    for (const code of ["WRONG_PIN", "INSUFFICIENT_FUNDS", "", null, undefined, "SOMETHING_NEW"]) {
      expect(describeIdempotencyConflict(code as string | null | undefined)).toBeNull();
    }
  });
});

describe("the purchase outcome", () => {
  it("never presents a pending purchase as a failure", () => {
    const d = describeVoucherPurchase({ status: "pending" });
    expect(d.outcome).toBe("pending");
    expect(d.title).not.toMatch(/fail|error|problem/i);
    expect(d.canViewCode).toBe(false);
  });

  it("distinguishes a refund that worked from one that did not", () => {
    expect(describeVoucherPurchase({ status: "refunded", refunded: true }).message).toMatch(
      /nothing has been charged/i,
    );
    expect(describeVoucherPurchase({ status: "refunded", refunded: false }).message).toMatch(
      /alerted|not lost/i,
    );
  });

  it("treats an unknown status as pending, never issued", () => {
    // Defaulting to issued would send somebody to a reveal for a code that does not exist.
    expect(describeVoucherPurchase({ status: "weird" }).outcome).toBe("pending");
    expect(describeVoucherPurchase(null).canViewCode).toBe(false);
  });

  it("prefers the server's message", () => {
    expect(describeVoucherPurchase({ status: "issued", message: "Server said" }).message).toBe("Server said");
  });
});

describe("status copy and the code", () => {
  it("treats an unknown status as waiting rather than an error", () => {
    expect(voucherStatusLabel("something_new").tone).toBe("waiting");
  });

  it("allows a reveal only for an issued card", () => {
    expect(canRevealVoucher("issued")).toBe(true);
    for (const s of ["pending", "failed", "refunded", null]) {
      expect(canRevealVoucher(s as string | null)).toBe(false);
    }
  });

  it("groups the code in fours for reading", () => {
    expect(groupVoucherCode("262256943944")).toBe("2622 5694 3944");
    expect(groupVoucherCode(null)).toBe("");
  });

  it("shows a remaining balance only when it differs from the face value", () => {
    expect(shouldShowBalance({ id: 1, faceValue: "5000.00", balance: "2500.00" })).toBe(true);
    expect(shouldShowBalance({ id: 1, faceValue: "5000.00", balance: "5000.00" })).toBe(false);
    expect(shouldShowBalance({ id: 1, faceValue: "5000.00", balance: null })).toBe(false);
    // Zero is a fully redeemed card and worth saying.
    expect(shouldShowBalance({ id: 1, faceValue: "5000.00", balance: "0.00" })).toBe(true);
  });

  it("searches names, categories and stores", () => {
    const products = [{ code: "A", name: "Shoprite", categories: ["Groceries"], stores: ["Ikeja"] }];
    expect(filterVoucherProducts(products, "groceries")).toHaveLength(1);
    expect(filterVoucherProducts(products, "ikeja")).toHaveLength(1);
  });
});

describe("the purchase page follows the bill-page shape", () => {
  it("has the 'pin' step whose absence was a bug on the bill pages", () => {
    /*
     * `POST /api/vouchers/purchase` is guarded by `requirePinForDebit`, so a request without a PIN is
     * refused — and on Airtime that refusal was being rendered as a failed receipt.
     */
    expect(BUY).toMatch(/"pin"/);
    expect(BUY).toContain("PinVerifyModal");
  });

  it("sends the PIN WITH the debit, never to a separate verify call", () => {
    expect(BUY).toContain('apiRequest(\n        "POST",\n        "/api/vouchers/purchase"');
    expect(BUY).not.toMatch(/\/api\/pin\/verify/);
  });

  it("uses the voucher scopes rather than reusing transfer", () => {
    expect(BUY).toContain('webauthnScope="voucher_purchase"');
    expect(DETAIL).toContain('webauthnScope="voucher_reveal"');
  });

  it("mints ONE idempotency key per visit", () => {
    // Regenerating per attempt turns a retry after a timeout into paying twice for one code.
    expect(BUY).toContain("useState(() => newIdempotencyKey())");
    expect(BUY.match(/newIdempotencyKey\(\)/g) ?? []).toHaveLength(1);
  });

  it("checks the idempotency conflict BEFORE the refunded branch", () => {
    // Both are 409 and only one of them must not offer another attempt.
    expect(BUY.indexOf("describeIdempotencyConflict")).toBeLessThan(BUY.indexOf('e.status === 409'));
  });

  it("offers no retry on a refused repeat", () => {
    const conflictBlock = BUY.slice(BUY.indexOf('step === "conflict"'), BUY.indexOf('step === "result"'));
    expect(conflictBlock).toContain("See my gift cards");
    expect(conflictBlock).not.toMatch(/try again|retry/i);
  });

  it("states the funding source and the exact figure on the review step", () => {
    /*
     * A customer authorising a debit should not have to infer which balance it leaves. There is exactly
     * one — the main PulsePay wallet — and the figure shown is the one the request carries.
     */
    expect(BUY).toContain('label="Paying from" value="PulsePay wallet"');
    expect(BUY).toContain('label="Amount to be deducted"');
  });

  it("renders the server's amount on the result, not the form's", () => {
    expect(BUY).toContain("formatNaira(result.amount)");
  });

  it("computes no price, fee or discount locally", () => {
    for (const bad of ["fee", "discount", "* 0.9", "commission"]) {
      expect(BUY, `client-side ${bad}`).not.toContain(bad);
    }
  });
});

describe("the reveal treats the code as a bearer credential", () => {
  it("discards on hide, so re-showing re-authorises", () => {
    expect(DETAIL).toContain("setReveal(null)");
  });

  it("never puts the code in the query cache", () => {
    /*
     * The cache is shared, inspectable and persisted; `query-cache-leak.test.ts` exists because per-user
     * secrets landing in it is a known failure in this app.
     *
     * Asserted as "the revealed value lives in component state, and no query key mentions it" rather than
     * by proximity matching — a nearby identifier such as `revealable` makes a distance-based regex fire
     * on correct code, which is a test that fails for the wrong reason.
     */
    expect(DETAIL).toMatch(/const \[reveal, setReveal\] = useState/);
    for (const key of [...DETAIL.matchAll(/queryKey:\s*\[([^\]]*)\]/g)].map((m) => m[1])) {
      expect(key, `query key mentions the reveal: ${key}`).not.toMatch(/reveal/i);
    }
  });

  it("is a POST", () => {
    // It carries a PIN and must never be cached or land in browser history.
    expect(DETAIL).toContain('method: "POST"');
  });

  it("copies the ungrouped code", () => {
    // A code pasted with spaces in it does not work, and the customer cannot tell why.
    expect(DETAIL).toContain("copyValue={reveal.code}");
    expect(DETAIL).toContain("display={groupVoucherCode(reveal.code)}");
  });

  it("renders the server's warning rather than copy invented here", () => {
    expect(DETAIL).toContain("{reveal.warning}");
  });

  it("shows the serial without a reveal, as the safe thing to quote to support", () => {
    expect(DETAIL).toContain("voucher.voucherSerial && !reveal");
  });
});

describe("routing and navigation", () => {
  it("declares the specific gift-card paths BEFORE the hub", () => {
    /*
     * wouter matches in order. With the hub first, `/gift-cards/buy/SGF_4` would render the list and the
     * customer would be bounced back from the amount picker they just opened.
     */
    const buy = APP.indexOf('path="/gift-cards/buy/:code"');
    const detail = APP.indexOf('path="/gift-cards/:id"');
    const hub = APP.indexOf('path="/gift-cards"');
    expect(buy).toBeGreaterThan(-1);
    expect(buy).toBeLessThan(hub);
    expect(detail).toBeLessThan(hub);
  });

  it("is reachable from the Services hub", () => {
    expect(NAV).toContain('href: "/gift-cards"');
    expect(NAV).toContain('label: "PulseGifts"');
  });

  it("lights the Services tab on the sub-paths too", () => {
    // `activeTabFor` returns null when nothing matches, so the whole tab bar would look inactive.
    expect(NAV).toContain('p.startsWith("/gift-cards/")');
  });

  it("titles the sub-paths rather than falling back to the generic name", () => {
    expect(NAV).toMatch(/\/gift-cards\\\/buy\\\/\[\^\/\]\+\$/);
  });

  it("does not add a sixth primary tab", () => {
    /*
     * Services owns this destination; the tab bar stays at five. Sliced to the array's own closing
     * bracket rather than to the next named export — the looser slice ran past `PRIMARY_TABS` into
     * `SERVICE_GROUPS`, where `/gift-cards` correctly appears, so it failed on a healthy file.
     */
    const start = NAV.indexOf("PRIMARY_TABS");
    const tabs = NAV.slice(start, NAV.indexOf("\n];", start));
    expect(tabs).toContain("PRIMARY_TABS");
    expect(tabs).not.toContain("/gift-cards");
  });
});

describe("the unavailable state is not a dead end", () => {
  /*
   * Both of these shipped wrong and were caught on a real phone rather than by a test, which is why they
   * are pinned here now.
   */
  it("offers a way to actually try again", () => {
    /*
     * The first version said "please try again in a few minutes" and gave no control to do it — the only
     * route back was to leave the screen and re-enter. Copy that instructs a customer to do something must
     * come with the means to do it.
     */
    expect(HUB).toContain("catalogueQ.refetch()");
    expect(HUB).toMatch(/Try again/);
  });

  it("does not head the section 'Choose a gift card' when there is nothing to choose", () => {
    // A heading that contradicts the only thing under it is worse than no heading.
    expect(HUB).toMatch(/!catalogueUnavailable && \(\s*<h2/);
  });

  it("says what the product is, so the screen is not blank", () => {
    // A dead end with one grey card reads as a broken app rather than a supplier being briefly away.
    const block = HUB.slice(HUB.indexOf("catalogueUnavailable && active.length === 0"));
    expect(block).toContain("PULSEGIFTS_NAME");
    expect(block).toMatch(/straight from your\s*\n?\s*PulsePay wallet/);
  });

  it("still names no provider and still says nothing was charged", () => {
    const block = HUB.slice(
      HUB.indexOf("catalogueUnavailable && active.length === 0"),
      HUB.indexOf("products.length === 0"),
    );
    expect(block).toMatch(/Nothing has been charged/);
    expect(block).not.toMatch(/sure\s*gifts?/i);
  });

  it("does not take the whole page over when the customer already owns cards", () => {
    /*
     * Two distinct states, not one. Somebody's own gift cards are why they opened the page and those still
     * work — a full-height "unavailable" panel would push their property down the view in order to
     * announce that BUYING is off, which is not what they came for.
     */
    expect(HUB).toContain("catalogueUnavailable && active.length === 0");
    expect(HUB).toContain("catalogueUnavailable && active.length > 0");

    const compact = HUB.slice(HUB.indexOf("catalogueUnavailable && active.length > 0"));
    expect(compact).toContain("Buying is unavailable right now");
    // And it must reassure them about what they hold, since that is the thing at stake.
    expect(compact).toMatch(/codes still work/);
  });

  it("offers the retry in both states", () => {
    expect(HUB.match(/catalogueQ\.refetch\(\)/g) ?? []).toHaveLength(2);
  });
});

describe("the provider is never named to a customer", () => {
  it("in any of the three pages", () => {
    for (const [name, src] of [["hub", HUB], ["buy", BUY], ["detail", DETAIL]] as const) {
      expect(src, `${name} names the provider`).not.toMatch(/sure\s*gifts?/i);
    }
  });

  it("and no euphemism stands in for it", () => {
    // `no-vendor-names-in-ui` bans these too: they disclose the relationship without disclosing anything.
    for (const src of [HUB, BUY, DETAIL]) {
      expect(src).not.toMatch(/our provider|our partner|third[- ]party|banking partner/i);
    }
  });
});

describe("web and mobile agree on the rules", () => {
  /*
   * The two modules are hand-written copies — separate packages, no shared import path for pure logic,
   * the same arrangement `WebauthnScope` and `TxnBiometricScope` already live with. Copying is
   * acceptable; DRIFT is not, so the exported surface is compared.
   */
  const webSrc = read(join(WEB, "lib", "giftCards.ts"));
  const mobileSrc = read(join(MOBILE, "lib", "voucherLogic.ts"));

  const exportsOf = (src: string) =>
    [...src.matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]).sort();

  it("exports the same functions and constants", () => {
    expect(exportsOf(webSrc)).toEqual(exportsOf(mobileSrc));
  });

  it("maps the same idempotency codes", () => {
    for (const code of ["REQUEST_IN_PROGRESS", "PAYMENT_OUTCOME_UNCONFIRMED", "DUPLICATE_TRANSACTION"]) {
      expect(webSrc, `web missing ${code}`).toContain(code);
      expect(mobileSrc, `mobile missing ${code}`).toContain(code);
    }
  });

  it("agrees that an unknown status is pending, not issued", () => {
    for (const src of [webSrc, mobileSrc]) {
      expect(src).toMatch(/outcome:\s*['"]pending['"]/);
    }
  });
});
