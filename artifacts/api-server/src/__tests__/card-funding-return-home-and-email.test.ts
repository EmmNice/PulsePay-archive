/**
 * Card funding: it comes back INTO the app, the reference is `PP-`, every path emails, and the
 * fee is booked no matter which path credits.
 *
 * Four customer-reported or latent defects, fixed together because they all live on the same three
 * credit paths (`/api/flutterwave/callback`, `/api/wallet/fund-card/verify`,
 * `/api/wallet/fund-card/charge-saved`) and the mobile screen that drives them.
 *
 * ## 1. The browser did not return home
 *
 * The app opened the hosted link in a plain browser (`openBrowserAsync`) and the server always
 * redirected a finished payment to the WEB `/add-funds` page. So after paying, a mobile customer
 * landed on a web page rendered inside the in-app browser, had to close it by hand, and came back
 * to the funding form — "it took me to a web page and when I returned I was still on the screen
 * where I typed my money instead of taking me home". The fix is an auth session that auto-closes on
 * a `pulsepay://` redirect, a server that redirects mobile fundings to that deep link, and a
 * `router.replace('/(tabs)')` home once control returns.
 *
 * ## 2. The reference carried a dead `-CARD-` segment
 *
 * `PP-CARD-<ts>-<slice>-<rand>` → `PP-<ts>-<slice>-<rand>`. The marker is `card_ref:<reference>`
 * regardless, so the segment meant nothing; removing it shortens a customer-visible string. The
 * ownership fingerprint must then read the userId slice from the END, so both the new form and any
 * legacy `PP-CARD-` reference still in flight verify correctly.
 *
 * ## 3. The browser-redirect path sent no email
 *
 * For a browser-completed funding the redirect callback usually WINS the credit race, at which
 * point `/verify` short-circuits on the duplicate marker and never emails — and the callback itself
 * only pushed. Net effect: money in, no email. It now emails on its own winning branch.
 *
 * ## 4. Only the webhook recorded the inbound fee
 *
 * All three synchronous paths deduct the fee, but only the webhook booked it. When one of the three
 * won the credit the fee was recorded nowhere — a silent revenue leak once the fee is enabled. A
 * shared `recordCardFundingFee` now books it on whichever path credits.
 *
 * Source assertions, because the defects live at the level of which branch runs and what string it
 * emits — and a sweep that cannot find its target fails loudly rather than passing vacuously.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, it, expect } from "vitest";

const API_SRC = path.resolve(__dirname, "..");
const MOBILE = path.resolve(__dirname, "../../../pulsepay-mobile");

const read = (p: string): string => fs.readFileSync(p, "utf8");
/**
 * Comments quote the very literals these rules forbid; only code may break them.
 *
 * Block comments are stripped only when they START a line, matching the approach in
 * card-funding-credit-integrity.test.ts. An unanchored `/*…*​/` sweep desyncs if any CODE string
 * (a URL, a regex) contains a `*​/`-like sequence, which can then swallow a real route registration.
 */
const codeOnly = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

const ROUTES = codeOnly(read(path.join(API_SRC, "routes/routes.ts")));
const FLUTTERWAVE = codeOnly(read(path.join(API_SRC, "flutterwave.ts")));
const FLW_ADAPTER = codeOnly(read(path.join(API_SRC, "payment/adapters/FlutterwaveAdapter.ts")));
const ADD_MONEY = path.join(MOBILE, "app/add-money.tsx");

/** The callback handler body, from its registration to the first handler terminator. */
function callbackBody(): string {
  const at = ROUTES.indexOf('app.get("/api/flutterwave/callback"');
  expect(at, "callback route not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
}

/** The /initialize handler body. */
function initializeBody(): string {
  const at = ROUTES.indexOf('app.post("/api/wallet/fund-card/initialize"');
  expect(at, "initialize route not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
}

// ── 1. The reference is PP-, and it verifies both forms ──────────────────────

describe("the funding reference dropped the -CARD- segment", () => {
  it("both generators mint a PP- reference, and neither mints PP-CARD-", () => {
    const generators = [...ROUTES.matchAll(/`PP-[A-Z-]*\$\{Date\.now\(\)\}/g)].map((m) => m[0]);
    expect(generators.length, "expected two card-funding reference generators").toBeGreaterThanOrEqual(2);
    for (const g of generators) {
      expect(g, `${g} still carries the -CARD- segment`).not.toContain("PP-CARD-");
      expect(g).toContain("`PP-${Date.now()}");
    }
  });

  it("the verify validator accepts PP-, so a legacy PP-CARD- reference still passes", () => {
    expect(ROUTES).toMatch(/startsWith\("PP-"\)/);
    expect(ROUTES, "the validator still hard-codes the old prefix").not.toMatch(/startsWith\("PP-CARD-"\)/);
  });

  it("reads the ownership fingerprint from the END, not a fixed front index", () => {
    /*
     * `split("-")[3]` lands on the userId slice only for `PP-CARD-<ts>-<slice>-<rand>`. For the new
     * `PP-<ts>-<slice>-<rand>` the slice is one segment earlier, so counting from the front would
     * compare the wrong field and reject every new funding whose provider metadata was absent.
     */
    expect(ROUTES, "still parsing the fingerprint from a fixed front index").not.toMatch(
      /String\(reference\)\.split\("-"\)\[3\]/,
    );
    expect(ROUTES).toMatch(/referenceParts\[referenceParts\.length - 2\]/);
  });
});

// ── 2. Mobile fundings come back to the app ──────────────────────────────────

describe("a mobile funding returns to the app, a web funding to the page", () => {
  it("initialize keys the callback channel off an explicit body flag", () => {
    const body = initializeBody();
    expect(body).toMatch(/req\.body\?\.channel === "mobile_app"/);
    // The channel rides on our own callback URL, which the provider preserves.
    expect(body).toMatch(/channel=mobile/);
    expect(body).toMatch(/channel: "mobile"/);
  });

  it("the callback redirects a mobile funding to the pulsepay deep link", () => {
    const body = callbackBody();
    expect(body).toMatch(/pulsepay:\/\/add-money\?status=/);
    // Success on mobile goes to the deep link…
    expect(body).toMatch(/backToApp\("success"\)/);
    // …and the WEB success redirect is untouched, so a browser funding still lands on /add-funds.
    expect(body).toContain('res.redirect("/add-funds?success=card")');
  });

  it("the deep link is a fixed server constant, never a client-supplied URL", () => {
    /*
     * The client may only ask for the app flow (a boolean); it can never dictate the redirect
     * target. That is what keeps this off the open-redirect list.
     */
    const body = initializeBody();
    expect(body, "the return URL must not be read from the request body").not.toMatch(
      /redirect(Url|URL)?\s*[:=]\s*req\.body/,
    );
  });

  it("mobile opens an auth session and goes home afterwards", () => {
    const code = codeOnly(read(ADD_MONEY));
    expect(code, "must send the app-return flag").toMatch(/channel: 'mobile_app'/);
    expect(code, "a plain browser will not auto-close on the deep link").not.toMatch(/openBrowserAsync/);
    expect(code).toMatch(/openAuthSessionAsync\(res\.authorizationUrl, /);
    expect(code).toMatch(/pulsepay:\/\/add-money/);
    // Home, and by replace so Back does not return to a stale funding form.
    expect(code).toMatch(/router\.replace\('\/\(tabs\)'\)/);
  });
});

// ── 3. Every credit path emails ──────────────────────────────────────────────

describe("every card-funding credit path sends the funding email", () => {
  it("all three synchronous paths email on their winning branch", () => {
    /*
     * The callback used to push only. Three emails in routes.ts — callback, verify, charge-saved —
     * means whichever path wins the credit, exactly one funding email goes out (the losers short on
     * the duplicate marker before reaching their email).
     */
    const emails = ROUTES.match(/subject: `Card Funding of ₦\$\{formatAmount\(netCredit\)\} Successful`/g) ?? [];
    expect(emails.length, "expected the callback, verify and charge-saved paths to each email")
      .toBeGreaterThanOrEqual(3);
  });

  it("the callback specifically now emails, keyed inside its own handler", () => {
    const body = callbackBody();
    expect(body).toMatch(/billPaidEmailHtml\(/);
    expect(body).toMatch(/formatAmount\(netCredit\)/);
  });
});

// ── 4. The inbound fee is booked on whichever path credits ───────────────────

describe("the inbound fee is recorded on every synchronous credit path", () => {
  it("callback, verify and charge-saved all book the fee via the shared helper", () => {
    const calls = ROUTES.match(/recordCardFundingFee\(\{/g) ?? [];
    expect(calls.length, "expected all three synchronous paths to book the fee").toBeGreaterThanOrEqual(3);
  });

  it("the helper mirrors the webhook: same idempotency key, accounts and revenue row", () => {
    const at = ROUTES.indexOf("const recordCardFundingFee");
    expect(at, "recordCardFundingFee helper not found").toBeGreaterThan(-1);
    const helper = ROUTES.slice(at, ROUTES.indexOf("};", at));
    expect(helper).toMatch(/inbound:fee:\$\{reference\}/);
    expect(helper).toMatch(/creditCode: "income:fees"/);
    expect(helper).toMatch(/recordRevenue\(\s*"inbound_fee"/);
    // A no-op while the fee is disabled.
    expect(helper).toMatch(/if \(!\(inboundFee > 0\)\) return/);
  });

  it("verify and charge-saved credit the NET amount, like the callback and webhook", () => {
    // Both compute the same net figure in integer kobo.
    const netExprs = ROUTES.match(/subKobo\(toKobo\(creditAmount\), toKobo\(inboundFee\)\)/g) ?? [];
    expect(netExprs.length, "verify and charge-saved should both net the fee").toBeGreaterThanOrEqual(2);
  });
});

// ── 5. The provider receipt greets the customer, not the merchant ────────────

describe("the customer's name reaches the provider so its receipt is not 'Hello PulsePay'", () => {
  it("the hosted-link call sets the provider customer name from our customerName", () => {
    // initCardFunding maps customerName onto the provider's `customer.name`.
    expect(FLUTTERWAVE).toMatch(/customer:\s*{[\s\S]*?name: p\.customerName/);
  });

  it("the adapter forwards customerName through to the provider call", () => {
    expect(FLW_ADAPTER).toMatch(/customerName: params\.customerName/);
  });

  it("the saved-card charge sends the payer's name as fullname", () => {
    expect(FLUTTERWAVE).toMatch(/fullname: input\.customerName/);
  });

  it("both funding routes build the name from the customer's own first and last name", () => {
    const built = ROUTES.match(/\[u\.firstName, u\.lastName\]\.filter\(Boolean\)\.join\(" "\)\.trim\(\) \|\| undefined/g) ?? [];
    expect(built.length, "initialize and charge-saved should both derive a customerName").toBeGreaterThanOrEqual(2);
    // And pass it on, rather than deriving it and dropping it.
    expect(ROUTES).toMatch(/customerName,/);
  });
});
