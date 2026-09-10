/**
 * Every notice about card money names the currency the money is actually in.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS PINS
 *
 * PulsePay issues cards in NGN and USD on one issuer. Every notification about a card was
 * written when there was only USD, so the currency was never a variable — it was a `$` typed
 * into a template string. Reported from production, from the critical alert raised for funding
 * trace 1403 on a NAIRA card:
 *
 *     Card …: wallet debited ₦1000 for $1000.00 but the issuer outcome is UNKNOWN
 *
 * `quote.amountUsd` holds the amount in the CARD's currency — naira for a naira card, as
 * `passThroughNgnQuote` documents — so the one alert whose entire purpose is to describe money
 * whose location is unknown described ₦1,000 as $1,000. Whoever answered it would have gone
 * looking for a thousand dollars of issuer exposure that never existed.
 *
 * The same literal reached the customer. `emailCardFunded` sent "Card funded — $1,000.00" with
 * "New Card Balance $1,001.00" for a naira card, and the card-spend fraud alert — email and
 * push — announced naira charges in dollars.
 *
 * ## Why these tests are a mix of rendering and source assertions
 *
 * The rendering tests are the behaviour: given naira, produce naira. They would catch a
 * regression in the formatter or in a template.
 *
 * The source assertions are the *structural* property, and they are here because the defect
 * class is "somebody wrote `$` in a template literal". A runtime test cannot see that: the
 * alert is built inside a route handler behind a provider timeout, the push inside a webhook
 * branch, and both are fire-and-forget. A source assertion catches the next one at the point
 * it is typed.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

import {
  formatMoney,
  currencySymbolFor,
  currencyName,
  normaliseCurrencyCode,
  UNRECORDED_CURRENCY_NOTE,
} from "../moneyFormat";
import {
  cardFundedEmailHtml,
  cardSpendEmailHtml,
  cardDeclineFeeEmailHtml,
} from "../email";

const SRC = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), "utf8");

/** Comments describe the rule; only code can break it. */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ROUTES = codeOnly(read("routes", "routes.ts"));
const CARD_EMAILS = codeOnly(read("cards", "emails.ts"));
const WEBHOOK = codeOnly(read("webhooks", "swervWebhook.ts"));
const EMAIL_TEMPLATES = codeOnly(read("email.ts"));

// ── The formatter ────────────────────────────────────────────────────────────

describe("formatMoney writes the currency it is given", () => {
  it("writes naira with the naira sign", () => {
    expect(formatMoney(1000, "NGN")).toBe("₦1,000.00");
  });

  it("writes dollars with the dollar sign", () => {
    expect(formatMoney(1000, "USD")).toBe("$1,000.00");
  });

  it("does not confuse the two", () => {
    expect(formatMoney(1000, "NGN")).not.toContain("$");
    expect(formatMoney(1000, "USD")).not.toContain("₦");
  });

  it("accepts the string a numeric column yields", () => {
    // Card and wallet balances arrive from Postgres as strings.
    expect(formatMoney("1000.50", "NGN")).toBe("₦1,000.50");
  });

  it("is case- and whitespace-insensitive about the code", () => {
    expect(formatMoney(5, " ngn ")).toBe("₦5.00");
  });

  it("puts the sign before the symbol", () => {
    /*
     * `toLocaleString` puts it after: "₦-38,500.00", which nobody writes and which reads for
     * a moment as though the currency itself were negative.
     */
    expect(formatMoney(-38500, "NGN")).toBe("-₦38,500.00");
  });

  it("names a currency it has no symbol for, rather than picking one", () => {
    // An acquirer can decline a charge in a currency PulsePay does not issue.
    expect(formatMoney(12.34, "EUR")).toBe("EUR 12.34");
    expect(formatMoney(12.34, "EUR")).not.toContain("$");
  });
});

describe("formatMoney never falls back to dollars", () => {
  /*
   * The whole point of the module. A default currency is indistinguishable from a fact at the
   * point of use: the caller that forgot to pass one renders a plausible dollar figure and
   * nothing anywhere reports that a currency was assumed. `cardContext` read
   * `row.currency ?? "USD"` and a naira card with an unset column described itself in dollars.
   */
  for (const missing of [null, undefined, "", "   ", 840, {}] as unknown[]) {
    it(`says so for ${JSON.stringify(missing) ?? "undefined"} instead of assuming USD`, () => {
      const out = formatMoney(1000, missing);
      expect(out).not.toContain("$");
      expect(out).not.toContain("₦");
      expect(out).toContain(UNRECORDED_CURRENCY_NOTE);
      // The figure survives; only the claim about which currency it is does not.
      expect(out).toContain("1,000.00");
    });
  }

  it("offers no symbol for an unrecorded currency", () => {
    expect(currencySymbolFor(null)).toBe("");
    expect(currencySymbolFor("")).toBe("");
  });

  it("has no default parameter that could supply one", () => {
    /*
     * Mutation guard. `formatMoney(amount, currency = "USD")` would satisfy every test above
     * except this one, because every one of them passes a currency explicitly.
     */
    const MODULE = codeOnly(read("moneyFormat.ts"));
    expect(MODULE).not.toMatch(/currency[^)\n]*=\s*["']USD["']/);
    expect(MODULE).not.toMatch(/\?\?\s*["']USD["']/);
  });

  it("normalises an unusable code to null rather than to a currency", () => {
    expect(normaliseCurrencyCode(null)).toBeNull();
    expect(normaliseCurrencyCode("")).toBeNull();
    expect(normaliseCurrencyCode("ngn")).toBe("NGN");
  });
});

describe("formatMoney refuses to print a non-finite amount as a number", () => {
  /*
   * `NaN` is reachable on these paths by design: removing the FX fallbacks made an
   * unconfigured rate produce `NaN` rather than a rate of zero, precisely so that it poisons
   * expressions instead of looking like data. `${NaN}` renders "NaN", and "₦NaN" reached a
   * customer's screen once already.
   */
  it("names the currency and says the amount is unavailable", () => {
    expect(formatMoney(NaN, "NGN")).toBe("(NGN amount unavailable)");
    expect(formatMoney(Infinity, "USD")).toBe("(USD amount unavailable)");
  });

  it("does not emit the token NaN", () => {
    expect(formatMoney(NaN, "NGN")).not.toMatch(/NaN/);
  });

  it("does not silently render a missing amount as zero", () => {
    expect(formatMoney(null, "NGN")).not.toContain("0.00");
    expect(formatMoney(undefined, "NGN")).not.toContain("0.00");
  });

  it("says both are missing when both are", () => {
    expect(formatMoney(NaN, null)).toBe("(amount and currency unavailable)");
  });
});

describe("currencyName describes a currency in prose", () => {
  it("uses the code", () => {
    expect(currencyName("ngn")).toBe("NGN");
  });

  it("does not leave a hole in the sentence", () => {
    expect(currencyName(null)).toBe("an unrecorded currency");
  });
});

// ── The customer-facing templates ────────────────────────────────────────────

const FUNDED = (currency: string | null) =>
  cardFundedEmailHtml({
    firstName: "Ada",
    amount: 1000,
    currency,
    cardLast4: "4321",
    newCardBalance: 1001,
  });

describe("the funding receipt is in the card's currency", () => {
  it("announces a naira top-up in naira", () => {
    const html = FUNDED("NGN");
    expect(html).toContain("₦1,000.00");
    expect(html).toContain("₦1,001.00");
  });

  it("does not mention dollars on a naira funding", () => {
    // This is the regression: "Card funded — $1,000.00" for a ₦1,000 top-up.
    expect(FUNDED("NGN")).not.toContain("$");
  });

  it("announces a dollar top-up in dollars", () => {
    const html = FUNDED("USD");
    expect(html).toContain("$1,000.00");
    expect(html).toContain("$1,001.00");
    expect(html).not.toContain("₦");
  });

  it("claims no currency when the card row has none", () => {
    const html = FUNDED(null);
    expect(html).not.toContain("$");
    expect(html).toContain(UNRECORDED_CURRENCY_NOTE);
  });
});

const SPEND = (currency: string | null) =>
  cardSpendEmailHtml({
    firstName: "Ada",
    amount: 2500,
    currency,
    merchant: "Netflix",
    cardLast4: "4321",
    reference: "ref_1",
  });

describe("the card-spend fraud alert is in the charge's currency", () => {
  it("shows a naira charge in naira", () => {
    expect(SPEND("NGN")).toContain("₦2,500.00");
    expect(SPEND("NGN")).not.toContain("$");
  });

  it("shows a dollar charge in dollars", () => {
    expect(SPEND("USD")).toContain("$2,500.00");
    expect(SPEND("USD")).not.toContain("₦");
  });
});

describe("the decline notice does not guess the attempted currency", () => {
  const decline = (attemptedCurrency: string | null) =>
    cardDeclineFeeEmailHtml({
      firstName: "Ada",
      cardLast4: "4321",
      merchant: "Netflix",
      attemptedAmount: 12.34,
      attemptedCurrency,
      feeNgn: 1500,
      feeUsd: 1,
      charged: true,
    });

  /**
   * The "Attempted" row only. The fee row legitimately prints dollars — the failed-transaction
   * fee is priced in USD by the operator (`DEFAULT_FAILED_TXN_FEE_USD`) — so a blanket "no $
   * anywhere" assertion would be asserting the wrong thing.
   */
  const attemptedRow = (html: string): string => {
    const at = html.indexOf("Attempted");
    expect(at, "the template no longer renders an Attempted row").toBeGreaterThan(-1);
    return html.slice(at, html.indexOf("</tr>", at));
  };

  it("names a currency it has no symbol for", () => {
    /*
     * `attemptedCurrency === "NGN" ? "₦" : "$"` resolved every third case to a dollar sign,
     * and the declined amount comes from the acquirer — it is not restricted to the two
     * currencies PulsePay issues in.
     */
    const row = attemptedRow(decline("EUR"));
    expect(row).toContain("EUR 12.34");
    expect(row).not.toContain("$");
  });

  it("still shows naira as naira", () => {
    expect(attemptedRow(decline("NGN"))).toContain("₦12.34");
  });

  it("makes no claim when the acquirer reported no currency", () => {
    const row = attemptedRow(decline(null));
    expect(row).not.toContain("$");
    expect(row).toContain(UNRECORDED_CURRENCY_NOTE);
  });
});

// ── The alert path, structurally ─────────────────────────────────────────────

describe("the indeterminate-funding alert is currency-aware", () => {
  /** The `details` string of the `card_funding_indeterminate` security event. */
  const alertDetails = (): string => {
    const at = ROUTES.indexOf('logSecurityEvent("card_funding_indeterminate"');
    expect(at, "the indeterminate-funding alert is gone").toBeGreaterThan(-1);
    const end = ROUTES.indexOf("recordProviderFailure", at);
    return ROUTES.slice(at, end);
  };

  it("no longer hardcodes a dollar sign", () => {
    // The exact reported defect: `for $${quote.amountUsd.toFixed(2)}`.
    expect(alertDetails()).not.toMatch(/\$\$\{/);
  });

  it("formats the card amount with the card's own currency", () => {
    expect(alertDetails()).toMatch(/formatMoney\(quote\.amountUsd,\s*cardCurrency\)/);
  });

  it("formats the wallet debit as naira, because the wallet is naira", () => {
    /*
     * Not `cardCurrency`. The wallet leg genuinely is naira on both card currencies — that is
     * the whole shape of the product — so this one is a constant and saying otherwise would be
     * a different lie.
     */
    expect(alertDetails()).toMatch(/formatMoney\(requestedNgn,\s*"NGN"\)/);
  });

  it("takes the currency from the card row, not the request", () => {
    const decl = ROUTES.match(/const cardCurrency:[^\n]*\n[^\n]*/)?.[0] ?? "";
    expect(decl).toMatch(/card\.currency/);
    expect(decl).not.toMatch(/req\.body/);
  });
});

describe("no FX revenue is booked for a conversion that did not happen", () => {
  it("records fx_spread only when a currency was crossed", () => {
    /*
     * This ran for naira too, writing a ₦0.00 row described as "FX spread on ₦1,000 →
     * $1000.00 at ₦1.00/$". `passThroughNgnQuote` sets `effectiveRate: 1` because no rate
     * applies, so the revenue table recorded a conversion at one naira to the dollar for every
     * naira top-up.
     */
    const at = ROUTES.indexOf('recordRevenue(\n          "fx_spread"');
    const loose = at > -1 ? at : ROUTES.indexOf('"fx_spread"');
    expect(loose, "the fx_spread revenue row is gone entirely").toBeGreaterThan(-1);
    const before = ROUTES.slice(Math.max(0, loose - 300), loose);
    expect(before).toMatch(/cardCurrency !== "NGN"/);
  });

  it("does not print a fabricated rate", () => {
    expect(ROUTES).not.toMatch(/FX spread on ₦\$\{/);
  });
});

describe("the card notification path holds no hardcoded currency symbol", () => {
  /*
   * A sweep, not a spot fix. `$${` in a template literal is the exact shape of every defect
   * in this file, and these four modules are the whole card-notification path: the funding
   * route's alerts, the card email senders, the templates they render and the webhook that
   * raises the spend alert.
   *
   * `email.ts` is exempted deliberately — it holds templates for USD-priced things that are
   * genuinely dollars, such as the operator's failed-transaction fee. The card templates in it
   * are covered by the rendering tests above instead.
   */
  const currencyLiteral = /\$\$\{|₦\$\{/;

  it("raises the spend alert in the reported currency, on both channels", () => {
    const at = WEBHOOK.indexOf("void emailCardSpend(");
    expect(at).toBeGreaterThan(-1);
    const block = WEBHOOK.slice(at, WEBHOOK.indexOf("dedupeKey: `card-spend:", at));
    expect(block).toMatch(/currency,/);
    expect(block).not.toMatch(currencyLiteral);
    // The push body, which is the channel that actually reaches the customer in minutes.
    expect(block).toMatch(/formatMoney\(amount,\s*currency\)/);
  });

  it("passes a currency to every card email that states an amount", () => {
    for (const fn of ["emailCardFunded", "emailCardSpend"]) {
      const at = CARD_EMAILS.indexOf(`export async function ${fn}(`);
      expect(at, `${fn} is gone`).toBeGreaterThan(-1);
      /*
       * To the next export, not to the next `\n}` — the parameter object's closing brace is at
       * column 0, so a `\n}` boundary stops before the function body and the assertion becomes
       * vacuous. It did, and it passed while the body still held a `$`.
       */
      const next = CARD_EMAILS.indexOf("\nexport ", at + 1);
      const block = CARD_EMAILS.slice(at, next > -1 ? next : undefined);
      expect(block, `${fn} still hardcodes a symbol`).not.toMatch(currencyLiteral);
      // The subject line specifically — that is where the reported `$` was.
      expect(block, `${fn} does not format its subject`).toMatch(
        /subject:[^\n]*formatMoney\(/,
      );
    }
  });

  it("no longer defaults a card's currency to USD when the column is null", () => {
    expect(CARD_EMAILS).not.toMatch(/row\.currency\s*\?\?\s*["']USD["']/);
  });

  it("renders the card templates through the shared formatter", () => {
    for (const tpl of ["cardFundedEmailHtml", "cardSpendEmailHtml"]) {
      const at = EMAIL_TEMPLATES.indexOf(`export function ${tpl}(`);
      expect(at, `${tpl} is gone`).toBeGreaterThan(-1);
      /*
       * To the next export, not to the next `\n}` — the parameter object's own closing brace
       * sits at column 0 and ended the slice before any of the body was in it, which made this
       * assertion pass vacuously against three lines of type declaration.
       */
      const next = EMAIL_TEMPLATES.indexOf("\nexport function ", at + 1);
      const block = EMAIL_TEMPLATES.slice(at, next > -1 ? next : undefined);
      expect(block, `${tpl} still hardcodes a symbol`).not.toMatch(currencyLiteral);
      expect(block).toMatch(/formatMoney\(/);
    }
  });
});

describe("the provider float alert measures dollars", () => {
  /** The float monitor's body. */
  const monitor = (): string => {
    const at = ROUTES.indexOf("async function checkProviderFloat()");
    expect(at, "the float monitor is gone").toBeGreaterThan(-1);
    return ROUTES.slice(at, ROUTES.indexOf("setInterval(checkProviderFloat", at));
  };

  it("sums USD wallets only", () => {
    /*
     * `select({ balance }).from(wallets)` had no `where`, so the total was every wallet on the
     * platform, naira included, compared against a threshold in dollars. Naira balances are
     * numerically far larger, so the total sat permanently above any plausible threshold: the
     * low-float alert could not fire, and the branch that emails every admin never ran.
     *
     * The admin float endpoint a few lines above already filtered on USD. The two disagreed,
     * and the one nobody reads was the wrong one.
     */
    expect(monitor()).toMatch(/\.where\(eq\(wallets\.currency,\s*"USD"\)\)/);
  });

  it("does not read every wallet regardless of currency", () => {
    const body = monitor();
    const unfiltered = /\.select\(\{\s*balance:\s*wallets\.balance\s*\}\)\s*\.from\(wallets\)\s*;/;
    expect(body).not.toMatch(unfiltered);
  });
});
